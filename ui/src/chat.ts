import { clipImage, mayHoldImage } from "./clipimage";
import { showMenu } from "./menu";
import type { AgentRun, ChatChunk, ChatEntry, HookEvent } from "./backend";
import { mascot } from "./mascot";
import { animationsOn, PROMPT_SPEED, REPLY_SPEED, type TypeSpeed, TypeQueue, Typer, TypingFx } from "./scramble";
import type { PaneModel } from "./model";
import { diffLines } from "./work";
import { chevron, glyph as appIcon } from "./icons";
import { chainIn, detailsShown, removeStep, Row, rowOf, Step, stepOf, type RowSpec } from "./chain";
import * as block from "./chainbody";
import { commandLabel, kindOf, phrase, rowSpec, summary, type Kind } from "./calls";
import type { SceneAgent } from "./particlescene";
import { AgentCards, type ChatAgents } from "./chatagents";
import { imagePaths, Shots } from "./chatimages";
import { commandOf, marks, refPath, route } from "./refs";
import { type ComposeHost, Typeahead } from "./typeahead";

/**
 * The chat view of a terminal. Claude still runs in the real terminal,
 * hidden behind it; this shows the conversation as Claude Code records
 * it (your prompts, Claude's replies, every tool call with its diff or
 * output), with a prompt box that types into the hidden terminal.
 */
export interface ChatHost {
  /** Characters of a reply as they appear on screen. */
  typed?(text: string): void;
  /** Send a prompt (multi-line text is pasted, then Enter). False if no session runs. */
  send(text: string): boolean;
  /** Raw keys for the hidden terminal (Enter, Esc, arrows). */
  keys(data: string): void;
  /** Show the real terminal instead. */
  showTerminal(): void;
  openFile(path: string): void;
  /** Open a web page in the browser. */
  openUrl?(url: string): void;
  relative(path: string): string;
  /** Save a pasted image and return its path. */
  pasteImage(file: File): Promise<string | null>;
  readChat(path: string, offset: number): Promise<ChatChunk>;
  /** About 2 MB of the conversation's lines just before byte `before`. */
  readOlder(path: string, before: number): Promise<ChatChunk>;
  /** Glyphs of the theme, for the scramble effects. */
  glyphs(): string;
  /** The toggle shortcuts (Ctrl+Shift+T etc.) pressed in the prompt box. */
  shortcut(event: KeyboardEvent): boolean;
  /** A background task ended (from a task notification in the conversation). */
  taskDone(id: string, status: string, label: string, live: boolean): void;
  /** A local image as a data: URL, for previews (null when it can't be read). */
  imageData(path: string): Promise<string | null>;
  /** Open a file or folder with its default program (an .exe runs). */
  openPath(path: string): Promise<void>;
  /** Show a file or folder selected in Explorer or Finder. */
  revealPath(path: string): Promise<void>;
  /** Agents and runs shown in the conversation; without it they are plain steps. */
  agents?: ChatAgents;
  /** What the "/" and "@" lists need; without it the box has none. */
  compose?: ComposeHost;
  /** How an attached file is written into the message. */
  reference?(path: string): string;
  /** Open what an "@" reference in a sent message points at. */
  openRef?(path: string): void;
}

/** An absolute path on Windows (C:\...) or macOS/Linux (/Users/...), alone in a code span. */
const PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\|~\/|\/(?:Users|home|Volumes|Applications|tmp|var|opt|private)\/)[^\n<>"|?*]*$/;

function pathCode(text: string): HTMLElement {
  const code = el("code", "", text);
  if (PATH_RE.test(text.trim())) {
    code.classList.add("ch-path");
    code.dataset.path = text.trim();
    code.title = "Click to open · right-click for more";
  }
  return code;
}


/** Most rows (prompts, replies, tool calls) kept on screen; older ones are dropped with what they hold. */
const MAX_ENTRIES = 1500;
/** A long history is drawn in slices of this many entries, a frame apart, so typing stays smooth. */
const SLICE = 80;
/** Rows one "load older messages" step adds. */
const OLDER_ROWS = 150;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The answer mark of a question or plan card. */
function setState(state: HTMLElement, failed: unknown): void {
  state.replaceChildren(appIcon(failed ? "close" : "check", 12));
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

const base = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;

/** The value of `<tag>…</tag>` in a task notification. */
function tag(text: string, name: string): string {
  return text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? "";
}

/** Local image paths in a prompt (quoted or not, Windows or Mac). */
const IMAGE_PATH = /(?<!@)"((?:[A-Za-z]:[\\/]|\/)[^"\n]+?\.(?:png|jpe?g|gif|webp|bmp))"|(?<![\w/:.@])((?:[A-Za-z]:[\\/]|\/)[^\s"<>]+?\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s"<>])/gi;

/** Tools whose output lists or reads files: their image paths are not pictures to show. */
const NO_PICTURES = new Set(["Read", "Glob", "Grep", "LS", "Edit", "MultiEdit", "Write", "TodoWrite", "ToolSearch"]);
/** Most pictures shown under one reply; a longer list of files is a listing, not a gallery. */
const MAX_SHOTS = 6;
/** A pane shorter than this gets a tighter composer and tray. */
const TIGHT_PANE = 340;

/** Calls that ask something of you: on their own, never folded into a step. */
const SOLO = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** What a step is called when its calls give nothing to count. */
const STEP_WORDS: Partial<Record<Kind, [string, string]>> = { think: ["Thinking…", "Thought process"] };

