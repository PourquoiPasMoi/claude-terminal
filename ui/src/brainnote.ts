/**
 * The panel for one note: what it says, how it was learned (from which
 * conversation, and why), and what it is linked to.
 */
import type { Backend, BrainChange, BrainEvent, BrainNode, BrainNote, SessionInfo } from "./backend";
import { deletable, greyPictures, type PrivateList, said } from "./braincare";
import { unlockForm, type VaultState } from "./brainvault";
import { glyph } from "./icons";
import { closeMenu, type MenuEntry, menuOpenFrom, showMenuBelow } from "./menu";

export const KIND_NAMES: Record<string, string> = {
  soul: "About you",
  project: "Project",
  lesson: "Lesson",
  design: "Design",
  skill: "Skill",
  index: "Index",
  other: "Note",
  protected: "Protected",
};

export interface NotePanelHost {
  backend: Backend;
  /** The memory folder. */
  dir(): string;
  find(id: string): BrainNode | undefined;
  /** Notes linked to this one. */
  linked(id: string): BrainNode[];
  select(id: string, fly: boolean): void;
  close(): void;
  openFile(path: string): void;
  /** The conversation an entry came from, when this computer has it. */
  conversation(event: BrainEvent): Promise<SessionInfo | null>;
  openConversation(event: BrainEvent, session: SessionInfo): void;
  private: PrivateList;
  /** Entries the note's own history does not hold: changes that were refused, and for the index the deletions. */
  beside(node: BrainNode): BrainEvent[];
  remove(node: BrainNode, forGood: boolean): void;
  vault: VaultState;
  /** Move a note into the vault, or out of it. */
  protect(node: BrainNode, on: boolean): void;
  /** Open what the vault holds of this note. */
  openProtected(node: BrainNode): void;
}

type Tab = "note" | "learned" | "links";

const HISTORY = 200;
/** Written lines shown before "Show all". */
const LINES = 6;
/** Links to another note go through an address no file has. */
const WITHIN = "/brain-note/";
/** Stands at the line to go to while the text is drawn; no font or note has it. */
const MARK = "\uE0B7";
/** What a note says where a part of it was moved into the vault. */
const POINTER = /^- Protected details: see the vault note for this one \(vault_read ".*"\)\.[ \t]*$/m;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

export function sizeText(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
}

export function agoText(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  const say = (n: number, unit: string) => `${Math.floor(n)} ${unit}${Math.floor(n) === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return say(s / 60, "minute");
  if (s < 86400) return say(s / 3600, "hour");
  if (s < 86400 * 45) return say(s / 86400, "day");
  return say(s / 86400 / 30.4, "month");
}

const stamp = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const clean = (path: string) => path.replace(/\\/g, "/");

/** Why a change was not saved, as the end of a sentence. */
function because(why: string): string {
  const text = why.trim().replace(/\.$/, "");
  if (/^no /.test(text)) return `there was ${text}`;
  if (/^more than /.test(text)) return `there were ${text}`;
  if (/^unknown /.test(text)) return `it asked for an ${text}`;
  return text;
}

/** "lessons/old-printer.md" -> "old printer" */
const nameOf = (id: string) => (id.split("/").pop() ?? id).replace(/\.md$/, "").replace(/-/g, " ");

/** What an entry of the journal is called. */
function titleOf(event: BrainEvent, change: BrainChange | undefined, refused: boolean, here: boolean): string {
  if (event.kind === "recall") return "Read again";
  if (event.kind === "delete") {
    if (event.by === "protect") return here ? "Partly moved into the vault" : "Moved into the vault";
    return event.by === "merged" ? "Merged into another note" : event.by === "purge" ? "Deleted for good" : "Deleted";
  }
  if (event.kind === "merge" || change?.op === "merge") return "Merged";
  if (refused && !change) return "Not saved";
  if (change?.op === "protect") return "Moved into the vault";
  if (event.kind === "write") return "Written during the work";
  return change?.op === "new" ? "First learned" : change?.op === "replace" ? "Corrected" : "Learned more";
}

/** What became of a note that an entry says is gone. */
function goneText(event: BrainEvent, index: boolean): string {
  const which = index && event.note ? event.note : "The note";
  if (event.by === "protect") return `What is private in ${index && event.note ? event.note : "it"} was moved into the vault, and the plain copies were erased on every computer.`;
  if (event.by === "merged") return `${which} became part of another note about the same thing.`;
  if (event.by === "purge") return `${which} was erased on every computer, with its kept versions and what the journal said about it.`;
  const how = event.by === "folder" ? " in the memory folder itself" : event.by === "session" ? " during the work" : "";
  return `${which} was deleted${how}, and then on your other computers. It was kept in the history for 30 days.`;
}

function menuButton(label: string, entries: () => MenuEntry[]): HTMLButtonElement {
  const b = el("button", "bn-icon");
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.setAttribute("aria-haspopup", "menu");
  b.append(glyph("more", 14));
  b.addEventListener("click", () => (menuOpenFrom(b) ? closeMenu() : showMenuBelow(b, entries())));
  return b;
}

/** Put the mark at the start of what a line says. Inside a code block there is no room for one: its text is given back. */
function markLine(text: string, line: number): { text: string; code: string } {
  const lines = text.split("\n");
  const at = lines[line - 1];
  if (!at?.trim()) return { text, code: "" };
  const fences = lines.slice(0, line - 1).filter((l) => /^\s*(```|~~~)/.test(l)).length;
  if (fences % 2) return { text, code: at.trim() };
  const [lead] = /^\s*(?:>\s*)*(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?(?:\|\s*)?/.exec(at)!;
  lines[line - 1] = lead + MARK + at.slice(lead.length);
  return { text: lines.join("\n"), code: "" };
}

