import { BACKGROUND_BYE_MS, type BackgroundTask } from "./model";
import type { Activity, Theme } from "./theme";

/**
 * The operator as the little pixel Claude, acting out what Claude is doing:
 * a glowing brain while it thinks, a keyboard while it writes, a page while
 * it reads, a terminal while it runs commands, a magnifier while it
 * searches... It shares the operator canvas with the glyph orb (Entity) and
 * has the same methods, so the app can switch between them.
 */

// The body, from the same art as the walking mascot. "e" is an eye.
const BODY = [
  ".#########.",
  ".##e###e##.",
  "###########",
  ".#########.",
];
const LEGS = [1, 3, 7, 9];


type Prop = "brain" | "keys" | "page" | "pencil" | "term" | "glass" | "globe" | "twins" | "gear" | "alert" | "zzz" | "ear" | "none";

const PROPS: Record<Activity, Prop> = {
  offline: "zzz",
  idle: "none",
  typing: "ear",
  thinking: "brain",
  writing: "keys",
  waiting: "alert",
  read: "page",
  edit: "pencil",
  run: "term",
  search: "glass",
  web: "globe",
  agent: "twins",
  tool: "gear",
};


// ---- the brain's shape, built once ----------------------------------------------

type Pt = [number, number];

interface BrainShape {
  outline: Path2D;
  /** Folds as point lists, for drawing and for signals to run along. */
  folds: Pt[][];
}

let shape: BrainShape | null = null;

/** A wiggly line from a to b: the folds of the brain. */
function wiggle(a: Pt, b: Pt, waves: number, depth: number): Pt[] {
  const out: Pt[] = [];
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  for (let i = 0; i <= 40; i++) {
    const p = i / 40;
    const off = Math.sin(p * Math.PI * 2 * waves) * depth * Math.sin(p * Math.PI);
    out.push([a[0] + dx * p + nx * off, a[1] + dy * p + ny * off]);
  }
  return out;
}

function brainShape(): BrainShape {
  if (shape) return shape;
  // Outline: a wide oval, taller at the front (left), flatter underneath,
  // with bumps all round for the wrinkles.
  const outline = new Path2D();
  const pts: Pt[] = [];
  for (let i = 0; i < 90; i++) {
    const a = (i / 90) * Math.PI * 2;
    const bump = 1 + 0.055 * Math.sin(a * 11) + 0.03 * Math.sin(a * 5 + 1);
    let x = Math.cos(a) * 38 * bump;
    let y = Math.sin(a) * 25 * bump;
    if (y > 0) y *= 0.72;
    if (x < 0) y *= 1.06;
    x -= 2;
    pts.push([x, y]);
  }
  pts.forEach(([x, y], i) => {
    const [nx, ny] = pts[(i + 1) % pts.length];
    const mx = (x + nx) / 2;
    const my = (y + ny) / 2;
    if (i === 0) outline.moveTo(mx, my);
    else outline.quadraticCurveTo(x, y, mx, my);
  });
  outline.closePath();


  const folds: Pt[][] = [
    wiggle([-30, 4], [12, -2], 2, 2.5), // the deep side fissure
    wiggle([2, -24], [-6, 2], 2.5, 3), // the central groove
    wiggle([-34, -8], [-8, -20], 2, 2.5),
    wiggle([-14, -14], [26, -14], 3, 2.5),
    wiggle([12, -22], [34, -2], 2, 2.5),
    wiggle([-30, 12], [4, 12], 2.5, 2),
    wiggle([-22, -2], [-12, 8], 1.5, 2),
    wiggle([16, -6], [30, 6], 1.5, 2),
  ];
  shape = { outline, folds };
  return shape;
}

/** The point a share `p` (0 to 1) of the way along a line of points. */
function along(line: Pt[], p: number): Pt {
  const at = Math.min(line.length - 1.001, Math.max(0, p * (line.length - 1)));
  const i = Math.floor(at);
  const f = at - i;
  const [x0, y0] = line[i];
  const [x1, y1] = line[i + 1];
  return [x0 + (x1 - x0) * f, y0 + (y1 - y0) * f];
}

