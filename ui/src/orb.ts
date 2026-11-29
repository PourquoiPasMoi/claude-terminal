import type { VoiceSource } from "./voice";

/**
 * The orb: a glass bubble full of small bubbles, drawn on a 2D canvas. It
 * breathes while idle, leans in while you type, swirls while Claude works and
 * moves with the voice while it speaks. Under it: the name and a short
 * caption of the latest reply.
 */
export type OrbState = "idle" | "listening" | "thinking" | "offline";

interface Bubble {
  x: number;
  y: number;
  z: number;
  /** Distance from the centre, 0 to 1. */
  r: number;
  size: number;
  kind: number;
  phase: number;
}

interface Ripple {
  born: number;
  power: number;
}

const BUBBLES = 260;
const SPRITE = 96;

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBubbles(): Bubble[] {
  const rnd = random(7);
  const out: Bubble[] = [];
  for (let i = 0; i < BUBBLES; i++) {
    let r: number;
    let lon: number;
    let lat: number;
    if (i < 190) {
      // Three loose ribbons that wind round the ball, like the swirls in glass.
      const k = i % 3;
      const u = Math.floor(i / 3) / 63;
      lon = k * 2.094 + u * 6.0 + rnd() * 0.3;
      lat = Math.sin(u * Math.PI * 2 + k * 1.7) * 1.0 + (rnd() - 0.5) * 0.3;
      r = 0.28 + 0.66 * Math.pow(rnd(), 0.55);
    } else {
      lon = rnd() * Math.PI * 2;
      lat = Math.asin(rnd() * 2 - 1);
      r = Math.cbrt(rnd()) * 0.9;
    }
    out.push({
      x: r * Math.cos(lat) * Math.cos(lon),
      y: r * Math.sin(lat),
      z: r * Math.cos(lat) * Math.sin(lon),
      r,
      size: 0.028 + 0.056 * Math.pow(rnd(), 2.2),
      kind: rnd() < 0.34 ? 1 : rnd() < 0.18 ? 2 : 0,
      phase: rnd() * Math.PI * 2,
    });
  }
  return out;
}

/** One bubble, drawn once and stamped many times. */
function sprite(kind: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = c.height = SPRITE;
  const g = c.getContext("2d")!;
  const m = SPRITE / 2;
  const body = g.createRadialGradient(m * 0.8, m * 0.75, 2, m, m, m);
  if (kind === 1) {
    body.addColorStop(0, "rgba(170,195,255,0.95)");
    body.addColorStop(0.55, "rgba(70,95,230,0.85)");
    body.addColorStop(1, "rgba(34,44,160,0.82)");
  } else if (kind === 2) {
    body.addColorStop(0, "rgba(255,220,250,0.9)");
    body.addColorStop(0.55, "rgba(190,130,255,0.6)");
    body.addColorStop(1, "rgba(110,80,220,0.7)");
  } else {
    body.addColorStop(0, "rgba(200,220,255,0.12)");
    body.addColorStop(0.7, "rgba(160,185,255,0.24)");
    body.addColorStop(0.9, "rgba(228,238,255,0.78)");
    body.addColorStop(1, "rgba(228,238,255,0)");
  }
  g.fillStyle = body;
  g.beginPath();
  g.arc(m, m, m - 1, 0, Math.PI * 2);
  g.fill();
  const glint = (x: number, y: number, r: number, a: number) => {
    const h = g.createRadialGradient(x, y, 0, x, y, r);
    h.addColorStop(0, `rgba(255,255,255,${a})`);
    h.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = h;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  };
  glint(m * 0.68, m * 0.62, m * 0.3, 0.95);
  glint(m * 1.3, m * 1.35, m * 0.18, 0.45);
  return c;
}

