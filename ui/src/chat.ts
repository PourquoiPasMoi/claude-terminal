import type { ChatChunk, ChatEntry, HookEvent } from "./backend";
import { mascot } from "./mascot";
import { animationsOn, PROMPT_SPEED, REPLY_SPEED, type TypeSpeed, TypeQueue, Typer, TypingFx } from "./scramble";
import type { PaneModel } from "./model";
import { diffLines } from "./work";

/**
 * The chat view of a terminal. Claude still runs in the real terminal,
 * hidden behind it; this shows the conversation as Claude Code records
 * it (your prompts, Claude's replies, every tool call with its diff or
 * output), with a prompt box that types into the hidden terminal.
 */
export interface ChatHost {
  /** Send a prompt (multi-line text is pasted, then Enter). False if no session runs. */
  send(text: string): boolean;
  /** Raw keys for the hidden terminal (Enter, Esc, arrows). */
  keys(data: string): void;
  /** Show the real terminal instead. */
  showTerminal(): void;
  openFile(path: string): void;
  relative(path: string): string;
  /** Save a pasted image and return its path. */
  pasteImage(file: File): Promise<string | null>;
  readChat(path: string, offset: number): Promise<ChatChunk>;
  /** Glyphs of the theme, for the scramble effects. */
  glyphs(): string;
  /** The toggle shortcuts (Ctrl+Shift+T etc.) pressed in the prompt box. */
  shortcut(event: KeyboardEvent): boolean;
}


/** Slash commands that open a picker or a dialog: they need the real terminal. */
const INTERACTIVE = new Set([
  "model", "config", "resume", "permissions", "mcp", "agents", "hooks", "plugin", "plugins",
  "login", "logout", "rewind", "memory", "status", "doctor", "help", "theme", "ide", "add-dir",
  "export", "usage", "context", "cost", "release-notes", "terminal-setup", "vim", "output-style",
  "remote-control", "rc",
]);

const MAX_ENTRIES = 1500;

/** Show tool details (commands, diffs, output) unfolded (Settings). */
function detailsShown(): boolean {
  try {
    return localStorage.getItem("chatDetails") === "1";
  } catch {
    return false;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

// ---- a small, safe Markdown renderer (text nodes only, no links that navigate) ----

function inline(text: string, into: HTMLElement): void {
  // `code`, **bold**, *italic*, [label](url)
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) into.append(text.slice(last, at));
    const token = m[0];
    if (m[1]) into.append(el("code", "", token.slice(1, -1)));
    else if (m[2]) into.append(el("strong", "", token.slice(2, -2)));
    else if (m[3]) into.append(el("em", "", token.slice(1, -1)));
    else {
      const label = token.slice(1, token.indexOf("]"));
      const url = token.slice(token.indexOf("(") + 1, -1);
      const span = el("span", "ch-link", label);
      span.title = url;
      into.append(span);
    }
    last = at + token.length;
  }
  if (last < text.length) into.append(text.slice(last));
}

export function markdown(source: string): HTMLElement {
  const root = el("div", "md");
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let list: HTMLElement | null = null;
  let para: string[] = [];
  const flush = () => {
    if (para.length) {
      const p = el("p");
      para.forEach((line, n) => {
        if (n) p.append(el("br"));
        inline(line, p);
      });
      root.append(p);
      para = [];
    }
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      flush();
      list = null;
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++;
      const pre = el("pre", "md-code");
      if (fence[1]) pre.dataset.lang = fence[1];
      pre.textContent = code.join("\n");
      root.append(pre);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      list = null;
      const rows: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      root.append(el("pre", "md-table", rows.join("\n")));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      list = null;
      const h = el("div", `md-h md-h${heading[1].length}`);
      inline(heading[2], h);
      root.append(h);
      i++;
      continue;
    }
    const item = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      if (!list || list.tagName !== (ordered ? "OL" : "UL")) {
        list = el(ordered ? "ol" : "ul");
        root.append(list);
      }
      const li = el("li");
      if (item[1].length >= 2) li.classList.add("nested");
      inline(item[3], li);
      list.append(li);
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      list = null;
      const q = el("blockquote");
      inline(line.replace(/^\s*>\s?/, ""), q);
      root.append(q);
      i++;
      continue;
    }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      flush();
      list = null;
      root.append(el("hr"));
      i++;
      continue;
    }
    if (!line.trim()) {
      flush();
      list = null;
      i++;
      continue;
    }
    list = null;
    para.push(line);
    i++;
  }
  flush();
  return root;
}

