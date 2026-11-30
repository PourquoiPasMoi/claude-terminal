// The map's links, drawn on canvases instead of thousands of SVG paths, so
// big projects (hundreds of files, thousands of links) stay smooth to pan
// and zoom. One canvas holds every link and is redrawn only when the view or
// the layout changes; a second one holds the links of the file in focus and
// animates their flow while something is in focus.

import type { MapEdge } from "./backend";
import { type Box, groupOf, type Layout } from "./maplayout";
import { edgeShown, type MapFilter, NO_FILTER } from "./mapfilter";
import { LiveTrails } from "./maplive";

export interface View {
  x: number;
  y: number;
  k: number;
}

/** A link's cubic curve: start, two control points, end. */
type Curve = [number, number, number, number, number, number, number, number];

/** The curve between two boxes, leaving and entering on the sides that face each other. */
export function linkCurve(a: Box, b: Box, vertical: boolean): Curve {
  const ax = a.x + a.w / 2;
  const ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2;
  const by = b.y + b.h / 2;
  const sideways = vertical ? Math.abs(by - ay) < (a.h + b.h) / 2 : Math.abs(bx - ax) > (a.w + b.w) / 2;
  if (sideways) {
    const dir = bx > ax ? 1 : -1;
    const x1 = ax + (dir * a.w) / 2;
    const x2 = bx - (dir * b.w) / 2;
    const bend = Math.max(40, Math.abs(x2 - x1) * 0.45);
    return [x1, ay, x1 + dir * bend, ay, x2 - dir * bend, by, x2, by];
  }
  const dir = by > ay ? 1 : -1;
  const y1 = ay + (dir * a.h) / 2;
  const y2 = by - (dir * b.h) / 2;
  const bend = Math.max(30, Math.abs(y2 - y1) * 0.45);
  return [ax, y1, ax, y1 + dir * bend, bx, y2 - dir * bend, bx, y2];
}

function weightWidth(w: number): number {
  return Math.min(3.4, 1 + Math.log2(w) * 0.45);
}

interface Colours {
  fg: string;
  alert: string;
  bright: string;
}

function rgba(rgb: string, a: number): string {
  return `rgba(${rgb}, ${a})`;
}

export interface LinkOptions {
  /** BOARD: every file link always drawn. */
  board: boolean;
  /** Too many links for FOLDERS: folder links instead (plus the focused file's). */
  dense: boolean;
}

