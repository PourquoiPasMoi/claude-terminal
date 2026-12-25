/**
 * The files open in the viewer: a preview and a code editor for each, saving,
 * the history of saves made here, and what happens when a file changes on
 * disk while it is open. One of these lives for the whole run of the app, so
 * unsaved text stays when the viewer is closed or shows something else.
 */

import "./editor.css";
import type { ViewUpdate } from "@codemirror/view";
import type { Backend, EditorFile, EditorSave, FileStat } from "../backend";
import { confirmBox } from "../confirm";
import { showMenu, showMenuBelow } from "../menu";
import { keys, mod, nativePath } from "../platform";
import {
  createState,
  detectIndent,
  EditorView,
  gotoLine,
  openReplace,
  openSearchPanel,
  replacement,
  setIndent,
  setLanguage,
  setWrap,
  type EditorState,
  type Indent,
  type Text,
} from "./codemirror";
import { button, diffView, el, fileSize, iconButton, shortTime } from "./dom";
import { extensionOf, LANGUAGES, languageById, languageOf, type Lang } from "./languages";
import { htmlView, imageView, markdownView, pdfView, svgData, tableView, treeView, type PreviewContext } from "./preview";

export interface FileViewHost {
  /** Header parts of the viewer this view fills. */
  header(tools: HTMLElement[]): void;
  meta(text: string): void;
  /** The file in front changed (another tab, a new one). */
  showing(path: string, rel: string): void;
  unsaved(on: boolean): void;
  openFile(path: string): void;
  /** Close the viewer; nothing left to ask about. */
  close(): void;
  /** The user saved a file by hand. */
  saved(rel: string): void;
}

type Mode = "preview" | "code" | "history" | "compare";

interface Doc {
  path: string;
  rel: string;
  lang: Lang;
  /** Null until read. */
  file: EditorFile | null;
  stat: FileStat | null;
  error: string;
  state: EditorState | null;
  /** The text as it is on disk, to know whether there are changes. */
  base: Text | null;
  hash: string;
  indent: Indent;
  wrap: boolean;
  split: boolean;
  mode: Mode;
  dirty: boolean;
  /** "changed" or "deleted" on disk while there are changes here. */
  disk: "" | "changed" | "deleted";
  /** A line above the file, until dismissed. */
  notice: string;
  /** What the preview was drawn from, to draw it again only when that changes. */
  preview: { node: HTMLElement; from: string; release?(): void } | null;
  scroll: ReturnType<EditorView["scrollSnapshot"]> | null;
  saving: boolean;
  /** Line to go to once read (from a "file.ts:42" path). */
  line: number;
}

const MAX_TABS = 8;
const DRAFTS = "fileDrafts";
/** How often the file in front is checked for changes on disk. */
const WATCH_MS = 1500;

interface Draft {
  text: string;
  /** Hash of the file the changes were made to. */
  base: string;
  at: number;
}

const keyOf = (path: string) => path.replace(/\\/g, "/").toLowerCase();
const nameOf = (path: string) => path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;

// ---- unsaved text kept across restarts --------------------------------------------------

function drafts(): Record<string, Draft> {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS) ?? "{}") as Record<string, Draft>;
  } catch {
    return {};
  }
}

function setDraft(path: string, draft: Draft | null): void {
  const all = drafts();
  if (draft && draft.text.length <= 1_000_000) all[keyOf(path)] = draft;
  else delete all[keyOf(path)];
  const newest = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 12);
  try {
    localStorage.setItem(DRAFTS, JSON.stringify(Object.fromEntries(newest)));
  } catch {
    /* full: the text is still open here */
  }
}

/** Markdown and pictures open as they look; everything else as source. */
function defaultMode(path: string, file: EditorFile): Mode {
  if (file.kind !== "text") return "preview";
  return ["md", "markdown", "mdx", "svg", "csv", "tsv"].includes(extensionOf(path)) ? "preview" : "code";
}

function hasPreview(doc: Doc): boolean {
  if (!doc.file) return false;
  if (doc.file.kind !== "text") return true;
  return ["md", "markdown", "mdx", "svg", "csv", "tsv", "html", "htm", "json", "jsonc", "yaml", "yml", "toml"].includes(extensionOf(doc.path));
}

const isMarkdown = (doc: Doc) => doc.lang.id === "md";

export class FileView {
  readonly el = el("div", "fv");
  private tabs = el("div", "fv-tabs");
  private bar = el("div", "fv-bar");
  private main = el("div", "fv-main");
  private status = el("div", "fv-status");
  private codeBox = el("div", "fv-code");
  private sideBox = el("div", "fv-side");
  private editor: EditorView | null = null;
  private docs: Doc[] = [];
  private current: Doc | null = null;
  private attached = false;
  private draftTimer = 0;
  private sideTimer = 0;
  private position: HTMLElement | null = null;

