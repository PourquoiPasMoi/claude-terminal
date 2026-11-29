import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { mascot } from "./mascot";
import { showMenu } from "./menu";
import { isMac, mod } from "./platform";
import { fontFamily, fontSize } from "./prefs";
import type { Theme } from "./theme";

export type Shortcut =
  | "split-right"
  | "split-down"
  | "close"
  | "work"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "prompts"
  | "search"
  | "chat"
  | "orb"
  | "talk"
  | "remote";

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
  /** The last lines on screen, as text. */
  screenText(lines: number): string;
  /** Re-read the theme colours and the font settings. */
  restyle(theme: Theme): void;
  dispose(): void;
}

/** Claude's prompt box as drawn on screen (buffer rows, end exclusive). */
interface PromptBox {
  start: number;
  end: number;
  /** Column where the typed text starts. */
  col: number;
  /** Characters after the cursor, when the cursor is inside the box. */
  after: number;
  empty: boolean;
}

const RULE = /^[─━]{8,}/;
const PROMPT = /^(\s*[❯>]\s?)/;

/**
 * Find the prompt box Claude Code draws: a line starting with "❯" right
 * under a horizontal rule, down to the next rule. The last one wins.
 */
function findPrompt(term: Terminal): PromptBox | null {
  const buf = term.buffer.active;
  const text = (y: number) => buf.getLine(y)?.translateToString(true) ?? "";
  const bottom = buf.length - 1;
  for (let y = bottom; y > Math.max(0, bottom - term.rows - 50); y--) {
    const match = PROMPT.exec(text(y));
    if (!match || !RULE.test(text(y - 1).trim())) continue;
    let end = y + 1;
    while (end <= bottom && end - y < 400 && !RULE.test(text(end).trim())) end++;
    if (end > bottom) return null;
    const col = match[1].length;
    // An empty prompt shows nothing, or placeholder text that is all dimmed.
    const line = buf.getLine(y);
    let typed = false;
    for (let x = col; line && x < line.length; x++) {
      const cell = line.getCell(x);
      if (cell && cell.getChars().trim() && !cell.isDim()) {
        typed = true;
        break;
      }
    }
    const empty = !typed && end === y + 1;

    // Characters from the cursor to the end of the text, so the cursor can
    // be moved to the end before deleting. A few too many is harmless.
    const cy = buf.baseY + buf.cursorY;
    let after = 0;
    if (cy >= y && cy < end) {
      for (let row = cy; row < end; row++) {
        const length = text(row).trimEnd().length;
        after += Math.max(0, length - (row === cy ? buf.cursorX : col));
        if (row < end - 1) after += 1;
      }
    }
    return { start: y, end, col, after, empty };
  }
  return null;
}