// ---- the view ---------------------------------------------------------------------

interface ToolCard {
  el: HTMLElement;
  name: string;
  input: Record<string, unknown>;
  state: HTMLElement;
  body: HTMLElement;
  done: boolean;
}

export class ChatView {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private input: HTMLTextAreaElement;
  private status: HTMLElement;
  private statusText: HTMLElement;
  private waitBox: HTMLElement;
  private askBox: HTMLElement;
  private followButton: HTMLButtonElement;

  private path: string | null = null;
  private offset = 0;
  private seen = new Set<string>();
  private tools = new Map<string, ToolCard>();
  private reading = false;
  private follow = true;
  private history: string[] = [];
  private historyAt = -1;
  private lastHook: HookEvent | null = null;
  private workStart = 0;
  private fx: TypingFx;
  /** Images pasted or dropped since the last prompt: sent with it, not shown as text. */
  private attached: string[] = [];
  /** Replies being typed out, one after another. */
  private typing = new TypeQueue();

  constructor(private host: ChatHost) {
    this.el = el("div", "chat");
    this.list = el("div", "ch-list");
    this.list.addEventListener("scroll", () => {
      const bottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
      this.follow = bottom;
      this.followButton.hidden = bottom;
    });
    this.followButton = el("button", "ch-follow", "↓ LATEST");
    this.followButton.type = "button";
    this.followButton.hidden = true;
    this.followButton.addEventListener("click", () => this.toBottom(true));

    this.status = el("div", "ch-status");
    this.status.hidden = true;
    this.statusText = el("span");
    const stop = el("button", "ch-stop", "ESC  STOP");
    stop.type = "button";
    stop.title = "Interrupt Claude (Esc)";
    stop.addEventListener("click", () => this.host.keys("\x1b"));
    this.status.append(mascot("ch-walker"), this.statusText, stop);

    this.waitBox = el("div", "ch-wait");
    this.waitBox.hidden = true;
    this.askBox = el("div", "ch-wait ch-ask");
    this.askBox.hidden = true;
    const askText = el("span", "ch-wait-title", "THE TERMINAL IS ASKING YOU SOMETHING");
    const askRow = el("div", "ch-wait-actions");
    const show = el("button", "primary", "SHOW TERMINAL");
    show.type = "button";
    show.addEventListener("click", () => this.host.showTerminal());
    askRow.append(show);
    this.askBox.append(askText, askRow);

    const box = el("div", "ch-input");
    const glyph = el("span", "ch-glyph", "❯");
    this.input = el("textarea");
    this.input.rows = 1;
    this.input.spellcheck = false;
    this.input.placeholder = "Talk to Claude   ·   Enter sends   ·   Shift+Enter new line   ·   Esc stops";
    this.input.addEventListener("input", () => this.grow());
    this.input.addEventListener("keydown", (event) => this.key(event));
    this.input.addEventListener("paste", (event) => void this.paste(event));
    const field = el("div", "ch-field");
    field.append(this.input);
    box.append(glyph, field);
    this.fx = new TypingFx(this.input, () => this.host.glyphs());

    this.el.append(this.list, this.followButton, this.status, this.waitBox, this.askBox, box);
    this.empty();
  }

  focus(): void {
    this.input.focus({ preventScroll: true });
  }

  /** The conversation file changed (new session, /clear, a resume). */
  setTranscript(path: string | null): void {
    if (path === this.path) return;
    this.path = path;
    this.offset = 0;
    this.typing.flush();
    this.seen.clear();
    this.tools.clear();
    this.list.replaceChildren();
    this.empty();
    void this.poll();
  }

  /** Read whatever Claude Code has written since last time. */
  async poll(): Promise<void> {
    const path = this.path;
    if (!path || this.reading) return;
    this.reading = true;
    try {
      const chunk = await this.host.readChat(path, this.offset);
      if (path !== this.path) return;
      if (chunk.skipped && this.offset === 0) this.list.append(el("div", "ch-note", "Older messages are not shown."));
      this.offset = chunk.offset;
      if (chunk.entries.length) {
        this.list.querySelector(".ch-empty")?.remove();
        // Messages written in the last half minute are typed out; older
        // ones (history, a resumed conversation) just appear.
        const fx = animationsOn() && chunk.entries.length <= 40;
        const now = Date.now();
        for (const entry of chunk.entries) {
          const at = Date.parse(entry.time);
          this.add(entry, fx && !Number.isNaN(at) && now - at < 30_000);
        }
        this.trim();
        if (this.follow) this.toBottom(false);
      }
    } catch {
      /* the file may not exist yet */
    } finally {
      this.reading = false;
    }
  }

