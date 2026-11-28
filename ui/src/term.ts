import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Theme } from "./theme";

export type Shortcut = "split-right" | "split-down" | "close" | "work";

export interface TermHandlers {
  /** Everything the user types. */
  send(data: string): void;
  resize(cols: number, rows: number): void;
  shortcut(which: Shortcut): void;
  /** An image was pasted from the clipboard. */
  image(file: File): void;
}

export interface TermView {
  term: Terminal;
  fit(): void;
  dispose(): void;
}

/** One terminal (xterm.js, GPU-rendered) inside `host`. */
export function createTerminal(host: HTMLElement, theme: Theme, handlers: TermHandlers): TermView {
  const term = new Terminal({
    allowTransparency: true,
    cursorBlink: true,
    cursorStyle: "block",
    fontFamily: theme.terminal.fontFamily,
    fontSize: theme.terminal.fontSize,
    lineHeight: theme.terminal.lineHeight,
    scrollback: 5000,
    theme: theme.terminal.palette,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.open(host);

  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch (err) {
    console.warn("WebGL renderer unavailable, using the default one", err);
  }

  term.onData((data) => handlers.send(data));
  term.onResize(({ cols, rows }) => handlers.resize(cols, rows));

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const ctrl = event.ctrlKey && !event.altKey;

    if (ctrl && event.shiftKey) {
      const shortcut: Shortcut | null =
        event.code === "KeyD"
          ? "split-right"
          : event.code === "KeyE"
            ? "split-down"
            : event.code === "KeyW"
              ? "close"
              : event.code === "KeyJ"
                ? "work"
                : null;
      if (shortcut) {
        event.preventDefault();
        handlers.shortcut(shortcut);
        return false;
      }
    }
    // Ctrl+C copies when something is selected, otherwise it interrupts.
    if (ctrl && !event.shiftKey && event.code === "KeyC" && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection()).catch(() => {});
      term.clearSelection();
      return false;
    }
    // Ctrl+V: let the browser paste. See the paste listener below.
    if (ctrl && event.code === "KeyV") return false;
    // Shift+Enter inserts a new line in Claude's prompt instead of sending.
    if (event.shiftKey && event.key === "Enter") {
      event.preventDefault();
      handlers.send("\x1b\r");
      return false;
    }
    return true;
  });

  // Text pastes are handled by xterm. An image on the clipboard is saved to
  // a file and its path is typed in, which Claude picks up as an attachment.
  host.addEventListener(
    "paste",
    (event) => {
      const image = Array.from(event.clipboardData?.files ?? []).find((f) => f.type.startsWith("image/"));
      if (image) {
        event.preventDefault();
        event.stopPropagation();
        handlers.image(image);
      }
    },
    true,
  );

  let queued = false;
  const fit = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (host.clientWidth > 0 && host.clientHeight > 0) fitAddon.fit();
    });
  };
  const observer = new ResizeObserver(fit);
  observer.observe(host);
  fitAddon.fit();

  return {
    term,
    fit,
    dispose() {
      observer.disconnect();
      term.dispose();
    },
  };
}