  private previewButton = iconButton("fv-tool", "eye", "PREVIEW", "Show how the file looks", () => this.setMode("preview"));
  private codeButton = iconButton("fv-tool", "edit", "CODE", "Show and edit the source", () => this.setMode("code"));
  private splitButton = iconButton("fv-tool", "splitRight", "SPLIT", "Source and live preview side by side", () => this.toggleSplit());
  private historyButton = iconButton("fv-tool", "history", "HISTORY", "Saves made in this editor", () => this.setMode(this.current?.mode === "history" ? "code" : "history"));
  private saveButton = iconButton("fv-tool fv-save", "check", "SAVE", keys("Save (Ctrl+S)"), () => void this.save());

  constructor(
    private backend: Backend,
    private host: FileViewHost,
  ) {
    this.el.tabIndex = -1;
    this.bar.hidden = true;
    this.el.append(this.tabs, this.bar, this.main, this.status);
    window.setInterval(() => void this.watch(), WATCH_MS);
    window.addEventListener("keydown", (event) => this.shortcut(event), true);
  }

  // ---- opening and tabs ------------------------------------------------------------------

  /** The full path of the file in front. */
  get path(): string | null {
    return this.current?.path ?? null;
  }

  /** The viewer now shows this view. */
  attach(): void {
    this.attached = true;
    if (this.current) this.render();
  }

  /** The viewer shows something else, or closed. */
  detach(): void {
    if (this.current && this.editor && this.current.state && this.current.mode === "code") this.current.scroll = this.editor.scrollSnapshot();
    this.attached = false;
  }

  async open(path: string, rel: string): Promise<void> {
    let doc = this.docs.find((d) => keyOf(d.path) === keyOf(path));
    if (doc) {
      if (doc !== this.current) this.activate(doc);
      else this.render();
      await this.check(doc);
      return;
    }
    doc = {
      path,
      rel,
      lang: languageOf(path),
      file: null,
      stat: null,
      error: "",
      state: null,
      base: null,
      hash: "",
      indent: { tabs: false, size: 2 },
      wrap: localStorage.getItem("fileWrap") === "1",
      split: false,
      mode: "code",
      dirty: false,
      disk: "",
      notice: "",
      preview: null,
      scroll: null,
      saving: false,
      line: 0,
    };
    this.docs.push(doc);
    while (this.docs.length > MAX_TABS) {
      const old = this.docs.find((d) => !d.dirty && d !== doc);
      if (!old) break;
      this.drop(old);
    }
    this.activate(doc);
    await this.load(doc);
  }

  private async load(doc: Doc): Promise<void> {
    try {
      doc.stat = await this.backend.editorStat(doc.path);
      let file = await this.backend.editorOpen(doc.path);
      // "src/app.ts:42", as error messages write it.
      const at = /^(.*[^:\\/]):(\d+)(?::\d+)?$/.exec(doc.path);
      if (file.kind === "missing" && at) {
        const found = await this.backend.editorOpen(at[1]);
        if (found.kind !== "missing") {
          [doc.path, doc.line, file] = [at[1], Number(at[2]), found];
          doc.rel = doc.rel.replace(/:\d+(:\d+)?$/, "");
          doc.lang = languageOf(doc.path);
          doc.stat = await this.backend.editorStat(doc.path);
        }
      }
      if (!this.docs.includes(doc)) return;
      if (file.kind === "folder") {
        this.drop(doc);
        void this.backend.openPath(doc.path).catch(() => {});
        if (this.docs.length) this.activate(this.docs[this.docs.length - 1]);
        else this.host.close();
        return;
      }
      doc.file = file;
      doc.hash = file.hash;
      if (file.kind === "text") this.makeState(doc, file);
      doc.mode = defaultMode(doc.path, file);
      if (doc.line) doc.mode = "code";
    } catch (err) {
      doc.error = String(err);
    }
    if (doc === this.current) {
      this.render();
      this.jump(doc);
    }
  }

  private jump(doc: Doc): void {
    if (!doc.line || !this.editor || !doc.state || doc.mode !== "code") return;
    const line = this.editor.state.doc.line(Math.min(doc.line, this.editor.state.doc.lines));
    doc.line = 0;
    this.editor.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
    this.editor.focus();
  }