export class Character {
  private ctx: CanvasRenderingContext2D;
  private w: number;
  private h: number;
  private activity: Activity = "offline";
  private since = 0;
  private power = 3;
  private jump = 0;
  private hop = 0;
  private blinkAt = 2;
  private lookAt = 0;
  private look: [number, number] = [0, 0];
  private sparks: { x: number; y: number; vx: number; vy: number; life: number; glyph: string }[] = [];
  private bubbles: { t: number }[] = [];
  private signals: { fold: number; at: number; speed: number }[] = [];
  private idea = 0;
  /** The mouse over the window, in canvas pixels, and when it last moved. */
  private pointer: Pt | null = null;
  private pointerAt = 0;
  private fade = 0;
  /** Background tasks: small Claudes working at their desks behind the big one. */
  private workers: BackgroundTask[] = [];
  private workerSince = new Map<string, number>();

  constructor(
    canvas: HTMLCanvasElement,
    private theme: Theme,
  ) {
    this.ctx = canvas.getContext("2d")!;
    this.w = parseFloat(canvas.style.width) || canvas.width;
    this.h = parseFloat(canvas.style.height) || canvas.height;
  }

  setPower(power: number): void {
    this.power = Math.max(0.5, Math.min(5, power));
  }

  setActivity(activity: Activity): void {
    if (activity !== this.activity) {
      this.activity = activity;
      this.since = 0;
      this.fade = 0;
    }
  }

  /** Where the mouse is (canvas pixels), or null when it left the window. */
  setPointer(x: number | null, y = 0): void {
    this.pointer = x === null ? null : [x, y];
    if (x !== null) this.pointerAt = performance.now();
  }

  /** The background tasks of the terminal on screen. */
  setWorkers(tasks: BackgroundTask[]): void {
    const now = performance.now();
    for (const t of tasks) if (!this.workerSince.has(t.id)) this.workerSince.set(t.id, now);
    for (const id of [...this.workerSince.keys()]) if (!tasks.some((t) => t.id === id)) this.workerSince.delete(id);
    this.workers = tasks;
  }

  /** Something happened (a prompt, a reply): a happy jump. */
  pulse(): void {
    this.jump = 1;
  }

  /** A key press in the terminal: a small hop and a glance down. */
  poke(): void {
    this.hop = Math.min(1, this.hop + 0.45);
    this.look = [-0.6, 0.8];
    this.lookAt = 0.6;
  }

  private glyph(): string {
    const g = this.theme.rain.glyphs;
    return g[(Math.random() * g.length) | 0];
  }

