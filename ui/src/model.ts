import type { BiliStatus, HookEvent, UsageReport } from "./backend";
import type { Activity, Theme } from "./theme";

const pad = (n: number) => String(n).padStart(2, "0");

export function clock(): string {
  const now = new Date();
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

export interface LogEntry {
  time: string;
  label: string;
  detail: string;
}

export interface FileEntry {
  path: string;
  /** Path relative to the project folder, for display. */
  rel: string;
  /** Created in this session (as opposed to edited). */
  fresh: boolean;
  edits: number;
  time: string;
}

/** Which part of a terminal's state changed. */
export type Change = "activity" | "status" | "stats" | "log" | "files" | "usage" | "background";

/** A command or helper agent running in the background. */
export interface BackgroundTask {
  id: string;
  label: string;
  since: number;
  /** Set when it ended: how, and when (for the goodbye animation). */
  ended?: { status: string; at: number };
}

/** Background tasks forgotten after this long without news. */
const BACKGROUND_MAX_MS = 12 * 3600_000;
/** How long an ended task stays on screen for its goodbye. */
export const BACKGROUND_BYE_MS = 2600;

/**
 * Everything the operator panel knows about one terminal: what Claude is
 * doing, counters, the activity log and the files it has touched. Each
 * terminal has its own; the panel shows the focused one.
 */
const LIVE_KEY = "liveTime";

function conversationKey(transcript: string): string {
  return transcript.split(String.fromCharCode(92)).join("/").split("/").pop()?.replace(/[.]jsonl$/, "") ?? transcript;
}

function liveTimes(): Record<string, [number, number]> {
  try {
    return JSON.parse(localStorage.getItem(LIVE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

/** How long a conversation has been live before, ms. */
function liveTime(transcript: string): number {
  return liveTimes()[conversationKey(transcript)]?.[0] ?? 0;
}

function saveLiveTime(transcript: string, ms: number): void {
  const all = liveTimes();
  all[conversationKey(transcript)] = [Math.round(ms), Date.now()];
  // Keep the 400 conversations used last.
  const keys = Object.keys(all);
  if (keys.length > 400) {
    keys.sort((a, b) => all[a][1] - all[b][1]);
    for (const k of keys.slice(0, keys.length - 400)) delete all[k];
  }
  try {
    localStorage.setItem(LIVE_KEY, JSON.stringify(all));
  } catch {
    /* full: the time just isn't kept */
  }
}

export class PaneModel {
  activity: Activity = "offline";
  status: string;
  detail = "";
  prompts = 0;
  tools = 0;
  startedAt = 0;
  /**
   * Active time of this conversation, ms, kept across restarts: it runs while
   * Claude is working in it, and while you are using the app with it focused.
   */
  liveMs = 0;
  /** The time was running at the last look; false shows it as paused. */
  counting = false;
  /** When the terminal last printed or reported something. */
  heardAt = 0;
  /** Nothing was saved for this conversation: its log may fill the time in. */
  private unsaved = false;
  private tickAt = 0;
  private savedAt = 0;
  log: LogEntry[] = [];
  files = new Map<string, FileEntry>();
  transcript: string | null = null;
  usage: UsageReport | null = null;
  /** bili proxy figures for this conversation, null when it is not in use. */
  bili: BiliStatus | null = null;
  cwd = "";
  /** Commands and helpers still running in the background, by tool call id. */
  background = new Map<string, BackgroundTask>();
  /** Model and effort picked for this terminal ("" = Claude's default). */
  pick = { model: "", effort: "" };

  /** Set by whoever displays this model. `pulse` asks for a ring animation. */
  onChange: (what: Change, pulse?: boolean) => void = () => {};

  private revertAt = 0;
  private revertTo: { activity: Activity; status: string } | null = null;
  private pendingFresh = new Set<string>();
  private outputWindow = 0;
  private outputChars = 0;
  private quietWindows = 0;

  constructor(private theme: Theme) {
    this.status = theme.words.offline;
  }

  setCwd(cwd: string): void {
    this.cwd = cwd.replace(/\\/g, "/").replace(/\/$/, "");
  }

  online(): void {
    this.startedAt = performance.now();
    this.liveMs = 0;
    this.counting = false;
    this.tickAt = Date.now();
    this.prompts = 0;
    this.tools = 0;
    this.transcript = null;
    this.usage = null;
    this.bili = null;
    this.files.clear();
    this.onChange("stats");
    this.onChange("files");
    this.onChange("usage");
    this.set("idle", this.theme.words.idle, "", true);
    this.addLog("LINK", "session opened");
  }

  offline(): void {
    this.saveLive();
    this.startedAt = 0;
    this.counting = false;
    if (this.background.size) {
      this.background.clear();
      this.onChange("background");
    }
    this.set("offline", this.theme.words.offline, "", false);
    this.addLog("LINK", "session closed");
  }

  /**
   * Fill in what an old conversation already did (prompts, tools, the log
   * and files touched) after it is reopened, so the panel does not start
   * from zero. `transcript` is its .jsonl file, used for the cost figures.
   */
  restore(transcript: string, history: { prompts: number; tools: number; log: LogEntry[]; files: FileEntry[] }): void {
    if (this.transcript === null) {
      this.transcript = transcript;
      const saved = liveTime(transcript);
      this.unsaved = !saved;
      this.liveMs += saved;
    }
    this.prompts += history.prompts;
    this.tools += history.tools;
    for (const file of history.files) {
      const key = file.path.replace(/\\/g, "/");
      if (!this.files.has(key)) this.files.set(key, file);
    }
    // Older entries go below what this session has logged so far.
    this.log = [...this.log, ...history.log].slice(0, 60);
    this.onChange("stats");
    this.onChange("files");
    this.onChange("log");
  }

  /**
   * The time worked read from the conversation's log, for one with no time
   * saved here (older conversations, or ones from before it was kept).
   */
  seedLive(transcript: string, ms: number): void {
    if (!this.unsaved || !this.transcript || conversationKey(transcript) !== conversationKey(this.transcript) || ms <= this.liveMs) return;
    this.liveMs = ms;
    this.saveLive();
    this.onChange("stats");
  }

  /** Advance the time; `present` = you are using the app with this one focused. */
  countLive(present: boolean): void {
    const now = Date.now();
    const step = now - this.tickAt;
    this.tickAt = now;
    const was = this.counting;
    // A turn that was interrupted reports no end: it goes quiet instead.
    const working = this.working && now - this.heardAt < 60_000;
    this.counting = this.activity !== "offline" && this.startedAt > 0 && (present || working);
    // Only between two looks that both count, so a pause is never added when
    // it ends. A long gap is the computer sleeping, not time spent.
    if (was && this.counting && step > 0 && step <= 5 * 60_000) this.liveMs += step;
    if (this.startedAt && now - this.savedAt > 10_000) this.saveLive();
  }

  private saveLive(): void {
    this.savedAt = Date.now();
    if (this.transcript && this.liveMs > 0) saveLiveTime(this.transcript, this.liveMs);
  }

  /** Claude is working (thinking, writing, using a tool), not waiting on you. */
  get working(): boolean {
    return this.busy && this.activity !== "waiting";
  }

  get busy(): boolean {
    return this.activity !== "offline" && this.activity !== "idle" && this.activity !== "typing";
  }

  /** You pressed a key in this terminal. */
  keystroke(): void {
    if (this.activity === "idle" || this.activity === "typing") {
      if (this.activity === "idle") this.set("typing", this.theme.words.typing, "", false);
      this.revertTo = { activity: "idle", status: this.theme.words.idle };
      this.revertAt = performance.now() + 900;
    }
  }

  /**
   * Claude printed `chars` visible characters. There is no hook for "the
   * reply is being written", so this is a guess from how fast text arrives:
   * a spinner trickles, a streaming reply pours.
   */
  output(chars: number): void {
    if (this.activity !== "thinking" && this.activity !== "writing") return;
    this.outputChars += chars;
  }

  handle(event: HookEvent): void {
    const words = this.theme.words;
    const detail = this.relative(event.detail ?? "");
    this.revertAt = 0;
    this.heardAt = Date.now();
    if (event.transcript && (!this.transcript || conversationKey(event.transcript) !== conversationKey(this.transcript))) {
      const fresh = this.transcript === null;
      this.saveLive();
      this.transcript = event.transcript;
      const saved = liveTime(event.transcript);
      this.unsaved = !saved;
      // A new terminal adds what it counted so far; switching conversation
      // (/resume, /clear) starts from that conversation's own time.
      this.liveMs = saved + (fresh ? this.liveMs : 0);
      this.onChange("stats");
    }

    switch (event.event) {
      case "UserPromptSubmit":
        this.prompts++;
        this.onChange("stats");
        this.set("thinking", words.thinking, "", true);
        this.addLog("PROMPT", "received");
        break;
      case "PreToolUse": {
        const tool = event.tool ?? "";
        const short = tool.startsWith("mcp__") ? (tool.split("__").pop() ?? tool) : tool;
        const known = this.theme.tools[tool];
        const fallback = this.theme.tools["*"];
        const word = known ? known.word : `${fallback.word} ${short.toUpperCase()}`;
        this.tools++;
        this.onChange("stats");
        if (event.file && event.fresh) this.pendingFresh.add(event.file);
        this.set((known ?? fallback).activity, word, detail, true);
        this.addLog(word, detail);
        break;
      }
      case "PostToolUse":
        if (event.file) this.touch(event.file);
        if (event.background && event.id) this.startBackground(event.id, detail || event.tool || "task");
        this.set("thinking", words.thinking, "", false);
        break;
      case "PostToolUseFailure":
        if (event.file) this.pendingFresh.delete(event.file);
        this.set("thinking", words.thinking, "", false);
        this.addLog("FAILED", event.tool ?? "");
        break;
      case "PermissionRequest":
        this.set("waiting", words.waiting, detail, true);
        this.addLog(words.waiting, detail);
        break;
      case "Notification":
        if (/permission|approve|question|answer/i.test(detail)) {
          this.set("waiting", words.waiting, detail, true);
          this.addLog(words.waiting, detail);
        } else if (!this.busy) {
          // "Claude is waiting for your input": its turn is over. It may be
          // standing by for a background task to finish; it does not need you.
          this.set("idle", "STANDING BY", "", false);
        }
        break;
      case "PreCompact":
        this.set("thinking", words.compacting, "", true);
        this.addLog("MEMORY", "compacting");
        break;
      case "Stop":
        this.set("idle", words.done, "", true);
        this.addLog(words.done, "");
        this.revertTo = { activity: "idle", status: words.idle };
        this.revertAt = performance.now() + 2600;
        break;
      // SessionEnd is ignored on purpose: it also fires on /clear, and the
      // process exit already tells us when the session is really over.
    }
  }

  /** Called on every animation frame, for every terminal. */
  tick(now: number): void {
    if (this.revertAt && now > this.revertAt && this.revertTo) {
      this.revertAt = 0;
      this.set(this.revertTo.activity, this.revertTo.status, "", false);
    }

    // Reply detection: look at the text rate in 400 ms windows.
    if (now - this.outputWindow >= 400) {
      const chars = this.outputChars;
      this.outputChars = 0;
      this.outputWindow = now;
      if (this.activity === "thinking" && chars >= 130) {
        this.quietWindows = 0;
        this.set("writing", this.theme.words.writing, "", false);
      } else if (this.activity === "writing") {
        this.quietWindows = chars >= 60 ? 0 : this.quietWindows + 1;
        if (this.quietWindows >= 3) this.set("thinking", this.theme.words.thinking, "", false);
      }
    }
  }

  private startBackground(id: string, label: string): void {
    this.background.set(id, { id, label: label.split("\n")[0].slice(0, 80), since: Date.now() });
    this.addLog("BACKGROUND", label);
    this.onChange("background");
  }

  /**
   * A task notification arrived in the conversation: a background command
   * or helper ended. `live` when it just happened (not old history).
   */
  endBackground(id: string, status: string, label: string, live: boolean): void {
    const task = this.background.get(id);
    if (!task) {
      if (!live) return;
      // Started before this app saw it: still say it is done.
      this.background.set(id, { id, label, since: Date.now(), ended: { status, at: Date.now() } });
    } else {
      task.ended = { status, at: Date.now() };
    }
    const name = task?.label || label;
    this.addLog(status === "completed" ? "TASK DONE" : "TASK ENDED", name);
    if (live && !this.busy) {
      this.set("idle", status === "completed" ? "TASK DONE" : `TASK ${status.toUpperCase()}`, name, true);
      this.revertTo = { activity: "idle", status: this.theme.words.idle };
      this.revertAt = performance.now() + 4000;
    }
    this.onChange("background", live);
    window.setTimeout(() => {
      this.background.delete(id);
      this.onChange("background");
    }, BACKGROUND_BYE_MS);
  }

  /** Background tasks to show: running ones and those saying goodbye. */
  tasks(): BackgroundTask[] {
    const now = Date.now();
    for (const [id, t] of this.background) if (!t.ended && now - t.since > BACKGROUND_MAX_MS) this.background.delete(id);
    return [...this.background.values()];
  }

  private set(activity: Activity, status: string, detail: string, pulse: boolean): void {
    const changedActivity = activity !== this.activity;
    const changedStatus = status !== this.status || detail !== this.detail;
    this.activity = activity;
    this.status = status;
    this.detail = detail;
    if (changedActivity || pulse) this.onChange("activity", pulse);
    if (changedStatus) this.onChange("status");
  }

  private touch(path: string): void {
    const key = path.replace(/\\/g, "/");
    const existing = this.files.get(key);
    const fresh = this.pendingFresh.delete(path) || (existing?.fresh ?? false);
    // Re-insert so the most recently touched file is last in the map.
    this.files.delete(key);
    this.files.set(key, {
      path,
      rel: this.relative(path),
      fresh,
      edits: (existing?.edits ?? 0) + 1,
      time: clock(),
    });
    this.onChange("files");
  }

  /** Make paths relative to the project folder. */
  relative(value: string): string {
    const text = value.replace(/\\/g, "/");
    if (this.cwd && text.toLowerCase().startsWith(this.cwd.toLowerCase() + "/")) {
      return text.slice(this.cwd.length + 1);
    }
    return text;
  }

  /** The user saved a file in the app's editor. */
  savedByHand(file: string): void {
    this.addLog("YOU SAVED", file);
  }

  private addLog(label: string, detail: string): void {
    this.log.unshift({ time: clock(), label, detail });
    if (this.log.length > 60) this.log.length = 60;
    this.onChange("log");
  }
}
