/**
 * A run on a time axis that can be scrubbed and replayed: one row per model
 * turn, tool call and agent, a bar at its real start and length, and a
 * playhead that fills the bars as it passes. Everything on screen follows one
 * time, so dragging backwards un-runs the run.
 */

import "./agenttrace.css";
import { glyph } from "./icons";
import { animationsOn } from "./scramble";

export interface TraceSpan {
  id: string;
  label: string;
  kind: "agent" | "model" | "tool" | "io";
  /** Milliseconds from the start of the run. */
  start: number;
  end: number;
  status: "ok" | "error" | "running" | "cached";
  parentId?: string;
  detail: string;
  tokens?: number;
  attempt: number;
}

export interface TraceData {
  runId: string;
  /** The first line of the prompt. */
  title: string;
  model: string;
  turn: number;
  turns: number;
  startedAt: number;
  duration: number;
  live: boolean;
  spans: TraceSpan[];
}

export type TraceLoad = (turn?: number, call?: string) => Promise<TraceData>;

/** The runs of a conversation file (or of one agent's). */
export function traceOf(transcript: string): TraceLoad {
  return async (turn, call) => {
    if ("__TAURI_INTERNALS__" in window) {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<TraceData>("agent_trace", { transcript, turn: turn ?? null, call: call ?? null });
    }
    return (await import("./agenttracedemo")).demoTrace(transcript, turn);
  };
}

/** Shows `body` in the app's read-only side view; returns how to set its subtitle. */
export type TraceHost = (title: string, body: HTMLElement) => (subtitle: string) => void;

let host: TraceHost | null = null;

export function setTraceHost(show: TraceHost): void {
  host = show;
}

/** Open the trace of a conversation: the run with the call `call`, else the latest. */
export function openTrace(transcript: string | null, name: string, call?: string): void {
  if (!host) return;
  if (!transcript) {
    host("Trace", el("p", "at-note", "Nothing to trace yet: this terminal has no conversation."))(name);
    return;
  }
  let subtitle: (text: string) => void = () => {};
  const view: TraceView = new TraceView(traceOf(transcript), {
    call,
    // A late answer must not rename whatever took the side view's place.
    onData: (data) => view.el.isConnected && subtitle(data.title || name),
  });
  subtitle = host("Trace", view.el);
  subtitle(name);
}

// ---- formatting -----------------------------------------------------------------------------

const NICE_TICKS = [
  50, 100, 250, 500, 1000, 2000, 2500, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
  1_800_000, 3_600_000, 7_200_000,
];
/** A replay takes at most about this long; shorter runs play in real time. */
const REPLAY_MS = 12_000;
const POLL_LIVE = 1200;
/** A finished run is looked at now and then: a new one may have started. */
const POLL_IDLE = 5000;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const digits = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const two = (n: number) => String(n).padStart(2, "0");

function took(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const s = Math.floor(ms / 1000);
  return s < 3600 ? `${Math.floor(s / 60)}m ${two(s % 60)}s` : `${Math.floor(s / 3600)}h ${two(Math.floor(s / 60) % 60)}m`;
}