  draw(time: number, dt: number): void {
    const { ctx, w, h, theme } = this;
    const a = this.activity;
    this.since += dt;
    this.fade = Math.min(1, this.fade + dt * 3);
    this.jump = Math.max(0, this.jump - dt * 2.2);
    this.hop *= 0.85;
    ctx.clearRect(0, 0, w, h);

    const alert = a === "waiting";
    const fg = alert ? theme.colors.alert : theme.colors.fg;
    const bright = alert ? theme.colors.alert : theme.colors.bright;
    const dim = theme.colors.dim;
    const bg = theme.colors.bg;
    const asleep = a === "offline";

    // ---- body placement and motion
    const unit = 10;
    const bw = BODY[0].length * unit;
    const bh = (BODY.length + 1) * unit;
    const busy = !["offline", "idle", "typing", "waiting"].includes(a);
    const bob = asleep
      ? Math.sin(time * 1.2) * 1.2
      : Math.sin(time * (busy ? 7 : 2.4)) * (busy ? 1.5 : 2.2);
    const jumpY = Math.sin(this.jump * Math.PI) * 18 + this.hop * 5;
    const x0 = Math.round(w / 2 - bw / 2);
    const y0 = Math.round(h - bh - 22 - bob - jumpY);

    // Glow under the figure, stronger for stronger models.
    const glow = ctx.createRadialGradient(w / 2, y0 + bh / 2, 4, w / 2, y0 + bh / 2, 90);
    glow.addColorStop(0, fg);
    glow.addColorStop(1, "transparent");
    ctx.globalAlpha = asleep ? 0.04 : 0.06 + this.power * 0.025;
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    ctx.globalAlpha = 1;

    this.drawWorkers(time, fg, bright, dim);

    // Floor line and shadow.
    ctx.fillStyle = dim;
    ctx.globalAlpha = 0.35;
    ctx.fillRect(w / 2 - 70, h - 18, 140, 1);
    ctx.globalAlpha = 0.25 - jumpY / 120;
    ctx.fillRect(w / 2 - bw / 2 + 6 + jumpY / 3, h - 20, bw - 12 - jumpY / 1.5, 3);
    ctx.globalAlpha = 1;

    // Orbiting sparkles: one per step of model power.
    if (!asleep) {
      const n = Math.round(this.power);
      for (let i = 0; i < n; i++) {
        const ang = time * (0.8 + i * 0.15) + (i * Math.PI * 2) / n;
        const rx = 104;
        const ry = 26;
        const sx = w / 2 + Math.cos(ang) * rx;
        const sy = y0 + bh / 2 + Math.sin(ang) * ry;
        ctx.globalAlpha = 0.35 + 0.35 * Math.sin(ang);
        ctx.fillStyle = bright;
        ctx.fillRect(Math.round(sx), Math.round(sy), 2, 2);
      }
      ctx.globalAlpha = 1;
    }

    ctx.save();
    ctx.globalAlpha = asleep ? 0.45 : 1;
    ctx.shadowColor = fg;
    ctx.shadowBlur = asleep ? 0 : 6 + this.power * 2;

    // ---- legs
    const walking = a === "run" || a === "agent" || (a === "web" && false);
    const typingLegs = a === "writing";
    LEGS.forEach((lx, i) => {
      let lift = 0;
      if (walking) lift = (Math.floor(time * 8) + i) % 2 ? 3 : 0;
      else if (typingLegs) lift = 0;
      else if (this.jump > 0.1) lift = 2;
      ctx.fillStyle = fg;
      ctx.fillRect(x0 + lx * unit, y0 + BODY.length * unit, unit, unit - lift);
    });

    // ---- body (the side "arms" are the full-width third row)
    const armUp = (side: 0 | 1): number => {
      if (a === "writing") return (Math.floor(time * 10) + side) % 2 ? 4 : 0;
      if (a === "waiting") return side === 1 ? 4 + Math.round(Math.sin(time * 10) * 3) : 0;
      if (a === "edit") return side === 1 ? (Math.floor(time * 6) % 2 ? 5 : 1) : 0;
      if (this.jump > 0.1) return 6;
      return 0;
    };
    BODY.forEach((row, ry) => {
      [...row].forEach((c, rx) => {
        if (c !== "#" && c !== "e") return;
        let dy = 0;
        if (ry === 2 && rx === 0) dy = -armUp(0);
        if (ry === 2 && rx === row.length - 1) dy = -armUp(1);
        ctx.fillStyle = fg;
        ctx.fillRect(x0 + rx * unit, y0 + ry * unit + dy, unit, unit);
      });
    });
    ctx.restore();

    // ---- eyes
    this.blinkAt -= dt;
    let blink = false;
    if (this.blinkAt < 0) {
      blink = true;
      if (this.blinkAt < -0.13) this.blinkAt = 2 + Math.random() * 3;
    }
    this.lookAt -= dt;
    let look: [number, number] = [0, 0];
    // The eyes follow the mouse while it moves over the window.
    const following = this.pointer && performance.now() - this.pointerAt < 4000 && !asleep;
    if (this.lookAt > 0) look = this.look;
    else if (following && this.pointer) {
      const dx = this.pointer[0] - (x0 + bw / 2);
      const dy = this.pointer[1] - (y0 + unit * 1.5);
      const d = Math.hypot(dx, dy) || 1;
      const reach = Math.min(1, d / 60);
      look = [(dx / d) * reach, (dy / d) * reach];
    } else if (a === "thinking") look = [Math.sin(time * 0.9) * 0.3, -1];
    else if (a === "read") look = [Math.sin(time * 3), 0.3];
    else if (a === "writing" || a === "edit") look = [0, 1];
    else if (a === "search") look = [Math.cos(time * 2.4), Math.sin(time * 2.4) * 0.5];
    else if (a === "run") look = [1, 0];
    else if (a === "typing") look = [-0.8, 0.6];
    else if (a === "idle") {
      // Glance around now and then.
      const phase = Math.floor(time / 3.5) % 4;
      look = phase === 1 ? [-0.8, 0] : phase === 3 ? [0.8, -0.3] : [0, 0];
    }
    for (const ex of [3, 7]) {
      const ex0 = x0 + ex * unit;
      const ey0 = y0 + unit;
      ctx.fillStyle = bg;
      if (asleep || blink) {
        ctx.fillRect(ex0, ey0 + unit / 2, unit, 2);
      } else {
        const px = Math.round(look[0] * 2.5);
        const py = Math.round(look[1] * 2.5);
        ctx.fillRect(ex0 + 2 + px, ey0 + 2 + py, unit - 4, unit - 4);
        // A glint.
        ctx.fillStyle = bright;
        ctx.globalAlpha = 0.7;
        ctx.fillRect(ex0 + 3 + px, ey0 + 3 + py, 2, 2);
        ctx.globalAlpha = 1;
      }
    }

    // ---- what it is doing
    ctx.globalAlpha = this.fade;
    const cx = w / 2;
    const top = y0 - 10;
    switch (PROPS[a]) {
      case "brain":
        this.drawBrain(cx, top - 62, time, fg, bright, dt);
        break;
      case "keys":
        this.drawKeys(cx, y0 + bh + 2, time, fg, bright, dim, dt);
        break;
      case "page":
        this.drawPage(cx + 82, top - 6, time, fg, bright, dim);
        break;
      case "pencil":
        this.drawPencil(cx + 82, top - 4, time, fg, bright, dim, dt);
        break;
      case "term":
        this.drawTerminal(cx - 88, top - 22, time, fg, bright, dim);
        break;
      case "glass":
        this.drawGlass(cx, top - 26, time, fg, bright);
        break;
      case "globe":
        this.drawGlobe(cx + 88, top - 12, time, fg, bright, dim);
        break;
      case "twins":
        this.drawTwins(cx, y0 + bh, time, fg);
        break;
      case "gear":
        this.drawGear(cx + 86, top - 8, time, fg, bright);
        break;
      case "alert":
        this.drawAlert(cx, top - 18, time, bright);
        break;
      case "zzz":
        this.drawZzz(cx + 46, top, time, dim);
        break;
      case "ear":
        this.drawListen(cx - 96, y0 + 14, time, fg);
        break;
    }
    ctx.globalAlpha = 1;
    this.drawSparks(dt);
  }