/** Light up the line that was marked, and take the mark out. */
function showLine(view: HTMLElement, code: string): void {
  if (code) return void [...view.querySelectorAll("pre")].find((p) => p.textContent?.includes(code))?.classList.add("bn-at");
  const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (!n.data.includes(MARK)) continue;
    n.data = n.data.replace(MARK, "");
    n.parentElement?.closest("li, p, tr, pre, blockquote, h1, h2, h3, h4, h5, h6")?.classList.add("bn-at");
    return;
  }
}

export class NotePanel {
  readonly root = el("aside", "bn-panel");
  private id = "";
  private tab: Tab = "note";
  private body = el("div", "bn-panel-body");
  /** Puts the private state of each entry on screen. */
  private states: (() => void)[] = [];

  constructor(private host: NotePanelHost) {
    host.private.watchers.add(() => this.states.forEach((draw) => draw()));
    this.root.setAttribute("aria-label", "Note");
    this.root.hidden = true;
  }

  get shown(): string {
    return this.root.hidden ? "" : this.id;
  }

  hide(): void {
    this.root.hidden = true;
    this.id = "";
  }

  /** Show a note; `again` re-reads the one on screen where it stands. `line`: go to that line of the file. */
  show(node: BrainNode, again = false, line = 0): void {
    if (this.shown === node.id && !again && !line) return;
    if (line) this.tab = "note";
    const scroll = again ? this.body.scrollTop : 0;
    this.id = node.id;
    this.root.hidden = false;

    const head = el("div", "bn-head");
    const sealed = node.kind === "protected";
    const title = el("h2", "", node.title);
    if (sealed) title.prepend(glyph("lock", 14));
    const close = el("button", "bn-icon");
    close.type = "button";
    close.title = "Close the note (Esc)";
    close.setAttribute("aria-label", "Close the note");
    close.append(glyph("close", 14));
    close.addEventListener("click", () => this.host.close());
    const top = el("div", "bn-head-top");
    top.append(title);
    if (deletable(node)) {
      top.append(
        menuButton("More", () => [
          sealed ? { label: "Remove protection", action: () => this.host.protect(node, false) } : { label: "Protect this note", action: () => this.host.protect(node, true) },
          { label: "Delete note", action: () => this.host.remove(node, false) },
          { label: "Delete for good", action: () => this.host.remove(node, true) },
        ]),
      );
    }
    top.append(close);

    const facts = el("dl", "bn-facts");
    const fact = (name: string, value: string | Node, tip = "") => {
      const dd = el("dd");
      dd.append(value);
      if (tip) dd.title = tip;
      facts.append(el("dt", "", name), dd);
    };
    const path = `${clean(this.host.dir()).replace(/\/+$/, "")}/${node.id}`;
    const file = el("button", "bn-path", node.id);
    file.type = "button";
    file.title = `Open ${path}`;
    file.addEventListener("click", () => this.host.openFile(path));
    fact("Kind", KIND_NAMES[node.kind] ?? "Note");
    if (!sealed) fact("File", file);
    if (node.lines) fact("Size", `${sizeText(node.bytes)}, ${node.lines} line${node.lines === 1 ? "" : "s"}`);
    fact("Changed", agoText(node.modified), stamp(node.modified));
    if (node.recalled) fact("Read again", `${node.recalled} time${node.recalled === 1 ? "" : "s"}`);

    const linked = this.host.linked(node.id);
    const go = (name: string, label: string, run: () => void) => {
      const b = el("button", "bn-path", label);
      b.type = "button";
      b.addEventListener("click", run);
      fact(name, b);
    };
    const tabs = el("div", "bn-tabs");
    tabs.setAttribute("role", "tablist");
    const names: [Tab, string, number][] = [
      ["note", "Note", 0],
      ["learned", "How it was learned", 0],
      ["links", "Linked notes", linked.length],
    ];
    for (const [tab, name, count] of names) {
      const b = el("button", "", name);
      b.type = "button";
      b.setAttribute("role", "tab");
      if (count) b.append(el("span", "bn-n", String(count)));
      b.addEventListener("click", () => {
        this.tab = tab;
        pick();
        this.body.scrollTop = 0;
      });
      b.dataset.tab = tab;
      tabs.append(b);
    }

    const note = el("div", "bn-md");
    const learned = el("div", "bn-learned");
    const links = el("div", "bn-links");
    const panes: Record<Tab, HTMLElement> = { note, learned, links };
    const pick = () => {
      for (const b of tabs.querySelectorAll<HTMLElement>("button")) b.setAttribute("aria-selected", String(b.dataset.tab === this.tab));
      for (const [name, pane] of Object.entries(panes)) pane.hidden = name !== this.tab;
    };
    pick();

    head.append(top, facts);
    this.body = el("div", "bn-panel-body");
    this.body.append(note, learned, links);
    this.root.replaceChildren(head, tabs, this.body);

    this.states = [];
    this.fillLinks(links, linked);
    const mine = () => this.id === node.id && note.isConnected;
    void this.fillNote(note, node, path, mine, line).then((known) => {
      if (!mine()) return;
      const whole = known?.protected?.partOfNote && this.host.find(known.protected.path);
      if (whole) go("Belongs to", whole.title, () => this.host.select(whole.id, true));
      else if (known?.protected) fact("Name", known.protected.path);
      if (!sealed && (linked.some((n) => n.kind === "protected") || POINTER.test(known?.text ?? ""))) go("Protected", "Part of it is in the vault", () => this.host.openProtected(node));
      const at = note.querySelector<HTMLElement>(".bn-at");
      if (at) at.scrollIntoView({ block: "center" });
      else this.body.scrollTop = scroll;
    });
    void this.fillLearned(learned, node, mine);
  }

