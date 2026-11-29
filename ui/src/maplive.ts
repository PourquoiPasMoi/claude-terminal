// The map's live view: Claude's moves from one file to the next, drawn as a
// glowing comet that runs along the links it follows and leaves a fading
// trail behind. Used by the link layer, on its own canvas.

import { type Box, type Layout } from "./maplayout";
import { linkCurve } from "./maplinks";

type Curve = [number, number, number, number, number, number, number, number];

/** Time the comet takes per link. */
const SEG_MS = 560;
/** How long a route keeps glowing once the comet has arrived. */
const TRAIL_MS = 9000;
/** Routes kept at once (older ones are dropped). */
const MAX_TRIPS = 10;

export interface Trip {
  /** Files in the order Claude went through them (two or more). */
  route: string[];
  /** No link joins the two files: a straight jump. */
  jump: boolean;
  /** The destination is being edited (amber) rather than read. */
  edit: boolean;
  start: number;
}

export interface LiveColours {
  fg: string;
  alert: string;
  bright: string;
}

function rgba(rgb: string, a: number): string {
  return `rgba(${rgb}, ${a})`;
}

/** "#ffb53d" → "255, 181, 61" (rgb strings pass through). */
export function toRgb(colour: string): string {
  const hex = colour.trim().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ");
  }
  const m = colour.match(/\d+(\.\d+)?/g);
  return m && m.length >= 3 ? m.slice(0, 3).join(", ") : "255, 255, 255";
}

/** A straight curve between two boxes' centres, for jumps. */
function straight(a: Box, b: Box): Curve {
  const ax = a.x + a.w / 2;
  const ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2;
  const by = b.y + b.h / 2;
  return [ax, ay, ax + (bx - ax) / 3, ay + (by - ay) / 3, ax + ((bx - ax) * 2) / 3, ay + ((by - ay) * 2) / 3, bx, by];
}

/** The first part (0..t) of a cubic curve (de Casteljau). */
function head(c: Curve, t: number): Curve {
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const [x0, y0, x1, y1, x2, y2, x3, y3] = c;
  const ax = lerp(x0, x1), ay = lerp(y0, y1);
  const bx = lerp(x1, x2), by = lerp(y1, y2);
  const cx = lerp(x2, x3), cy = lerp(y2, y3);
  const dx = lerp(ax, bx), dy = lerp(ay, by);
  const ex = lerp(bx, cx), ey = lerp(by, cy);
  return [x0, y0, ax, ay, dx, dy, lerp(dx, ex), lerp(dy, ey)];
}

function point(c: Curve, t: number): [number, number] {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t;
  return [a * c[0] + b * c[2] + d * c[4] + e * c[6], a * c[1] + b * c[3] + d * c[5] + e * c[7]];
}

function path(ctx: CanvasRenderingContext2D, c: Curve): void {
  ctx.moveTo(c[0], c[1]);
  ctx.bezierCurveTo(c[2], c[3], c[4], c[5], c[6], c[7]);
}

export class LiveTrails {
  private trips: Trip[] = [];

  get active(): boolean {
    return this.trips.length > 0;
  }

  add(trip: Omit<Trip, "start">): void {
    this.trips.push({ ...trip, start: performance.now() });
    if (this.trips.length > MAX_TRIPS) this.trips.shift();
  }

  clear(): void {
    this.trips = [];
  }

  /** Draw every trip at time `now`; drops the ones that have faded. */
  draw(ctx: CanvasRenderingContext2D, lay: Layout, k: number, colours: LiveColours, vertical: boolean, reduce: boolean, now: number): void {
    this.trips = this.trips.filter((t) => now - t.start < this.length(t, reduce) + TRAIL_MS);
    for (const trip of this.trips) this.drawTrip(ctx, lay, k, colours, vertical, reduce, trip, now);
  }

  private length(trip: Trip, reduce: boolean): number {
    return reduce ? 0 : (trip.route.length - 1) * SEG_MS;
  }

  private drawTrip(ctx: CanvasRenderingContext2D, lay: Layout, k: number, colours: LiveColours, vertical: boolean, reduce: boolean, trip: Trip, now: number): void {
    const curves: Curve[] = [];
    for (let i = 0; i + 1 < trip.route.length; i++) {
      const a = lay.cards.get(trip.route[i]);
      const b = lay.cards.get(trip.route[i + 1]);
      if (!a || !b) return;
      curves.push(trip.jump ? straight(a, b) : linkCurve(a, b, vertical));
    }
    const age = now - trip.start;
    const travel = this.length(trip, reduce);
    // Segments done so far, with a fraction for the one in progress.
    const progress = travel ? Math.min(curves.length, age / SEG_MS) : curves.length;
    const arrived = progress >= curves.length;
    const fade = arrived ? Math.max(0, 1 - (age - travel) / TRAIL_MS) : 1;
    const rgb = trip.edit ? toRgb(colours.alert) : toRgb(colours.bright);
    const glow = trip.edit ? colours.alert : colours.bright;
    const px = (n: number) => n / k;
    const width = Math.max(2.4, px(2));

    ctx.save();
    ctx.lineCap = "round";
    if (trip.jump) ctx.setLineDash([px(6), px(7)]);

    // The links already travelled: a soft wide halo and a bright core.
    const done = Math.floor(progress);
    const drawn: Curve[] = curves.slice(0, done);
    if (!arrived && progress - done > 0) drawn.push(head(curves[done], progress - done));
    if (drawn.length) {
      ctx.beginPath();
      for (const c of drawn) path(ctx, c);
      ctx.shadowColor = glow;
      ctx.shadowBlur = 16 * fade;
      ctx.lineWidth = width * 2.6;
      ctx.strokeStyle = rgba(rgb, 0.22 * fade);
      ctx.stroke();
      ctx.shadowBlur = 6 * fade;
      ctx.lineWidth = width;
      ctx.strokeStyle = rgba(rgb, 0.95 * fade);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Running sparks along the lit route, flowing towards where Claude went.
    if (!reduce && fade > 0.05) {
      ctx.shadowBlur = 8;
      ctx.fillStyle = rgba(rgb, 0.9 * fade);
      const r = Math.max(1.6, px(1.8));
      for (let i = 0; i < drawn.length; i++) {
        if (i === drawn.length - 1 && !arrived) break;
        for (let s = 0; s < 3; s++) {
          const t = (((now / 900 + s / 3) % 1) + 1) % 1;
          const [x, y] = point(curves[i], t);
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // The comet: a bright head with a short tail of embers.
    if (!arrived && !reduce) {
      const c = curves[done];
      const t = progress - done;
      const r = Math.max(4.5, px(4));
      ctx.shadowColor = glow;
      ctx.shadowBlur = 22;
      for (let i = 6; i >= 1; i--) {
        const [x, y] = point(c, Math.max(0, t - i * 0.035));
        ctx.beginPath();
        ctx.fillStyle = rgba(rgb, 0.5 * (1 - i / 7));
        ctx.arc(x, y, r * (1 - i / 9), 0, Math.PI * 2);
        ctx.fill();
      }
      const [x, y] = point(c, t);
      ctx.beginPath();
      ctx.fillStyle = "#ffffff";
      ctx.arc(x, y, r * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = rgba(rgb, 0.85);
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}
