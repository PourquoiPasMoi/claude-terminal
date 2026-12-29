import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import type { Backend } from "./backend";
import { showMenu } from "./menu";
import { mod } from "./platform";
import { fontFamily, fontSize } from "./prefs";
import type { Theme } from "./theme";

export interface ShellHost {
  backend: Backend;
  theme(): Theme;
  /** The folder the command line starts in. */
  cwd(): string;
}

/**
 * The SHELL view of a pane: a command line of the user's own (PowerShell on
 * Windows, the login shell on a Mac), in the project's folder. It has
 * nothing to do with Claude's terminal next to it.
 */
export class ShellView {
  readonly el: HTMLElement;
  private term: Terminal;
  private fitter = new FitAddon();
  private observer: ResizeObserver;
  private session = 0;
  private running = false;
  private starting = false;
  /** Each start has its own number, so output of an ended one is dropped. */
  private generation = 0;
  private startedIn = "";
  private pending = "";
  private decoder = new TextDecoder();
  private disposed = false;

  constructor(private host: ShellHost) {
    this.el = document.createElement("div");
    this.el.className = "shell-page";
    const box = document.createElement("div");
    box.className = "shell-term";
    this.el.append(box);

    const theme = host.theme();
    this.term = new Terminal({
      allowTransparency: true,
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: fontFamily() || theme.terminal.fontFamily,
      fontSize: fontSize() || theme.terminal.fontSize,
      lineHeight: theme.terminal.lineHeight,
      scrollback: 10000,
      theme: theme.terminal.palette,
    });
    this.term.loadAddon(this.fitter);
    this.term.open(box);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.term.loadAddon(webgl);
    } catch {
      /* the default renderer does */
    }

    this.term.onData((data) => {
      if (this.running) this.host.backend.write(this.session, data);
      // Windows asks the terminal where its cursor is before the session's
      // id is known, and waits for the answer: keep it for when it is.
      else if (this.starting) this.pending += data;
      else if (data === "\r") void this.start();
    });
    this.term.onResize(({ cols, rows }) => {
      if (this.running) this.host.backend.resize(this.session, cols, rows);
    });
    this.term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const ctrl = mod(event) && !event.altKey;
      // Ctrl+C copies when something is selected, otherwise it interrupts.
      if (ctrl && !event.shiftKey && event.code === "KeyC" && this.term.hasSelection()) {
        this.copy();
        return false;
      }
      // Ctrl+V: the browser pastes, and xterm passes the text on.
      if (ctrl && event.code === "KeyV") return false;
      // The app's own shortcuts (Ctrl+Shift+…) are not the shell's.
      if (ctrl && event.shiftKey && /^Key[DEWJKFT]$/.test(event.code)) return false;
      return true;
    });
    box.addEventListener(
      "contextmenu",
      (event) => {
        showMenu(event, [
          { label: "Copy", hint: "Ctrl+C", disabled: !this.term.hasSelection(), action: () => this.copy() },
          { label: "Paste", hint: "Ctrl+V", action: () => void this.paste() },
          { label: "Select everything", action: () => this.term.selectAll() },
          "-",
          { label: "Clear the screen", action: () => this.term.clear() },
          { label: "Start again", action: () => void this.restart() },
        ]);
      },
      true,
    );

    let queued = false;
    this.observer = new ResizeObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        this.fit();
      });
    });
    this.observer.observe(box);
  }

  private copy(): void {
    navigator.clipboard.writeText(this.term.getSelection()).catch(() => {});
    this.term.clearSelection();
  }

  private async paste(): Promise<void> {
    const text = await navigator.clipboard.readText().catch(() => "");
    if (text) this.term.paste(text);
    this.term.focus();
  }

  private fit(): void {
    const box = this.term.element?.parentElement;
    if (box && box.clientWidth > 0 && box.clientHeight > 0) this.fitter.fit();
  }

  /** The view came on screen: start the command line the first time, and take the keys. */
  show(): void {
    requestAnimationFrame(() => {
      this.fit();
      if (!this.running && !this.starting && !this.startedIn) void this.start();
      this.term.focus();
    });
  }

  focus(): void {
    this.term.focus();
  }

  /** The pane's folder changed: say so, the command line itself stays where it is. */
  folderChanged(): void {
    if (!this.running || this.host.cwd() === this.startedIn) return;
    this.note(`The project folder is now ${this.host.cwd()}. Right-click > Start again to open the command line there.`);
  }

  private note(text: string): void {
    this.term.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`);
  }

  private async start(): Promise<void> {
    if (this.disposed || this.running || this.starting) return;
    this.starting = true;
    const generation = ++this.generation;
    const cwd = this.host.cwd();
    this.startedIn = cwd;
    this.fit();
    try {
      const id = await this.host.backend.spawnShell({
        cols: this.term.cols,
        rows: this.term.rows,
        cwd,
        onData: (bytes) => {
          if (generation === this.generation) this.term.write(this.decoder.decode(bytes, { stream: true }));
        },
        onExit: () => {
          if (generation !== this.generation) return;
          this.running = false;
          this.note("The command line ended. Press Enter to start it again.");
        },
      });
      if (this.disposed || generation !== this.generation) {
        void this.host.backend.kill(id).catch(() => {});
        return;
      }
      this.session = id;
      this.running = true;
      this.host.backend.resize(id, this.term.cols, this.term.rows);
      if (this.pending) this.host.backend.write(id, this.pending);
    } catch (err) {
      this.note(`Could not start a command line: ${String(err)}. Press Enter to try again.`);
    } finally {
      this.starting = false;
      this.pending = "";
    }
  }

  private async restart(): Promise<void> {
    await this.stop();
    this.term.reset();
    await this.start();
    this.term.focus();
  }

  private async stop(): Promise<void> {
    this.generation++;
    if (!this.running) return;
    this.running = false;
    await this.host.backend.kill(this.session).catch(() => {});
  }

  /** The theme or the font settings changed. */
  restyle(): void {
    const theme = this.host.theme();
    this.term.options.theme = theme.terminal.palette;
    this.term.options.fontFamily = fontFamily() || theme.terminal.fontFamily;
    this.term.options.fontSize = fontSize() || theme.terminal.fontSize;
    this.term.options.lineHeight = theme.terminal.lineHeight;
    this.fit();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.observer.disconnect();
    await this.stop();
    this.term.dispose();
    this.el.remove();
  }
}