  // ---- the text ------------------------------------------------------------------------

  private async fillNote(box: HTMLElement, node: BrainNode, path: string, mine: () => boolean, line: number): Promise<BrainNote | null> {
    const { vault } = this.host;
    if (node.kind === "protected" && !vault.open) {
      box.replaceChildren(el("p", "bn-quiet", "This note is protected. Unlock the vault to read it."), unlockForm(vault));
      return null;
    }
    try {
      const [known, { markdownView }] = await Promise.all([this.host.backend.brainNote(node.id), import("./editor/preview")]);
      if (!mine()) return null;
      const { text, code } = markLine(known.text.replace(POINTER, "- A part of this note is protected, in the vault."), line);
      // The title is already at the top of the panel.
      const source = this.wikiLinks(text).replace(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)?\s*# .*\r?\n/, "$1");
      const dir = clean(this.host.dir()).replace(/\/+$/, "");
      const view = markdownView(source, {
        backend: this.host.backend,
        path,
        openFile: (target) => {
          const to = clean(target);
          const id = to.startsWith(WITHIN) ? to.slice(WITHIN.length) : to.toLowerCase().startsWith(`${dir.toLowerCase()}/`) ? to.slice(dir.length + 1) : "";
          if (id && this.host.find(id)) this.host.select(id, true);
          else this.host.openFile(target);
        },
      });
      showLine(view, code);
      greyPictures(view);
      box.replaceChildren(view);
      return known;
    } catch (err) {
      if (!mine()) return null;
      box.replaceChildren(el("p", "bn-quiet", `This note could not be read. ${said(err)}`));
      // One of a vault that another passphrase opens.
      if (node.kind === "protected") box.append(unlockForm(vault));
      return null;
    }
  }

