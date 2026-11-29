import type { Backend, SessionInfo, Turn } from "./backend";
import { showMenuBelow } from "./menu";
import type { FileEntry } from "./model";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function when(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

type Shown =
  | { kind: "file"; file: FileEntry }
  | { kind: "image"; path: string }
  | { kind: "diff"; path: string }
  | { kind: "panel"; id: string; path: string | null }
  | { kind: "chat"; session: SessionInfo; cwd: string; resume: () => void; turns: Turn[] };

export interface ViewerHost {
  /** Save a conversation as Markdown or HTML, or copy it as Markdown. */
  exportChat(session: SessionInfo, cwd: string, turns: Turn[], as: "md" | "html" | "copy"): void;
}

/** Wrap each occurrence of `find` (any case) in a <mark>. */
function mark(item: HTMLElement, text: string, find: string): void {
  const lower = text.toLowerCase();
  const needle = find.toLowerCase();
  let at = lower.indexOf(needle);
  if (at < 0) return;
  const parts: (string | HTMLElement)[] = [];
  let from = 0;
  while (at >= 0 && parts.length < 400) {
    parts.push(text.slice(from, at));
    const m = document.createElement("mark");
    m.textContent = text.slice(at, at + needle.length);
    parts.push(m);
    from = at + needle.length;
    at = lower.indexOf(needle, from);
  }
  parts.push(text.slice(from));
  item.replaceChildren(...parts);
}

/**
 * Read-only preview over the terminals: a file (reloaded if Claude touches
 * it again), or a past conversation that can be reopened in a terminal.
 */
export class Viewer {
  private root = el("viewer");
  private title = el("viewer-title");
  private meta = el("viewer-meta");
  private body = el("viewer-body");
  private resumeButton = el("viewer-resume");
  private exportButton = el("viewer-export");
  private revealButton = el("viewer-reveal");
  private tools = el("viewer-tools");
  private current: Shown | null = null;

  constructor(
    private backend: Backend,
    private onClose: () => void,
    private host: ViewerHost,
  ) {
    this.exportButton.addEventListener("click", () => {
      const shown = this.current;
      if (shown?.kind !== "chat") return;
      const go = (as: "md" | "html" | "copy") => this.host.exportChat(shown.session, shown.cwd, shown.turns, as);
      showMenuBelow(this.exportButton, [
        { label: "Markdown file (.md)", action: () => go("md") },
        { label: "Web page (.html)", action: () => go("html") },
        "-",
        { label: "Copy as Markdown", action: () => go("copy") },
      ]);
    });
    el("viewer-close").addEventListener("click", () => this.close());
    el("viewer-reveal").addEventListener("click", () => {
      const shown = this.current;
      if (!shown) return;
      const path =
        shown.kind === "file" ? shown.file.path : shown.kind === "chat" ? shown.session.path : shown.path;
      if (path) this.backend.revealFile(path).catch((err) => console.error(err));
    });
    let armed = 0;
    this.resumeButton.addEventListener("click", async () => {
      const shown = this.current;
      if (shown?.kind !== "chat") return;
      // Still running in another Claude (a terminal or the Claude app): ask once,
      // since two copies writing the same conversation would mix it up.
      const elsewhere = !armed && (await this.backend.openSessions().catch(() => [] as string[])).includes(shown.session.id);
      if (this.current !== shown) return;
      if (elsewhere) {
        this.resumeButton.textContent = "STILL OPEN IN ANOTHER WINDOW - CLICK AGAIN TO RESUME HERE";
        armed = window.setTimeout(() => {
          armed = 0;
          this.resumeButton.textContent = "RESUME";
        }, 4000);
        return;
      }
      window.clearTimeout(armed);
      armed = 0;
      this.resumeButton.textContent = "RESUME";
      this.close();
      shown.resume();
    });
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.isOpen) {
          event.preventDefault();
          event.stopPropagation();
          this.close();
        }
      },
      true,
    );
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** The file on screen, if any (used to reload after another edit). */
  get path(): string | null {
    return this.isOpen && this.current?.kind === "file" ? this.current.file.path : null;
  }

  /** Id of the panel on screen (a dashboard), if any. */
  get panel(): string | null {
    return this.isOpen && this.current?.kind === "panel" ? this.current.id : null;
  }

  /** Re-read the conversation on screen (new messages arrived), staying at the bottom if it was there. */
  async refreshChat(): Promise<void> {
    const shown = this.current;
    if (!this.isOpen || shown?.kind !== "chat") return;
    const atEnd = this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 60;
    const scroll = this.body.scrollTop;
    await this.openConversation(shown.session, shown.cwd, shown.resume);
    if (!atEnd) this.body.scrollTop = scroll;
  }

  /** The conversation on screen, if any. */
  get conversation(): string | null {
    return this.isOpen && this.current?.kind === "chat" ? this.current.session.id : null;
  }

  private show(shown: Shown, title: string, tip: string): void {
    this.current = shown;
    this.root.hidden = false;
    this.title.textContent = title;
    this.title.title = tip;
    this.meta.textContent = "loading";
    this.resumeButton.hidden = shown.kind !== "chat";
    this.exportButton.hidden = shown.kind !== "chat";
    this.revealButton.hidden = shown.kind === "panel" && !shown.path;
    this.tools.replaceChildren();
  }

  /**
   * Show any content (a dashboard, say). `id` names it so it can be found
   * again; `tools` go in the header before CLOSE.
   */
  openPanel(
    id: string,
    title: string,
    meta: string,
    body: HTMLElement,
    tools: HTMLElement[] = [],
    path: string | null = null,
  ): void {
    const shown: Shown = { kind: "panel", id, path };
    this.show(shown, title, path ?? title);
    this.meta.textContent = meta;
    this.tools.replaceChildren(...tools);
    this.body.className = "panel";
    this.body.replaceChildren(body);
    this.body.scrollTop = 0;
  }

  /** Change the subtitle of what is on screen. */
  setMeta(text: string): void {
    this.meta.textContent = text;
  }

  /** A git diff, coloured by line. */
  openDiff(title: string, path: string, text: string, meta: string): void {
    const shown: Shown = { kind: "diff", path };
    this.show(shown, title, path);
    this.meta.textContent = meta;
    const box = document.createElement("div");
    box.className = "diff-view";
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const meta_line = /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/;
    for (const line of lines.slice(0, 20000)) {
      const row = document.createElement("div");
      if (meta_line.test(line)) row.className = "meta";
      else if (line.startsWith("@@")) row.className = "hunk";
      else if (line.startsWith("+")) row.className = "add";
      else if (line.startsWith("-")) row.className = "del";
      row.textContent = line || " ";
      box.append(row);
    }
    this.body.className = "diff";
    this.body.replaceChildren(box);
    this.body.scrollTop = 0;
  }

  async open(file: FileEntry): Promise<void> {
    const shown: Shown = { kind: "file", file };
    this.show(shown, file.rel, file.path);
    try {
      const view = await this.backend.readFile(file.path);
      if (this.current !== shown) return;
      this.meta.textContent = `${size(view.size)}${view.truncated ? " - first 400 KB shown" : ""}`;

      if (view.kind === "image") {
        const image = document.createElement("img");
        image.src = view.data;
        image.alt = file.rel;
        this.body.className = "image";
        this.body.replaceChildren(image);
      } else if (view.kind === "text") {
        const lines = view.text.split("\n");
        if (lines[lines.length - 1] === "") lines.pop();
        const gutter = document.createElement("pre");
        gutter.className = "gutter";
        gutter.textContent = lines.map((_, i) => i + 1).join("\n");
        const code = document.createElement("pre");
        code.className = "code";
        code.textContent = lines.join("\n");
        this.body.className = "text";
        this.body.replaceChildren(gutter, code);
      } else {
        this.body.className = "note";
        this.body.textContent = "This file can't be previewed here. Use REVEAL to find it in Explorer.";
      }
      this.body.scrollTop = 0;
    } catch (err) {
      this.fail(err);
    }
  }

  /** Show an image that is already loaded (a pasted one), full size. */
  openImage(src: string, title: string, path: string): void {
    const shown: Shown = { kind: "image", path };
    this.show(shown, title, path);
    const image = document.createElement("img");
    image.alt = title;
    image.addEventListener("load", () => {
      if (this.current === shown) this.meta.textContent = `${image.naturalWidth} x ${image.naturalHeight}`;
    });
    image.src = src;
    this.body.className = "image";
    this.body.replaceChildren(image);
  }

  /**
   * Show a recorded conversation; RESUME calls `resume`. With `find`, its
   * occurrences are marked and the first one is scrolled into view.
   */
  async openConversation(session: SessionInfo, cwd: string, resume: () => void, find = ""): Promise<void> {
    const shown: Extract<Shown, { kind: "chat" }> = { kind: "chat", session, cwd, resume, turns: [] };
    this.show(shown, session.title, `${session.title}\n${session.path}`);
    try {
      const chat = await this.backend.readSession(session.path);
      if (this.current !== shown) return;
      shown.turns = chat.turns;
      const prompts = `${session.prompts} prompt${session.prompts === 1 ? "" : "s"}`;
      this.meta.textContent = `${prompts} - ${when(session.modified)}`;
      const root = cwd.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
      const items = chat.turns.map((turn) => this.turn(turn, root, find));
      if (chat.truncated) {
        const note = document.createElement("div");
        note.className = "turn note";
        note.textContent = "Older messages are not shown.";
        items.unshift(note);
      }
      if (!items.length) {
        const note = document.createElement("div");
        note.className = "turn note";
        note.textContent = "This conversation has no messages yet.";
        items.push(note);
      }
      this.body.className = "chat";
      this.body.replaceChildren(...items);
      const hit = find ? this.body.querySelector("mark") : null;
      if (hit) {
        hit.classList.add("first");
        hit.scrollIntoView({ block: "center" });
      } else {
        this.body.scrollTop = this.body.scrollHeight; // latest at the bottom
      }
    } catch (err) {
      this.fail(err);
    }
  }

  private turn(turn: Turn, root: string, find: string): HTMLElement {
    const item = document.createElement("div");
    item.className = `turn ${turn.role}`;
    let text = turn.text;
    if (turn.role === "tool" && root) {
      // Show paths relative to the project, like the terminal does.
      text = text.replace(/[A-Za-z]:[\\/][^\s"']*/g, (path) => {
        const p = path.replace(/\\/g, "/");
        return p.toLowerCase().startsWith(root + "/") ? p.slice(root.length + 1) : p;
      });
    }
    item.textContent = text;
    if (find && turn.role !== "tool") mark(item, text, find);
    if (turn.time) item.title = new Date(turn.time).toLocaleString();
    return item;
  }

  private fail(err: unknown): void {
    this.meta.textContent = "";
    this.body.className = "note";
    this.body.textContent = String(err);
  }

  close(): void {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.body.replaceChildren();
    this.current = null;
    this.onClose();
  }
}
