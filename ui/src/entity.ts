import type { Activity, ActivityStyle, Form, Theme } from "./theme";

/** Most glyphs the figure can have; how many it uses depends on the model. */
const POINTS = 260;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));
const frac = (n: number) => n - Math.floor(n);

type Vec = [number, number, number];

/** Where glyph number `i` sits in each shape at time `t` (seconds). */
function place(form: Form, i: number, t: number, count = POINTS): Vec {
  const s = Math.min(1, i / (count - 1));
  switch (form) {
    case "sphere": {
      const y = 1 - s * 2;
      const r = Math.sqrt(1 - y * y);
      return [Math.cos(GOLDEN * i) * r, y, Math.sin(GOLDEN * i) * r];
    }
    case "torus": {
      const around = s * Math.PI * 2;
      const tube = frac(i * 0.0817) * Math.PI * 2;
      const ring = 0.7 + Math.cos(tube) * 0.27;
      return [Math.cos(around) * ring, Math.sin(tube) * 0.27, Math.sin(around) * ring];
    }
    case "wave": {
      // A ribbon that ripples like a voice trace while Claude writes.
      const cols = 20;
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = (col / (cols - 1)) * 2 - 1;
      const z = (row / 7) * 0.9 - 0.45;
      const y = Math.sin(x * 5 + t * 6 + row * 0.6) * 0.22 * (0.5 + Math.abs(Math.sin(t * 1.7 + col)));
      return [x, y, z];
    }
    case "cube": {
      const face = i % 6;
      const a = (frac(i * 0.618) * 2 - 1) * 0.62;
      const b = (frac(i * 0.7548) * 2 - 1) * 0.62;
      const side = face % 2 ? 0.62 : -0.62;
      if (face < 2) return [side, a, b];
      if (face < 4) return [a, side, b];
      return [a, b, side];
    }
    case "helix": {
      const strand = i % 2;
      const angle = s * Math.PI * 5 + strand * Math.PI;
      return [Math.cos(angle) * 0.42, s * 1.8 - 0.9, Math.sin(angle) * 0.42];
    }
    case "disc": {
      // Rings that keep travelling outward, like a radar sweep.
      const radius = frac((i % 6) / 6 + t * 0.22) * 0.95 + 0.04;
      const angle = GOLDEN * i;
      return [Math.cos(angle) * radius, 0, Math.sin(angle) * radius];
    }
    case "twin": {
      const y = 1 - s * 2;
      const r = Math.sqrt(1 - y * y);
      const side = i % 2 ? 0.5 : -0.5;
      return [side + Math.cos(GOLDEN * i) * r * 0.42, y * 0.42, Math.sin(GOLDEN * i) * r * 0.42];
    }
    case "page": {
      const cols = 16;
      const col = i % cols;
      const row = Math.floor(i / cols);
      return [(col / (cols - 1)) * 1.3 - 0.65, 0.85 - (row / 9) * 1.7, 0];
    }
  }
}

/**
 * The "operator": a figure made of glyphs. It takes a different shape for
 * each kind of activity, morphing between them, and flinches on every key
 * you press.
 */
export class Entity {
  private ctx: CanvasRenderingContext2D;
  private points: { pos: Vec; glyph: string }[] = [];
  private activity: Activity = "offline";
  private now: ActivityStyle;
  private angle = 0;
  private kick = 0;
  private rings: { r: number; a: number }[] = [];
  private size = { w: 0, h: 0 };
  /** How strong the model is, about 1 (Haiku, low effort) to 5 (Fable, max). */
  private power = 3;
  private shown = 3;
  private bolts: { pts: [number, number][]; a: number }[] = [];