  // ---- background workers -----------------------------------------------------

  /**
   * One small Claude per background task, far behind the big one, typing at
   * a little screen. When its task ends it jumps, shows a tick and fades.
   */
  private drawWorkers(t: number, fg: string, bright: string, dim: string): void {
    if (!this.workers.length) return;
    const { ctx, w } = this;
    const u = 3;
    const bodyW = BODY[0].length * u;
    const floor = 88;
    const now = performance.now();
    const slots = [-88, 88, -50, 50];
    // A faint far floor.
    ctx.fillStyle = dim;
    ctx.globalAlpha = 0.16;
    ctx.fillRect(10, floor, w - 20, 1);
    this.workers.slice(0, slots.length).forEach((task, i) => {
      const facing = slots[i] < 0 ? 1 : -1;
      const born = Math.min(1, (now - (this.workerSince.get(task.id) ?? now)) / 500);
      const bye = task.ended ? Math.min(1, (Date.now() - task.ended.at) / BACKGROUND_BYE_MS) : 0;
      const hop = task.ended ? Math.abs(Math.sin(bye * Math.PI * 3)) * 6 * (1 - bye) : 0;
      const alpha = (task.ended ? 0.9 : 0.5) * born * (1 - bye * bye);
      const bx = Math.round(w / 2 + slots[i] - bodyW / 2);
      const by = Math.round(floor - 5 * u - hop - (1 - born) * 4);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = task.ended ? bright : fg;
      // Body, arms tapping while it works.
      BODY.forEach((row, ry) =>
        [...row].forEach((c, rx) => {
          if (c !== "#") return;
          let dy = 0;
          if (!task.ended && ry === 2 && (rx === 0 || rx === row.length - 1)) dy = (Math.floor(t * 9 + i * 1.7) + rx) % 2 ? -1 : 0;
          ctx.fillRect(bx + rx * u, by + ry * u + dy, u, u);
        }),
      );
      LEGS.forEach((lx) => ctx.fillRect(bx + lx * u, by + 4 * u, u, u));
      // Its screen, flickering with work.
      const sx = facing > 0 ? bx + bodyW + 3 : bx - 18;
      ctx.globalAlpha = alpha * 0.9;
      ctx.strokeStyle = fg;
      ctx.lineWidth = 1;
      ctx.strokeRect(sx + 0.5, by - 2.5, 15, 11);
      ctx.fillRect(sx + 6, by + 9, 4, 2);
      ctx.fillRect(sx + 3, by + 11, 10, 1);
      if (!task.ended) {
        for (let line = 0; line < 4; line++) {
          const len = 3 + ((Math.floor(t * 6 + line * 3 + i * 5) * 7) % 9);
          ctx.globalAlpha = alpha * 0.8;
          ctx.fillRect(sx + 2, by - 0.5 + line * 2, len, 1);
        }
      }
      if (task.ended) {
        // A tick (or a cross) above its head.
        ctx.globalAlpha = Math.max(0, 1 - bye);
        ctx.fillStyle = task.ended.status === "completed" ? bright : this.theme.colors.alert;
        ctx.font = "bold 12px monospace";
        ctx.textAlign = "center";
        ctx.fillText(task.ended.status === "completed" ? "✓" : "✗", bx + bodyW / 2, by - 6 - bye * 10);
      }
    });
    const more = this.workers.length - slots.length;
    if (more > 0) {
      ctx.globalAlpha = 0.6;
      ctx.fillStyle = dim;
      ctx.font = "10px monospace";
      ctx.textAlign = "center";
      ctx.fillText(`+${more}`, w / 2, floor - 2);
    }
    ctx.globalAlpha = 1;
    ctx.textAlign = "start";
  }