export class LinkLayer {
  readonly el: HTMLElement;
  private base: HTMLCanvasElement;
  private hot: HTMLCanvasElement;
  /** Claude's live moves between files (comet and trails). */
  private live: HTMLCanvasElement;
  private trails = new LiveTrails();
  private liveFrame = 0;
  private edges: MapEdge[] = [];
  private lay: Layout | null = null;
  private opts: LinkOptions = { board: true, dense: false };
  private folderLinks: { a: string; b: string; w: number }[] = [];
  private view: View = { x: 0, y: 0, k: 1 };
  private far = false;
  private focus: string | null = null;
  private dim = false;
  private filter: MapFilter = NO_FILTER;
  /** Blast radius on screen: each reached file and its distance in steps. */
  private blast: Map<string, number> | null = null;
  private size = { w: 0, h: 0, dpr: 1 };
  private baseFrame = 0;
  private hotFrame = 0;
  private flow = 0;
  private colours: Colours = { fg: "53, 240, 112", alert: "#ffb53d", bright: "#d5ffe1" };

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "map-linklayer";
    this.base = document.createElement("canvas");
    this.hot = document.createElement("canvas");
    this.live = document.createElement("canvas");
    this.live.className = "map-live-canvas";
    this.el.append(this.base, this.hot, this.live);
    new ResizeObserver(() => this.resize()).observe(this.el);
  }

  setData(edges: MapEdge[], lay: Layout | null, opts: LinkOptions): void {
    this.edges = edges;
    this.lay = lay;
    this.opts = opts;
    const sums = new Map<string, number>();
    for (const e of edges) {
      const a = groupOf(e.from);
      const b = groupOf(e.to);
      if (a !== b) sums.set(`${a}\n${b}`, (sums.get(`${a}\n${b}`) ?? 0) + e.weight);
    }
    this.folderLinks = [...sums].map(([key, w]) => {
      const [a, b] = key.split("\n");
      return { a, b, w };
    });
    this.readColours();
    this.invalidate();
  }

  setView(view: View, far: boolean): void {
    this.view = view;
    this.far = far;
    this.invalidate();
  }

  /** The file whose links are lit (null: none); `dim` fades every other link. */
  setFocus(path: string | null, dim: boolean): void {
    if (path === this.focus && dim === this.dim) return;
    const dimChanged = dim !== this.dim;
    this.focus = path;
    this.dim = dim;
    if (dimChanged) this.invalidate();
    this.startHot();
  }

  /** Folder and link-kind filters: hidden links are not drawn. */
  setFilter(filter: MapFilter): void {
    this.filter = filter;
    this.invalidate();
  }

  /** Show a blast radius (null: none): its links flow outwards from the changed file. */
  setBlast(hops: Map<string, number> | null): void {
    const dimChanged = !!hops !== !!this.blast;
    this.blast = hops;
    if (dimChanged) this.invalidate();
    this.startHot();
  }

  /** Something moved: draw again on the next frame. */
  invalidate(): void {
    if (this.baseFrame) return;
    this.baseFrame = requestAnimationFrame(() => {
      this.baseFrame = 0;
      this.drawBase();
      if (!this.focus && !this.blast) this.clear(this.hot);
    });
    if (this.focus || this.blast) this.startHot();
    if (this.trails.active) this.startLive();
  }

  /**
   * Claude went from route[0] to the last file of `route`, along the links
   * between them (or straight across when `jump`): a comet runs along the
   * way and the route glows for a while.
   */
  travel(route: string[], jump: boolean, edit: boolean): void {
    if (route.length < 2) return;
    this.trails.add({ route, jump, edit });
    this.startLive();
  }

  /** Forget every live route (the map was drawn again for another project). */
  clearLive(): void {
    this.trails.clear();
    this.clear(this.live);
  }

  private startLive(): void {
    if (this.liveFrame) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const step = (now: number) => {
      this.liveFrame = 0;
      const ctx = this.clear(this.live);
      if (!this.lay || !this.size.w) return;
      this.trails.draw(ctx, this.lay, this.view.k, this.colours, this.opts.board, reduce, now);
      // Keep going while something is still travelling or fading out.
      if (this.trails.active) this.liveFrame = requestAnimationFrame(step);
    };
    this.liveFrame = requestAnimationFrame(step);
  }

  private readColours(): void {
    const css = getComputedStyle(document.documentElement);
    this.colours = {
      fg: css.getPropertyValue("--fg-rgb").trim() || "53, 240, 112",
      alert: css.getPropertyValue("--alert").trim() || "#ffb53d",
      bright: css.getPropertyValue("--bright").trim() || "#d5ffe1",
    };
  }

  private resize(): void {
    const r = this.el.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.size = { w: r.width, h: r.height, dpr };
    for (const c of [this.base, this.hot, this.live]) {
      c.width = Math.max(1, Math.round(r.width * dpr));
      c.height = Math.max(1, Math.round(r.height * dpr));
    }
    this.invalidate();
  }

  private clear(c: HTMLCanvasElement): CanvasRenderingContext2D {
    const ctx = c.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    const { dpr } = this.size;
    const { x, y, k } = this.view;
    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * x, dpr * y);
    return ctx;
  }

  /** The part of the board in view, in board units (with a margin). */
  private visible(): [number, number, number, number] {
    const { x, y, k } = this.view;
    const m = 40 / k;
    return [-x / k - m, -y / k - m, (this.size.w - x) / k + m, (this.size.h - y) / k + m];
  }

  private curves(only: "all" | "focus" | "blast"): { edge: MapEdge; c: Curve }[] {
    const lay = this.lay;
    if (!lay) return [];
    const [x0, y0, x1, y1] = this.visible();
    const out: { edge: MapEdge; c: Curve }[] = [];
    for (const edge of this.edges) {
      if (only === "focus" && edge.from !== this.focus && edge.to !== this.focus) continue;
      if (only === "blast" && !this.inBlast(edge)) continue;
      if (!edgeShown(edge, this.filter)) continue;
      const a = lay.cards.get(edge.from);
      const b = lay.cards.get(edge.to);
      if (!a || !b) continue;
      const c = linkCurve(a, b, this.opts.board);
      // Skip links whose curve box is out of view.
      const minX = Math.min(c[0], c[2], c[4], c[6]);
      const maxX = Math.max(c[0], c[2], c[4], c[6]);
      const minY = Math.min(c[1], c[3], c[5], c[7]);
      const maxY = Math.max(c[1], c[3], c[5], c[7]);
      if (maxX < x0 || minX > x1 || maxY < y0 || minY > y1) continue;
      out.push({ edge, c });
    }
    return out;
  }

  /** A link along which a change spreads: from a reached file to a file that uses it, one step further out. */
  private inBlast(edge: MapEdge): boolean {
    const to = this.blast?.get(edge.to);
    const from = this.blast?.get(edge.from);
    return to !== undefined && from === to + 1 && !this.filter.hidden.includes(edge.kind);
  }

  /** Stroke many curves in one go, with arrowheads when they are big enough to see. */
  private stroke(ctx: CanvasRenderingContext2D, curves: Curve[], width: number, colour: string, dash: number[], arrow: string | null): void {
    if (!curves.length) return;
    const k = this.view.k;
    ctx.beginPath();
    for (const c of curves) {
      ctx.moveTo(c[0], c[1]);
      ctx.bezierCurveTo(c[2], c[3], c[4], c[5], c[6], c[7]);
    }
    ctx.lineWidth = Math.max(width, 0.75 / k);
    ctx.strokeStyle = colour;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
    const size = 7;
    if (!arrow || size * k < 2.2) return;
    ctx.beginPath();
    for (const c of curves) {
      const ang = Math.atan2(c[7] - c[5], c[6] - c[4]);
      const [ex, ey] = [c[6], c[7]];
      ctx.moveTo(ex, ey);
      ctx.lineTo(ex - size * Math.cos(ang - 0.45), ey - size * Math.sin(ang - 0.45));
      ctx.lineTo(ex - size * Math.cos(ang + 0.45), ey - size * Math.sin(ang + 0.45));
      ctx.closePath();
    }
    ctx.fillStyle = arrow;
    ctx.fill();
  }

  private drawBase(): void {
    if (!this.size.w) return;
    const ctx = this.clear(this.base);
    const { fg, alert } = this.colours;
    const { board, dense } = this.opts;
    ctx.globalAlpha = this.blast ? 0.06 : this.dim ? 0.12 : 1;
    const folders = !board && (this.far || dense);
    if (folders && this.lay) {
      const byWidth = new Map<number, Curve[]>();
      for (const l of this.folderLinks) {
        const a = this.lay.frames.get(l.a);
        const b = this.lay.frames.get(l.b);
        if (!a || !b) continue;
        const w = Math.round(Math.min(9, 1.5 + Math.log2(l.w)));
        if (!byWidth.has(w)) byWidth.set(w, []);
        byWidth.get(w)!.push(linkCurve(a, b, false));
      }
      for (const [w, list] of byWidth) this.stroke(ctx, list, w, rgba(fg, 0.16), [], rgba(fg, 0.4));
    } else {
      // Group by look so each group is one stroke call.
      const groups = new Map<string, Curve[]>();
      for (const { edge, c } of this.curves("all")) {
        const key = `${edge.kind === "ipc" ? "ipc" : "n"}:${Math.round(weightWidth(edge.weight) * 2) / 2}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(c);
      }
      const line = rgba(fg, board ? 0.34 : 0.26);
      for (const [key, list] of groups) {
        const [kind, w] = key.split(":");
        if (kind === "ipc") this.stroke(ctx, list, Number(w), alert, [6, 4], alert);
        else this.stroke(ctx, list, Number(w), line, [], rgba(fg, 0.5));
      }
    }
    ctx.globalAlpha = 1;
  }

  /** The focused file's links, with their dashes flowing in the link's direction. */
  private startHot(): void {
    if (this.hotFrame) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let last = performance.now();
    const step = (now: number) => {
      this.hotFrame = 0;
      if (!this.focus && !this.blast) {
        this.clear(this.hot);
        return;
      }
      this.flow = reduce ? 0 : (this.flow - (now - last) * 0.027) % 24;
      last = now;
      const ctx = this.clear(this.hot);
      const { fg, alert, bright } = this.colours;
      if (this.blast) {
        this.drawBlast(ctx);
        if (!reduce) this.hotFrame = requestAnimationFrame(step);
        return;
      }
      const out: Curve[] = [];
      const inn: Curve[] = [];
      const ipc: Curve[] = [];
      for (const { edge, c } of this.curves("focus")) {
        if (edge.kind === "ipc") ipc.push(c);
        else (edge.from === this.focus ? out : inn).push(c);
      }
      ctx.lineDashOffset = this.flow;
      this.stroke(ctx, inn, 1.6, rgba(fg, 0.95), [7, 5], rgba(fg, 1));
      this.stroke(ctx, out, 1.8, bright, [7, 5], bright);
      this.stroke(ctx, ipc, 1.8, alert, [7, 5], alert);
      ctx.lineDashOffset = 0;
      if (!reduce) this.hotFrame = requestAnimationFrame(step);
    };
    this.hotFrame = requestAnimationFrame(step);
  }

  /** Blast radius links, drawn from the changed file outwards: hot near it, cooler further away. */
  private drawBlast(ctx: CanvasRenderingContext2D): void {
    const { fg, alert } = this.colours;
    const byHop = new Map<number, Curve[]>();
    for (const { edge, c } of this.curves("blast")) {
      const hop = Math.min(3, this.blast!.get(edge.from)!);
      if (!byHop.has(hop)) byHop.set(hop, []);
      // Reversed, so the dashes and arrows run the way a change spreads.
      byHop.get(hop)!.push([c[6], c[7], c[4], c[5], c[2], c[3], c[0], c[1]]);
    }
    ctx.lineDashOffset = this.flow;
    for (const [hop, list] of [...byHop].sort((a, b) => b[0] - a[0])) {
      const colour = hop < 3 ? alert : rgba(fg, 0.85);
      ctx.globalAlpha = hop === 2 ? 0.6 : 1;
      this.stroke(ctx, list, hop === 1 ? 2 : 1.6, colour, [7, 5], colour);
    }
    ctx.globalAlpha = 1;
    ctx.lineDashOffset = 0;
  }
}
