/**
 * The read-only view of a helper agent or of a task run by a connected agent:
 * what it was asked, what it is doing, which files it changed and, for a run,
 * the pictures it made. Followed live.
 * Also the rows that list the agents of a conversation in the sidebar.
 */

import { agentMark } from "./agentruns";
import { TraceView, traceOf } from "./agenttrace";
import "./agentview.css";
import type { ChatChunk, ChatEntry } from "./backend";
import { ChatView, type ChatHost } from "./chat";
import { chevron, glyph } from "./icons";
import { diffLines } from "./work";

export interface SubAgent {
  id: string;
  description: string;
  agentType: string;
  model: string;
  status: "waiting" | "running" | "completed" | "failed" | "stopped" | "denied";
  startedAt: number;
  endedAt: number | null;
  tokens: number;
  toolUses: number;
  /** Path of the agent's own conversation file. */
  transcript: string;
  depth: number;
  /** Id of the tool call that started it, when the record says. */
  toolUseId?: string;
  /** When a message woke it, while that run is going. */
  resumedAt?: number;
  /** The connected agent doing it; none for one of Claude's. */
  provider?: string;
  /** Set for a task run by a connected agent (Codex), not one of Claude's. */
  run?: { tokensIn: number; tokensOut: number; images: string[] };
}

export interface AgentViewHost {
  /** The agents started by a conversation, as they are now. */
  listSubAgents(parentTranscript: string): Promise<SubAgent[]>;
  readChat(path: string, offset: number, agent: true): Promise<ChatChunk>;
  readOlder(path: string, before: number, agent: true): Promise<ChatChunk>;
  openFile(path: string): void;
  /** Path relative to the project, for display. */
  relative(path: string): string;
  /** Open a file or folder with its default program (paths clicked in replies). */
  openPath?(path: string): Promise<void>;
  revealPath?(path: string): Promise<void>;
  /** A local image as a data: URL, for previews. */
  imageData?(path: string): Promise<string | null>;
  /** Stop a running task; only hosts of runs can. */
  stopRun?(id: string): Promise<void>;
  /** Go to the question a waiting task is asking. */
  showAsk?(id: string): void;
  /** Glyphs of the theme, for the typing effect. */
  glyphs?(): string;
}

/** Time between reads while the agent runs and the view is on screen. */
const POLL_MS = 700;
/** The agent's record (status, tokens) is read every this many polls. */
const RECORD_EVERY = 3;
/** Most diff lines drawn for one file. */
const DIFF_LINES = 600;
const CUT_MARK = "… (cut short)";
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit", "Delete"]);

// ---- small helpers --------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** "42s", "3m 05s", "1h 04m". */
function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** How long the agent ran (or has run so far); empty when the times are unknown. */
function duration(agent: SubAgent): string {
  if (!agent.startedAt) return "";
  const end = agent.endedAt ?? (agent.status === "running" ? Date.now() : null);
  return end === null || agent.status === "denied" ? "" : elapsed(end - agent.startedAt);
}