export class OrbView {
  readonly el: HTMLElement;
  /** Called when the orb itself is clicked. */
  onTap: () => void = () => {};
  /** The name shown under the orb. */
  private nameEl: HTMLElement;
  private captionEl: HTMLElement;
  private canvas: HTMLCanvasElement;
  private g: CanvasRenderingContext2D;
  private bubbles = makeBubbles();
  private sprites = [sprite(0), sprite(1), sprite(2)];
  private order: number[] = this.bubbles.map((_, i) => i);
  private depth = new Float32Array(BUBBLES);
  private px = new Float32Array(BUBBLES);
  private py = new Float32Array(BUBBLES);
  private ripples: Ripple[] = [];
  private raf = 0;
  private last = 0;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private cx = 0;
  private cy = 0;
  private radius = 100;
  private state: OrbState = "idle";
  private spin = 0.6;
  private amp = 0;
  private lastAmp = 0;
  private energy = 0.12;
  private think = 0;
  private listen = 0;
  private dim = 1;
  private captionAt = 0;
  private spokeAt = 0;
  private watcher: ResizeObserver | null = null;

  constructor(private source: VoiceSource, name: string) {
    this.el = document.createElement("div");
    this.el.className = "orb";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "orb-canvas";
    this.canvas.title = "Click to make it stop talking";
    this.canvas.addEventListener("click", () => this.onTap());
    this.g = this.canvas.getContext("2d")!;
    this.nameEl = document.createElement("div");
    this.nameEl.className = "orb-name";
    this.nameEl.textContent = name;
    this.captionEl = document.createElement("div");
    this.captionEl.className = "orb-caption";
    this.captionEl.setAttribute("aria-live", "polite");
    this.el.append(this.canvas, this.nameEl, this.captionEl);
  }

  setName(name: string): void {
    this.nameEl.textContent = name;
  }

  setState(state: OrbState): void {
    this.state = state;
  }

  /** The latest reply, short, shown under the name for a while. */
  setCaption(text: string): void {
    this.captionEl.textContent = text;
    this.captionAt = performance.now();
    this.captionEl.classList.toggle("show", text.length > 0);
  }

  start(): void {
    if (this.raf) return;
    if (!this.watcher) {
      this.watcher = new ResizeObserver(() => this.resize());
      this.watcher.observe(this.el);
    }
    this.resize();
    this.last = performance.now();
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      this.frame(now);
    };
    this.raf = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** Draw one frame at a given time (seconds), for previews and tests. */
  still(seconds: number): void {
    this.resize();
    this.last = seconds * 1000 - 16;
    for (let i = 0; i < 30; i++) this.frame(seconds * 1000 - 16 * (30 - i));
    this.frame(seconds * 1000);
  }