  private makeState(doc: Doc, file: EditorFile): void {
    const first = file.text.slice(0, file.text.indexOf("\n") >>> 0);
    doc.lang = languageOf(doc.path, first);
    doc.indent = detectIndent(file.text, doc.lang.indent);
    doc.state = createState(file.text, {
      indent: doc.indent,
      wrap: doc.wrap,
      readOnly: !file.writable,
      onUpdate: (update) => this.updated(doc, update),
    });
    doc.base = doc.state.doc;
    // Changes that were not saved last time.
    const draft = drafts()[keyOf(doc.path)];
    if (draft && file.writable && draft.text !== file.text) {
      doc.state = doc.state.update({ changes: replacement(doc.state.doc, draft.text) }).state;
      doc.dirty = true;
      if (draft.base !== file.hash) doc.disk = "changed";
      else doc.notice = "Changes you had not saved were brought back. Undo returns to the saved file.";
    } else if (draft) setDraft(doc.path, null);
    void this.colour(doc, doc.lang);
  }

  private async colour(doc: Doc, lang: Lang): Promise<void> {
    const support = await lang.load().catch((err) => (console.error("language", err), null));
    if (!doc.state || doc.lang !== lang) return;
    this.dispatch(doc, { effects: setLanguage(support) });
  }

  /** Change a document, on screen or not. */
  private dispatch(doc: Doc, spec: Parameters<EditorView["dispatch"]>[0]): void {
    if (!doc.state) return;
    if (this.editor && this.editor.state === doc.state) this.editor.dispatch(spec as object);
    else {
      doc.state = doc.state.update(spec as object).state;
      this.changed(doc);
    }
  }

  private updated(doc: Doc, update: ViewUpdate): void {
    doc.state = update.state;
    if (update.docChanged) this.changed(doc);
    else if (update.selectionSet && doc === this.current) this.drawPosition(doc);
  }

  /** The text changed: the dot, the draft and the live preview follow. */
  private changed(doc: Doc): void {
    if (!doc.state || !doc.base) return;
    const dirty = !doc.state.doc.eq(doc.base);
    const flipped = dirty !== doc.dirty;
    doc.dirty = dirty;
    window.clearTimeout(this.draftTimer);
    this.draftTimer = window.setTimeout(() => this.keepDraft(doc), 400);
    if (!this.attached || doc !== this.current) return;
    if (flipped) {
      this.drawTabs();
      this.drawHeader();
      this.drawStatus();
    } else this.drawPosition(doc);
    if (doc.split) {
      window.clearTimeout(this.sideTimer);
      this.sideTimer = window.setTimeout(() => doc === this.current && doc.split && this.drawSide(doc), 250);
    }
  }

  private keepDraft(doc: Doc): void {
    if (!this.docs.includes(doc) || !doc.state) return;
    setDraft(doc.path, doc.dirty ? { text: doc.state.doc.toString(), base: doc.hash, at: Date.now() } : null);
  }

  private activate(doc: Doc): void {
    const before = this.current;
    if (before && before !== doc && this.editor && before.state && this.editor.state === before.state) before.scroll = this.editor.scrollSnapshot();
    this.current = doc;
    this.host.showing(doc.path, doc.rel);
    if (this.attached) this.render();
  }

  private drop(doc: Doc): void {
    doc.preview?.release?.();
    this.docs = this.docs.filter((d) => d !== doc);
    if (this.current === doc) this.current = null;
  }

  private async closeTab(doc: Doc): Promise<void> {
    if (doc.dirty) {
      const answer = await askUnsaved([doc.rel]);
      if (answer === "cancel") return;
      if (answer === "save" && !(await this.save(doc))) return;
      if (answer === "discard") this.discard(doc);
    }
    const at = this.docs.indexOf(doc);
    const front = this.current === doc;
    this.drop(doc);
    if (!this.docs.length) this.host.close();
    else if (front) this.activate(this.docs[Math.min(at, this.docs.length - 1)]);
    else this.drawTabs();
  }

  /** Throw away a document's unsaved changes. */
  private discard(doc: Doc): void {
    setDraft(doc.path, null);
    if (doc.state && doc.base) this.dispatch(doc, { changes: replacement(doc.state.doc, doc.base.toString()) });
    window.clearTimeout(this.draftTimer);
    setDraft(doc.path, null);
    doc.disk = "";
    doc.notice = "";
  }

  /** Before the viewer closes: ask about unsaved changes. False: stay open. */
  async confirmClose(): Promise<boolean> {
    const open = this.docs.filter((d) => d.dirty);
    if (!open.length) return true;
    const answer = await askUnsaved(open.map((d) => d.rel));
    if (answer === "cancel") return false;
    for (const doc of open) {
      if (answer === "discard") this.discard(doc);
      else if (!(await this.save(doc))) {
        this.activate(doc);
        return false;
      }
    }
    return true;
  }

  get hasUnsaved(): boolean {
    return this.docs.some((d) => d.dirty);
  }

