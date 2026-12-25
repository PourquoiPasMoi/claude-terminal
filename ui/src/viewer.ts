import { AgentView, type AgentViewHost, type SubAgent } from "./agentview";
import type { Backend, SessionInfo, Turn } from "./backend";
import type { FileView } from "./editor/fileview";
import { showMenuBelow } from "./menu";
import type { FileEntry } from "./model";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function when(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

type Shown =
  | { kind: "file"; file: FileEntry }
  | { kind: "image"; path: string }
  | { kind: "diff"; path: string }
  | { kind: "panel"; id: string; path: string | null }
  | { kind: "agent"; parent: string; path: string; view: AgentView | null }
  | { kind: "chat"; session: SessionInfo; cwd: string; resume: () => void; turns: Turn[] };

export interface ViewerHost {
  /** Save a conversation as Markdown or HTML, or copy it as Markdown. */
  exportChat(session: SessionInfo, cwd: string, turns: Turn[], as: "md" | "html" | "copy"): void;
  /** A file was saved by hand in the editor. */
  fileSaved(rel: string): void;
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
 * What opens over the terminals: a file (previewed and edited, see
 * editor/fileview.ts), or a past conversation that can be reopened in a
 * terminal.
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
  /** The editor, loaded when the first file is opened. */
  private files: Promise<FileView> | null = null;
  private fileView: FileView | null = null;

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
    el("viewer-close").addEventListener("click", () => void this.dismiss());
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
          // A question on top of the viewer, or the editor's own Esc.
          if (document.querySelector(".confirm-shade")) return;
          if (this.current?.kind === "file" && this.fileView?.escape(event)) return;
          event.preventDefault();
          event.stopPropagation();
          void this.dismiss();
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

  /** Id of the agent on screen, if any. */
  get agent(): string | null {
    return this.isOpen && this.current?.kind === "agent" ? (this.current.view?.id ?? null) : null;
  }

  /** Watch an agent started by the conversation in `parent`, to read only. */
  openAgent(host: AgentViewHost, parent: string, agent: SubAgent, title: string): void {
    if (this.agent === agent.id) return;
    const shown: Extract<Shown, { kind: "agent" }> = { kind: "agent", parent, path: agent.transcript, view: null };
    this.show(shown, title, title);
    this.meta.textContent = "Agent, read only";
    this.body.className = "agent";
    this.body.replaceChildren();
    shown.view = new AgentView(this.body, host, parent, agent);
  }

  /** Newer records of a conversation's agents, for the one on screen. */
  updateAgents(parent: string, agents: SubAgent[]): void {
    const shown = this.current;
    if (shown?.kind !== "agent" || shown.parent !== parent) return;
    const now = agents.find((a) => a.id === shown.view?.id);
    if (now) shown.view?.update(now);
  }

  /** Stop the view of an agent before something else takes its place. */
  private drop(): void {
    if (this.current?.kind === "agent") this.current.view?.destroy();
  }

  /** The user asked to close: unsaved changes are asked about first. */
  private async dismiss(): Promise<void> {
    if (this.current?.kind === "file" && this.fileView && !(await this.fileView.confirmClose())) return;
    this.close();
  }

  /** Stop showing the editor (its files and unsaved text stay). */
  private leaveFiles(): void {
    this.fileView?.detach();
    this.root.classList.remove("files", "unsaved");
  }

  private show(shown: Shown, title: string, tip: string): void {
    this.drop();
    if (shown.kind !== "file") this.leaveFiles();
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
    // Already on the files: only the file in front changes.
    if (this.isOpen && this.current?.kind === "file") this.current = shown;
    else {
      this.show(shown, file.rel, file.path);
      this.meta.textContent = "";
    }
    try {
      this.files ??= this.loadFiles();
      const view = await this.files;
      if (this.current !== shown) return;
      if (view.el.parentElement !== this.body) {
        this.root.classList.add("files");
        this.body.className = "file";
        this.body.replaceChildren(view.el);
        view.attach();
      }
      await view.open(file.path, file.rel);
    } catch (err) {
      this.files = this.fileView ? this.files : null;
      this.fail(err);
    }
  }

  private async loadFiles(): Promise<FileView> {
    const { FileView } = await import("./editor/fileview");
    this.fileView = new FileView(this.backend, {
      header: (tools) => {
        if (this.current?.kind === "file") this.tools.replaceChildren(...tools);
      },
      meta: (text) => {
        if (this.current?.kind === "file") this.meta.textContent = text;
      },
      showing: (path, rel) => {
        if (this.current?.kind !== "file") return;
        this.current = { kind: "file", file: { path, rel, fresh: false, edits: 0, time: "" } };
        this.title.textContent = rel;
        this.title.title = path;
      },
      unsaved: (on) => this.root.classList.toggle("unsaved", on),
      openFile: (path) => void this.open({ path, rel: path.replace(/\\/g, "/").split("/").pop() ?? path, fresh: false, edits: 0, time: "" }),
      close: () => this.close(),
      saved: (rel) => this.host.fileSaved(rel),
    });
    return this.fileView;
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
      // Not "chat": that class is the terminal's chat view, hidden until switched on.
      this.body.className = "transcript";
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
    this.drop();
    this.leaveFiles();
    this.body.replaceChildren();
    this.current = null;
    this.onClose();
  }
}