  /** A hook event: used for the "Claude needs you" card. */
  hook(event: HookEvent): void {
    if (event.event === "PermissionRequest" || (event.event === "Notification" && /permission/i.test(event.detail ?? ""))) {
      this.lastHook = event;
    } else if (event.event !== "Notification") {
      this.lastHook = null;
    }
    void this.poll();
  }

  /** Follow the terminal's state: working line and the waiting card. */
  update(model: PaneModel): void {
    const working = model.working;
    if (working && !this.workStart) this.workStart = performance.now();
    if (!working) this.workStart = 0;
    this.status.hidden = !working;
    if (working) {
      const secs = Math.floor((performance.now() - this.workStart) / 1000);
      const what = model.detail && !/^[\s\S]{0,2}$/.test(model.detail) ? `  ${model.relative(model.detail)}` : "";
      this.statusText.textContent = `${model.status}${what}  ·  ${secs}s`;
    }
    const waiting = model.activity === "waiting" && this.lastHook !== null;
    if (waiting !== !this.waitBox.hidden) this.drawWait(waiting ? this.lastHook : null);
    this.input.disabled = model.activity === "offline";
    this.input.placeholder =
      model.activity === "offline"
        ? "No session running. Press Enter in the terminal (Ctrl+Shift+T) to start one."
        : "Talk to Claude   ·   Enter sends   ·   Shift+Enter new line   ·   Esc stops";
  }

  /** A menu or question is up in the hidden terminal (and no card covers it). */
  terminalAsks(on: boolean): void {
    this.askBox.hidden = !on || !this.waitBox.hidden;
  }

  // ---- input -------------------------------------------------------------------