  // ---- saving and the file on disk -------------------------------------------------------

  /** True when the text is on disk. */
  async save(doc = this.current, force = false): Promise<boolean> {
    if (!doc?.state || !doc.file?.writable || doc.saving) return false;
    if (!doc.dirty && !force && !doc.disk) return true;
    const written = doc.state.doc;
    doc.saving = true;
    try {
      const result = await this.backend.editorSave(doc.path, written.toString(), doc.hash, doc.file.encoding, force);
      if (!result.saved) {
        doc.disk = result.hash ? "changed" : "deleted";
        if (doc === this.current) this.drawBar(doc);
        return false;
      }
      doc.hash = result.hash;
      doc.base = written;
      doc.disk = "";
      doc.notice = "";
      doc.dirty = !doc.state.doc.eq(written);
      this.keepDraft(doc);
      doc.stat = await this.backend.editorStat(doc.path);
      doc.file = { ...doc.file, size: doc.stat.size };
      this.host.saved(doc.rel);
      if (doc === this.current) {
        this.render();
        this.host.meta(`saved ${shortTime(Date.now())}`);
      }
      return true;
    } catch (err) {
      doc.notice = String(err);
      if (doc === this.current) this.drawBar(doc);
      return false;
    } finally {
      doc.saving = false;
    }
  }

  private async watch(): Promise<void> {
    const doc = this.current;
    if (!doc || !this.attached || !this.el.offsetParent || document.hidden) return;
    await this.check(doc);
  }

  /** Has the file changed on disk since it was read? */
  private async check(doc: Doc): Promise<void> {
    if (!doc.file || doc.saving) return;
    const stat = await this.backend.editorStat(doc.path).catch(() => null);
    if (!stat || !this.docs.includes(doc)) return;
    if (!stat.exists) {
      if (doc.file.kind !== "missing" && doc.disk !== "deleted") {
        doc.disk = "deleted";
        doc.stat = stat;
        if (doc === this.current) this.drawBar(doc);
      }
      return;
    }
    if (stat.modified === doc.stat?.modified && stat.size === doc.stat.size && doc.disk !== "deleted") return;
    const now = await this.backend.editorOpen(doc.path).catch(() => null);
    if (!now || !this.docs.includes(doc) || doc.saving) return;
    doc.stat = stat;
    if (now.kind !== "text" || doc.file.kind !== "text" || !doc.state) {
      doc.file = null;
      doc.state = null;
      doc.preview?.release?.();
      doc.preview = null;
      await this.load(doc);
      return;
    }
    if (now.hash === doc.hash) doc.disk = "";
    else if (!doc.dirty) {
      this.take(doc, now);
      if (doc === this.current) this.host.meta("reloaded, the file changed on disk");
    } else doc.disk = "changed";
    if (doc === this.current) {
      this.drawBar(doc);
      if (doc.mode === "preview") this.drawMain(doc);
    }
  }

  /** Show what is on disk now; Undo brings back what was here. */
  private take(doc: Doc, file: EditorFile): void {
    if (!doc.state) return;
    const changes = replacement(doc.state.doc, file.text);
    doc.base = doc.state.update({ changes }).state.doc;
    doc.hash = file.hash;
    doc.file = file;
    doc.disk = "";
    this.dispatch(doc, { changes });
    doc.dirty = false;
    setDraft(doc.path, null);
    this.drawTabs();
    this.drawHeader();
    this.drawStatus();
  }

  private async reload(doc: Doc): Promise<void> {
    const file = await this.backend.editorOpen(doc.path).catch(() => null);
    if (!file || file.kind !== "text") return;
    doc.stat = await this.backend.editorStat(doc.path);
    doc.notice = doc.dirty ? "Reloaded from disk. Undo brings your changes back." : "";
    this.take(doc, file);
    doc.mode = doc.mode === "compare" ? "code" : doc.mode;
    this.render();
  }

  // ---- drawing ---------------------------------------------------------------------------

  private setMode(mode: Mode): void {
    const doc = this.current;
    if (!doc?.file || doc.mode === mode) return;
    if (this.editor && doc.state && this.editor.state === doc.state && doc.mode === "code") doc.scroll = this.editor.scrollSnapshot();
    doc.mode = mode;
    this.render();
    if (mode === "code") this.editor?.focus();
  }

  private toggleSplit(): void {
    const doc = this.current;
    if (!doc) return;
    doc.split = doc.mode !== "code" || !doc.split;
    doc.mode = "code";
    this.render();
  }