  private resize(): void {
    const box = this.el.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width));
    const h = Math.max(1, Math.round(box.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.radius = Math.max(40, Math.min(w * 0.3, h * 0.3, 260));
    this.cx = w / 2;
    this.cy = h * 0.44;
    const under = this.cy + this.radius * 1.36;
    this.nameEl.style.top = `${under}px`;
    this.captionEl.style.top = `${under + 30}px`;
  }

  private frame(now: number): void {
    const dt = Math.min(0.05, Math.max(0.001, (now - this.last) / 1000));
    this.last = now;
    const t = now / 1000;
    const speaking = this.source.speaking();
    if (speaking) this.spokeAt = now;
    const level = speaking ? this.source.level() : 0;
    this.amp += (level - this.amp) * 0.4;
    // A sudden rise in loudness sends a ripple out from the edge.
    if (this.amp - this.lastAmp > 0.16 && this.ripples.length < 4) this.ripples.push({ born: t, power: this.amp });
    this.lastAmp = this.amp;

    const thinking = this.state === "thinking";
    const listening = this.state === "listening";
    this.think += ((thinking ? 1 : 0) - this.think) * 0.05;
    this.listen += ((listening ? 1 : 0) - this.listen) * 0.08;
    this.dim += ((this.state === "offline" ? 0.4 : 1) - this.dim) * 0.08;
    const target = speaking ? 0.6 + this.amp * 0.4 : thinking ? 0.55 : listening ? 0.3 : 0.12;
    this.energy += (target - this.energy) * 0.06;
    this.spin += dt * (0.14 + this.think * 0.85 + this.amp * 0.7 + this.listen * 0.12);

    const fade = speaking || now - Math.max(this.captionAt, this.spokeAt) < 9000;
    this.captionEl.classList.toggle("show", fade && this.captionEl.textContent !== "");
    this.nameEl.classList.toggle("on", speaking);

    this.draw(t);
  }

  private draw(t: number): void {
    const g = this.g;
    const { w, h, dpr } = this;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.globalAlpha = this.dim;

    const R = this.radius;
    const amp = this.amp;
    const breath = 0.014 * Math.sin(t * 1.3) + this.listen * 0.025;
    const Rb = R * (1 + breath + amp * 0.07 + this.think * 0.012 * Math.sin(t * 5));
    const cx = this.cx + Math.sin(t * 0.33) * R * 0.03;
    const cy = this.cy + Math.cos(t * 0.27) * R * 0.03 - this.listen * R * 0.025;

    // Glow around the ball, brighter the louder it is.
    const glowR = Rb * (1.55 + amp * 0.35 + this.think * 0.1);
    const glow = g.createRadialGradient(cx, cy, Rb * 0.6, cx, cy, glowR);
    const ga = 0.14 + this.energy * 0.22;
    glow.addColorStop(0, `rgba(130,150,255,${ga})`);
    glow.addColorStop(0.55, `rgba(150,110,255,${ga * 0.4})`);
    glow.addColorStop(1, "rgba(120,140,255,0)");
    g.fillStyle = glow;
    g.fillRect(0, 0, w, h);

    // Ripples travelling out from the edge while it speaks.
    this.ripples = this.ripples.filter((r) => t - r.born < 1.3);
    for (const r of this.ripples) {
      const age = (t - r.born) / 1.3;
      g.strokeStyle = `rgba(170,190,255,${(1 - age) * 0.4 * Math.min(1, r.power + 0.3)})`;
      g.lineWidth = 2 - age;
      g.beginPath();
      g.arc(cx, cy, Rb * (1.02 + age * 0.42), 0, Math.PI * 2);
      g.stroke();
    }

    // While Claude works, a thin ring orbits the ball.
    if (this.think > 0.02) {
      g.save();
      g.translate(cx, cy);
      g.rotate(t * 0.9);
      g.strokeStyle = `rgba(200,215,255,${0.5 * this.think})`;
      g.lineWidth = 1.5;
      g.setLineDash([Rb * 0.18, Rb * 0.12]);
      g.beginPath();
      g.arc(0, 0, Rb * 1.14, 0, Math.PI * 2);
      g.stroke();
      g.restore();
    }

    g.save();
    g.beginPath();
    g.arc(cx, cy, Rb, 0, Math.PI * 2);
    g.clip();

    // The glass itself: pale in the middle, violet and blue toward the edge.
    const body = g.createRadialGradient(cx - Rb * 0.25, cy - Rb * 0.3, Rb * 0.05, cx, cy, Rb);
    body.addColorStop(0, "rgba(238,244,255,0.62)");
    body.addColorStop(0.55, "rgba(185,200,255,0.34)");
    body.addColorStop(0.85, "rgba(140,130,240,0.4)");
    body.addColorStop(1, "rgba(110,90,225,0.6)");
    g.fillStyle = body;
    g.fillRect(cx - Rb, cy - Rb, Rb * 2, Rb * 2);

    this.drawBubbles(t, cx, cy, Rb);

    // Light gathering at the bottom, like a caustic.
    const low = g.createRadialGradient(cx + Rb * 0.1, cy + Rb * 0.78, 0, cx + Rb * 0.1, cy + Rb * 0.78, Rb * 0.7);
    low.addColorStop(0, "rgba(190,225,255,0.38)");
    low.addColorStop(1, "rgba(190,225,255,0)");
    g.fillStyle = low;
    g.fillRect(cx - Rb, cy - Rb, Rb * 2, Rb * 2);

    // The rim: a band of colour that slowly turns (pink, cyan, violet).
    const hue = g.createConicGradient(t * 0.25, cx, cy);
    hue.addColorStop(0, "rgba(255,150,225,0.55)");
    hue.addColorStop(0.22, "rgba(120,225,255,0.5)");
    hue.addColorStop(0.5, "rgba(150,120,255,0.55)");
    hue.addColorStop(0.75, "rgba(255,170,230,0.45)");
    hue.addColorStop(1, "rgba(255,150,225,0.55)");
    g.strokeStyle = hue;
    g.lineWidth = Rb * 0.13;
    g.beginPath();
    g.arc(cx, cy, Rb, 0, Math.PI * 2);
    g.stroke();
    g.restore();

    // Edge and glints on top.
    g.strokeStyle = "rgba(235,242,255,0.55)";
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(cx, cy, Rb - 0.75, 0, Math.PI * 2);
    g.stroke();
    this.glint(cx - Rb * 0.38, cy - Rb * 0.5, Rb * 0.34, Rb * 0.17, -0.62, 0.85);
    this.glint(cx + Rb * 0.42, cy + Rb * 0.46, Rb * 0.14, Rb * 0.06, -0.62, 0.4);
    g.globalAlpha = 1;
  }

  private glint(x: number, y: number, rx: number, ry: number, angle: number, alpha: number): void {
    const g = this.g;
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.scale(1, ry / rx);
    const h = g.createRadialGradient(0, 0, 0, 0, 0, rx);
    h.addColorStop(0, `rgba(255,255,255,${alpha})`);
    h.addColorStop(0.5, `rgba(255,255,255,${alpha * 0.3})`);
    h.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = h;
    g.beginPath();
    g.arc(0, 0, rx, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }

  private drawBubbles(t: number, cx: number, cy: number, R: number): void {
    const g = this.g;
    const amp = this.amp;
    const tilt = 0.35 + Math.sin(t * 0.2) * 0.1;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const twist = 0.5 * Math.sin(t * 0.4) + this.think * Math.sin(t * 1.3) + amp * 0.8;
    const n = this.bubbles.length;
    for (let i = 0; i < n; i++) {
      const b = this.bubbles[i];
      const spin = this.spin + (0.9 - b.r) * twist;
      const cs = Math.cos(spin);
      const sn = Math.sin(spin);
      const push = 1 + amp * 0.16 * (0.5 + 0.5 * Math.sin(t * 14 + b.phase));
      const x1 = (b.x * cs + b.z * sn) * push;
      const z1 = (-b.x * sn + b.z * cs) * push;
      const y1 = b.y * push;
      this.px[i] = cx + x1 * R * 0.92;
      this.py[i] = cy + (y1 * ct - z1 * st) * R * 0.92;
      this.depth[i] = y1 * st + z1 * ct;
    }
    this.order.sort((a, b) => this.depth[a] - this.depth[b]);
    for (const i of this.order) {
      const b = this.bubbles[i];
      const z = this.depth[i];
      const near = (z + 1) / 2;
      let alpha = 0.3 + 0.7 * Math.min(1, Math.max(0, near));
      alpha *= 0.85 + 0.15 * Math.sin(t * (2 + this.think * 4) + b.phase);
      const size = b.size * R * (0.8 + near * 0.5) * (1 + amp * 0.45 * (0.5 + 0.5 * Math.sin(t * 11 + b.phase * 1.7))) * (1 + this.listen * 0.12);
      g.globalAlpha = Math.min(1, alpha) * this.dim;
      g.drawImage(this.sprites[b.kind], this.px[i] - size, this.py[i] - size, size * 2, size * 2);
    }
    g.globalAlpha = this.dim;
  }
}