  /** [[name]] becomes a link when there is a note of that name; never inside code. */
  private wikiLinks(text: string): string {
    return text
      .split(/(```[\s\S]*?```|`[^`\n]*`)/)
      .map((part, i) =>
        i % 2
          ? part
          : part.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (all, name: string, label?: string) => {
              const node = this.host.find(name.trim());
              return node ? `[${label ?? node.title}](${WITHIN}${encodeURI(node.id)})` : (label ?? all.slice(2, -2));
            }),
      )
      .join("");
  }

  // ---- how it was learned ----------------------------------------------------------------

  private async fillLearned(box: HTMLElement, node: BrainNode, mine: () => boolean): Promise<void> {
    let events: BrainEvent[] = [];
    try {
      events = await this.host.backend.brainHistory(node.id, HISTORY);
    } catch (err) {
      console.error("brain history", err);
    }
    if (!mine()) return;
    const known = new Set(events.map((e) => `${e.time} ${e.session}`));
    events = [...events, ...this.host.beside(node).filter((e) => !known.has(`${e.time} ${e.session}`))].sort((a, b) => b.time - a.time).slice(0, HISTORY);
    if (!events.length) {
      box.append(el("p", "bn-quiet", "Nothing is recorded about how this note came to be. It was written before the journal began, or by hand."));
      return;
    }
    const list = el("ol", "bn-timeline");
    list.append(...events.map((event) => this.entry(event, node)));
    greyPictures(list);
    box.append(list);
    const count = el("span", "bn-n", String(events.length));
    this.root.querySelector('[data-tab="learned"]')?.append(count);
  }

  private entry(event: BrainEvent, node: BrainNode): HTMLElement {
    const item = el("li", `bn-event ${event.kind}`);
    const index = node.kind === "index";
    const deletion = event.kind === "delete";
    const refused = (event.refused ?? []).filter((r) => r.note === node.id || index);
    const own = event.changes.find((c) => c.note === node.id);
    const change: BrainChange | undefined = own ?? (deletion || refused.length ? undefined : event.changes[0]);
    // Nothing of a protected note is repeated in the journal.
    const silent = !!change?.protected && !deletion;
    const head = el("div", "bn-event-head");
    const what = titleOf(event, change, refused.length > 0, !index && event.note === node.id);
    if (refused.length && !change) item.classList.add("refused");
    const when = el("time", "", stamp(event.time));
    when.dateTime = new Date(event.time).toISOString();
    head.append(el("b", "", what), when);
    if (event.session || event.cwd) head.append(this.privacy(event, item));
    item.append(head);
    const where = [event.project && `in ${event.project}`, event.computer && `on ${event.computer}`].filter(Boolean).join(" ");
    if (where) item.append(el("p", "bn-where", where));

    if (deletion) {
      item.append(el("p", "bn-what", goneText(event, index)));
    } else if (silent) {
      if (change.op === "merge" && event.summary) item.append(el("p", "bn-what", event.summary));
      else if (change.op !== "protect" && event.kind !== "recall") item.append(el("p", "bn-what", "What it says is protected, so it is not repeated here."));
    } else if (event.kind === "merge") {
      const text = change?.learned || event.summary;
      if (text) item.append(el("p", "bn-what", text));
      const from = /^Merged with (.+)$/.exec(change?.why ?? "")?.[1];
      if (from) item.append(el("p", "bn-why", `It now holds what ${from.split(", ").map(nameOf).join(", and ")} said.`));
    } else if (event.kind !== "recall") {
      const learned = change && (change.learned || event.summary);
      if (learned) item.append(el("p", "bn-what", learned));
      if (change?.why) {
        const why = el("p", "bn-why");
        why.append(el("span", "", "Why "), change.why);
        item.append(why);
      }
      if (change?.added?.trim()) item.append(this.added(change.added));
    }
    for (const r of refused) {
      const what = index ? `A change to ${r.note}` : change ? "Another change" : "A change";
      item.append(el("p", "bn-what", `${what} was left out, because ${because(r.why)}.`));
    }

    // Only offered once the conversation is found on this computer.
    void this.host
      .conversation(event)
      .then((session) => {
        if (!session) return;
        const open = el("button", "bn-button");
        open.type = "button";
        open.title = session.title;
        open.append(glyph("chat", 14), "Open the conversation");
        open.addEventListener("click", () => this.host.openConversation(event, session));
        item.append(open);
      })
      .catch((err) => console.error("brain conversation", err));
    return item;
  }

  /** The menu of an entry: what is never learned from again. Says so under the entry once it is set. */
  private privacy(event: BrainEvent, item: HTMLElement): HTMLElement {
    const list = this.host.private;
    const project = event.project || clean(event.cwd).split("/").pop() || "this project";
    const state = el("p", "bn-private");
    const draw = () => {
      const folder = !!event.cwd && !!list.project(event.cwd);
      state.textContent = folder ? `${project} is private. Nothing more is learned from it.` : event.session && list.session(event.session) ? "Nothing more is learned from this conversation." : "";
      state.hidden = !state.textContent;
      if (!state.isConnected) item.querySelector(".bn-event-head")?.after(state);
    };
    this.states.push(draw);
    queueMicrotask(draw);
    const set = (run: Promise<void>) =>
      void run.catch((err) => {
        state.hidden = false;
        state.textContent = `That was not saved. ${said(err)}`;
      });
    return menuButton("What is learned from here", () => {
      const entries: MenuEntry[] = [];
      if (event.session) {
        const on = list.session(event.session);
        entries.push({ label: on ? "Learn from this conversation again" : "Don't learn from this conversation again", action: () => set(list.setSession(event.session, !on)) });
      }
      if (event.cwd) {
        const on = !!list.project(event.cwd);
        entries.push({ label: on ? "Stop keeping this project private" : "Keep this project private", title: event.cwd, action: () => set(list.setProject(event.cwd, !on)) });
      }
      return entries;
    });
  }

  /** The lines that were written, cut short when there are many. */
  private added(text: string): HTMLElement {
    const lines = text.replace(/\s+$/, "").split(/\r?\n/);
    const box = el("div", "bn-added");
    const pre = el("pre", "", lines.slice(0, lines.length > LINES + 2 ? LINES : undefined).join("\n"));
    box.append(pre);
    if (lines.length > LINES + 2) {
      const more = el("button", "bn-more", `Show all ${lines.length} lines`);
      more.type = "button";
      more.addEventListener("click", () => {
        pre.textContent = lines.join("\n");
        more.remove();
      });
      box.append(more);
    }
    return box;
  }

  // ---- linked notes ----------------------------------------------------------------------

  private fillLinks(box: HTMLElement, linked: BrainNode[]): void {
    if (!linked.length) {
      box.append(el("p", "bn-quiet", "No other note is linked to this one yet."));
      return;
    }
    for (const node of linked) {
      const b = el("button", "bn-link");
      b.type = "button";
      const top = el("span", "bn-link-top");
      const name = el("b", "", node.title);
      if (node.kind === "protected") name.prepend(glyph("lock", 12));
      top.append(name, el("span", "bn-kind", KIND_NAMES[node.kind] ?? "Note"));
      b.append(top);
      if (node.summary) b.append(el("span", "bn-sum", node.summary));
      b.addEventListener("click", () => this.host.select(node.id, true));
      box.append(b);
    }
  }
}