  private render(): void {
    const doc = this.current;
    if (!doc || !this.attached) return;
    this.drawTabs();
    this.drawHeader();
    this.drawBar(doc);
    this.drawMain(doc);
    this.drawStatus();
    this.host.showing(doc.path, doc.rel);
    const file = doc.file;
    this.host.meta(doc.error ? "" : !file ? "loading" : file.kind === "missing" ? "not found" : `${fileSize(file.size)}${file.kind === "text" && !file.writable ? " - read only" : ""}`);
    // Keys belong to the file now, not the terminal behind it.
    if (!this.el.contains(document.activeElement) && !document.querySelector(".confirm-shade")) this.el.focus({ preventScroll: true });
  }

  private drawTabs(): void {
    this.tabs.hidden = this.docs.length < 2;
    this.tabs.replaceChildren(
      ...this.docs.map((doc) => {
        const tab = el("div", `fv-tab${doc === this.current ? " on" : ""}${doc.dirty ? " dirty" : ""}`);
        const name = button("fv-tab-name", nameOf(doc.path), doc.path, () => this.activate(doc));
        const close = iconButton("fv-tab-close", "close", "", `Close ${nameOf(doc.path)}`, () => void this.closeTab(doc));
        close.setAttribute("aria-label", `Close ${nameOf(doc.path)}`);
        tab.addEventListener("auxclick", (event) => event.button === 1 && void this.closeTab(doc));
        tab.append(el("i", "fv-dot"), name, close);
        return tab;
      }),
    );
  }

  private drawHeader(): void {
    const doc = this.current;
    if (!doc) return;
    const text = doc.file?.kind === "text";
    const tools: HTMLElement[] = [];
    if (text && hasPreview(doc)) {
      const seg = el("span", "fv-seg");
      this.previewButton.setAttribute("aria-pressed", String(doc.mode === "preview"));
      this.codeButton.setAttribute("aria-pressed", String(doc.mode === "code" || doc.mode === "compare"));
      seg.append(this.previewButton, this.codeButton);
      tools.push(seg);
    }
    if (text && isMarkdown(doc)) {
      this.splitButton.setAttribute("aria-pressed", String(doc.split && doc.mode === "code"));
      tools.push(this.splitButton);
    }
    if (text) {
      this.historyButton.setAttribute("aria-pressed", String(doc.mode === "history"));
      tools.push(this.historyButton);
      if (doc.file?.writable) {
        this.saveButton.disabled = !doc.dirty;
        tools.push(this.saveButton);
      }
    }
    this.host.header(tools);
    this.host.unsaved(doc.dirty);
  }

  private drawBar(doc: Doc): void {
    const parts: HTMLElement[] = [];
    const say = (text: string) => parts.push(el("span", "fv-bar-text", text));
    const act = (text: string, run: () => void, title = "") => parts.push(button("fv-bar-act", text, title, run));
    this.bar.classList.remove("warn");
    if (doc.disk === "changed") {
      this.bar.classList.add("warn");
      say("This file changed on disk after you opened it.");
      if (doc.mode === "compare") act("Back to editing", () => this.setMode("code"));
      else act("Compare", () => this.setMode("compare"), "See how your copy differs from the file on disk");
      act("Reload", () => void this.reload(doc), "Take the file on disk (Undo brings yours back)");
      act("Overwrite", () => void this.save(doc, true), "Write your copy over the file on disk");
    } else if (doc.disk === "deleted") {
      this.bar.classList.add("warn");
      say("This file is no longer on disk.");
      if (doc.file?.writable) act("Save it again", () => void this.save(doc, true));
      act("Close file", () => void this.closeTab(doc));
    } else if (doc.notice) {
      say(doc.notice);
      act("OK", () => {
        doc.notice = "";
        this.drawBar(doc);
      });
    } else if (doc.file?.kind === "text" && doc.file.reason && doc.mode === "code") say(doc.file.reason);
    this.bar.replaceChildren(...parts);
    this.bar.hidden = !parts.length;
  }

  private drawMain(doc: Doc): void {
    const file = doc.file;
    this.main.className = "fv-main";
    if (doc.error) return this.message(doc, "This file could not be opened.", doc.error);
    if (!file) return this.main.replaceChildren(el("div", "fv-message", "Loading…"));
    if (file.kind === "missing") return this.message(doc, "This file no longer exists.", doc.path, false);
    if (file.kind === "binary") return this.message(doc, "This is not a text file.", `${fileSize(file.size)}. It can't be shown here.`);
    if (file.kind === "large") return this.message(doc, "This file is too large to show here.", fileSize(file.size));
    if (doc.mode === "history") return void this.drawHistory(doc);
    if (doc.mode === "compare") return void this.drawCompare(doc);
    if (doc.mode === "preview") {
      this.main.classList.add("is-preview");
      this.main.replaceChildren(this.preview(doc));
      return;
    }
    if (!doc.state) return;
    if (!this.editor) {
      this.editor = new EditorView({ state: doc.state, parent: this.codeBox });
      this.editor.contentDOM.addEventListener("contextmenu", (event) => this.menu(event));
      this.editor.scrollDOM.addEventListener("scroll", () => this.followScroll(), { passive: true });
    }
    const swapped = this.editor.state !== doc.state;
    if (swapped) this.editor.setState(doc.state);
    const split = doc.split && isMarkdown(doc);
    this.main.classList.toggle("is-split", split);
    this.main.replaceChildren(this.codeBox, ...(split ? [this.sideBox] : []));
    if (split) this.drawSide(doc);
    if (doc.scroll) this.editor.dispatch({ effects: doc.scroll });
    this.editor.requestMeasure();
  }