  private grow(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(220, this.input.scrollHeight)}px`;
  }

  private key(event: KeyboardEvent): void {
    if (this.host.shortcut(event)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      this.submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.host.keys("\x1b");
    } else if (event.key === "ArrowUp" && !this.input.value.includes("\n") && this.input.selectionStart === 0 && this.history.length) {
      event.preventDefault();
      this.historyAt = Math.min(this.history.length - 1, this.historyAt + 1);
      this.input.value = this.history[this.history.length - 1 - this.historyAt];
      this.fx.reset();
      this.grow();
    } else if (event.key === "ArrowDown" && this.historyAt >= 0 && !this.input.value.includes("\n")) {
      event.preventDefault();
      this.historyAt--;
      this.input.value = this.historyAt >= 0 ? this.history[this.history.length - 1 - this.historyAt] : "";
      this.fx.reset();
      this.grow();
    }
  }

  /** Attach image files to the next prompt (their thumbnails show under the chat). */
  attach(paths: string[]): void {
    this.attached.push(...paths);
    this.focus();
  }

  /** Type text (file paths) into the prompt box at the cursor. */
  insertText(text: string): void {
    const at = this.input.selectionStart ?? this.input.value.length;
    this.input.value = this.input.value.slice(0, at) + text + this.input.value.slice(at);
    this.fx.reset();
    this.input.selectionStart = this.input.selectionEnd = at + text.length;
    this.grow();
    this.focus();
  }

  private submit(): void {
    const typed = this.input.value.trim();
    if (!typed && !this.attached.length) return;
    // Claude picks up images from their paths in the prompt.
    const images = this.attached.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
    const text = [typed, images].filter(Boolean).join(" ");
    if (!this.host.send(text)) return;
    this.attached = [];
    if (typed) this.history.push(typed);
    if (this.history.length > 100) this.history.shift();
    this.historyAt = -1;
    this.input.value = "";
    this.fx.reset();
    this.grow();
    this.follow = true;
    this.toBottom(true);
    // Pickers and dialogs only work in the real terminal.
    const command = /^\/([\w:-]+)\s*$/.exec(typed)?.[1];
    if (command && INTERACTIVE.has(command)) window.setTimeout(() => this.host.showTerminal(), 250);
  }

  private async paste(event: ClipboardEvent): Promise<void> {
    const image = Array.from(event.clipboardData?.files ?? []).find((f) => f.type.startsWith("image/"));
    if (!image) return;
    event.preventDefault();
    const path = await this.host.pasteImage(image);
    if (path) this.attach([path]);
  }

  // ---- the waiting card ------------------------------------------------------------

  private drawWait(event: HookEvent | null): void {
    this.waitBox.hidden = !event;
    if (!event) {
      this.waitBox.replaceChildren();
      return;
    }
    const title = el("div", "ch-wait-title", "CLAUDE NEEDS YOUR PERMISSION");
    const what = el("div", "ch-wait-what");
    what.textContent = event.tool
      ? `${event.tool}${event.detail ? `  ${this.host.relative(event.detail)}` : ""}`
      : event.detail ?? "";
    const row = el("div", "ch-wait-actions");
    const button = (label: string, title: string, keys: string[], cls = "") => {
      const b = el("button", cls, label);
      b.type = "button";
      b.title = title;
      b.addEventListener("click", () => {
        keys.forEach((k, i) => window.setTimeout(() => this.host.keys(k), i * 120));
        this.lastHook = null;
        this.drawWait(null);
        this.focus();
      });
      row.append(b);
    };
    button("YES", "Allow this once (Enter)", ["\r"], "primary");
    button("YES, DON'T ASK AGAIN", "Allow it from now on in this project", ["\x1b[B", "\r"]);
    button("NO", "Refuse, then tell Claude what to do instead (Esc)", ["\x1b"], "danger");
    const term = el("button", "", "SHOW TERMINAL");
    term.type = "button";
    term.title = "See the full question in the terminal (Ctrl+Shift+T)";
    term.addEventListener("click", () => this.host.showTerminal());
    row.append(term);
    this.waitBox.replaceChildren(title, what, row);
  }

  // ---- entries -----------------------------------------------------------------

  private empty(): void {
    if (this.list.children.length) return;
    const note = el("div", "ch-empty");
    note.append(
      el("b", "", "CHAT VIEW"),
      el(
        "p",
        "",
        "Claude runs in the terminal behind this view. Its replies, the files it changes and the commands it runs show up here as it works.",
      ),
      el("p", "", "Ctrl+Shift+T switches to the real terminal and back, for pickers like /model or anything this view can't show."),
    );
    this.list.append(note);
  }

  private trim(): void {
    while (this.list.children.length > MAX_ENTRIES) this.list.firstElementChild?.remove();
  }

  private toBottom(smooth: boolean): void {
    this.list.scrollTo({ top: this.list.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    this.followButton.hidden = true;
  }

  /** Type `node`'s text out after whatever is being typed now. */
  private reveal(node: HTMLElement, speed: TypeSpeed): void {
    this.typing.add(
      new Typer(node, speed, () => {
        if (this.follow) this.toBottom(false);
      }),
    );
  }

  private add(entry: ChatEntry, live = false): void {
    if (this.seen.has(entry.uuid)) return;
    this.seen.add(entry.uuid);
    switch (entry.kind) {
      case "user": {
        const row = el("div", "ch-user");
        const shown = entry.text
          .replace(/"?[A-Za-z]:[\\/][^"\n]*?\.(png|jpe?g|gif|webp|bmp)"?/gi, "[image]")
          .replace(/\[Image #\d+\]/g, "[image]");
        const said = el("span", "ch-user-text", shown);
        row.append(el("span", "ch-glyph", "❯"), said);
        if (entry.time) row.title = new Date(entry.time).toLocaleString();
        this.list.append(row);
        if (live) {
          // A new prompt: finish typing the previous reply first.
          this.typing.flush();
          this.reveal(said, PROMPT_SPEED);
        }
        break;
      }
      case "text": {
        const row = el("div", "ch-text");
        const body = markdown(entry.text);
        row.append(el("span", "ch-dot", "●"), body);
        this.list.append(row);
        if (live) this.reveal(body, REPLY_SPEED);
        break;
      }
      case "note":
        this.list.append(el("div", "ch-note", entry.text));
        break;
      case "tool":
        this.addTool(entry);
        break;
      case "result":
        this.addResult(entry);
        break;
    }
  }

  private target(name: string, input: Record<string, unknown>): string {
    const file = str(input.file_path) || str(input.notebook_path) || str(input.path);
    if (file) return this.host.relative(file);
    return (
      str(input.command) ||
      str(input.pattern) ||
      str(input.description) ||
      str(input.url) ||
      str(input.query) ||
      str(input.skill) ||
      (name === "TodoWrite" ? "to-do list" : "")
    )
      .split("\n")[0]
      .slice(0, 160);
  }

  /** What a tool call does, as a short sentence ("Editing pane.ts"). */
  private phrase(name: string, input: Record<string, unknown>): string {
    const file = str(input.file_path) || str(input.notebook_path);
    const base = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;
    const said = str(input.description).trim();
    const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
    const short = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    switch (name) {
      case "Read":
        return /\.(png|jpe?g|gif|webp|bmp)$/i.test(file) ? `Looking at ${base(file)}` : `Reading ${base(file)}`;
      case "Edit":
      case "MultiEdit":
        return `Editing ${base(file)}`;
      case "Write":
        return `Writing ${base(file)}`;
      case "NotebookEdit":
        return `Editing the notebook ${base(file)}`;
      case "Bash":
      case "PowerShell":
        return said ? cap(said) : "Running a command";
      case "Grep":
        return `Searching the code for "${short(str(input.pattern), 40)}"`;
      case "Glob":
        return `Looking for files matching ${short(str(input.pattern), 40)}`;
      case "WebFetch": {
        const url = str(input.url);
        try {
          return `Reading ${new URL(url).host}`;
        } catch {
          return "Reading a web page";
        }
      }
      case "WebSearch":
        return `Searching the web for "${short(str(input.query), 50)}"`;
      case "Task":
      case "Agent":
        return said ? `Sending a helper to ${said.charAt(0).toLowerCase()}${said.slice(1)}` : "Sending a helper agent";
      case "TodoWrite":
        return "Updating the plan";
      case "Skill":
        return `Using the ${str(input.skill) || "skill"} skill`;
      case "AskUserQuestion":
        return "Asking you a question";
      case "ExitPlanMode":
        return "Here is the plan";
    }
    if (said) return cap(said);
    const tool = name.startsWith("mcp__") ? name.split("__").pop() ?? name : name;
    return cap(tool.replace(/[_-]+/g, " "));
  }

  private addTool(entry: ChatEntry): void {
    const input = (entry.input ?? {}) as Record<string, unknown>;
    const card = el("div", "ch-tool");
    const head = el("div", "ch-tool-head");
    const file = str(input.file_path) || str(input.notebook_path);
    const what = el("span", "ch-target", this.phrase(entry.name, input));
    what.title = this.target(entry.name, input);
    const state = el("i", "ch-state", "…");
    const toggle = el("button", "ch-tool-dot", "▸");
    toggle.type = "button";
    toggle.title = "Show the details";
    head.append(toggle, what);
    if (file) {
      const open = el("button", "ch-open", "open");
      open.type = "button";
      open.title = `${file}\nOpen the file`;
      open.addEventListener("click", (event) => {
        event.stopPropagation();
        this.host.openFile(file);
      });
      head.append(open);
    }
    head.append(state);
    // Details (command, diff, output) stay folded unless asked for.
    const shown = detailsShown() || entry.name === "AskUserQuestion" || entry.name === "ExitPlanMode";
    if (shown) card.classList.add("open");
    head.addEventListener("click", () => {
      card.classList.toggle("open");
      toggle.textContent = card.classList.contains("open") ? "▾" : "▸";
    });
    toggle.textContent = shown ? "▾" : "▸";
    const body = el("div", "ch-tool-body");
    card.append(head, body);

    // What the call contains: a diff, the code written, the command, the plan.
    const name = entry.name;
    if (name === "Edit" || name === "MultiEdit") {
      const edits = Array.isArray(input.edits)
        ? (input.edits as Record<string, unknown>[])
        : [{ old_string: input.old_string, new_string: input.new_string }];
      let added = 0;
      let removed = 0;
      for (const edit of edits.slice(0, 20)) {
        const diff = el("div", "ch-diff");
        for (const line of diffLines(str(edit.old_string), str(edit.new_string)).slice(0, 400)) {
          if (line.sign === "+") added++;
          if (line.sign === "-") removed++;
          const row = el("div", line.sign === "+" ? "add" : line.sign === "-" ? "del" : "ctx");
          row.textContent = `${line.sign} ${line.text}`;
          diff.append(row);
        }
        body.append(diff);
      }
      head.insertBefore(el("span", "ch-counts", `+${added} -${removed}`), state);
    } else if (name === "Write" || name === "NotebookEdit") {
      const text = str(input.content) || str(input.new_source);
      const lines = text.split("\n");
      const pre = el("pre", "ch-code");
      pre.textContent = lines.slice(0, 14).join("\n");
      body.append(pre);
      head.insertBefore(el("span", "ch-counts", `${lines.length} lines`), state);
      if (lines.length > 14) {
        const more = el("button", "ch-more", `show all ${lines.length} lines`);
        more.type = "button";
        more.addEventListener("click", () => {
          pre.textContent = text;
          more.remove();
        });
        body.append(more);
      }
    } else if (name === "Bash" || name === "PowerShell") {
      body.append(el("pre", "ch-cmd", str(input.command)));
    } else if (name === "TodoWrite" && Array.isArray(input.todos)) {
      const list = el("ul", "ch-todos");
      for (const todo of input.todos as Record<string, unknown>[]) {
        const li = el("li", str(todo.status));
        li.append(el("i"), el("span", "", str(todo.content)));
        list.append(li);
      }
      body.append(list);
    } else if (name === "AskUserQuestion" && Array.isArray(input.questions)) {
      for (const q of (input.questions as Record<string, unknown>[]).slice(0, 4)) {
        const block = el("div", "ch-question");
        block.append(el("p", "", str(q.question)));
        const options = Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : [];
        const single = (input.questions as unknown[]).length === 1 && !q.multiSelect;
        options.forEach((option, index) => {
          const b = el("button", "ch-option", str(option.label));
          b.type = "button";
          b.title = str(option.description) || "Answer with this";
          b.disabled = !single;
          b.addEventListener("click", () => {
            const keys = [...Array(index).fill("\x1b[B"), "\r"];
            keys.forEach((k, i) => window.setTimeout(() => this.host.keys(k), i * 90));
            block.querySelectorAll("button").forEach((x) => ((x as HTMLButtonElement).disabled = true));
            b.classList.add("picked");
          });
          block.append(b);
        });
        if (!single) block.append(el("p", "ch-hint", "Answer in the terminal (Ctrl+Shift+T)."));
        body.append(block);
      }
    } else if (name === "ExitPlanMode" && str(input.plan)) {
      body.append(markdown(str(input.plan)));
    } else if ((name === "Task" || name === "Agent") && str(input.prompt)) {
      const p = el("div", "ch-agent", str(input.prompt).split("\n").slice(0, 3).join(" ").slice(0, 300));
      body.append(p);
    }
    if (!body.childElementCount) body.remove();
    this.tools.set(entry.toolId, { el: card, name, input, state, body, done: false });
    this.list.append(card);
  }

  private addResult(entry: ChatEntry): void {
    const card = this.tools.get(entry.toolId);
    if (!card) return;
    card.done = true;
    card.el.classList.add(entry.error ? "failed" : "done");
    card.state.textContent = entry.error ? "✗" : "✓";
    const text = entry.text.replace(/\s+$/, "");
    const shell = card.name === "Bash" || card.name === "PowerShell";
    const lines = text ? text.split("\n") : [];
    if (card.name === "Read") {
      card.state.textContent = entry.error ? "✗" : `${lines.length} lines ✓`;
    } else if (card.name === "Grep" || card.name === "Glob") {
      card.state.textContent = entry.error ? "✗" : `${lines.filter(Boolean).length} found ✓`;
    }
    // Show output for commands and failures, folded when long.
    if ((shell || entry.error) && text) {
      if (!card.body.isConnected) card.el.append(card.body);
      const pre = el("pre", `ch-out${entry.error ? " failed" : ""}`);
      const keep = 12;
      pre.textContent = lines.length > keep ? lines.slice(-keep).join("\n") : text;
      card.body.append(pre);
      if (lines.length > keep) {
        const more = el("button", "ch-more", `show all ${lines.length} lines`);
        more.type = "button";
        more.addEventListener("click", () => {
          pre.textContent = text;
          more.remove();
        });
        card.body.insertBefore(more, pre);
      }
    }
    if (card.name === "AskUserQuestion") {
      card.body.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = true));
      if (text) card.body.append(el("p", "ch-hint", text.split("\n")[0].slice(0, 200)));
    }
  }
}