/** One terminal (xterm.js, GPU-rendered) inside `host`. */
export function createTerminal(host: HTMLElement, theme: Theme, handlers: TermHandlers): TermView {
  const term = new Terminal({
    allowTransparency: true,
    cursorBlink: true,
    cursorStyle: "block",
    fontFamily: fontFamily() || theme.terminal.fontFamily,
    fontSize: fontSize() || theme.terminal.fontSize,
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

  // Ctrl+A selects what is typed in Claude's prompt. While that selection is
  // up, Backspace/Delete clear the prompt and typing replaces it, like a
  // normal text box. Claude's input has no selection of its own, so this is
  // done by moving to the end of the text and sending one backspace per
  // character.
  let promptSelection: string | null = null;
  const promptSelected = () =>
    promptSelection !== null && term.hasSelection() && term.getSelection() === promptSelection;

  const selectPrompt = (): boolean => {
    const box = findPrompt(term);
    if (!box || box.empty) return false;
    const buf = term.buffer.active;
    const last = buf.getLine(box.end - 1)?.translateToString(true).trimEnd().length ?? 0;
    const length = (box.end - 1 - box.start) * term.cols + last - box.col;
    if (length <= 0) return false;
    term.select(box.col, box.start, length);
    promptSelection = term.getSelection();
    return true;
  };

  const clearPrompt = () => {
    const box = findPrompt(term);
    const text = promptSelection ?? "";
    term.clearSelection();
    promptSelection = null;
    if (!box || box.empty) return;
    handlers.send("\x1b[C".repeat(box.after) + "\x7f".repeat(text.length + 1));
  };

  const selectEverything = () => {
    term.selectAll();
    promptSelection = null;
  };

  const copySelection = () => {
    if (term.hasSelection()) navigator.clipboard.writeText(term.getSelection()).catch(() => {});
  };

  const paste = async () => {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (type) {
          const blob = await item.getType(type);
          handlers.image(new File([blob], `pasted.${type.split("/")[1] || "png"}`, { type }));
          return;
        }
      }
    } catch {
      /* fall back to text */
    }
    const text = await navigator.clipboard.readText().catch(() => "");
    if (text) term.paste(text);
    term.focus();
  };

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const ctrl = mod(event) && !event.altKey;

    if (ctrl && !event.shiftKey && event.code === "KeyA") {
      event.preventDefault();
      // A second Ctrl+A (or no prompt text) selects the whole terminal.
      if (promptSelected() || !selectPrompt()) selectEverything();
      return false;
    }
    if (promptSelected()) {
      if (event.key === "Backspace" || event.key === "Delete") {
        event.preventDefault();
        clearPrompt();
        return false;
      }
      if (ctrl && !event.shiftKey && event.code === "KeyX") {
        event.preventDefault();
        copySelection();
        clearPrompt();
        return false;
      }
      // Typing replaces the selected text; the key itself goes through after.
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        clearPrompt();
        return true;
      }
    }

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
                : event.code === "KeyK"
                  ? "prompts"
                  : event.code === "KeyF"
                    ? "search"
                    : event.code === "KeyT"
                      ? "chat"
                      : event.code === "KeyO"
                        ? "orb"
                        : event.code === "KeyM"
                          ? "talk"
                          : null;
      if (shortcut) {
        event.preventDefault();
        handlers.shortcut(shortcut);
        return false;
      }
    }
    // Ctrl+= / Ctrl+- / Ctrl+0: text size, in every terminal.
    if (ctrl && !event.shiftKey) {
      const zoom: Shortcut | null =
        event.code === "Equal" || event.code === "NumpadAdd"
          ? "zoom-in"
          : event.code === "Minus" || event.code === "NumpadSubtract"
            ? "zoom-out"
            : event.code === "Digit0" || event.code === "Numpad0"
              ? "zoom-reset"
              : null;
      if (zoom) {
        event.preventDefault();
        handlers.shortcut(zoom);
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
    // On a Mac, Cmd+Left/Right/Backspace edit the prompt like any Mac text field.
    if (isMac && event.metaKey && !event.shiftKey) {
      const send: Record<string, string> = { ArrowLeft: "\x01", ArrowRight: "\x05", Backspace: "\x15" };
      if (send[event.key]) {
        event.preventDefault();
        handlers.send(send[event.key]);
        return false;
      }
    }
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

  host.addEventListener(
    "contextmenu",
    (event) => {
      const selected = term.hasSelection();
      const box = findPrompt(term);
      showMenu(event, [
        { label: "Copy", hint: "Ctrl+C", disabled: !selected, action: () => (copySelection(), term.clearSelection()) },
        { label: "Paste", hint: "Ctrl+V", action: () => void paste() },
        "-",
        { label: "Select prompt", hint: "Ctrl+A", disabled: !box || box.empty, action: () => void selectPrompt() },
        { label: "Select everything", action: selectEverything },
        "-",
        { label: "Split right", hint: "Ctrl+Shift+D", action: () => handlers.shortcut("split-right") },
        { label: "Split down", hint: "Ctrl+Shift+E", action: () => handlers.shortcut("split-down") },
        { label: "Chat view", hint: "Ctrl+Shift+T", action: () => handlers.shortcut("chat") },
        { label: "Remote Control (phone)", action: () => handlers.shortcut("remote") },
        { label: "Work panel", hint: "Ctrl+Shift+J", action: () => handlers.shortcut("work") },
        { label: "Prompts and commands", hint: "Ctrl+Shift+K", action: () => handlers.shortcut("prompts") },
        "-",
        { label: "Close terminal", hint: "Ctrl+Shift+W", danger: true, action: () => handlers.shortcut("close") },
      ]);
    },
    true,
  );

  // While Claude works it shows a spinner line like "✻ Zesting… (2m 35s)".
  // A walking Claude is laid over the spinning star.
  const walker = document.createElement("div");
  walker.className = "term-walker";
  walker.hidden = true;
  walker.append(mascot());
  host.append(walker);
  const SPINNER = /^(\s*)[·✢✳✶✻✽*●](?=\s+\S+…)/;
  let walkQueued = false;
  const placeWalker = () => {
    walkQueued = false;
    const buf = term.buffer.active;
    const screen = host.querySelector(".xterm-screen") as HTMLElement | null;
    let found = -1;
    let col = 0;
    for (let row = term.rows - 1; row >= 0; row--) {
      const line = buf.getLine(buf.viewportY + row)?.translateToString(true) ?? "";
      const m = SPINNER.exec(line);
      if (m) {
        found = row;
        col = m[1].length;
        break;
      }
    }
    if (found < 0 || !screen || !term.cols) {
      walker.hidden = true;
      return;
    }
    const box = screen.getBoundingClientRect();
    const hostBox = host.getBoundingClientRect();
    const cw = box.width / term.cols;
    const ch = box.height / term.rows;
    walker.style.left = `${box.left - hostBox.left + col * cw - 1}px`;
    walker.style.top = `${box.top - hostBox.top + found * ch}px`;
    walker.style.width = `${cw * 2}px`;
    walker.style.height = `${ch}px`;
    walker.hidden = false;
  };
  term.onRender(() => {
    if (walkQueued) return;
    walkQueued = true;
    requestAnimationFrame(placeWalker);
  });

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
    screenText(lines) {
      const buf = term.buffer.active;
      const out: string[] = [];
      const end = buf.baseY + term.rows;
      for (let y = Math.max(0, end - lines); y < end; y++) out.push(buf.getLine(y)?.translateToString(true) ?? "");
      return out.join("\n");
    },
    restyle(theme) {
      term.options.theme = theme.terminal.palette;
      term.options.fontFamily = fontFamily() || theme.terminal.fontFamily;
      term.options.fontSize = fontSize() || theme.terminal.fontSize;
      term.options.lineHeight = theme.terminal.lineHeight;
      fit();
    },
    dispose() {
      observer.disconnect();
      term.dispose();
    },
  };
}