  private message(doc: Doc, title: string, detail: string, actions = true): void {
    const box = el("div", "fv-message");
    box.append(el("b", "", title), el("span", "", detail));
    if (actions) {
      const row = el("div", "fv-message-actions");
      row.append(
        iconButton("fv-bar-act", "external", "Open with default program", "", () => void this.backend.openPath(nativePath(doc.path)).catch((err) => this.host.meta(String(err)))),
        iconButton("fv-bar-act", "folder", "Reveal", "Show the file in its folder", () => void this.backend.revealFile(doc.path).catch((err) => this.host.meta(String(err)))),
      );
      box.append(row);
    }
    this.main.replaceChildren(box);
  }

  private context(doc: Doc): PreviewContext {
    return { backend: this.backend, path: doc.path, openFile: (path) => this.host.openFile(path) };
  }

  /** The preview of a file, drawn again only when what it shows changed. */
  private preview(doc: Doc): HTMLElement {
    const file = doc.file!;
    const text = doc.state?.doc.toString() ?? "";
    const from = file.kind === "text" ? text : file.kind === "image" ? file.data : `${file.kind}:${doc.stat?.modified}`;
    if (doc.preview?.from === from) return doc.preview.node;
    doc.preview?.release?.();
    let node: HTMLElement;
    let release: (() => void) | undefined;
    const size = (value: string) => doc === this.current && this.host.meta(`${fileSize(file.size)} - ${value}`);
    const ext = extensionOf(doc.path);
    if (file.kind === "image") node = imageView(file.data, doc.rel, size);
    else if (file.kind === "pdf") {
      node = el("div", "fv-message", "Loading…");
      const holder = node;
      void this.backend.editorBytes(doc.path).then(
        (bytes) => {
          const pdf = pdfView(bytes);
          holder.replaceWith(pdf.node);
          if (doc.preview?.node === holder) doc.preview = { node: pdf.node, from, release: pdf.release };
          else pdf.release();
        },
        (err) => (holder.textContent = String(err)),
      );
    } else if (ext === "svg") node = imageView(svgData(text), doc.rel, size);
    else if (ext === "csv" || ext === "tsv") node = tableView(text, doc.path);
    else if (ext === "html" || ext === "htm") node = htmlView(text, this.context(doc));
    else if (isMarkdown(doc)) node = markdownView(text, this.context(doc));
    else node = treeView(text, ext);
    doc.preview = { node, from, release };
    return node;
  }

  /** The live preview beside the source. */
  private drawSide(doc: Doc): void {
    if (!doc.state) return;
    const top = this.sideBox.scrollTop;
    this.sideBox.replaceChildren(markdownView(doc.state.doc.toString(), this.context(doc)));
    this.sideBox.scrollTop = top;
  }

  private followScroll(): void {
    if (!this.current?.split || !this.editor) return;
    const from = this.editor.scrollDOM;
    const share = from.scrollTop / Math.max(1, from.scrollHeight - from.clientHeight);
    this.sideBox.scrollTop = share * (this.sideBox.scrollHeight - this.sideBox.clientHeight);
  }

  private async drawCompare(doc: Doc): Promise<void> {
    this.main.replaceChildren(el("div", "fv-message", "Comparing…"));
    const file = await this.backend.editorOpen(doc.path).catch(() => null);
    const diff = file && doc.state ? await this.backend.editorDiff(file.text, doc.state.doc.toString()) : null;
    if (doc !== this.current || doc.mode !== "compare") return;
    const box = el("div", "fv-compare");
    box.append(el("div", "pv-note", "Red lines are only in the file on disk. Green lines are only in your copy."), diffView(diff?.hunks ?? ""));
    this.main.replaceChildren(box);
    this.drawBar(doc);
  }

