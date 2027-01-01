/**
 * The names over the brain: the lobes' while you look at all of it, and the
 * notes' as you come closer. Drawn on one canvas over the picture, never more
 * than forty, and none on top of another.
 */
import type { BrainNode } from "./backend";
import type { BrainEngine, Spot } from "./brainengine";
import { LOBES } from "./brainshape";
import lockPicture from "./icons8/lock@2x.png";

const MOST = 40;
/** Names fade in between these two sizes of a unit, in pixels. */
const NEAR = [500, 760] as const;
/** With this few notes every one is named from the start. */
const FEW = 12;
const EVERY = 0.15;

export interface LabelHost {
  nodes: readonly BrainNode[];
  /** How much a note's name matters: 0 hidden, 1 when close enough, more: always. */
  weight(i: number): number;
  /** Notes of a kind at the time shown. */
  count(kind: string): number;
}

interface Label {
  i: number;
  wanted: boolean;
  shown: number;
  score: number;
  /** It stands over its cell instead of under it. */
  over: boolean;
}

/** left, top, right, bottom */
export type Box = readonly [number, number, number, number];
/** Room a name takes: beside it, and half its height. */
const ROOM = [7, 11] as const;
/** The lock before a protected name, and the room after it. */
const LOCK = [11, 5] as const;
const crosses = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** A note's name where there is little room: what explains it is for the panel. */
export function shortTitle(n: BrainNode): string {
  const name = n.title.replace(/\s*\([^()]*\)?$/, "") || n.title;
  if (name.length <= 34) return name;
  const head = /^(.{4,34}?) [—–] /.exec(name)?.[1] ?? /^(.{22,34}?): /.exec(name)?.[1];
  return head ?? `${name.slice(0, 33).trimEnd()}…`;
}

const ramp = (a: number, b: number, x: number) => Math.min(1, Math.max(0, (x - a) / (b - a)));

export class BrainLabels {
  readonly canvas = document.createElement("canvas");
  private ctx = this.canvas.getContext("2d");
  private labels = new Map<number, Label>();
  private widths = new Map<string, number>();
  private since = EVERY;
  private font = "12px sans-serif";
  private text = "#fff";
  private soft = "#aaa";
  private ground = "#000";
  private settled = 1;
  private placed: Box[] = [];
  private lock = new Image();
  /** The lock in each colour it is written in. */
  private locks = new Map<string, HTMLCanvasElement>();

  constructor(box: HTMLElement) {
    this.canvas.className = "bn-labels";
    this.canvas.setAttribute("aria-hidden", "true");
    box.append(this.canvas);
    this.lock.src = lockPicture;
  }

  /** Take the font and colours from the page. */
  restyle(from: HTMLElement): void {
    const style = getComputedStyle(from);
    this.font = `12px ${style.fontFamily}`;
    this.text = style.getPropertyValue("--bn-text").trim() || "#fff";
    this.soft = style.getPropertyValue("--bn-soft").trim() || "#aaa";
    this.ground = style.getPropertyValue("--bn-ground").trim() || "#000";
    this.widths.clear();
    this.locks.clear();
  }

  private lockIn(colour: string): HTMLCanvasElement | null {
    let made = this.locks.get(colour);
    if (made) return made;
    const { naturalWidth: w, naturalHeight: h } = this.lock;
    if (!w) return null;
    made = document.createElement("canvas");
    made.width = w;
    made.height = h;
    const ctx = made.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(this.lock, 0, 0);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = colour;
    ctx.fillRect(0, 0, w, h);
    this.locks.set(colour, made);
    return made;
  }

  clear(): void {
    this.labels.clear();
    this.since = EVERY;
  }

  /** Choose again at the next frame, for a change that must show at once. */
  refresh(): void {
    this.since = EVERY;
  }

  private widthOf(text: string): number {
    let w = this.widths.get(text);
    if (w === undefined) this.widths.set(text, (w = this.ctx?.measureText(text).width ?? 0));
    return w;
  }

