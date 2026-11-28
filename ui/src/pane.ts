import type { Backend, HookEvent } from "./backend";
import { PaneModel } from "./model";
import { createTerminal, type Shortcut, type TermView } from "./term";
import type { Theme } from "./theme";

export interface PaneHost {
  backend: Backend;
  theme: Theme;
  focus(pane: Pane): void;
  shortcut(pane: Pane, which: Shortcut): void;
  keystroke(pane: Pane): void;
  cwdChanged(pane: Pane): void;
}

const ICONS = {
  right: '<svg viewBox="0 0 12 12"><path d="M1.5 2.5h9v7h-9zM6 2.5v7"/></svg>',
  down: '<svg viewBox="0 0 12 12"><path d="M1.5 2.5h9v7h-9zM1.5 6h9"/></svg>',
  close: '<svg viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6"/></svg>',
};

// Escape sequences and control characters, removed before counting text.
const NOISE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b.|[\x00-\x1f\x7f\s]/g;

function quote(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

/** One terminal: its own Claude process, folder, and activity state. */
export class Pane {
  readonly el: HTMLElement;
  readonly model: PaneModel;
  cwd: string;

  private view: TermView;
  private cwdLabel: HTMLElement;
  private sessionId = 0;
  private generation = 0;
  private running = false;
  private disposed = false;
  private decoder = new TextDecoder();
  private lastUsage = 0;
  private usageTimer = 0;

  /** Session id to reopen on the next start (`claude --resume`). */
  private resume: string | null;
  /** Id of the conversation last resumed here, until hooks report the real one. */
  private resumed: string | null = null;

  constructor(
    private host: PaneHost,
    cwd: string,
    resume: string | null = null,
  ) {
    this.cwd = cwd;
    this.resume = resume;
    this.model = new PaneModel(host.theme);
    this.model.setCwd(cwd);

    this.el = document.createElement("section");
    this.el.className = "pane";

    const head = document.createElement("header");
    head.className = "pane-head";
    const dot = document.createElement("span");
    dot.className = "dot";
    const cwdButton = document.createElement("button");
    cwdButton.type = "button";
    cwdButton.className = "pane-cwd";
    this.cwdLabel = document.createElement("span");
    cwdButton.append(this.cwdLabel);
    cwdButton.addEventListener("click", () => void this.chooseFolder());
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    head.append(dot, cwdButton, spacer);

    const button = (icon: string, label: string, which: Shortcut) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pane-btn";
      b.title = label;
      b.setAttribute("aria-label", label);
      b.innerHTML = icon;
      b.addEventListener("click", () => this.host.shortcut(this, which));
      head.append(b);
    };
    button(ICONS.right, "Split right (Ctrl+Shift+D)", "split-right");
    button(ICONS.down, "Split down (Ctrl+Shift+E)", "split-down");
    button(ICONS.close, "Close terminal (Ctrl+Shift+W)", "close");

    const body = document.createElement("div");
    body.className = "pane-body";
    const termHost = document.createElement("div");
    termHost.className = "term";
    body.append(termHost);
    this.el.append(head, body);

    // Focus follows the mouse press, before the terminal handles it.
    this.el.addEventListener("pointerdown", () => this.host.focus(this), true);

    this.view = createTerminal(termHost, host.theme, {
      send: (data) => {
        if (this.running) {
          this.host.backend.write(this.sessionId, data);
          this.model.keystroke();
          this.host.keystroke(this);
        } else if (data === "\r") {
          void this.start();
        }
      },
      resize: (cols, rows) => {
        if (this.running) this.host.backend.resize(this.sessionId, cols, rows);
      },
      shortcut: (which) => this.host.shortcut(this, which),
      image: (file) => void this.pasteImage(file),
    });
    this.view.term.textarea?.addEventListener("focus", () => this.host.focus(this));

    this.showCwd();
  }

  get id(): number {
    return this.sessionId;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Id of the Claude conversation running here, when known. */
  get conversation(): string | null {
    const t = this.model.transcript;
    if (t) return t.replace(/\\/g, "/").split("/").pop()!.replace(/\.jsonl$/, "");
    return this.resumed;
  }

  focus(): void {
    this.view.term.focus();
  }

  fit(): void {
    this.view.fit();
  }

  setActive(active: boolean): void {
    this.el.classList.toggle("active", active);
  }

  /** Mirror the model's activity on the header dot. */
  showActivity(): void {
    this.el.dataset.activity = this.model.activity;
  }

  private showCwd(): void {
    this.cwdLabel.textContent = this.cwd;
    this.cwdLabel.parentElement!.title = `${this.cwd}\nClick to change the project folder`;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    const mine = ++this.generation;
    const { backend } = this.host;
    const term = this.view.term;
    term.reset();
    const resume = this.resume;
    try {
      const id = await backend.spawn({
        cols: term.cols,
        rows: term.rows,
        cwd: this.cwd,
        args: resume ? ["--resume", resume] : undefined,
        onData: (bytes) => {
          if (mine !== this.generation) return;
          term.write(bytes);
          const a = this.model.activity;
          if (a === "thinking" || a === "writing") {
            const text = this.decoder.decode(bytes, { stream: true });
            this.model.output(text.replace(NOISE, "").length);
          }
        },
        onExit: (code) => {
          if (mine !== this.generation) return;
          this.running = false;
          this.model.offline();
          term.write(`\r\n\x1b[2m[ session ended (${code}) - press Enter to reconnect ]\x1b[0m\r\n`);
        },
      });
      if (mine !== this.generation || this.disposed) {
        void backend.kill(id);
        return;
      }
      this.sessionId = id;
      this.running = true;
      this.resume = null;
      this.resumed = resume;
      this.model.online();
      void this.refreshUsage(true);
      window.clearInterval(this.usageTimer);
      this.usageTimer = window.setInterval(() => void this.refreshUsage(false), 30_000);
    } catch (err) {
      this.running = false;
      this.model.offline();
      term.write(`\x1b[31m${String(err)}\x1b[0m\r\n\r\n\x1b[2m[ press Enter to try again ]\x1b[0m\r\n`);
    }
  }

  private async stop(): Promise<void> {
    window.clearInterval(this.usageTimer);
    if (!this.running) return;
    this.running = false;
    this.generation++;
    await this.host.backend.kill(this.sessionId).catch(() => {});
    this.model.offline();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    this.view.dispose();
    this.el.remove();
  }

  handleHook(event: HookEvent): void {
    this.model.handle(event);
    if (event.event === "Stop" || event.event === "PostToolUse") {
      void this.refreshUsage(event.event === "Stop");
    }
  }

  /** Re-read context and cost figures (at most every 4 s unless forced). */
  private async refreshUsage(force: boolean): Promise<void> {
    const now = performance.now();
    if (!force && now - this.lastUsage < 4000) return;
    this.lastUsage = now;
    try {
      this.model.usage = await this.host.backend.usage(this.cwd, this.model.transcript);
      this.model.onChange("usage");
    } catch (err) {
      console.error("usage", err);
    }
  }

  private async chooseFolder(): Promise<void> {
    const picked = await this.host.backend.pickFolder(this.cwd);
    if (!picked || picked === this.cwd) return;
    this.cwd = picked;
    this.resumed = null;
    this.model.setCwd(picked);
    this.showCwd();
    this.host.cwdChanged(this);
    await this.stop();
    void this.start();
  }

  /** Type file paths into the prompt (used for dropped files). */
  pasteFiles(paths: string[]): void {
    if (!this.running || !paths.length) return;
    this.view.term.paste(paths.map(quote).join(" "));
    this.focus();
  }

  private async pasteImage(file: File): Promise<void> {
    if (!this.running) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const extension = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace("+xml", "");
      const path = await this.host.backend.saveImage(bytes, extension);
      this.view.term.paste(quote(path));
    } catch (err) {
      console.error("paste image", err);
    }
  }
}