  private async drawHistory(doc: Doc): Promise<void> {
    const rows = await this.backend.editorHistory(doc.path).catch(() => [] as EditorSave[]);
    if (doc !== this.current || doc.mode !== "history") return;
    if (!rows.length) {
      const box = el("div", "fv-message");
      box.append(el("b", "", "No saves yet."), el("span", "", "Every save you make in this editor is listed here, and can be restored."));
      this.main.replaceChildren(box);
      return;
    }
    const list = el("div", "fv-saves");
    const detail = el("div", "fv-save-detail");
    const pick = (row: EditorSave, item: HTMLElement) => {
      for (const other of list.children) other.setAttribute("aria-selected", String(other === item));
      const actions = el("div", "pv-bar");
      if (doc.file?.writable) {
        actions.append(
          iconButton("pv-tool", "undo", "Restore this version", "The file as it was right after this save", () => void this.restore(doc, row.after)),
          iconButton("pv-tool", "history", "Restore what was there before", "The file as it was before this save", () => void this.restore(doc, row.before)),
        );
      }
      detail.replaceChildren(actions, diffView(row.hunks));
    };
    for (const row of rows) {
      const item = button("fv-save-row", "", new Date(row.at).toLocaleString(), () => pick(row, item));
      const counts = el("span", "fv-counts");
      counts.append(el("i", "add", `+${row.added}`), el("i", "del", `−${row.removed}`));
      item.append(el("span", "", shortTime(row.at)), counts);
      list.append(item);
    }
    this.main.classList.add("is-history");
    this.main.replaceChildren(list, detail);
    pick(rows[0], list.firstElementChild as HTMLElement);
  }

  private async restore(doc: Doc, version: string): Promise<void> {
    const yes = await confirmBox({
      title: "Restore this version?",
      text: `${nameOf(doc.path)} is saved with the text it had then. What it holds now stays in the history.${doc.dirty ? " Your unsaved changes are replaced; Undo brings them back." : ""}`,
      action: "RESTORE",
    });
    if (!yes || !doc.state) return;
    try {
      const text = await this.backend.editorVersion(version);
      this.dispatch(doc, { changes: replacement(doc.state.doc, text) });
      if (await this.save(doc)) doc.mode = "history";
      else if (doc.disk) doc.mode = "code";
      this.render();
    } catch (err) {
      doc.notice = String(err);
      this.drawBar(doc);
    }
  }

  // ---- status bar ------------------------------------------------------------------------

  private drawStatus(): void {
    const doc = this.current;
    const file = doc?.file;
    this.position = null;
    this.status.hidden = !(doc && file?.kind === "text" && doc.mode === "code");
    if (this.status.hidden || !doc || !file) return;
    const item = (text: string, title: string, run?: (anchor: HTMLElement) => void) => {
      if (!run) {
        const span = el("span", "fv-item", text);
        span.title = title;
        return span;
      }
      const b: HTMLButtonElement = button("fv-item", text, title, () => run(b));
      return b;
    };
    const language = item(doc.lang.label, "Language", (anchor) =>
      showMenuBelow(
        anchor,
        LANGUAGES.map((l) => ({ label: l.label, checked: l.id === doc.lang.id, action: () => this.useLanguage(doc, l.id) })),
      ),
    );
    this.position = item("", keys("Go to line (Ctrl+G)"), () => this.editor && gotoLine(this.editor));
    const indent = item(doc.indent.tabs ? `Tabs: ${doc.indent.size}` : `Spaces: ${doc.indent.size}`, "Indentation", (anchor) =>
      showMenuBelow(
        anchor,
        [false, true].flatMap((tabs) =>
          [2, 4, 8].map((size) => ({
            label: `${tabs ? "Tabs" : "Spaces"}: ${size}`,
            checked: doc.indent.tabs === tabs && doc.indent.size === size,
            action: () => {
              doc.indent = { tabs, size };
              this.dispatch(doc, { effects: setIndent(doc.indent) });
              this.drawStatus();
            },
          })),
        ),
      ),
    );
    const eol = item(file.eol === "mixed" ? "Mixed endings" : file.eol.toUpperCase(), "Line endings, kept as they are when saving");
    const encoding = item({ "utf-8": "UTF-8", "utf-8-bom": "UTF-8 with BOM", "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE", other: "Not Unicode" }[file.encoding], "Encoding, kept when saving");
    const wrap = item(doc.wrap ? "Wrap: on" : "Wrap: off", "Word wrap", () => {
      doc.wrap = !doc.wrap;
      localStorage.setItem("fileWrap", doc.wrap ? "1" : "0");
      this.dispatch(doc, { effects: setWrap(doc.wrap) });
      this.drawStatus();
    });
    const state = el("span", `fv-item fv-state${doc.dirty ? " dirty" : ""}`, !file.writable ? "Read only" : doc.dirty ? "Unsaved" : "Saved");
    this.status.replaceChildren(state, el("span", "spacer"), this.position, indent, eol, encoding, language, wrap);
    this.drawPosition(doc);
  }