/** The transport's clock: one shape for both sides, so the digits do not jitter. */
function clock(ms: number, total: number): string {
  if (total < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const s = Math.floor(ms / 1000);
  const mins = `${Math.floor(s / 60) % 60}:${two(s % 60)}`;
  return total < 3_600_000 ? mins : `${Math.floor(s / 3600)}:${mins.padStart(5, "0")}`;
}

function tickLabel(t: number): string {
  if (t < 1000) return `${t}ms`;
  if (t < 60_000) return `${t / 1000}s`;
  if (t < 3_600_000) return t % 60_000 ? `${Math.floor(t / 60_000)}m${(t % 60_000) / 1000}` : `${t / 60_000}m`;
  return `${t / 3_600_000}h`;
}

const ICON = { agent: "bot", model: "brain", tool: "wrench", io: "file" } as const;
type State = "queued" | "running" | "done" | "error";
const WORD: Record<State, string> = { queued: "queued", running: "running", done: "succeeded", error: "failed" };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

interface Laid extends TraceSpan {
  depth: number;
  dur: number;
}

/** Children under their parent, siblings by start time; orphans and cycles tolerated. */
function layout(spans: TraceSpan[]): Laid[] {
  const children = new Map<string, TraceSpan[]>();
  const ids = new Set(spans.map((s) => s.id));
  for (const s of spans) {
    const key = s.parentId && s.parentId !== s.id && ids.has(s.parentId) ? s.parentId : "";
    const list = children.get(key);
    if (list) list.push(s);
    else children.set(key, [s]);
  }
  const out: Laid[] = [];
  const seen = new Set<string>();
  const put = (s: TraceSpan, depth: number) => out.push({ ...s, depth, dur: Math.max(0, s.end - s.start) });
  const walk = (parent: string, depth: number) => {
    for (const kid of (children.get(parent) ?? []).slice().sort((a, b) => a.start - b.start)) {
      if (seen.has(kid.id)) continue;
      seen.add(kid.id);
      put(kid, depth);
      walk(kid.id, depth + 1);
    }
  };
  walk("", 0);
  for (const s of spans) if (!seen.has(s.id)) put(s, 0);
  return out;
}

interface Row {
  span: Laid;
  item: HTMLLIElement;
  el: HTMLElement;
  label: HTMLButtonElement;
  bar: HTMLElement;
  meta: HTMLElement;
  dur: HTMLElement;
  status: HTMLElement;
  /** What is drawn, so a frame writes only what changed. */
  p: string;
  state: string;
  said: string;
  time: string;
}

// ---- the view -------------------------------------------------------------------------------

export class TraceView {
  readonly el = el("div", "at");
  private head = el("div", "at-head");
  private dot = el("span", "at-dot");
  private run = el("span", "at-run");
  private sub = el("span", "at-sub");
  private picker = el("span", "at-picker");
  private pickText = el("span", "at-pick-text");
  private prev: HTMLButtonElement;
  private next: HTMLButtonElement;
  private tag = el("span", "at-tag");
  private body = el("div", "at-body");
  private ruler = el("div", "at-ruler");
  private ticks = el("div", "at-track");
  private grid = el("div", "at-track at-grid");
  private list = el("ol", "at-rows");
  private empty = el("p", "at-note", "Reading the run…");
  private foot = el("div", "at-foot");
  private play = el("button", "at-play");
  private rail = el("div", "at-rail");
  private clockText = el("span", "at-clock");
  private info = el("div", "at-info");
  /** What moves with the playhead. */
  private movers: HTMLElement[] = [];

  private data: TraceData | null = null;
  private rows = new Map<string, Row>();
  private order: Row[] = [];
  private total = 1;
  private t = 0;
  private playing = false;
  /** The playhead stays at the end while the run grows. */
  private follow = true;
  private selected = "";
  private raf = 0;
  private last = 0;
  private timer = 0;
  private loading = false;
  private onScreen = false;
  private dead = false;
  /** Counts the runs asked for, so a late answer for another one is dropped. */
  private asked = 0;
  private turn: number | undefined;
  private call: string | undefined;
  private drawnTicks = "";
  private observer: IntersectionObserver;
  private visibility = () => (document.hidden ? this.halt() : this.wake());

  constructor(
    private load: TraceLoad,
    private options: { call?: string; onData?: (data: TraceData) => void } = {},
  ) {
    this.call = options.call;

    const step = (dir: -1 | 1, label: string) => {
      const b = el("button", `at-step ${dir < 0 ? "back" : "on"}`);
      b.type = "button";
      b.title = label;
      b.setAttribute("aria-label", label);
      b.append(glyph("chevron", 12));
      b.addEventListener("click", () => this.go(dir));
      return b;
    };
    this.prev = step(-1, "Previous turn");
    this.next = step(1, "Next turn");
    this.picker.append(this.prev, this.pickText, this.next);
    this.dot.setAttribute("aria-hidden", "true");
    this.head.append(this.dot, this.run, this.sub, this.picker, this.tag);

    this.ruler.append(this.ticks);
    const line = el("div", "at-track at-head-line");
    const mover = el("div", "at-mover");
    mover.append(el("span", "at-line"), el("span", "at-knob"));
    line.append(mover);
    line.setAttribute("aria-hidden", "true");
    this.grid.setAttribute("aria-hidden", "true");
    const scrub = el("div", "at-track at-scrub");
    const stage = el("div", "at-stage");
    stage.append(this.grid, this.list, line, scrub);
    this.body.append(this.ruler, stage, this.empty);

    this.play.type = "button";
    this.play.addEventListener("click", () => this.toggle());
    this.rail.tabIndex = 0;
    this.rail.setAttribute("role", "slider");
    this.rail.setAttribute("aria-label", "Playhead");
    const groove = el("div", "at-groove");
    const fill = el("div", "at-fill");
    groove.append(fill);
    const thumbs = el("div", "at-thumbs");
    const thumb = el("div", "at-mover");
    thumb.append(el("span", "at-thumb"));
    thumbs.append(thumb);
    this.rail.append(groove, thumbs);
    this.movers = [mover, thumb, fill];
    this.rail.addEventListener("keydown", (event) => this.key(event));
    this.foot.append(this.play, this.rail, this.clockText);
    this.info.hidden = true;

    this.el.append(this.head, this.body, this.info, this.foot);
    for (const surface of [this.ruler, scrub, this.rail]) this.scrubbable(surface);
    this.drawPlay();

    this.observer = new IntersectionObserver((seen) => {
      this.onScreen = seen[seen.length - 1].isIntersecting;
      if (this.onScreen) this.wake();
      else this.halt();
    });
    this.observer.observe(this.el);
    document.addEventListener("visibilitychange", this.visibility);
  }

  destroy(): void {
    this.dead = true;
    this.halt();
    this.observer.disconnect();
    document.removeEventListener("visibilitychange", this.visibility);
    this.el.remove();
  }

  // ---- reading ------------------------------------------------------------------------------

  private halt(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.clearTimeout(this.timer);
    this.timer = 0;
    // Taken out of the page (the side view shows something else now).
    if (!this.dead && !this.el.isConnected) this.destroy();
  }

  private visible(): boolean {
    return !this.dead && this.onScreen && !document.hidden;
  }

  private wake(): void {
    if (!this.visible()) return;
    this.animate();
    if (!this.timer && !this.loading) this.schedule(0);
  }

  private schedule(ms: number): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.read(), ms);
  }

  private async read(): Promise<void> {
    this.timer = 0;
    if (!this.visible()) return;
    if (!this.el.isConnected) return this.destroy();
    this.loading = true;
    const asked = this.asked;
    try {
      const data = await this.load(this.turn, this.call);
      if (asked === this.asked && !this.dead) this.draw(data);
    } catch (error) {
      if (!this.data && asked === this.asked) {
        this.empty.textContent = `Cannot read the run: ${error}`;
        this.empty.hidden = false;
      }
    }
    this.loading = false;
    if (this.visible()) this.schedule(asked !== this.asked ? 0 : this.data?.live ? POLL_LIVE : POLL_IDLE);
  }

  /** The turn before or after the one shown. */
  private go(dir: -1 | 1): void {
    const d = this.data;
    if (!d) return;
    const turn = clamp(d.turn + dir, 0, Math.max(0, d.turns - 1));
    if (turn === d.turn) return;
    this.turn = turn;
    this.call = undefined;
    this.asked++;
    this.data = null;
    this.rows.clear();
    this.order = [];
    this.selected = "";
    this.playing = false;
    this.follow = true;
    this.body.scrollTop = 0;
    if (!this.loading) this.schedule(0);
  }

  // ---- drawing ------------------------------------------------------------------------------

  private draw(data: TraceData): void {
    const first = !this.data;
    // Stay on this run, even when another one starts.
    this.turn = data.turn;
    this.call = undefined;
    this.data = data;
    this.total = Math.max(1, data.duration);
    this.options.onData?.(data);

    const rows = layout(data.spans);
    this.empty.hidden = rows.length > 0;
    this.empty.textContent = "No work to show for this turn yet.";
    this.run.textContent = data.runId;
    this.run.title = data.title;
    this.sub.textContent = `${data.model ? `${data.model} · ` : ""}${rows.length} span${rows.length === 1 ? "" : "s"}`;
    this.picker.hidden = data.turns < 2;
    this.pickText.textContent = `${data.turn + 1} / ${data.turns}`;
    this.prev.disabled = data.turn <= 0;
    this.next.disabled = data.turn >= data.turns - 1;
    this.list.setAttribute("aria-label", `Spans in ${data.runId}`);
    this.rail.setAttribute("aria-valuemin", "0");
    this.rail.setAttribute("aria-valuemax", String(Math.round(this.total)));

    const kept = new Set<string>();
    let moved = rows.length !== this.order.length;
    this.order = rows.map((span, i) => {
      kept.add(span.id);
      let row = this.rows.get(span.id);
      if (!row) this.rows.set(span.id, (row = this.row(span)));
      moved ||= this.order[i] !== row;
      this.fill(row, span);
      return row;
    });
    for (const id of this.rows.keys()) if (!kept.has(id)) this.rows.delete(id);
    if (moved) this.list.replaceChildren(...this.order.map((row) => row.item));
    this.drawTicks();

    if (first) {
      // Reduced motion, and a run still going, start at the end; a finished one replays.
      if (this.still() || data.live) {
        this.t = this.total;
        this.follow = true;
      } else {
        this.t = 0;
        this.playing = true;
        this.follow = false;
        this.drawPlay();
        this.animate();
      }
    } else if (this.follow && !this.playing) {
      this.t = this.total;
    }
    this.t = clamp(this.t, 0, this.total);
    this.drawInfo();
    this.paint();
  }

  private row(span: Laid): Row {
    const item = el("li");
    const row = el("div", "at-row");
    const status = el("span", "at-sr");
    const guides = el("span", "at-guides");
    guides.setAttribute("aria-hidden", "true");
    for (let d = 0; d < span.depth; d++) {
      const guide = el("i");
      guide.style.left = `${d * 12 + 11}px`;
      guides.append(guide);
    }
    const label = el("button", "at-label");
    label.type = "button";
    label.style.paddingLeft = `${span.depth * 12 + 4}px`;
    label.addEventListener("click", () => this.select(span.id));
    const lane = el("div", "at-lane");
    const bar = el("div", "at-bar");
    bar.append(el("span", "at-ghost"), el("span", "at-done"));
    lane.append(bar);
    const result = el("div", "at-result");
    const meta = el("span", "at-meta");
    const dur = el("span", "at-dur");
    result.append(meta, dur);
    row.append(guides, status, label, lane, result);
    item.append(row);
    return { span, item, el: row, label, bar, meta, dur, status, p: "", state: "", said: "\0", time: "\0" };
  }

  /** What a newer reading changed about a row. */
  private fill(row: Row, span: Laid): void {
    row.span = span;
    row.el.dataset.kind = span.kind;
    row.el.dataset.status = span.status;
    const icon = glyph(ICON[span.kind] ?? "wrench", 14);
    const name = el("span", "at-name", span.label);
    const parts: Node[] = [icon, name];
    if (span.attempt > 1) parts.push(el("span", "at-retry", `×${span.attempt}`));
    const key = `${span.kind}|${span.label}|${span.attempt}|${span.detail}`;
    if (row.label.dataset.key !== key) {
      row.label.dataset.key = key;
      row.label.replaceChildren(...parts);
      row.label.title = span.detail ? `${span.label} · ${span.detail}` : span.label;
    }
    row.label.setAttribute(
      "aria-label",
      `${span.label}, ${span.kind}, ${took(span.dur)}${span.attempt > 1 ? `, attempt ${span.attempt}` : ""}`,
    );
    row.bar.style.left = `${(span.start / this.total) * 100}%`;
    row.bar.style.width = `${(span.dur / this.total) * 100}%`;
    const mark = span.status === "error" ? "alert" : span.status === "cached" ? "history" : "";
    const result = row.meta.parentElement!;
    if (result.dataset.mark !== mark) {
      result.dataset.mark = mark;
      result.querySelector(".ic")?.remove();
      if (mark) result.prepend(glyph(mark, mark === "alert" ? 14 : 12));
    }
    row.item.classList.toggle("selected", span.id === this.selected);
    row.state = "";
    row.said = "\0";
    row.time = "\0";
  }

  private drawTicks(): void {
    const most = this.el.clientWidth && this.el.clientWidth < 620 ? 4 : 8;
    const step = NICE_TICKS.find((t) => this.total / t <= most) ?? this.total / 4;
    const key = `${step}|${this.total}`;
    if (key === this.drawnTicks) return;
    this.drawnTicks = key;
    const labels: HTMLElement[] = [];
    const lines: HTMLElement[] = [];
    for (let t = step; t < this.total; t += step) {
      const at = `${(t / this.total) * 100}%`;
      const label = el("span", "", tickLabel(t));
      const line = el("i");
      label.style.left = at;
      line.style.left = at;
      // A label centred on the very edge would be cut.
      if (t / this.total < 0.96) labels.push(label);
      lines.push(line);
    }
    this.ticks.replaceChildren(...labels);
    this.grid.replaceChildren(...lines);
  }

  /** Everything on screen, from the playhead. */
  private paint(): void {
    const t = this.t;
    const total = this.total;
    // On the movers themselves: set higher up it would restyle every row.
    const at = (t / total).toFixed(5);
    for (const node of this.movers) node.style.setProperty("--t", at);
    for (const row of this.order) {
      const { span } = row;
      const p = span.dur > 0 ? clamp((t - span.start) / span.dur, 0, 1) : t >= span.start ? 1 : 0;
      const fixed = p.toFixed(4);
      if (fixed !== row.p) {
        row.el.style.setProperty("--p", fixed);
        row.p = fixed;
      }
      const state: State =
        t < span.start ? "queued" : p < 1 || span.status === "running" ? "running" : span.status === "error" ? "error" : "done";
      if (state !== row.state) {
        row.el.dataset.state = state;
        row.status.textContent = state === "done" && span.status === "cached" ? "served from cache" : WORD[state];
        row.state = state;
      }
      const time = state === "queued" ? "" : took(span.dur * p);
      if (time !== row.time) {
        row.dur.textContent = time;
        row.time = time;
      }
      const said =
        state === "queued" ? "" : span.tokens != null ? `${digits(span.tokens * p)} tk` : p >= 1 && state !== "running" ? span.detail : "";
      if (said !== row.said) {
        row.meta.textContent = said;
        row.said = said;
      }
    }
    this.clockText.textContent = `${clock(t, total)} / ${clock(total, total)}`;
    const running = Boolean(this.data?.live) || t < total;
    this.el.dataset.run = running ? "running" : "complete";
    const word = running ? "Running" : "Completed";
    if (this.tag.textContent !== word) this.tag.textContent = word;
    // Only announced when asked for: ten a second while playing would be a wall of speech.
    if (!this.playing) {
      this.rail.setAttribute("aria-valuenow", String(Math.round(t)));
      this.rail.setAttribute("aria-valuetext", `${took(t)} of ${took(total)}`);
    }
  }

  private drawPlay(): void {
    const label = this.playing ? "Pause replay" : "Play replay";
    this.play.setAttribute("aria-label", label);
    this.play.title = label;
    this.play.replaceChildren(glyph(this.playing ? "pause" : "play-solid", 14));
  }

  /** The selected span in words, for what the narrow columns leave out. */
  private drawInfo(): void {
    const span = this.order.find((row) => row.span.id === this.selected)?.span;
    this.info.hidden = !span;
    if (!span) return;
    const facts = [
      span.detail,
      `at ${took(span.start)}`,
      span.status === "running" ? `running for ${took(span.dur)}` : `took ${took(span.dur)}`,
      span.tokens != null ? `${digits(span.tokens)} new tokens` : "",
      span.status === "error" ? "failed" : "",
    ];
    this.info.replaceChildren(el("b", "", span.label), el("span", "", facts.filter(Boolean).join(" · ")));
    this.info.title = this.info.textContent ?? "";
  }

  // ---- the playhead -------------------------------------------------------------------------

  private still(): boolean {
    return !animationsOn() || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  private animate(): void {
    if (this.raf || !this.playing || !this.visible()) return;
    this.last = 0;
    this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (!this.visible()) return;
    // Clamped: a hidden tab or a long frame does not jump the replay.
    const dt = Math.min(now - (this.last || now), 100);
    this.last = now;
    this.t += dt * Math.max(1, this.total / REPLAY_MS);
    if (this.t >= this.total) {
      this.t = this.total;
      this.playing = false;
      this.follow = true;
      this.drawPlay();
    }
    this.paint();
    if (this.playing) this.raf = requestAnimationFrame(this.frame);
  };

  private toggle(): void {
    this.playing = !this.playing;
    if (this.playing && this.t >= this.total) this.t = 0;
    this.follow = false;
    this.drawPlay();
    this.paint();
    if (this.playing) this.animate();
    else {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private seek(ms: number): void {
    this.t = clamp(ms, 0, this.total);
    this.follow = this.t >= this.total;
    this.last = 0;
    this.paint();
  }

  private select(id: string): void {
    this.selected = id;
    for (const row of this.order) row.item.classList.toggle("selected", row.span.id === id);
    const span = this.order.find((row) => row.span.id === id)?.span;
    if (span) this.seek(span.start);
    this.drawInfo();
  }

  /** Drag on `surface` to move the playhead. */
  private scrubbable(surface: HTMLElement): void {
    const from = (x: number) => {
      // The ruler and the rows share the box of the ticks; the rail has its own.
      const box = surface === this.rail ? surface.querySelector<HTMLElement>(".at-groove")! : this.ticks;
      const rect = box.getBoundingClientRect();
      if (rect.width > 0) this.seek(((x - rect.left) / rect.width) * this.total);
    };
    surface.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      surface.setPointerCapture(event.pointerId);
      from(event.clientX);
    });
    surface.addEventListener("pointermove", (event) => {
      if (surface.hasPointerCapture(event.pointerId)) from(event.clientX);
    });
  }

  private key(event: KeyboardEvent): void {
    const step = this.total / 50;
    const by: Record<string, number> = {
      ArrowRight: step,
      ArrowUp: step,
      ArrowLeft: -step,
      ArrowDown: -step,
      PageUp: step * 10,
      PageDown: step * -10,
    };
    if (event.key === "Home") this.seek(0);
    else if (event.key === "End") this.seek(this.total);
    else if (event.key in by) this.seek(this.t + by[event.key]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
}