/** "420ms", "3.2s", "1m 05s". */
function took(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${String(Math.floor((ms / 1000) % 60)).padStart(2, "0")}s`;
}

/** The hunks Claude Code recorded for an edit, with their line numbers. */
function patchRows(detail: unknown): block.DiffRow[] {
  if (!Array.isArray(detail)) return [];
  const out: block.DiffRow[] = [];
  for (const hunk of detail as { old?: number; new?: number; lines?: string[] }[]) {
    let before = hunk.old ?? 1;
    let after = hunk.new ?? 1;
    if (out.length) out.push({ sign: "@", text: `Line ${after}` });
    for (const line of hunk.lines ?? []) {
      const sign = line[0] === "+" ? "+" : line[0] === "-" ? "-" : " ";
      if (line.startsWith("\\")) continue;
      out.push({ sign, text: line.slice(1), old: sign === "+" ? undefined : before++, now: sign === "-" ? undefined : after++ });
    }
  }
  return out;
}

/** The change as the call describes it, before the record says where it landed. */
function inputRows(input: Record<string, unknown>): block.DiffRow[] {
  const written = str(input.content) || str(input.new_source);
  if (written) return written.replace(/\n$/, "").split("\n").map((text, i) => ({ sign: "+" as const, text, now: i + 1 }));
  const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : "old_string" in input ? [input] : [];
  const out: block.DiffRow[] = [];
  for (const edit of edits.slice(0, 20)) {
    if (out.length) out.push({ sign: "@", text: "…" });
    out.push(...diffLines(str(edit.old_string), str(edit.new_string)));
  }
  return out;
}

/** The pages a web search listed. */
function links(text: string): { title: string; url: string }[] {
  const found = /Links: (\[[\s\S]*?\}\])/.exec(text)?.[1];
  try {
    return (JSON.parse(found ?? "[]") as { title?: string; url?: string }[])
      .filter((link) => /^https?:/.test(link.url ?? ""))
      .map((link) => ({ title: link.title ?? "", url: link.url! }));
  } catch {
    return [];
  }
}

// ---- a small, safe Markdown renderer (text nodes only, no links that navigate) ----

function inline(text: string, into: HTMLElement): void {
  // `code`, **bold**, *italic*, [label](url)
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) into.append(text.slice(last, at));
    const token = m[0];
    if (m[1]) into.append(pathCode(token.slice(1, -1)));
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

/**
 * Where to start drawing a long history: the oldest entry whose row can
 * still fit once MAX_ENTRIES rows are counted from the end (results add no row).
 */
function firstWorthShowing(entries: ChatEntry[], most = MAX_ENTRIES): number {
  let rows = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind !== "result" && ++rows > most) return i + 1;
  }
  return 0;
}

// ---- the view ---------------------------------------------------------------------

interface ToolCard {
  el: HTMLElement;
  name: string;
  input: Record<string, unknown>;
  /** A row of a step; a question or plan card has none. */
  row: Row | null;
  /** When the call was made. */
  at: number;
}

export class ChatView {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private input: HTMLTextAreaElement;
  private box: HTMLElement;
  private shots: Shots;
  private cards: AgentCards | null = null;
  /** Older rows are being drawn above the ones on screen. */
  private olderBuild = false;
  /** Tallest the prompt box's text may be in this pane. */
  private cap = 220;
  private status: HTMLElement;
  private statusText: HTMLElement;
  private waitBox: HTMLElement;
  private askBox: HTMLElement;
  private followButton: HTMLButtonElement;

  private path: string | null = null;
  private offset = 0;
  /** Not reading: the conversation's file is being moved. */
  private held = false;
  private seen = new Set<string>();
  private tools = new Map<string, ToolCard>();
  /** What is on screen, oldest first, so old rows can be dropped together with their bookkeeping. */
  private rows: { el: HTMLElement; toolId?: string }[] = [];
  /** Steps whose title and state need drawing again (done once per batch, not per call). */
  private dirtySteps = new Set<HTMLElement>();
  /** Steps with a call that has no answer yet. */
  private unsettled = new Set<HTMLElement>();
  /** Claude (or the agent shown) is at work, so an unanswered call is running. */
  private working = false;
  /** The step the latest call went to: it stays open while Claude is on it. */
  private current: HTMLElement | null = null;
  /** The thought going on now. */
  private thought: { row: Row; since: number } | null = null;
  private thoughtSince = 0;
  /** When the last thing recorded happened: a thought is timed from it. */
  private lastAt = 0;
  /** Rows added by this read, for their stagger. */
  private arrived = 0;
  /** Older entries read but not drawn yet, oldest first. */
  private older: ChatEntry[] = [];
  /** Byte where the oldest line read starts: 0 once the start is reached. */
  private olderStart = 0;
  /** Rows loaded on purpose, kept on top of MAX_ENTRIES. */
  private olderRows = 0;
  private olderBar: HTMLButtonElement | null = null;
  private loadingOlder = false;
  private reading = false;
  private follow = true;
  private history: string[] = [];
  private historyAt = -1;
  private lastHook: HookEvent | null = null;
  private workStart = 0;
  private fx: TypingFx;
  private ahead: Typeahead | null = null;
  /** Images and files pasted or dropped since the last prompt: sent with it, not shown as text. */
  private attached: string[] = [];
  /** Replies being typed out, one after another. */
  private typing = new TypeQueue();

  constructor(private host: ChatHost) {
    this.el = el("div", "chat");
    this.list = el("div", "ch-list");
    this.list.addEventListener("click", (event) => {
      const code = (event.target as HTMLElement).closest<HTMLElement>(".ch-path");
      if (!code?.dataset.path || window.getSelection()?.toString()) return;
      event.preventDefault();
      this.openPathFrom(code);
    });
    this.list.addEventListener("contextmenu", (event) => {
      const code = (event.target as HTMLElement).closest<HTMLElement>(".ch-path");
      const path = code?.dataset.path;
      if (!code || !path) return;
      event.preventDefault();
      event.stopPropagation();
      const folder = path.replace(/[\\/][^\\/]*$/, "") || path;
      showMenu(event, [
        { label: "Open", action: () => this.openPathFrom(code) },
        { label: "Open with default program", action: () => this.tryPath(code, this.host.openPath(path)) },
        { label: /^[A-Za-z]:/.test(path) ? "Show in Explorer" : "Show in Finder", action: () => this.tryPath(code, this.host.revealPath(path)) },
        { label: "Open folder", action: () => this.tryPath(code, this.host.openPath(folder)) },
        "-",
        { label: "Copy path", action: () => void navigator.clipboard.writeText(path) },
      ]);
    });
    this.list.addEventListener("scroll", () => {
      const bottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 40;
      this.follow = bottom;
      this.followButton.hidden = bottom;
      if (this.list.scrollTop < 150 && this.olderBar) void this.loadOlder();
    });
    this.followButton = el("button", "ch-follow");
    this.followButton.append(appIcon("down", 12), "LATEST");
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
    this.fx = new TypingFx(
      this.input,
      () => this.host.glyphs(),
      (text) => this.ahead?.decor(text) ?? { marks: marks(text), ghost: "" },
    );
    if (host.compose) this.ahead = new Typeahead(this.input, box, host.compose, () => this.fx.refresh());

    this.box = box;
    this.shots = new Shots(host, this.list, () => this.stayDown());
    if (host.agents) this.cards = new AgentCards(host.agents, this.shots, () => this.stayDown(), (file) => host.openFile(file));

    this.el.append(this.list, this.followButton, ...(this.cards ? [this.cards.strip] : []), this.status, this.waitBox, this.askBox, box);
    this.empty();

    // The prompt box is sized to its pane, and the last message stays in view.
    const sizes = new ResizeObserver(() => this.fitComposer());
    for (const part of [this.el, this.status, this.waitBox, this.askBox, this.cards?.strip]) if (part) sizes.observe(part);
    new ResizeObserver(() => {
      this.stayDown();
      // "Latest" floats just above whatever stands under the conversation.
      const under = this.el.clientHeight - this.list.offsetTop - this.list.offsetHeight;
      this.followButton.style.bottom = `${Math.max(0, under) + 8}px`;
    }).observe(this.list);
  }

  /** A connected agent's run started, moved on or ended. */
  runChanged(run: AgentRun): void {
    this.cards?.runChanged(run);
  }

  private stayDown(): void {
    if (this.follow) this.toBottom(false);
  }

  /** Whether the work shown is going on now. */
  setLive(working: boolean): void {
    if (working === this.working) return;
    this.working = working;
    for (const step of this.unsettled) this.dirtySteps.add(step);
    if (this.current) this.dirtySteps.add(this.current);
    this.flushSteps();
  }

  /** The thought process row at the end of the chain, while nothing else runs. */
  private think(on: boolean): void {
    if (!on) {
      this.dropThought();
      this.thoughtSince = 0;
      return;
    }
    const now = performance.now();
    this.thoughtSince ||= now;
    // A short pause between calls is not worth a row.
    if (now - this.thoughtSince < 1200) return;
    if (!this.thought) {
      const row = new Row({ tool: "thought", label: "Thought process", icon: "brain" });
      row.el.classList.add("tc-thought");
      row.enter(0);
      row.setRunning(true);
      this.thought = { row, since: this.thoughtSince };
      const step = this.stepFor("think", true);
      stepOf(step)!.body.append(row.el);
      this.drawSteps(step);
      this.stayDown();
    }
    this.thought.row.setNote(`${Math.floor((now - this.thought.since) / 1000)}s`);
  }

  private dropThought(): void {
    const row = this.thought?.row.el;
    if (!row) return;
    this.thought = null;
    const step = row.closest<HTMLElement>(".tc-step");
    row.remove();
    if (!step) return;
    if (step.querySelector(".tc-row")) this.drawSteps(step);
    else {
      removeStep(step);
      if (this.current === step) this.current = null;
    }
  }

  /** The record of a thought: it takes the place of the live row, with its text. */
  private addThought(entry: ChatEntry, live: boolean): void {
    const seconds = (Date.parse(entry.time) - this.lastAt) / 1000;
    const text = entry.text.trim();
    let row = this.olderBuild ? undefined : this.thought?.row;
    // Claude Code often keeps no words for a thought: a quick one of those says nothing.
    if (!row && !text && !(this.lastAt && seconds >= 3)) return;
    if (row) this.thought = null;
    else {
      row = new Row({ tool: "thought", label: "Thought process", icon: "brain" });
      row.el.classList.add("tc-thought");
      const step = this.stepFor("think", live);
      stepOf(step)!.body.append(row.el);
    }
    row.setRunning(false);
    row.el.classList.add("done");
    if (this.lastAt && seconds > 0 && seconds < 3600) row.setNote(`${seconds.toFixed(1)}s`);
    if (text) {
      row.content(() => [block.thought(text)]);
      if (detailsShown()) row.setOpen(true);
    }
    const step = row.el.closest<HTMLElement>(".tc-step");
    if (step) this.dirtySteps.add(step);
    this.rows.push({ el: row.el });
  }

  /** The step a row of this kind goes to: the last one if it matches, else a new one. */
  private stepFor(kind: Kind, live: boolean): HTMLElement {
    const chain = chainIn(this.list);
    const last = chain.lastElementChild as HTMLElement | null;
    // A thought joins whatever step is last; so does a call of the same kind.
    if (last?.dataset.kind && (kind === "think" || last.dataset.kind === kind)) return this.stepTaken(last, live);
    // A step that only held thoughts becomes the step they led to.
    let step = last?.dataset.kind === "think" ? last : null;
    if (!step) {
      step = new Step().el;
      // The thought that led to this call moves along with it.
      const led = last ? [...last.querySelectorAll<HTMLElement>(".tc-tree > .tc-row")].reverse() : [];
      const trailing: HTMLElement[] = [];
      for (const row of led) {
        if (!row.classList.contains("tc-thought")) break;
        trailing.unshift(row);
      }
      if (trailing.length && trailing.length < led.length) {
        stepOf(step)!.body.append(...trailing);
        this.dirtySteps.add(last!);
      }
      chain.append(step);
    }
    step.dataset.kind = kind;
    return this.stepTaken(step, live);
  }

  private stepTaken(step: HTMLElement, live: boolean): HTMLElement {
    if (this.current && this.current !== step) this.dirtySteps.add(this.current);
    this.current = step;
    if (live) step.dataset.live = "1";
    return step;
  }

  /** Claude said something: it has moved on from the step it was on. */
  private movedOn(): void {
    if (this.current) this.dirtySteps.add(this.current);
    this.current = null;
  }

  /** Keep the composer inside its pane: its text scrolls once the room runs out. */
  private fitComposer(): void {
    const height = this.el.clientHeight;
    if (!height) return;
    const pane = this.el.closest<HTMLElement>(".pane");
    pane?.classList.toggle("tight", pane.clientHeight < TIGHT_PANE);
    const style = getComputedStyle(this.box);
    // What the composer takes besides the text, and what stands above it.
    const chrome = this.box.offsetHeight - this.input.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
    const above = [this.status, this.waitBox, this.askBox, this.cards?.strip].reduce((sum, part) => sum + (part?.offsetHeight ?? 0), 0);
    this.cap = Math.round(Math.max(22, Math.min(220, height * 0.45, height - chrome - above - 48)));
    this.input.style.maxHeight = `${this.cap}px`;
    this.input.style.minHeight = this.cap < 48 ? `${this.cap}px` : "";
    this.grow();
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
    this.rows = [];
    this.dirtySteps.clear();
    this.unsettled.clear();
    this.current = null;
    this.thought = null;
    this.thoughtSince = 0;
    this.lastAt = 0;
    this.older = [];
    this.olderStart = 0;
    this.olderRows = 0;
    this.olderBar = null;
    this.list.replaceChildren();
    this.shots.reset();
    this.cards?.reset(path);
    this.empty();
    void this.poll();
  }

  /**
   * Stop reading while the conversation's file is moved. Returns how far into
   * it this view has read, both ways.
   */
  async hold(): Promise<number[]> {
    await this.poll();
    this.held = true;
    while (this.reading) await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
    return [this.offset, this.olderStart];
  }

  /**
   * Read on. With `moved`, from the same conversation in another file (its
   * chat became a project): what is on screen stays, and `positions` say
   * where `hold`'s are in that file.
   */
  release(moved?: { path: string; positions: number[] }): void {
    if (moved && this.path) {
      this.path = moved.path;
      [this.offset = 0, this.olderStart = 0] = moved.positions;
      this.cards?.move(moved.path);
    }
    this.held = false;
    void this.poll();
  }

  /** Read whatever Claude Code has written since last time. */
  async poll(): Promise<void> {
    const path = this.path;
    if (this.held) return;
    this.cards?.refresh();
    if (!path || this.reading) return;
    this.reading = true;
    try {
      const first = this.offset === 0;
      const chunk = await this.host.readChat(path, this.offset);
      if (path !== this.path) return;
      let entries = chunk.entries;
      // Only the newest MAX_ENTRIES rows could stay on screen anyway: do not build the rest.
      if (first) {
        const from = firstWorthShowing(entries);
        if (from > 0) {
          this.older = entries.slice(0, from);
          entries = entries.slice(from);
        }
        this.olderStart = chunk.skipped ? chunk.start : 0;
        this.drawOlderBar();
      }
      this.offset = chunk.offset;
      if (entries.length) {
        this.arrived = 0;
        this.list.querySelector(".ch-empty")?.remove();
        // Messages written in the last half minute are typed out; older
        // ones (history, a resumed conversation) just appear.
        const fx = animationsOn() && entries.length <= 40;
        const now = Date.now();
        for (let i = 0; i < entries.length; i += SLICE) {
          for (const entry of entries.slice(i, i + SLICE)) {
            const at = Date.parse(entry.time);
            this.add(entry, fx && !Number.isNaN(at) && now - at < 30_000);
          }
          this.flushSteps();
          if (this.follow) this.toBottom(false);
          // A long history is built a slice per frame; the window stays usable meanwhile.
          if (i + SLICE < entries.length) {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            if (path !== this.path) return;
          }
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

  /** The button at the top that brings back older messages, or none at the start. */
  private drawOlderBar(): void {
    const more = this.older.length > 0 || this.olderStart > 0;
    if (!more) {
      this.olderBar?.remove();
      this.olderBar = null;
      return;
    }
    if (!this.olderBar) {
      const bar = el("button", "ch-older", "");
      bar.type = "button";
      bar.title = "Show the messages before these (also loads when you scroll to the top)";
      bar.addEventListener("click", () => void this.loadOlder());
      this.olderBar = bar;
    }
    if (this.loadingOlder) this.olderBar.textContent = "Loading older messages…";
    else this.olderBar.replaceChildren(appIcon("up", 12), "Load older messages");
    this.olderBar.disabled = this.loadingOlder;
    if (this.list.firstChild !== this.olderBar) this.list.prepend(this.olderBar);
  }

  /** Draw the next OLDER_ROWS older rows above the oldest one shown. */
  private async loadOlder(): Promise<void> {
    const path = this.path;
    if (!path || this.loadingOlder || !this.olderBar) return;
    this.loadingOlder = true;
    this.drawOlderBar();
    try {
      // Read more of the file until there is a full step to draw.
      while (this.olderStart > 0 && this.older.filter((e) => e.kind !== "result").length < OLDER_ROWS) {
        const chunk = await this.host.readOlder(path, this.olderStart);
        if (path !== this.path) return;
        if (chunk.start >= this.olderStart) break;
        this.older = chunk.entries.concat(this.older);
        this.olderStart = chunk.start;
      }
      const from = firstWorthShowing(this.older, OLDER_ROWS);
      const batch = this.older.slice(from);
      this.older = this.older.slice(0, from);
      if (batch.length) {
        // Build the rows off screen with their own bookkeeping, then put them on top.
        const shown = this.list;
        const rows = this.rows;
        const box = el("div", "");
        this.list = box;
        this.rows = [];
        this.olderBuild = true;
        // The older rows keep their own place in time and in the chain.
        const { current, lastAt } = this;
        this.current = null;
        this.lastAt = 0;
        try {
          for (const entry of batch) this.add(entry, false);
          box.querySelectorAll(".tc-row:not(.done):not(.failed)").forEach((row) => row.classList.add("cut"));
          this.flushSteps();
        } finally {
          this.list = shown;
          this.olderBuild = false;
          this.current = current;
          this.lastAt = lastAt;
        }
        const added = this.rows;
        this.rows = added.concat(rows);
        this.olderRows += added.length;
        const height = shown.scrollHeight;
        const top = shown.scrollTop;
        const after = this.olderBar?.nextSibling ?? shown.firstChild;
        const pieces = document.createDocumentFragment();
        pieces.append(...Array.from(box.childNodes));
        shown.insertBefore(pieces, after);
        // Stay on the message that was being read.
        shown.scrollTop = top + (shown.scrollHeight - height);
      }
    } catch {
      /* leave the button to try again */
    } finally {
      this.loadingOlder = false;
      if (path === this.path) this.drawOlderBar();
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
  /** A path in a reply opens in the app's viewer (a folder, in Explorer). */
  private openPathFrom(code: HTMLElement): void {
    this.host.openFile(code.dataset.path ?? "");
  }

  /** Run a path action; a path that is gone flashes and says so. */
  private tryPath(code: HTMLElement, job: Promise<void>): void {
    job.catch((err) => {
      code.classList.add("ch-path-gone");
      code.title = String(err);
      window.setTimeout(() => code.classList.remove("ch-path-gone"), 1600);
    });
  }

  update(model: PaneModel): void {
    const working = model.working;
    if (working && !this.workStart) this.workStart = performance.now();
    if (!working) this.workStart = 0;
    this.status.hidden = !working;
    if (working) {
      const secs = Math.floor((performance.now() - this.workStart) / 1000);
      const what = model.detail && !/^[\s\S]{0,2}$/.test(model.detail) ? `  ${model.relative(model.detail)}` : "";
      if (document.body.classList.contains("skin-studio")) {
        const word = model.status.charAt(0).toUpperCase() + model.status.slice(1).toLowerCase();
        const on = what ? ` · ${what.trim()}` : "";
        this.statusText.textContent = `${word}${on} · ${secs}s`;
      } else this.statusText.textContent = `${model.status}${what}  ·  ${secs}s`;
    }
    this.setLive(working);
    const running = [...this.unsettled].some((step) => step.querySelector(".tc-row.running:not(.tc-thought)"));
    this.think(working && model.activity === "thinking" && !running);
    const waiting = model.activity === "waiting" && this.lastHook !== null;
    if (waiting !== !this.waitBox.hidden) this.drawWait(waiting ? this.lastHook : null);
    this.input.disabled = model.activity === "offline";
    this.input.placeholder =
      model.activity === "offline"
        ? "No session running. Press Enter in the terminal (Ctrl+Shift+T) to start one."
        : document.body.classList.contains("skin-studio")
          ? "Message Claude"
          : "Talk to Claude   ·   Enter sends   ·   Shift+Enter new line   ·   Esc stops";
  }

  /** A menu or question is up in the hidden terminal (and no card covers it). */
  terminalAsks(on: boolean): void {
    this.askBox.hidden = !on || !this.waitBox.hidden;
  }

  // ---- input -------------------------------------------------------------------

  private grow(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.cap, this.input.scrollHeight)}px`;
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

  /** Show the newest message (after being out of sight, where scrolling is lost). */
  bottom(): void {
    this.toBottom(false);
  }

  /** Something written or attached that has not been sent. */
  get draft(): boolean {
    return this.input.value.trim() !== "" || this.attached.length > 0;
  }

  /** Attach images or files to the next prompt (they show under the chat, each with a remove button). */
  attach(paths: string[]): void {
    this.attached = [...this.attached, ...paths.filter((p) => !this.attached.includes(p))];
    this.focus();
  }

  /** Take an attachment back off the next prompt. */
  detach(path: string): void {
    this.attached = this.attached.filter((p) => p !== path);
  }

  /** Whether this path is already attached to the next prompt. */
  isAttached(path: string): boolean {
    return this.attached.includes(path);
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
    // A command that opens a control of the app goes alone; attachments wait.
    const command = commandOf(typed);
    const alone = !!command && ["model", "effort"].includes(route(command));
    // Claude picks up images from their paths in the prompt, other files as "@" references.
    const refs = alone ? [] : this.attached.map((p) => this.host.reference?.(p) ?? (/\s/.test(p) ? `"${p}"` : p));
    const text = [typed, ...refs].filter(Boolean).join(" ");
    if (!this.host.send(text)) return;
    if (!alone) this.attached = [];
    if (typed) this.history.push(typed);
    if (this.history.length > 100) this.history.shift();
    this.historyAt = -1;
    this.input.value = "";
    this.ahead?.close();
    this.fx.reset();
    this.grow();
    this.follow = true;
    this.toBottom(true);
  }

  async paste(event: ClipboardEvent): Promise<void> {
    if (!mayHoldImage(event)) return;
    event.preventDefault();
    const image = await clipImage(event);
    if (!image) return;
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

  /** Drop the oldest rows beyond MAX_ENTRIES, and what the view remembers about them. */
  private trim(): void {
    const extra = this.rows.length - MAX_ENTRIES - this.olderRows;
    if (extra > 0) {
      const groups = new Set<HTMLElement>();
      for (const row of this.rows.splice(0, extra)) {
        const group = row.el.parentElement?.closest<HTMLElement>(".tc-step");
        if (group) groups.add(group);
        if (row.el.classList.contains("tc-step")) removeStep(row.el);
        else row.el.remove();
        if (row.toolId) this.tools.delete(row.toolId);
      }
      for (const group of groups) {
        if (group.querySelector(".tc-row")) this.dirtySteps.add(group);
        else {
          removeStep(group);
          this.unsettled.delete(group);
        }
      }
      this.flushSteps();
      this.cards?.prune();
      // What lay above the dropped rows can no longer join up with what is shown.
      this.older = [];
      this.olderStart = 0;
      this.drawOlderBar();
    }
    // Ids only guard against showing an entry twice; the newest are enough.
    if (this.seen.size > MAX_ENTRIES * 8) {
      let drop = this.seen.size - MAX_ENTRIES * 4;
      for (const id of this.seen) {
        if (drop-- <= 0) break;
        this.seen.delete(id);
      }
    }
  }

  private flushSteps(): void {
    for (const group of this.dirtySteps) if (group.isConnected) this.drawSteps(group);
    this.dirtySteps.clear();
  }

  private toBottom(smooth: boolean): void {
    this.list.scrollTo({ top: this.list.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    this.followButton.hidden = true;
  }

  /** Type `node`'s text out after whatever is being typed now. */
  private reveal(node: HTMLElement, speed: TypeSpeed, typed?: (text: string) => void): void {
    this.typing.add(
      new Typer(
        node,
        speed,
        () => {
          if (this.follow) this.toBottom(false);
        },
        typed,
      ),
    );
  }

  /** The conversation's agents, as the Operator's puppets want them. */
  stagedAgents(): SceneAgent[] {
    return this.cards?.staged() ?? [];
  }

  private add(entry: ChatEntry, live = false): void {
    if (this.seen.has(entry.uuid)) return;
    this.seen.add(entry.uuid);
    if (!this.olderBuild && entry.kind !== "thought") {
      this.dropThought();
      this.thoughtSince = 0;
    }
    if (entry.kind === "user" || entry.kind === "text" || entry.kind === "note") this.movedOn();
    this.addEntry(entry, live);
    const at = Date.parse(entry.time);
    if (at) this.lastAt = at;
  }

  private addEntry(entry: ChatEntry, live: boolean): void {
    switch (entry.kind) {
      case "user": {
        if (entry.text.includes("<task-notification>")) {
          this.addTaskNote(entry, live);
          break;
        }
        this.cards?.spoke();
        if (!this.olderBuild) this.cutShort();
        const row = el("div", "ch-user");
        const said = this.userText(entry.text);
        row.append(el("span", "ch-glyph", "❯"), said);
        if (entry.time) row.title = new Date(entry.time).toLocaleString();
        this.list.append(row);
        this.rows.push({ el: row });
        if (live) {
          // A new prompt: finish typing the previous reply first.
          this.typing.flush();
          const first = said.querySelector<HTMLElement>(".ch-said");
          if (first) this.reveal(first, PROMPT_SPEED);
        }
        break;
      }
      case "text": {
        const row = el("div", "ch-text");
        const body = markdown(entry.text);
        row.append(el("span", "ch-dot", "●"), body);
        this.list.append(row);
        this.rows.push({ el: row });
        if (live) this.reveal(body, REPLY_SPEED, (text) => this.host.typed?.(text));
        // With the typing effect off the reply appears at once: the keys still say it.
        else if (!animationsOn() && !this.olderBuild && Date.now() - Date.parse(entry.time) < 30_000) this.host.typed?.(entry.text);
        // Code blocks are commands and listings, not pictures to show.
        this.showPictures(body, imagePaths(entry.text.replace(/```[\s\S]*?```/g, "")).slice(0, MAX_SHOTS));
        break;
      }
      case "note": {
        const note = el("div", "ch-note", entry.text);
        this.list.append(note);
        this.rows.push({ el: note });
        break;
      }
      case "thought":
        this.addThought(entry, live);
        break;
      case "tool":
        this.cards?.watch(entry);
        if (this.cards?.starts(entry.name)) {
          // An agent is a step of its own in the chain.
          const step = this.cards.add(entry, chainIn(this.list));
          this.movedOn();
          this.rows.push({ el: step });
        } else if (!this.cards?.covers(entry)) {
          if (SOLO.has(entry.name)) this.addAsked(entry);
          else this.addCall(entry, live);
        }
        break;
      case "result":
        this.cards?.watch(entry);
        if (this.cards?.has(entry.toolId)) this.cards.result(entry);
        else this.addResult(entry);
        break;
    }
  }

  /** Frames under `into` for the image files named there. */
  private showPictures(into: HTMLElement, paths: string[]): void {
    let row = into.querySelector<HTMLElement>(":scope > .ch-shots");
    for (const path of paths) {
      const frame = this.shots.frame(path, this.olderBuild ? "older" : "text");
      if (!frame) continue;
      if (!row) into.append((row = el("div", "ch-shots")));
      row.append(frame);
    }
  }

  /**
   * What you sent: your words, pasted text in its own folded block, and
   * the images you attached shown as small previews.
   */
  private userText(text: string): HTMLElement {
    const box = el("div", "ch-user-text");
    const images: string[] = [];
    // Pasted blocks: the app wraps them in <pasted_content id="..."> tags.
    const pieces = text.split(/<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/);
    pieces.forEach((piece, i) => {
      const clean = piece
        .replace(IMAGE_PATH, (_m, quoted: string, bare: string) => {
          images.push(quoted || bare);
          return "";
        })
        .replace(/\[Image #\d+\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (!clean) return;
      if (i % 2 === 0) {
        const said = el("span", "ch-said");
        said.append(...this.marked(clean, i === 0));
        box.append(said);
      } else {
        const paste = el("details", "ch-paste");
        const lines = clean.split("\n").length;
        paste.append(el("summary", "", `PASTED · ${lines} line${lines === 1 ? "" : "s"}`), el("div", "ch-paste-body", clean));
        paste.open = lines <= 6;
        box.append(paste);
      }
    });
    if (images.length) {
      const strip = el("div", "ch-thumbs");
      for (const path of [...new Set(images)]) {
        const thumb = el("button", "ch-thumb");
        thumb.type = "button";
        thumb.title = `${path}\nOpen the image`;
        thumb.append(el("span", "", base(path)));
        thumb.addEventListener("click", () => this.host.openFile(path));
        void this.host.imageData(path).then((src) => {
          if (!src) return thumb.classList.add("missing");
          const img = el("img");
          img.src = src;
          img.alt = base(path);
          img.decoding = "async";
          thumb.prepend(img);
        });
        strip.append(thumb);
      }
      box.append(strip);
    }
    if (!box.childElementCount) box.append(el("span", "ch-said", text.trim()));
    return box;
  }

  /** A sent message with its command and "@" references marked, the files among them clickable. */
  private marked(text: string, first: boolean): (Node | string)[] {
    const found = marks(text).filter((m) => m.kind === "ref");
    // What was sent as a command stands marked, whether or not its list is read.
    const command = first && /^\/[\w-]+(?::[\w.-]+)*(?=\s|$)/.exec(text);
    if (command) found.unshift({ from: 0, to: command[0].length, kind: "command" });
    const out: (Node | string)[] = [];
    let from = 0;
    for (const mark of found) {
      if (mark.from < from) continue;
      const token = text.slice(mark.from, mark.to);
      const span = el("span", `mk-${mark.kind}`, token);
      const path = refPath(token);
      if (mark.kind === "ref" && !path.startsWith("agent-") && this.host.openRef) {
        span.dataset.open = "";
        span.tabIndex = 0;
        span.setAttribute("role", "link");
        span.title = `Open ${path}`;
        const open = () => this.host.openRef?.(path);
        span.addEventListener("click", () => !window.getSelection()?.toString() && open());
        span.addEventListener("keydown", (event) => event.key === "Enter" && open());
      }
      out.push(text.slice(from, mark.from), span);
      from = mark.to;
    }
    out.push(text.slice(from));
    return out.filter((part) => part !== "");
  }

  /** A background command or helper ended: a small card instead of the raw notification. */
  private addTaskNote(entry: ChatEntry, live: boolean): void {
    const text = entry.text;
    const status = tag(text, "status") || "completed";
    const id = tag(text, "tool-use-id") || tag(text, "task-id");
    let summary = tag(text, "summary");
    // 'Background command "cd …; node release.mjs …" completed (exit code 0)'
    const quoted = summary.match(/"([\s\S]*)"/);
    if (quoted && quoted[1].length > 60) summary = summary.replace(quoted[0], `"${commandLabel(quoted[1]).replace(/^Running /, "")}"`);
    this.cards?.ended(tag(text, "tool-use-id"), tag(text, "task-id"), status, tag(text, "result"));
    const ok = status === "completed";
    const card = el("div", `ch-task ${ok ? "ok" : "bad"}${live ? " live" : ""}`);
    const title = ok ? "BACKGROUND TASK DONE" : status === "killed" || status === "stopped" ? "BACKGROUND TASK STOPPED" : "BACKGROUND TASK FAILED";
    const mark = el("span", "ch-task-mark");
    mark.append(appIcon(ok ? "check" : "close", 13));
    card.append(mark, el("b", "", title), el("span", "ch-task-what", summary.replace(/\s*\(exit code 0\)$/, "")));
    if (entry.time) card.title = new Date(entry.time).toLocaleString();
    this.list.append(card);
    this.rows.push({ el: card });
    const at = Date.parse(entry.time);
    const recent = live || (!Number.isNaN(at) && Date.now() - at < 60_000);
    if (id) this.host.taskDone(id, status, summary.slice(0, 80), recent);
  }

  /** You spoke: calls still unanswered were interrupted. */
  private cutShort(): void {
    for (const step of this.unsettled) {
      step.querySelectorAll(".tc-row:not(.done):not(.failed)").forEach((row) => row.classList.add("cut"));
      this.dirtySteps.add(step);
    }
  }

  /** A step's title and state, from the rows under it. */
  private drawSteps(node: HTMLElement): void {
    const step = stepOf(node);
    if (!step || !node.dataset.kind) return;
    const list = [...step.body.children] as HTMLElement[];
    const calls = list.filter((row) => !row.classList.contains("tc-thought"));
    const failed = calls.filter((row) => row.classList.contains("failed")).length;
    const open = calls.filter((row) => !row.matches(".done, .failed"));
    const live = this.working && !this.olderBuild;
    for (const row of calls) rowOf(row)?.setRunning(live && !row.matches(".done, .failed, .cut"));
    const thinking = list.some((row) => row.classList.contains("running") && row.classList.contains("tc-thought"));
    const active = thinking || (live && open.some((row) => !row.classList.contains("cut")));
    if (open.length) this.unsettled.add(node);
    else this.unsettled.delete(node);

    step.setState(active ? "active" : failed ? "failed" : open.length ? "pending" : "done");
    const kind = node.dataset.kind as Kind;
    const said = summary(calls.map((row) => ({ tool: row.dataset.tool ?? "", path: row.dataset.path ?? "", failed: row.classList.contains("failed") })));
    const fallback = STEP_WORDS[kind]?.[active ? 0 : 1] ?? (active ? "Working…" : "Worked");
    const only = list.length === 1 ? (list[0].querySelector(".tc-figure")?.textContent ?? "") : "";
    step.setTitle(said || (thinking && !calls.length ? "Thinking…" : fallback), !said && only ? only : "");
    step.tag.hidden = !active;
    step.tag.className = "tc-tag live";
    step.tag.textContent = "In progress";
    // The step Claude is on stays open; one it has left folds after a moment.
    const here = live && node === this.current;
    step.auto(detailsShown() || active || here, node.dataset.live === "1");
  }

  /** A call: a row on the tree of its step. */
  private addCall(entry: ChatEntry, live: boolean): void {
    const input = (entry.input ?? {}) as Record<string, unknown>;
    const spec: RowSpec = rowSpec(entry.name, input, (path) => this.host.openFile(path));
    const row = new Row(spec);
    const card: ToolCard = { el: row.el, name: entry.name, input, row, at: Date.parse(entry.time) || 0 };
    this.tools.set(entry.toolId, card);
    this.rows.push({ el: row.el, toolId: entry.toolId });

    const kind = kindOf(spec.tool);
    const step = this.stepFor(kind, live);
    if (live) row.enter(this.arrived++);
    stepOf(step)!.body.append(row.el);
    this.dirtySteps.add(step);
    this.showCall(card, null);
    if (detailsShown()) row.setOpen(true);
  }

  /** What a row unfolds to, from the call and, once it is in, its answer. */
  private showCall(card: ToolCard, result: ChatEntry | null): void {
    const row = card.row!;
    const { input } = card;
    const text = result ? result.text.replace(/\s+$/, "") : "";
    const bad = result?.error ?? false;
    const failure = () => (bad && text ? [block.output(text, true)] : []);
    const file = str(input.file_path) || str(input.notebook_path);
    const tool = row.spec.tool;

    if (tool === "run") {
      const command = str(input.command);
      const code = /^Exit code (\d+)/m.exec(text)?.[1];
      const behind = /running in (the )?background/i.test(text.slice(0, 200));
      const info = {
        duration: result && !behind && card.at ? took(Date.parse(result.time) - card.at) : "",
        tag: !result ? "running" : behind ? "background" : code ? `exit ${code}` : bad ? "failed" : "exit 0",
        bad,
      };
      row.content(() => [block.terminal(command, text, info)]);
    } else if (tool === "edit" || tool === "write" || tool === "delete" || tool === "patch") {
      const patched = patchRows(result?.detail);
      const list = patched.length ? patched : inputRows(input);
      row.setCounts(list.filter((l) => l.sign === "+").length, list.filter((l) => l.sign === "-").length);
      row.content(list.length || (bad && text) ? () => [...(list.length ? [block.diff(file, list)] : []), ...failure()] : null);
    } else if (tool === "read") {
      const lines = bad ? [] : block.parseExcerpt(text);
      if (lines.length) row.setNote(`${lines.length} lines`);
      row.content(lines.length ? () => [block.excerpt(file, lines)] : bad && text ? failure : null);
    } else if (tool === "web" || tool === "fetch") {
      const listed = tool === "fetch" ? [{ title: "", url: str(input.url) }] : links(text);
      const open = this.host.openUrl ? (url: string) => this.host.openUrl!(url) : null;
      row.content(() => [...(listed.length ? [block.sources(listed, open)] : []), ...(text && (bad || tool === "fetch") ? [block.output(text, bad)] : [])]);
    } else if (tool === "plan" && Array.isArray(input.todos)) {
      row.content(() => {
        const list = el("ul", "ch-todos");
        for (const todo of input.todos as Record<string, unknown>[]) {
          const li = el("li", str(todo.status));
          li.append(el("i"), el("span", "", str(todo.content)));
          list.append(li);
        }
        return [list, ...failure()];
      });
    } else {
      if (tool === "search" || tool === "glob") {
        if (result && !bad) row.setNote(`${text.split("\n").filter(Boolean).length} found`);
      }
      const asked = tool === "mcp" || tool === "tool" ? JSON.stringify(input, null, 2) : str(input.message) || str(input.prompt);
      const sent = asked && asked !== "{}" ? asked : "";
      row.content(sent || text ? () => [...(sent ? [block.output(sent)] : []), ...(text ? [block.output(text, bad)] : [])] : null);
    }
  }

  /** A question or the plan: a card of its own, answered from here. */
  private addAsked(entry: ChatEntry): void {
    const input = (entry.input ?? {}) as Record<string, unknown>;
    const card = el("div", "ch-tool ch-asked open");
    const head = el("div", "ch-tool-head");
    const toggle = el("button", "ch-tool-dot");
    const arrow = chevron(true);
    toggle.append(arrow);
    toggle.type = "button";
    toggle.title = "Show the details";
    head.append(toggle, el("span", "ch-target", phrase(entry.name, input)), el("i", "ch-state"));
    head.addEventListener("click", () => {
      card.classList.toggle("open");
      arrow.classList.toggle("open", card.classList.contains("open"));
    });
    const body = el("div", "ch-tool-body");
    card.append(head, body);

    if (entry.name === "AskUserQuestion" && Array.isArray(input.questions)) {
      for (const q of (input.questions as Record<string, unknown>[]).slice(0, 4)) {
        const group = el("div", "ch-question");
        group.append(el("p", "", str(q.question)));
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
            group.querySelectorAll("button").forEach((x) => ((x as HTMLButtonElement).disabled = true));
            b.classList.add("picked");
          });
          group.append(b);
        });
        if (!single) group.append(el("p", "ch-hint", "Answer in the terminal (Ctrl+Shift+T)."));
        body.append(group);
      }
    } else if (entry.name === "ExitPlanMode" && str(input.plan)) {
      body.append(markdown(str(input.plan)));
    }
    this.movedOn();
    this.tools.set(entry.toolId, { el: card, name: entry.name, input, row: null, at: 0 });
    this.list.append(card);
    this.rows.push({ el: card, toolId: entry.toolId });
  }

  private addResult(entry: ChatEntry): void {
    const card = this.tools.get(entry.toolId);
    if (!card) return;
    card.el.classList.remove("cut");
    card.el.classList.add(entry.error ? "failed" : "done");
    const text = entry.text.replace(/\s+$/, "");
    if (!card.row) {
      setState(card.el.querySelector<HTMLElement>(".ch-state")!, entry.error);
      if (card.name === "AskUserQuestion") {
        card.el.querySelectorAll("button.ch-option").forEach((b) => ((b as HTMLButtonElement).disabled = true));
        if (text) card.el.querySelector(".ch-tool-body")!.append(el("p", "ch-hint", text.split("\n")[0].slice(0, 200)));
      }
      return;
    }
    const step = card.el.closest<HTMLElement>(".tc-step");
    if (step) this.dirtySteps.add(step);
    card.row.setRunning(false);
    this.showCall(card, entry);
    if (!entry.error && !NO_PICTURES.has(card.name)) {
      const pictures = imagePaths(text);
      // Pictures stay in sight when their step folds away.
      if (pictures.length && pictures.length <= 4) this.showPictures(stepOf(step)?.after ?? card.el, pictures);
    }
  }
}