  private drawPosition(doc: Doc): void {
    if (!this.position || !doc.state) return;
    const { main, ranges } = doc.state.selection;
    const line = doc.state.doc.lineAt(main.head);
    const picked = ranges.reduce((sum, r) => sum + r.to - r.from, 0);
    const many = ranges.length > 1 ? `, ${ranges.length} cursors` : "";
    this.position.textContent = `Ln ${line.number}, Col ${main.head - line.from + 1}${picked ? ` (${picked} selected)` : ""}${many}`;
  }

  private useLanguage(doc: Doc, id: string): void {
    doc.lang = languageById(id);
    void this.colour(doc, doc.lang);
    this.render();
  }

  // ---- keys and menus --------------------------------------------------------------------

  private menu(event: MouseEvent): void {
    const view = this.editor;
    const doc = this.current;
    if (!view || !doc) return;
    const range = view.state.selection.main;
    const picked = view.state.sliceDoc(range.from, range.to);
    const fixed = !doc.file?.writable;
    const copy = () => void navigator.clipboard.writeText(picked).catch(() => {});
    showMenu(event, [
      {
        label: "Cut",
        hint: keys("Ctrl+X"),
        disabled: !picked || fixed,
        action: () => {
          copy();
          view.dispatch(view.state.replaceSelection(""));
          view.focus();
        },
      },
      { label: "Copy", hint: keys("Ctrl+C"), disabled: !picked, action: copy },
      {
        label: "Paste",
        hint: keys("Ctrl+V"),
        disabled: fixed,
        action: () =>
          void navigator.clipboard
            .readText()
            .then((text) => {
              view.dispatch(view.state.replaceSelection(text));
              view.focus();
            })
            .catch(() => {}),
      },
      "-",
      { label: "Find and replace", hint: keys("Ctrl+F"), action: () => void openSearchPanel(view) },
      { label: "Go to line", hint: keys("Ctrl+G"), action: () => void gotoLine(view) },
    ]);
  }

  private shortcut(event: KeyboardEvent): void {
    if (!this.attached || !this.el.offsetParent || !mod(event) || event.altKey || event.shiftKey) return;
    if (document.querySelector(".confirm-shade")) return;
    const doc = this.current;
    if (!doc) return;
    const take = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const inEditor = !!(event.target as Element | null)?.closest?.(".cm-editor");
    if (event.code === "KeyS") {
      take();
      void this.save(doc);
    } else if (event.code === "KeyW") {
      take();
      void this.closeTab(doc);
    } else if (!inEditor && doc.state && ["KeyF", "KeyH", "KeyG"].includes(event.code)) {
      take();
      this.setMode("code");
      if (!this.editor) return;
      this.editor.focus();
      if (event.code === "KeyF") openSearchPanel(this.editor);
      else if (event.code === "KeyH") openReplace(this.editor);
      else gotoLine(this.editor);
    }
  }

  /** Esc was pressed with this view up: true when it is not the viewer's to close on. */
  escape(event: KeyboardEvent): boolean {
    // Inside the editor Esc closes the search box or drops extra cursors.
    if ((event.target as Element | null)?.closest?.(".cm-editor")) return true;
    if (this.current?.mode === "compare") {
      event.preventDefault();
      event.stopPropagation();
      this.setMode("code");
      return true;
    }
    return false;
  }
}

/** Save, throw away or keep editing. */
function askUnsaved(names: string[]): Promise<"save" | "discard" | "cancel"> {
  return new Promise((resolve) => {
    const shade = el("div", "confirm-shade");
    const box = el("div", "confirm-box");
    box.setAttribute("role", "alertdialog");
    const what = names.length === 1 ? nameOf(names[0]) : `${names.length} files`;
    const finish = (answer: "save" | "discard" | "cancel") => {
      shade.remove();
      resolve(answer);
    };
    const row = el("div", "confirm-actions");
    const cancel = button("", "CANCEL", "", () => finish("cancel"));
    row.append(cancel, button("danger", "DISCARD", "", () => finish("discard")), button("primary", "SAVE", "", () => finish("save")));
    box.append(el("b", "", `Save the changes to ${what}?`), el("p", "", names.length === 1 ? "They are lost if you discard them." : names.map(nameOf).join(", ")), row);
    shade.append(box);
    shade.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        finish("cancel");
      }
    });
    document.body.append(shade);
    row.querySelector<HTMLButtonElement>(".primary")?.focus();
  });
}