/** "812", "131.9k", "1.2M". */
function count(n: number): string {
  if (n < 1000) return String(n);
  return n < 999_950 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(1)}M`;
}

/** "claude-sonnet-4-5-20250929" -> "Sonnet 4.5". */
function modelName(model: string): string {
  const full = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|\[|$)/.exec(model);
  const name = full ? `${full[1]} ${full[2]}${full[3] ? `.${full[3]}` : ""}` : model;
  return name ? name[0].toUpperCase() + name.slice(1) : "";
}

const STATUS: Record<SubAgent["status"], { word: string; icon: string }> = {
  running: { word: "Running", icon: "sync" },
  completed: { word: "Finished", icon: "check" },
  failed: { word: "Failed", icon: "warning" },
  stopped: { word: "Stopped", icon: "minimize" },
  waiting: { word: "Waiting for you", icon: "clock" },
  denied: { word: "Denied", icon: "close" },
};

/** Not over yet: it may still start, or is at work. */
const isLive = (status: SubAgent["status"]) => status === "running" || status === "waiting";

function statusIcon(status: SubAgent["status"], size: number): HTMLElement {
  const { word, icon } = STATUS[status] ?? STATUS.stopped;
  const mark = el("span", `av-status ${status}`);
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", word);
  mark.title = word;
  mark.append(glyph(icon, size));
  return mark;
}

// ---- stopping -------------------------------------------------------------------------------

/** Runs asked to stop that have not reported back; their buttons stay disabled. */
const stopping = new Set<string>();

function stopButtons(id: string): NodeListOf<HTMLButtonElement> {
  return document.querySelectorAll<HTMLButtonElement>(`[data-av-stop="${CSS.escape(id)}"]`);
}

function askStop(id: string, stop: (id: string) => Promise<void>): void {
  if (stopping.has(id)) return;
  stopping.add(id);
  stopButtons(id).forEach((button) => (button.disabled = true));
  void stop(id).catch(() => {
    stopping.delete(id);
    stopButtons(id).forEach((button) => {
      button.disabled = false;
      button.title = "Could not stop it. Try again.";
    });
  });
}

/** "Running", "Finished", "Waiting for you"… */
export function agentStatusWord(status: SubAgent["status"]): string {
  return (STATUS[status] ?? STATUS.stopped).word;
}

/** The small button that stops a running task. */
export function stopButton(agent: SubAgent, stop: (id: string) => Promise<void>): HTMLButtonElement {
  const button = el("button", "av-stop");
  button.type = "button";
  button.title = "Stop";
  button.setAttribute("aria-label", `Stop ${agent.description || agent.agentType}`);
  button.dataset.avStop = agent.id;
  button.disabled = stopping.has(agent.id);
  button.append(glyph("stop", 14));
  button.addEventListener("click", () => askStop(agent.id, stop));
  return button;
}

// ---- rows ---------------------------------------------------------------------------

/** One timer for the running times of all rows on screen; it stops when there are none. */
let rowTimer = 0;
function tickRows(): void {
  const live = document.querySelectorAll<HTMLElement>("[data-av-since]");
  if (!live.length) {
    window.clearInterval(rowTimer);
    rowTimer = 0;
    return;
  }
  const now = Date.now();
  live.forEach((node) => (node.textContent = elapsed(now - Number(node.dataset.avSince))));
}

/** How an agent's step in the conversation names it and counts its time. */
export const agentTimes = {
  /** "general-purpose · Sonnet 4.5". */
  kind: (agent: SubAgent) => [agent.agentType, modelName(agent.model)].filter(Boolean).join(" · "),
  /** State, time and tokens; a running time counts up on the timer the rows share. */
  parts(agent: SubAgent): HTMLElement[] {
    const out = [el("span", "tc-state", (STATUS[agent.status] ?? STATUS.stopped).word)];
    const time = duration(agent);
    if (time) {
      const span = el("span", "", time);
      if (agent.status === "running") {
        span.dataset.avSince = String(agent.startedAt);
        rowTimer ||= window.setInterval(tickRows, 1000);
      }
      out.push(span);
    }
    const tokens = agent.run ? agent.run.tokensIn + agent.run.tokensOut : agent.tokens;
    if (tokens) out.push(el("span", "", `${count(tokens)} tokens`));
    return out;
  },
};

/** A compact sidebar row for one agent. */
export function subAgentRow(agent: SubAgent, onOpen: (agent: SubAgent) => void): HTMLElement {
  const row = el("button", `av-row ${agent.status}`);
  row.type = "button";
  if (agent.status !== "running") stopping.delete(agent.id);
  row.dataset.agent = agent.id;
  row.style.setProperty("--av-depth", String(Math.min(3, Math.max(0, agent.depth - 1))));

  const sub = el("span", "av-row-sub");
  const part = (text: string) => {
    if (!text) return null;
    const span = el("span", "", text);
    sub.append(span);
    return span;
  };
  const kind = part(agent.agentType);
  if (agent.provider) kind?.prepend(agentMark(agent.provider, 12));
  part(modelName(agent.model));
  if (agent.status === "waiting" || agent.status === "denied") part(STATUS[agent.status].word);
  const time = part(duration(agent));
  if (time && agent.status === "running") {
    time.dataset.avSince = String(agent.startedAt);
    rowTimer ||= window.setInterval(tickRows, 1000);
  }
  if (agent.run) {
    if (agent.run.tokensIn) part(`${count(agent.run.tokensIn)} in`);
    if (agent.run.tokensOut) part(`${count(agent.run.tokensOut)} out`);
  } else if (agent.tokens) part(count(agent.tokens));

  const title = agent.description || agent.agentType || "Agent";
  row.title = [title, (STATUS[agent.status] ?? STATUS.stopped).word, agent.agentType, modelName(agent.model)].filter(Boolean).join("\n");
  const main = el("span", "av-row-main");
  main.append(el("span", "av-row-title", title), sub);
  row.append(statusIcon(agent.status, 14), main);
  row.addEventListener("click", () => onOpen(agent));
  return row;
}

/** Agents whose "finished" fold is open, so it stays open when the list is drawn again. */
const unfolded = new Set<string>();

/** The running agents, with the finished ones folded into one line. */
export function subAgentGroup(
  agents: SubAgent[],
  onOpen: (agent: SubAgent) => void,
  onStop?: (id: string) => Promise<void>,
): HTMLElement {
  const root = el("div", "av-group");
  const finished = agents.filter((a) => !isLive(a.status));
  for (const agent of finished) stopping.delete(agent.id);
  for (const agent of agents) {
    if (!isLive(agent.status)) continue;
    const row = subAgentRow(agent, onOpen);
    if (!agent.run || !onStop || agent.status !== "running") {
      root.append(row);
      continue;
    }
    // Beside the row, as a button cannot sit inside another.
    const item = el("div", "av-item");
    item.append(row, stopButton(agent, onStop));
    root.append(item);
  }
  if (!finished.length) return root;

  const failed = finished.filter((a) => a.status === "failed").length;
  const fold = el("button", "av-fold");
  fold.type = "button";
  const list = el("div", "av-finished");
  for (const agent of finished) list.append(subAgentRow(agent, onOpen));
  const draw = (open: boolean) => {
    fold.setAttribute("aria-expanded", String(open));
    fold.replaceChildren(chevron(open), el("span", "", `${finished.length} finished`));
    if (failed) fold.append(el("span", "av-fold-failed", `${failed} failed`));
    list.hidden = !open;
  };
  fold.addEventListener("click", () => {
    const open = fold.getAttribute("aria-expanded") !== "true";
    for (const agent of finished) {
      if (open) unfolded.add(agent.id);
      else unfolded.delete(agent.id);
    }
    draw(open);
    list.classList.toggle("av-in", open);
  });
  draw(finished.some((a) => unfolded.has(a.id)));
  root.append(fold, list);
  return root;
}

// ---- changed files --------------------------------------------------------------------------

interface Change {
  file: string;
  name: string;
  at: number;
  added: number;
  removed: number;
  hunks: ReturnType<typeof diffLines>[];
  cut: boolean;
  /** Only the file is known, not what changed in it. */
  bare: boolean;
}

function changeOf(entry: ChatEntry): Change | null {
  const input = entry.input ?? {};
  const file = str(input.file_path) || str(input.notebook_path);
  if (!file) return null;
  const change: Change = { file, name: entry.name, at: Date.parse(entry.time) || 0, added: 0, removed: 0, hunks: [], cut: false, bare: false };
  change.bare = !["content", "new_source", "old_string", "new_string", "edits"].some((key) => key in input);
  if (change.bare) return change;
  if (entry.name === "Write" || entry.name === "NotebookEdit") {
    const text = str(input.content) || str(input.new_source);
    change.cut = text.endsWith(CUT_MARK);
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    change.hunks.push(lines.map((line) => ({ sign: "+" as const, text: line })));
  } else {
    const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
    for (const edit of edits) {
      const before = str(edit.old_string);
      const after = str(edit.new_string);
      change.cut ||= before.endsWith(CUT_MARK) || after.endsWith(CUT_MARK);
      change.hunks.push(diffLines(before, after));
    }
  }
  for (const hunk of change.hunks) {
    for (const line of hunk) {
      if (line.sign === "+") change.added++;
      else if (line.sign === "-") change.removed++;
    }
  }
  return change;
}

function counts(added: number, removed: number): HTMLElement {
  const box = el("span", "av-counts");
  box.append(el("span", "add", `+${added}`), el("span", "del", `-${removed}`));
  return box;
}

// ---- the view -------------------------------------------------------------------------------

type Tab = "activity" | "files" | "images" | "trace";

export class AgentView {
  readonly el: HTMLElement;
  private chat: ChatView;
  private mark: HTMLElement;
  private title: HTMLElement;
  private meta: HTMLElement;
  private stop: HTMLButtonElement;
  private answer: HTMLButtonElement;
  private time: HTMLElement | null = null;
  private tabs: Record<Tab, HTMLButtonElement>;
  private panels: Record<Tab, HTMLElement>;
  private fileCount: HTMLElement;
  private files: HTMLElement;
  private imageCount: HTMLElement;
  private images: HTMLElement;
  private drawnImages = "";
  private tab: Tab = "activity";
  /** Built when its tab is first opened. */
  private trace: TraceView | null = null;

  /** Edits and writes by tool call id, and the calls that failed. */
  private changes = new Map<string, Change>();
  private failed = new Set<string>();
  private openFiles = new Set<string>();
  private drawn = "";
  /** Byte where the oldest line read for the file list starts; 0 = the start. */
  private earliest = 0;
  private backfilling = false;

  private onScreen = false;
  private dead = false;
  private busy = false;
  private timer = 0;
  private clock = 0;
  private polls = 0;
  /** The agent has ended and everything it wrote has been read. */
  private drained = false;
  private errors = 0;
  private observer: IntersectionObserver;
  private visibility = () => this.wake();

  constructor(
    into: HTMLElement,
    private host: AgentViewHost,
    private parentTranscript: string,
    private agent: SubAgent,
  ) {
    this.el = el("section", "av");

    const head = el("header", "av-head");
    this.mark = el("span", "av-mark");
    this.title = el("h2", "av-title");
    this.meta = el("div", "av-meta");
    const line = el("div", "av-line");
    this.stop = el("button", "av-stop av-head-stop");
    this.stop.type = "button";
    this.stop.title = "Stop this run";
    this.stop.append(glyph("stop", 14), el("span", "", "Stop"));
    this.stop.addEventListener("click", () => {
      if (host.stopRun) askStop(this.agent.id, (id) => host.stopRun!(id));
    });
    this.answer = el("button", "av-stop av-head-stop");
    this.answer.type = "button";
    this.answer.title = "Go to the question in the conversation";
    this.answer.append(el("span", "", "Answer"));
    this.answer.addEventListener("click", () => host.showAsk?.(this.agent.id));
    line.append(this.mark, this.title, this.answer, this.stop);
    head.append(line, this.meta);

    const bar = el("div", "av-tabs");
    bar.setAttribute("role", "tablist");
    const body = el("div", "av-body");
    const make = (tab: Tab, label: string) => {
      const button = el("button", "av-tab");
      button.type = "button";
      button.setAttribute("role", "tab");
      button.append(el("span", "", label));
      button.addEventListener("click", () => this.show(tab));
      bar.append(button);
      const panel = el("div", `av-panel av-${tab}`);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-label", label);
      body.append(panel);
      return { button, panel };
    };
    const activity = make("activity", "Activity");
    const files = make("files", "Files changed");
    const images = make("images", "Images");
    images.button.hidden = !agent.run;
    const trace = make("trace", "Trace");
    this.tabs = { activity: activity.button, files: files.button, images: images.button, trace: trace.button };
    this.panels = { activity: activity.panel, files: files.panel, images: images.panel, trace: trace.panel };
    this.imageCount = el("span", "av-tab-count");
    images.button.append(this.imageCount);
    this.images = images.panel;
    this.fileCount = el("span", "av-tab-count");
    files.button.append(this.fileCount);
    this.files = files.panel;

    this.chat = new ChatView(this.chatHost());
    this.chat.setLive(agent.status === "running");
    activity.panel.append(this.chat.el);

    this.el.append(head, bar, body);
    into.append(this.el);

    this.drawHead();
    this.show("activity");
    this.chat.setTranscript(agent.transcript);

    this.observer = new IntersectionObserver((seen) => {
      this.onScreen = seen[seen.length - 1].isIntersecting;
      this.wake();
    });
    this.observer.observe(this.el);
    document.addEventListener("visibilitychange", this.visibility);
  }

  /** Id of the agent on show. */
  get id(): string {
    return this.agent.id;
  }

  /** A newer record of the same agent (its status, tokens or file changed). */
  update(agent: SubAgent): void {
    if (this.dead || agent.id !== this.agent.id) return;
    const moved = agent.transcript !== this.agent.transcript;
    const resumed = isLive(agent.status) && agent.status !== this.agent.status;
    this.agent = agent;
    if (moved) {
      this.changes.clear();
      this.failed.clear();
      this.earliest = 0;
      this.drawn = "";
      this.chat.setTranscript(agent.transcript);
      this.trace?.destroy();
      this.trace = null;
      if (this.tab === "trace") this.drawTrace();
    }
    this.chat.setLive(agent.status === "running");
    if (moved || resumed) {
      this.drained = false;
      this.errors = 0;
    }
    this.drawHead();
    if (moved) this.drawFiles();
    this.drawImages();
    this.wake();
  }

  destroy(): void {
    if (this.dead) return;
    this.dead = true;
    this.pause();
    this.observer.disconnect();
    document.removeEventListener("visibilitychange", this.visibility);
    this.chat.setTranscript(null);
    this.trace?.destroy();
    this.el.remove();
  }

  // ---- reading ------------------------------------------------------------------------------

  /** The chat view as a reader: nothing can be typed or sent to the agent. */
  private chatHost(): ChatHost {
    const host = this.host;
    return {
      send: () => false,
      keys: () => {},
      showTerminal: () => {},
      shortcut: () => false,
      taskDone: () => {},
      pasteImage: () => Promise.resolve(null),
      openFile: (path) => host.openFile(path),
      relative: (path) => host.relative(path),
      openPath: (path) => (host.openPath ? host.openPath(path) : Promise.resolve(host.openFile(path))),
      revealPath: (path) => (host.revealPath ? host.revealPath(path) : Promise.resolve(host.openFile(path))),
      imageData: (path) => (host.imageData ? host.imageData(path) : Promise.resolve(null)),
      glyphs: () => host.glyphs?.() ?? "01",
      readChat: async (path, offset) => {
        const ended = !isLive(this.agent.status);
        try {
          const chunk = await host.readChat(path, offset, true);
          if (this.dead || path !== this.agent.transcript) return chunk;
          this.errors = 0;
          if (offset === 0) this.earliest = chunk.skipped ? chunk.start : 0;
          if (ended && chunk.offset === offset) this.drained = true;
          this.collect(chunk.entries);
          return chunk;
        } catch (error) {
          if (ended && ++this.errors >= 3) this.drained = true;
          throw error;
        }
      },
      readOlder: async (path, before) => {
        const chunk = await host.readOlder(path, before, true);
        if (!this.dead && path === this.agent.transcript) this.collect(chunk.entries);
        return chunk;
      },
    };
  }

  private visible(): boolean {
    return this.onScreen && !document.hidden && !this.dead;
  }

  private pause(): void {
    window.clearTimeout(this.timer);
    window.clearInterval(this.clock);
    this.timer = 0;
    this.clock = 0;
  }

  /** Start or stop the timers to match what is on screen and whether the agent runs. */
  private wake(): void {
    if (!this.visible()) {
      this.pause();
      return;
    }
    const running = this.agent.status === "running";
    if (running && !this.clock) {
      this.clock = window.setInterval(() => this.drawTime(), 1000);
      this.drawTime();
    } else if (!running && this.clock) {
      window.clearInterval(this.clock);
      this.clock = 0;
    }
    if (!this.timer && !this.busy && this.unread()) this.schedule(0);
  }

  /** There may still be something to read. */
  private unread(): boolean {
    return isLive(this.agent.status) || (!this.drained && this.agent.transcript !== "");
  }

  private schedule(ms: number): void {
    this.timer = window.setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    this.timer = 0;
    if (!this.visible()) return;
    this.busy = true;
    try {
      if (isLive(this.agent.status) && this.polls++ % RECORD_EVERY === 0) {
        const list = await this.host.listSubAgents(this.parentTranscript);
        const now = list.find((a) => a.id === this.agent.id);
        if (now) this.update(now);
      }
    } catch {
      /* try again on a later round */
    }
    if (!this.dead) await this.chat.poll();
    this.busy = false;
    if (this.visible() && !this.timer && this.unread()) this.schedule(POLL_MS);
  }

  private collect(entries: ChatEntry[]): void {
    let changed = false;
    for (const entry of entries) {
      if (entry.kind === "tool" && EDITS.has(entry.name) && !this.changes.has(entry.toolId)) {
        const change = changeOf(entry);
        if (!change) continue;
        this.changes.set(entry.toolId, change);
        changed = true;
      } else if (entry.kind === "result" && entry.error && !this.failed.has(entry.toolId)) {
        this.failed.add(entry.toolId);
        changed ||= this.changes.has(entry.toolId);
      }
    }
    if (changed) this.drawFiles();
  }

  /** Long conversations start partway in: read the rest so no changed file is missing. */
  private async backfill(): Promise<void> {
    const path = this.agent.transcript;
    if (this.backfilling || this.earliest <= 0) return;
    this.backfilling = true;
    this.drawn = "";
    this.drawFiles();
    try {
      while (!this.dead && this.earliest > 0 && path === this.agent.transcript) {
        const chunk = await this.host.readOlder(path, this.earliest, true);
        if (path !== this.agent.transcript || chunk.start >= this.earliest) break;
        this.earliest = chunk.start;
        this.collect(chunk.entries);
      }
    } catch {
      /* opening the tab again retries */
    } finally {
      this.backfilling = false;
      this.drawn = "";
      this.drawFiles();
    }
  }

  // ---- drawing ------------------------------------------------------------------------------

  private show(tab: Tab): void {
    this.tab = tab;
    for (const key of ["activity", "files", "images", "trace"] as const) {
      this.tabs[key].setAttribute("aria-selected", String(key === tab));
      this.panels[key].classList.toggle("off", key !== tab);
    }
    if (tab === "files") {
      this.drawFiles();
      void this.backfill();
    }
    if (tab === "images") this.drawImages();
    if (tab === "trace") this.drawTrace();
  }

  private drawTrace(): void {
    if (this.trace || !this.agent.transcript) return;
    this.trace = new TraceView(traceOf(this.agent.transcript));
    this.panels.trace.replaceChildren(this.trace.el);
  }

  private drawHead(): void {
    const a = this.agent;
    if (this.mark.dataset.status !== a.status) {
      this.mark.dataset.status = a.status;
      this.mark.replaceChildren(statusIcon(a.status, 18));
    }
    this.title.textContent = a.description || a.agentType || "Agent";
    this.title.title = this.title.textContent;
    const canStop = Boolean(a.run && a.status === "running" && this.host.stopRun);
    if (a.status !== "running") stopping.delete(a.id);
    this.stop.hidden = !canStop;
    this.answer.hidden = !(a.status === "waiting" && this.host.showAsk);
    this.stop.dataset.avStop = a.id;
    this.stop.disabled = stopping.has(a.id);
    const item = (text: string, cls = "") => {
      const span = el("span", cls, text);
      if (text) this.meta.append(span);
      return span;
    };
    this.meta.replaceChildren();
    item((STATUS[a.status] ?? STATUS.stopped).word, `av-word ${a.status}`);
    const kind = item(a.agentType);
    if (a.provider) kind.prepend(agentMark(a.provider, 13));
    item(modelName(a.model));
    const time = duration(a);
    this.time = time ? item(time, "av-time") : null;
    if (a.run) {
      // Codex counts its tokens when a turn ends.
      if (a.run.tokensIn || a.run.tokensOut) {
        item(`${count(a.run.tokensIn)} tokens in`);
        item(`${count(a.run.tokensOut)} out`);
      }
    } else {
      item(`${count(a.tokens)} tokens`);
      item(`${a.toolUses} tool ${a.toolUses === 1 ? "call" : "calls"}`);
    }
    const pictures = a.run?.images.length ?? 0;
    this.imageCount.textContent = pictures ? String(pictures) : "";
  }

  // ---- pictures -----------------------------------------------------------------------------

  private drawImages(): void {
    const run = this.agent.run;
    if (!run || this.tab !== "images") return;
    const state = `${this.agent.status}|${run.images.join("|")}`;
    if (state === this.drawnImages) return;
    this.drawnImages = state;
    if (!run.images.length) {
      const why = isLive(this.agent.status) ? "Pictures show here when the run ends." : "No pictures.";
      this.images.replaceChildren(el("p", "av-note", why));
      return;
    }
    this.images.replaceChildren(...run.images.map((path) => this.picture(path)));
  }

  private picture(path: string): HTMLElement {
    const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
    const figure = el("figure", "av-image");

    const view = el("button", "av-thumb");
    view.type = "button";
    view.title = `View ${name}`;
    view.setAttribute("aria-label", view.title);
    view.addEventListener("click", () => this.host.openFile(path));
    void (this.host.imageData?.(path) ?? Promise.resolve(null)).then((data) => {
      if (!data) {
        view.append(el("span", "av-note", "No preview"));
        return;
      }
      const image = document.createElement("img");
      image.alt = name;
      image.src = data;
      view.append(image);
    });

    const bar = el("figcaption", "av-image-bar");
    const action = (label: string, icon: string, run: (path: string) => Promise<void>) => {
      const button = el("button", "av-image-btn");
      button.type = "button";
      button.append(glyph(icon, 14), el("span", "", label));
      button.addEventListener("click", () => void run(path).catch(() => (button.title = "That did not work.")));
      return button;
    };
    bar.append(el("span", "av-image-name", name));
    const { openPath, revealPath } = this.host;
    if (openPath) bar.append(action("Open", "external", openPath));
    if (revealPath) bar.append(action("Show in folder", "folder", revealPath));
    figure.append(view, bar);
    return figure;
  }

  private drawTime(): void {
    if (this.time) this.time.textContent = duration(this.agent);
  }

  /** The changes that went through, by file, in the order the files were first touched. */
  private byFile(): Map<string, Change[]> {
    const files = new Map<string, Change[]>();
    const ok = [...this.changes].filter(([id]) => !this.failed.has(id)).map(([, change]) => change);
    for (const change of ok.sort((x, y) => x.at - y.at)) {
      const list = files.get(change.file);
      if (list) list.push(change);
      else files.set(change.file, [change]);
    }
    return files;
  }

  private drawFiles(): void {
    const files = this.byFile();
    this.fileCount.textContent = files.size ? String(files.size) : "";
    if (this.tab !== "files") return;
    const all = [...files.values()].flat();
    const state = `${files.size}:${all.length}:${this.failed.size}:${this.backfilling}`;
    if (state === this.drawn) return;
    this.drawn = state;
    const scroll = this.files.scrollTop;
    this.files.replaceChildren();
    if (this.backfilling) this.files.append(el("p", "av-note", "Reading earlier steps…"));
    if (!files.size) {
      if (!this.backfilling) this.files.append(el("p", "av-note", "No files changed."));
      return;
    }
    const list = el("ul", "av-files-list");
    for (const [file, changes] of files) list.append(this.fileItem(file, changes));
    this.files.append(list);
    this.files.scrollTop = scroll;
  }

  private fileItem(file: string, changes: Change[]): HTMLElement {
    const item = el("li", "av-file");
    const shown = this.host.relative(file).replace(/\\/g, "/");
    const slash = shown.lastIndexOf("/");

    const toggle = el("button", "av-file-head");
    toggle.type = "button";
    toggle.title = file;
    const name = el("span", "av-file-name");
    name.append(el("b", "", shown.slice(slash + 1)));
    if (slash > 0) name.append(el("small", "", shown.slice(0, slash)));
    const added = changes.reduce((n, c) => n + c.added, 0);
    const removed = changes.reduce((n, c) => n + c.removed, 0);

    // A connected agent reports which files changed, not how.
    const bare = changes.every((c) => c.bare);
    const last = changes[changes.length - 1].name;

    const open = el("button", "av-file-open");
    open.type = "button";
    open.title = "Open the file";
    open.setAttribute("aria-label", `Open ${shown}`);
    open.append(glyph("external", 14));
    open.addEventListener("click", () => this.host.openFile(file));

    const row = el("div", "av-file-row");
    row.append(toggle);
    if (last !== "Delete") row.append(open);
    item.append(row);

    if (bare) {
      const word = last === "Write" ? "Added" : last === "Delete" ? "Deleted" : "Edited";
      toggle.classList.add("bare");
      toggle.append(glyph("file", 14), name, el("span", "av-file-kind", word));
      toggle.addEventListener("click", () => {
        if (last !== "Delete") this.host.openFile(file);
      });
      return item;
    }

    const draw = (isOpen: boolean) => {
      toggle.setAttribute("aria-expanded", String(isOpen));
      toggle.replaceChildren(chevron(isOpen), glyph("file", 14), name, counts(added, removed));
      item.querySelector(".av-diff")?.remove();
      if (isOpen) item.append(this.diffOf(changes));
    };
    toggle.addEventListener("click", () => {
      const next = !this.openFiles.has(file);
      if (next) this.openFiles.add(file);
      else this.openFiles.delete(file);
      draw(next);
      item.querySelector(".av-diff")?.classList.add("av-in");
    });
    draw(this.openFiles.has(file));
    return item;
  }

  /** The diffs of one file, in the order they were made, drawn like the chat's. */
  private diffOf(changes: Change[]): HTMLElement {
    const box = el("div", "av-diff");
    let room = DIFF_LINES;
    let clipped = false;
    for (const change of changes) {
      if (change.name === "Write") box.append(el("p", "av-note", "Whole file written"));
      for (const hunk of change.hunks) {
        if (hunk.length > room) clipped = true;
        if (room <= 0) break;
        const diff = el("div", "ch-diff");
        for (const line of hunk.slice(0, room)) {
          diff.append(el("div", line.sign === "+" ? "add" : line.sign === "-" ? "del" : "ctx", `${line.sign} ${line.text}`));
        }
        room -= hunk.length;
        box.append(diff);
      }
      clipped ||= change.cut;
    }
    if (clipped) box.append(el("p", "av-note", "Only part of this change is shown. Open the file to see all of it."));
    return box;
  }
}