  // ---- props ------------------------------------------------------------------

  /**
   * A brain seen from the side (wrinkled outline and folds) with signals racing along its folds, the odd flash of an idea
   * arcing across it, and thought bubbles rising to it from the head.
   */
  private drawBrain(cx: number, cy: number, t: number, fg: string, bright: string, dt: number): void {
    const { ctx } = this;
    const g = brainShape();
    const breathe = 1 + Math.sin(t * 2.2) * 0.025;
    // An idea now and then: everything lights up and a bolt crosses it.
    this.idea -= dt;
    if (this.idea < -1.4 - Math.random()) this.idea = 0.35;
    const flash = Math.max(0, this.idea) / 0.35;

    ctx.save();
    ctx.translate(cx, cy + 24);
    ctx.scale(breathe, breathe);

    // Body of the brain: a soft fill and a glowing wrinkled outline.
    ctx.shadowColor = fg;
    ctx.shadowBlur = 10 + flash * 14;
    ctx.globalAlpha = (0.16 + flash * 0.2) * this.fade;
    ctx.fillStyle = fg;
    ctx.fill(g.outline);
    ctx.globalAlpha = this.fade;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.strokeStyle = flash > 0.2 ? bright : fg;
    ctx.stroke(g.outline);

    // Folds, kept inside the outline.
    ctx.save();
    ctx.clip(g.outline);
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1.4;
    ctx.globalAlpha = (0.55 + flash * 0.4) * this.fade;
    for (const fold of g.folds) {
      ctx.beginPath();
      fold.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
    }
    ctx.restore();

    // Signals racing along the folds, each with a fading tail.
    while (this.signals.length < 6) {
      this.signals.push({ fold: (Math.random() * g.folds.length) | 0, at: 0, speed: 0.5 + Math.random() * 0.9 });
    }
    ctx.shadowColor = bright;
    ctx.shadowBlur = 8;
    ctx.fillStyle = bright;
    for (const s of this.signals) {
      s.at += dt * s.speed;
      const fold = g.folds[s.fold];
      for (let k = 0; k < 6; k++) {
        const p = s.at - k * 0.03;
        if (p < 0 || p > 1) continue;
        const [x, y] = along(fold, p);
        ctx.globalAlpha = (1 - k / 6) * this.fade;
        ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
      }
    }
    this.signals = this.signals.filter((s) => s.at < 1.2);

    // The bolt of an idea.
    if (flash > 0) {
      ctx.globalAlpha = flash * this.fade;
      ctx.strokeStyle = bright;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      let x = -30;
      let y = -8 + Math.sin(t * 13) * 6;
      ctx.moveTo(x, y);
      while (x < 28) {
        x += 6 + Math.random() * 5;
        y = -10 + Math.random() * 18;
        ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Thought bubbles from the head up to the brain.
    if (!this.bubbles.length || this.bubbles[this.bubbles.length - 1].t > 0.33) this.bubbles.push({ t: 0 });
    ctx.fillStyle = fg;
    for (const b of this.bubbles) {
      b.t += dt * 0.9;
      const y = cy + 70 - b.t * 26;
      const r = 1 + b.t * 3;
      ctx.globalAlpha = Math.max(0, 1 - b.t) * this.fade;
      ctx.beginPath();
      ctx.arc(cx + 22 + Math.sin(b.t * 6) * 3, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    this.bubbles = this.bubbles.filter((b) => b.t < 1);
    ctx.globalAlpha = this.fade;
  }

  /** A small keyboard in front, keys lighting up, letters flying off it. */
  private drawKeys(cx: number, y: number, t: number, fg: string, bright: string, dim: string, dt: number): void {
    const { ctx } = this;
    const cols = 11;
    const kw = 7;
    const x0 = cx - (cols * (kw + 1)) / 2;
    ctx.fillStyle = dim;
    ctx.fillRect(x0 - 3, y - 2, cols * (kw + 1) + 5, 15);
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < cols; c++) {
        const hit = (Math.floor(t * 14) * 7 + c * 3 + r * 5) % 17 === 0;
        ctx.fillStyle = hit ? bright : fg;
        ctx.fillRect(x0 + c * (kw + 1), y + r * 6, kw, 4);
      }
    }
    if (Math.random() < dt * 10) {
      this.sparks.push({
        x: x0 + Math.random() * cols * (kw + 1),
        y,
        vx: (Math.random() - 0.5) * 20,
        vy: -50 - Math.random() * 30,
        life: 1,
        glyph: this.glyph(),
      });
    }
  }

  /** A page with lines, one lit up after another as it is read. */
  private drawPage(x: number, y: number, t: number, fg: string, bright: string, dim: string): void {
    const { ctx } = this;
    ctx.fillStyle = dim;
    ctx.fillRect(x - 18, y - 22, 36, 46);
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(x - 16, y - 20, 32, 42);
    const lit = Math.floor(t * 5) % 7;
    for (let i = 0; i < 7; i++) {
      ctx.fillStyle = i === lit ? bright : fg;
      ctx.globalAlpha = (i === lit ? 1 : 0.55) * this.fade;
      ctx.fillRect(x - 12, y - 16 + i * 5, i % 3 === 2 ? 16 : 24, 2);
    }
    ctx.globalAlpha = this.fade;
  }

  /** A pencil writing lines on a page, with sparks. */
  private drawPencil(x: number, y: number, t: number, fg: string, bright: string, dim: string, dt: number): void {
    const { ctx } = this;
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(x - 16, y - 20, 32, 42);
    ctx.strokeStyle = dim;
    ctx.strokeRect(x - 16.5, y - 20.5, 33, 43);
    const cycle = (t * 0.8) % 1;
    const line = Math.floor((t * 0.8) % 5);
    ctx.fillStyle = fg;
    for (let i = 0; i < line; i++) ctx.fillRect(x - 12, y - 15 + i * 7, 24, 2);
    const len = 24 * cycle;
    ctx.fillStyle = bright;
    ctx.fillRect(x - 12, y - 15 + line * 7, len, 2);
    // The pencil.
    const tipX = x - 12 + len;
    const tipY = y - 15 + line * 7;
    ctx.fillStyle = bright;
    ctx.fillRect(tipX, tipY - 2, 2, 2);
    ctx.fillStyle = fg;
    for (let i = 1; i < 7; i++) ctx.fillRect(tipX + i * 2, tipY - 2 - i * 2, 3, 3);
    if (Math.random() < dt * 8) {
      this.sparks.push({ x: tipX, y: tipY, vx: (Math.random() - 0.5) * 40, vy: -20 - Math.random() * 20, life: 0.5, glyph: "*" });
    }
  }

  /** A little terminal: a prompt, lines scrolling up, a blinking cursor. */
  private drawTerminal(x: number, y: number, t: number, fg: string, bright: string, dim: string): void {
    const { ctx } = this;
    const tw = 54;
    const th = 40;
    ctx.fillStyle = dim;
    ctx.fillRect(x - tw / 2, y - th / 2, tw, th);
    ctx.fillStyle = "rgba(0,0,0,0.75)";
    ctx.fillRect(x - tw / 2 + 2, y - th / 2 + 6, tw - 4, th - 8);
    ctx.fillStyle = fg;
    const scroll = Math.floor(t * 6);
    for (let i = 0; i < 4; i++) {
      const wLine = 10 + (((scroll + i) * 37) % 30);
      ctx.globalAlpha = (0.4 + i * 0.15) * this.fade;
      ctx.fillRect(x - tw / 2 + 6, y - th / 2 + 10 + i * 6, wLine, 2);
    }
    ctx.globalAlpha = this.fade;
    ctx.fillStyle = bright;
    ctx.font = `bold 10px ${this.theme.terminal.fontFamily}`;
    ctx.textBaseline = "alphabetic";
    ctx.fillText(">", x - tw / 2 + 5, y + th / 2 - 4);
    if (Math.floor(t * 3) % 2) ctx.fillRect(x - tw / 2 + 13, y + th / 2 - 11, 5, 8);
  }

  /** A magnifying glass sweeping around. */
  private drawGlass(cx: number, cy: number, t: number, fg: string, bright: string): void {
    const { ctx } = this;
    const x = cx + Math.cos(t * 2.4) * 40;
    const y = cy + Math.sin(t * 2.4) * 10;
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = fg;
    ctx.shadowColor = fg;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(x, y, 11, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 0.2 * this.fade;
    ctx.fillStyle = bright;
    ctx.fill();
    ctx.globalAlpha = this.fade;
    ctx.beginPath();
    ctx.moveTo(x + 8, y + 8);
    ctx.lineTo(x + 18, y + 18);
    ctx.stroke();
    ctx.restore();
  }

  /** A spinning globe. */
  private drawGlobe(x: number, y: number, t: number, fg: string, bright: string, dim: string): void {
    const { ctx } = this;
    const r = 18;
    ctx.save();
    ctx.strokeStyle = fg;
    ctx.lineWidth = 1.5;
    ctx.shadowColor = fg;
    ctx.shadowBlur = 6;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    for (let i = 0; i < 3; i++) {
      const phase = ((t * 0.6 + i / 3) % 1) * Math.PI;
      const rx = Math.abs(Math.cos(phase)) * r;
      ctx.strokeStyle = i === 0 ? bright : fg;
      ctx.beginPath();
      ctx.ellipse(x, y, Math.max(0.5, rx), r, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.strokeStyle = dim;
    for (const k of [-0.5, 0, 0.5]) {
      ctx.beginPath();
      ctx.moveTo(x - Math.sqrt(1 - k * k) * r, y + k * r);
      ctx.lineTo(x + Math.sqrt(1 - k * k) * r, y + k * r);
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Two small helpers walking back and forth (sub-agents). */
  private drawTwins(cx: number, floor: number, t: number, fg: string): void {
    const { ctx } = this;
    const u = 3;
    for (const [i, dir] of [
      [0, 1],
      [1, -1],
    ]) {
      const x = cx + (i ? 84 : -84) + Math.sin(t * 1.5 + i * 2) * 8 * dir;
      const y = floor - 5 * u + (Math.floor(t * 8 + i) % 2 ? -1 : 0);
      ctx.fillStyle = fg;
      BODY.forEach((row, ry) =>
        [...row].forEach((c, rx) => {
          if (c === "#") ctx.fillRect(x - 16 + rx * u, y + ry * u, u, u);
        }),
      );
      LEGS.forEach((lx, k) => {
        if ((Math.floor(t * 8) + k) % 2) ctx.fillRect(x - 16 + lx * u, y + 4 * u, u, u);
      });
    }
  }

  /** A turning gear. */
  private drawGear(x: number, y: number, t: number, fg: string, bright: string): void {
    const { ctx } = this;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(t * 2);
    ctx.fillStyle = fg;
    ctx.shadowColor = fg;
    ctx.shadowBlur = 6;
    for (let i = 0; i < 8; i++) {
      ctx.rotate(Math.PI / 4);
      ctx.fillRect(-3, -17, 6, 7);
    }
    ctx.beginPath();
    ctx.arc(0, 0, 12, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(0,0,0,0.8)";
    ctx.beginPath();
    ctx.arc(0, 0, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = bright;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }

  /** A bouncing "!" while Claude needs you. */
  private drawAlert(cx: number, y: number, t: number, color: string): void {
    const { ctx } = this;
    const b = Math.abs(Math.sin(t * 5)) * 6;
    ctx.save();
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    ctx.fillRect(cx - 3, y - 24 - b, 6, 16);
    ctx.fillRect(cx - 3, y - 4 - b, 6, 6);
    ctx.restore();
  }

  /** Z z z, drifting up. */
  private drawZzz(x: number, y: number, t: number, color: string): void {
    const { ctx } = this;
    ctx.fillStyle = color;
    ctx.font = `12px ${this.theme.terminal.fontFamily}`;
    ctx.textBaseline = "alphabetic";
    for (let i = 0; i < 3; i++) {
      const p = (t * 0.4 + i / 3) % 1;
      ctx.globalAlpha = Math.sin(p * Math.PI) * 0.8 * this.fade;
      ctx.font = `${10 + p * 8}px ${this.theme.terminal.fontFamily}`;
      ctx.fillText("z", x + p * 18, y - p * 40);
    }
    ctx.globalAlpha = this.fade;
  }

  /** Sound waves toward the side: it is listening to you type. */
  private drawListen(x: number, y: number, t: number, fg: string): void {
    const { ctx } = this;
    ctx.save();
    ctx.strokeStyle = fg;
    ctx.lineWidth = 2;
    for (let i = 0; i < 3; i++) {
      const p = (t * 1.6 + i / 3) % 1;
      ctx.globalAlpha = (1 - p) * this.fade;
      ctx.beginPath();
      ctx.arc(x + 24, y, 6 + p * 18, Math.PI * 0.75, Math.PI * 1.25);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawSparks(dt: number): void {
    const { ctx } = this;
    ctx.fillStyle = this.theme.colors.bright;
    ctx.font = `10px ${this.theme.terminal.fontFamily}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    for (const s of this.sparks) {
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.life -= dt;
      ctx.globalAlpha = Math.max(0, Math.min(1, s.life * 1.5));
      ctx.fillText(s.glyph, s.x, s.y);
    }
    ctx.textAlign = "start";
    ctx.globalAlpha = 1;
    this.sparks = this.sparks.filter((s) => s.life > 0).slice(-60);
  }
}