  /** `dt` 0 draws the finished state (nothing fades). `taken`: where names must not go. */
  draw(engine: BrainEngine, host: LabelHost, dt: number, taken: readonly Box[] = []): void {
    const ctx = this.ctx;
    const w = engine.canvas.clientWidth;
    const h = engine.canvas.clientHeight;
    if (!ctx || !w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = this.font;
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";

    this.settled = engine.settled;
    if (!this.settled) return;
    this.since += dt || EVERY;
    if (this.since >= EVERY) {
      this.since = 0;
      this.choose(engine, host, w, h);
    }
    const ease = dt ? 1 - Math.exp(-dt * 9) : 1;
    const spot: Spot = { x: 0, y: 0, unit: 0, depth: 0 };
    let closest = 0;
    // What matters most takes its place first; a name that finds none waits.
    this.placed = [...taken];
    for (const label of [...this.labels.values()].sort((a, b) => Number(b.wanted) - Number(a.wanted) || b.score - a.score)) {
      const weight = label.wanted ? host.weight(label.i) : 0;
      engine.projectNote(label.i, spot);
      const close = weight > 1 ? 1 : weight * this.near(host, spot.unit);
      label.shown += (close - label.shown) * ease;
      if (label.shown < 0.02 && !label.wanted) this.labels.delete(label.i);
      if (label.shown < 0.02 || spot.unit <= 0) continue;
      const text = shortTitle(host.nodes[label.i]);
      const lock = host.nodes[label.i].kind === "protected";
      const box = this.place(engine, label, spot, text, w, h, weight >= 3, lock);
      if (!box) {
        label.shown = 0;
        continue;
      }
      if (weight <= 1) closest = Math.max(closest, label.shown);
      this.placed.push(box);
      this.write(text, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2, "center", weight >= 3 ? this.text : this.soft, label.shown, lock);
    }
    this.lobes(engine, host, w, h, host.nodes.length <= FEW ? 0 : 1 - closest);
  }

  /** Under its cell, or over it when that is taken; null when both are. `must`: it is shown in any case. */
  private place(engine: BrainEngine, label: Label, spot: Spot, text: string, w: number, h: number, must: boolean, lock: boolean): Box | null {
    const half = (this.widthOf(text) + (lock ? LOCK[0] + LOCK[1] : 0)) / 2 + ROOM[0];
    const x = Math.min(w - half, Math.max(half, spot.x));
    const off = this.below(engine, label.i, spot.unit);
    for (const over of must ? [false, true] : [label.over, !label.over]) {
      const y = spot.y + (over ? -off : off);
      const box: Box = [x - half, y - ROOM[1], x + half, y + ROOM[1]];
      if (!must && (box[1] < 0 || box[3] > h)) continue;
      if (this.placed.some((b) => crosses(b, box))) continue;
      label.over = over;
      return box;
    }
    return must ? [x - half, spot.y + off - ROOM[1], x + half, spot.y + off + ROOM[1]] : null;
  }

  private near(host: LabelHost, unit: number): number {
    return host.nodes.length <= FEW ? 1 : ramp(NEAR[0], NEAR[1], unit);
  }

  private below(engine: BrainEngine, i: number, unit: number): number {
    return Math.max(8, engine.bodyOf(i, unit)) + 11;
  }

  private write(text: string, x: number, y: number, align: CanvasTextAlign, colour: string, alpha: number, lock = false): void {
    const ctx = this.ctx!;
    ctx.globalAlpha = alpha * this.settled;
    if (lock) {
      const room = LOCK[0] + LOCK[1];
      const left = align === "left" ? x : x - (this.widthOf(text) + room) / (align === "right" ? 1 : 2);
      const mark = this.lockIn(colour);
      if (mark) ctx.drawImage(mark, left, y - LOCK[0] / 2 - 0.5, LOCK[0], LOCK[0]);
      x = left + room;
      align = "left";
    }
    ctx.textAlign = align;
    // A dark edge, so a name stays readable over the dots.
    ctx.strokeStyle = this.ground;
    ctx.lineWidth = 4;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = colour;
    ctx.fillText(text, x, y);
    ctx.globalAlpha = 1;
  }

  /** Which notes may get a name: what is picked first, then the nearest. */
  private choose(engine: BrainEngine, host: LabelHost, w: number, h: number): void {
    const found: { i: number; score: number }[] = [];
    const spot: Spot = { x: 0, y: 0, unit: 0, depth: 0 };
    for (let i = 0; i < host.nodes.length; i++) {
      const weight = host.weight(i);
      if (!weight) continue;
      engine.projectNote(i, spot);
      if (spot.unit <= 0 || spot.x < 0 || spot.x > w || spot.y < 0 || spot.y > h) continue;
      if (weight <= 1 && this.near(host, spot.unit) <= 0) continue;
      const kept = this.labels.get(i)?.wanted ? 0.12 : 0;
      found.push({ i, score: weight * 10 - spot.depth + kept });
    }
    found.sort((a, b) => b.score - a.score);
    for (const label of this.labels.values()) label.wanted = false;
    for (const f of found.slice(0, MOST)) {
      const label = this.labels.get(f.i);
      if (label) Object.assign(label, { wanted: true, score: f.score });
      else this.labels.set(f.i, { i: f.i, wanted: true, shown: 0, score: f.score, over: false });
    }
  }

  /** The lobes' names stand outside the brain, each with a thin line to its place. */
  private lobes(engine: BrainEngine, host: LabelHost, w: number, h: number, alpha: number): void {
    if (alpha < 0.03) return;
    const ctx = this.ctx!;
    const a: Spot = { x: 0, y: 0, unit: 0, depth: 0 };
    const b: Spot = { x: 0, y: 0, unit: 0, depth: 0 };
    const mirror: Spot = { x: 0, y: 0, unit: 0, depth: 0 };
    for (const lobe of LOBES) {
      if (!lobe.tag || !host.count(lobe.kind)) continue;
      // Of its two halves, the one on your side.
      engine.project(lobe.at[0], lobe.at[1], lobe.at[2], a);
      engine.project(-lobe.at[0], lobe.at[1], lobe.at[2], mirror);
      const side = lobe.pair && mirror.depth < a.depth ? -1 : 1;
      if (side < 0) Object.assign(a, mirror);
      engine.project(side * lobe.tag[0], lobe.tag[1], lobe.tag[2], b);
      if (a.unit <= 0 || b.unit <= 0 || a.x < 0 || a.x > w || a.y < 0 || a.y > h) continue;
      const right = b.x >= a.x;
      const lock = lobe.kind === "protected";
      const wide = this.widthOf(lobe.name) + 12 + (lock ? LOCK[0] + LOCK[1] : 0);
      // Pushed in where it would run over the edge.
      b.x = right ? Math.max(4, Math.min(b.x, w - 4 - wide)) : Math.min(w - 4, Math.max(b.x, 4 + wide));
      b.y = Math.max(12, Math.min(b.y, h - 12));
      const long = Math.hypot(b.x - a.x, b.y - a.y);
      // Seen end on, a name would sit on top of its own lobe.
      const clear = ramp(40, 90, long) * alpha;
      if (clear < 0.03) continue;
      const box: Box = [right ? b.x : b.x - wide, b.y - ROOM[1], right ? b.x + wide : b.x, b.y + ROOM[1]];
      if (this.placed.some((p) => crosses(p, box))) continue;
      this.placed.push(box);
      ctx.globalAlpha = 0.35 * clear * this.settled;
      ctx.strokeStyle = this.soft;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(a.x + (b.x - a.x) * 0.3, a.y + (b.y - a.y) * 0.3);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      this.write(lobe.name, b.x + (right ? 6 : -6), b.y, right ? "left" : "right", this.soft, clear, lock);
    }
    ctx.globalAlpha = 1;
  }
}