  constructor(
    canvas: HTMLCanvasElement,
    private theme: Theme,
  ) {
    this.ctx = canvas.getContext("2d")!;
    this.now = { ...theme.activities.offline };
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.size = { w: canvas.width, h: canvas.height };
    canvas.style.width = `${canvas.width}px`;
    canvas.style.height = `${canvas.height}px`;
    canvas.width = Math.floor(this.size.w * dpr);
    canvas.height = Math.floor(this.size.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    for (let i = 0; i < POINTS; i++) {
      this.points.push({ pos: place("sphere", i, 0), glyph: this.pick() });
    }
  }

  private pick(): string {
    const glyphs = this.theme.rain.glyphs;
    return glyphs[(Math.random() * glyphs.length) | 0];
  }

  /**
   * Set the model's strength. Stronger models get more glyphs, faster
   * motion, a brighter glow, orbiting rings and, at the top, lightning.
   */
  setPower(power: number): void {
    this.power = Math.max(0.5, Math.min(5, power));
  }

  setActivity(activity: Activity): void {
    this.activity = activity;
  }

  /** A ring that expands outward once, used to mark single events. */
  pulse(): void {
    if (this.rings.length < 4) this.rings.push({ r: 0.25, a: 0.9 });
  }

  /** One key press: the figure jumps and a few glyphs change. */
  poke(): void {
    this.kick = Math.min(0.3, this.kick + 0.11);
    this.angle += 0.09;
    for (let n = 0; n < 9; n++) {
      this.points[(Math.random() * POINTS) | 0].glyph = this.pick();
    }
  }

  draw(time: number, dt: number): void {
    const { ctx, theme } = this;
    const { w, h } = this.size;
    const goal = theme.activities[this.activity];
    const ease = 0.1;
    this.now.spin += (goal.spin - this.now.spin) * ease;
    this.now.scramble += (goal.scramble - this.now.scramble) * ease;
    this.now.radius += (goal.radius - this.now.radius) * ease;
    this.now.alpha += (goal.alpha - this.now.alpha) * ease;
    this.kick *= 0.86;
    this.shown += (this.power - this.shown) * 0.04;
    const power = this.shown;
    const count = Math.round(Math.min(POINTS, 70 + power * 38));

    if (goal.sway) {
      const target = Math.sin(time * goal.spin * 2) * 0.55;
      // Unwind to the nearest full turn, then rock around it.
      const base = Math.round(this.angle / (Math.PI * 2)) * Math.PI * 2;
      this.angle += (base + target - this.angle) * 0.08;
    } else {
      this.angle += this.now.spin * (0.55 + power * 0.18) * dt;
    }

    const color = goal.alert ? theme.colors.alert : theme.colors.fg;
    const bright = goal.alert ? theme.colors.alert : theme.colors.bright;
    const cx = w / 2;
    const cy = h / 2;
    const base = Math.min(w, h) / 2 - 8;
    const breathe = Math.sin(time * 2.2) * 0.025;
    const radius = base * (this.now.radius + breathe) * (1 + this.kick);

    ctx.clearRect(0, 0, w, h);

    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, base);
    glow.addColorStop(0, color);
    glow.addColorStop(1, "transparent");
    ctx.globalAlpha = (0.03 + power * 0.025 + this.kick * 0.5) * this.now.alpha;
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    const cosY = Math.cos(this.angle);
    const sinY = Math.sin(this.angle);
    const tilt = goal.form === "disc" ? 1.0 : 0.38;
    const cosX = Math.cos(tilt);
    const sinX = Math.sin(tilt);
    // While reading, one row of the page lights up after another.
    const scanRow = goal.form === "page" ? Math.floor(time * 7) % 10 : -1;

    ctx.font = `11px ${theme.terminal.fontFamily}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const project = (v: Vec): [number, number, number] => {
      const x = v[0] * cosY + v[2] * sinY;
      const z0 = -v[0] * sinY + v[2] * cosY;
      const y = v[1] * cosX - z0 * sinX;
      const z = v[1] * sinX + z0 * cosX;
      return [cx + x * radius, cy + y * radius, Math.min(1, Math.max(0, (z + 1) / 2))];
    };
    const screen: [number, number][] = [];

    for (let i = 0; i < POINTS; i++) {
      const p = this.points[i];
      // Glyphs past the model's count gather in the middle, unseen.
      if (i >= count) {
        p.pos[0] *= 0.9;
        p.pos[1] *= 0.9;
        p.pos[2] *= 0.9;
        continue;
      }
      const to = place(goal.form, i, time, count);
      p.pos[0] += (to[0] - p.pos[0]) * 0.14;
      p.pos[1] += (to[1] - p.pos[1]) * 0.14;
      p.pos[2] += (to[2] - p.pos[2]) * 0.14;
      if (Math.random() < this.now.scramble) p.glyph = this.pick();

      const x = p.pos[0] * cosY + p.pos[2] * sinY;
      const z0 = -p.pos[0] * sinY + p.pos[2] * cosY;
      const y = p.pos[1] * cosX - z0 * sinX;
      const z = p.pos[1] * sinX + z0 * cosX;
      const depth = Math.min(1, Math.max(0, (z + 1) / 2));
      const lit = scanRow >= 0 && Math.floor(i / 16) === scanRow;
      ctx.globalAlpha = (lit ? 1 : 0.14 + 0.86 * depth * depth) * this.now.alpha;
      ctx.fillStyle = lit || depth > 0.9 ? bright : color;
      ctx.fillText(p.glyph, cx + x * radius, cy + y * radius);
      if (depth > 0.5) screen.push([cx + x * radius, cy + y * radius]);
    }

    // Orbits: one ring of glyphs from Sonnet up, two for Opus, three for Fable.
    const orbits = Math.max(0, Math.floor(power - 1));
    for (let k = 0; k < orbits; k++) {
      const glyphs = 10 + k * 4;
      const tiltA = 0.9 + k * 0.75;
      const speed = (0.5 + power * 0.22) * (k % 2 ? -1 : 1);
      const ring = 1.18 + k * 0.12;
      for (let j = 0; j < glyphs; j++) {
        const a = time * speed + (j / glyphs) * Math.PI * 2;
        const v: Vec = [Math.cos(a) * ring, Math.sin(a) * ring * Math.sin(tiltA), Math.sin(a) * ring * Math.cos(tiltA)];
        const [sx, sy, depth] = project(v);
        ctx.globalAlpha = (0.12 + 0.6 * depth) * this.now.alpha * Math.min(1, power - 1 - k);
        ctx.fillStyle = depth > 0.75 ? bright : color;
        ctx.fillText(this.points[(j * 7 + k * 13) % count].glyph, sx, sy);
      }
    }

    // Lightning between glyphs for the strongest models.
    if (power > 3.4 && screen.length > 2 && Math.random() < (power - 3.4) * 0.05 * (0.6 + this.now.spin)) {
      const from = screen[(Math.random() * screen.length) | 0];
      const to = screen[(Math.random() * screen.length) | 0];
      const pts: [number, number][] = [from];
      for (let s = 1; s < 5; s++) {
        const f = s / 5;
        pts.push([
          from[0] + (to[0] - from[0]) * f + (Math.random() - 0.5) * 14,
          from[1] + (to[1] - from[1]) * f + (Math.random() - 0.5) * 14,
        ]);
      }
      pts.push(to);
      this.bolts.push({ pts, a: 1 });
    }
    ctx.strokeStyle = bright;
    ctx.lineWidth = 1;
    for (const bolt of this.bolts) {
      ctx.globalAlpha = bolt.a * 0.8 * this.now.alpha;
      ctx.beginPath();
      bolt.pts.forEach(([x, y], n) => (n ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.stroke();
      bolt.a -= dt * 6;
    }
    this.bolts = this.bolts.filter((bolt) => bolt.a > 0);

    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    for (const ring of this.rings) {
      ctx.globalAlpha = ring.a * 0.6;
      ctx.beginPath();
      ctx.arc(cx, cy, base * ring.r, 0, Math.PI * 2);
      ctx.stroke();
      ring.r += dt * 1.1;
      ring.a -= dt * 1.2;
    }
    this.rings = this.rings.filter((ring) => ring.a > 0);
    ctx.globalAlpha = 1;
  }
}
