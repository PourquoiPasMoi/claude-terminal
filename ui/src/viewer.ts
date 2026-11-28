import type { Backend, SessionInfo, Turn } from "./backend";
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
  | { kind: "chat"; session: SessionInfo; cwd: string; resume: () => void };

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
  private current: Shown | null = null;

  constructor(
    private backend: Backend,
    private onClose: () => void,
  ) {
    el("viewer-close").addEventListener("click", () => this.close());
    el("viewer-reveal").addEventListener("click", () => {
      const shown = this.current;
      if (!shown) return;
      const path =
        shown.kind === "file" ? shown.file.path : shown.kind === "image" ? shown.path : shown.session.path;
      this.backend.revealFile(path).catch((err) => console.error(err));
    });
    this.resumeButton.addEventListener("click", () => {
      const shown = this.current;
      if (shown?.kind !== "chat") return;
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

  /** Show a recorded conversation; RESUME calls `resume`. */
  async openConversation(session: SessionInfo, cwd: string, resume: () => void): Promise<void> {
    const shown: Shown = { kind: "chat", session, cwd, resume };
    this.show(shown, session.title, `${session.title}\n${session.path}`);
    try {
      const chat = await this.backend.readSession(session.path);
      if (this.current !== shown) return;
      const prompts = `${session.prompts} prompt${session.prompts === 1 ? "" : "s"}`;
      this.meta.textContent = `${prompts} - ${when(session.modified)}`;
      const root = cwd.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
      const items = chat.turns.map((turn) => this.turn(turn, root));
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
      this.body.scrollTop = this.body.scrollHeight; // latest at the bottom
    } catch (err) {
      this.fail(err);
    }
  }

  private turn(turn: Turn, root: string): HTMLElement {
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
