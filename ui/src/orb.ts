import type { VoiceSource } from "./voice";

/**
 * The orb: a living mesh sphere in the theme's colour, drawn on a 2D canvas.
 * A geodesic lattice of glowing nodes surrounds a heart that beats (a double
 * beat with a random rhythm, now and then a skipped or an extra one) while the
 * whole thing breathes on its own uneven rhythm. Every state moves differently:
 * calm when idle, leaning toward the prompt while you type, scanning rings and
 * data pulses while Claude thinks, waves of light while it writes, amplitude
 * driven while it speaks, a slow amber heartbeat when it needs you, a red glitch
 * when something fails. Under it: the name and a short caption of the latest reply.
 */
export type OrbState = "idle" | "listening" | "thinking" | "writing" | "tool" | "waiting" | "offline";

type RGB = [number, number, number];

interface Mesh {
  /** Unit vertices, three numbers each. */
  v: Float32Array;
  /** Edges as pairs of vertex numbers. */
  e: Uint16Array;
  count: number;
  edges: number;
  neighbours: number[][];
  phase: Float32Array;
}

interface Beat {
  at: number;
  power: number;
}

interface Wave {
  /** Where it starts, in view space (a unit vector). */
  o: [number, number, number];
  born: number;
  speed: number;
  power: number;
}

interface Pulse {
  from: number;
  to: number;
  t: number;
  speed: number;
  hops: number;
}

interface Ripple {
  born: number;
  power: number;
}

/** What each state looks like. The orb eases from one set to the next. */
interface Look {
  /** Turning speed, radians per second. */
  spin: number;
  /** Seconds between heartbeats. */
  period: number;
  /** How hard the heart beats. */
  beat: number;
  /** How uneven the rhythm is, 0 to 1. */
  irregular: number;
  /** Breaths per second, and how deep. */
  breathRate: number;
  breathDepth: number;
  /** How much the mesh wobbles. */
  wobble: number;
  /** Flickering lines, 0 to 1. */
  flicker: number;
  /** Brightness of the glow and the nodes. */
  glow: number;
  /** Scanning rings, 0 to 1. */
  scan: number;
  /** Data pulses per second. */
  pulses: number;
  /** Waves of light per second. */
  waves: number;
  /** Mesh size (below 1 it draws in). */
  tight: number;
  /** Lean toward the prompt box. */
  lean: number;
  /** 0 theme colour, 1 the alert colour. */
  alert: number;
  /** Overall brightness. */
  dim: number;
}

const LOOKS: Record<OrbState, Look> = {
  idle: { spin: 0.12, period: 1.15, beat: 0.8, irregular: 0.1, breathRate: 0.2, breathDepth: 0.024, wobble: 1, flicker: 0, glow: 0.2, scan: 0, pulses: 0.5, waves: 0.25, tight: 1, lean: 0, alert: 0, dim: 1 },
  listening: { spin: 0.08, period: 0.9, beat: 1, irregular: 0.12, breathRate: 0.27, breathDepth: 0.02, wobble: 0.7, flicker: 0, glow: 0.4, scan: 0, pulses: 0.8, waves: 0.7, tight: 0.94, lean: 1, alert: 0, dim: 1 },
  thinking: { spin: 0.55, period: 0.6, beat: 1, irregular: 0.32, breathRate: 0.36, breathDepth: 0.012, wobble: 1.4, flicker: 0.4, glow: 0.62, scan: 1, pulses: 10, waves: 0.8, tight: 1, lean: 0, alert: 0, dim: 1 },
  writing: { spin: 0.3, period: 0.72, beat: 0.9, irregular: 0.14, breathRate: 0.3, breathDepth: 0.014, wobble: 1, flicker: 0, glow: 0.56, scan: 0.12, pulses: 3, waves: 1.7, tight: 1, lean: 0, alert: 0, dim: 1 },
  tool: { spin: 0.85, period: 0.66, beat: 1, irregular: 0.18, breathRate: 0.3, breathDepth: 0.012, wobble: 1.1, flicker: 0.14, glow: 0.62, scan: 0.85, pulses: 6, waves: 1.2, tight: 1, lean: 0, alert: 0, dim: 1 },
  waiting: { spin: 0.05, period: 1.5, beat: 1.45, irregular: 0.03, breathRate: 0.16, breathDepth: 0.018, wobble: 0.5, flicker: 0, glow: 0.52, scan: 0, pulses: 0.2, waves: 0, tight: 1, lean: 0, alert: 1, dim: 1 },
  offline: { spin: 0.03, period: 2.5, beat: 0.4, irregular: 0.2, breathRate: 0.1, breathDepth: 0.01, wobble: 0.4, flicker: 0, glow: 0.06, scan: 0, pulses: 0, waves: 0, tight: 1, lean: 0, alert: 0, dim: 0.4 },
};

const RED: RGB = [255, 77, 77];
const SPEAK_SHARE = 1;

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A geodesic sphere: twelve points, split `levels` times. */
function makeMesh(levels: number, seed: number): Mesh {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts: number[][] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ];
  let faces: number[][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  const norm = (p: number[]) => {
    const l = Math.hypot(p[0], p[1], p[2]);
    return [p[0] / l, p[1] / l, p[2] / l];
  };
  verts = verts.map(norm);
  for (let level = 0; level < levels; level++) {
    const cache = new Map<number, number>();
    const mid = (a: number, b: number) => {
      const key = Math.min(a, b) * 100000 + Math.max(a, b);
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      const m = norm([(verts[a][0] + verts[b][0]) / 2, (verts[a][1] + verts[b][1]) / 2, (verts[a][2] + verts[b][2]) / 2]);
      verts.push(m);
      cache.set(key, verts.length - 1);
      return verts.length - 1;
    };
    const next: number[][] = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  const seen = new Set<number>();
  const pairs: number[] = [];
  const neighbours: number[][] = verts.map(() => []);
  for (const [a, b, c] of faces) {
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      const key = Math.min(p, q) * 100000 + Math.max(p, q);
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push(p, q);
      neighbours[p].push(q);
      neighbours[q].push(p);
    }
  }
  const rnd = random(seed);
  const phase = new Float32Array(verts.length);
  for (let i = 0; i < phase.length; i++) phase[i] = rnd() * Math.PI * 2;
  const v = new Float32Array(verts.length * 3);
  verts.forEach((p, i) => v.set(p, i * 3));
  return { v, e: Uint16Array.from(pairs), count: verts.length, edges: pairs.length / 2, neighbours, phase };
}

/** Cheap hash to 0..1. */
function hash(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Smooth wandering value between about -1 and 1. */
function drift(x: number): number {
  return (Math.sin(x) + Math.sin(x * 2.31 + 1.7) * 0.6 + Math.sin(x * 4.77 + 4.1) * 0.3) / 1.9;
}

function mix(a: RGB, b: RGB, k: number): RGB {
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

function rgba(c: RGB, a: number): string {
  return `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}

function readColour(style: CSSStyleDeclaration, name: string, fallback: RGB): RGB {
  const raw = style.getPropertyValue(name).trim();
  if (!raw) return fallback;
  if (raw.startsWith("#")) {
    const h = raw.length === 4 ? [...raw.slice(1)].map((c) => c + c).join("") : raw.slice(1, 7);
    const n = parseInt(h, 16);
    return Number.isNaN(n) ? fallback : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const parts = raw.split(/[ ,]+/).map(Number);
  return parts.length >= 3 && parts.every((n) => Number.isFinite(n)) ? [parts[0], parts[1], parts[2]] : fallback;
}

const BANDS = 9;

export class OrbView {
  readonly el: HTMLElement;
  /** Called when the orb itself is clicked. */
  onTap: () => void = () => {};
  /** Called when the TALK button is pressed. */
  onTalk: () => void = () => {};
  private talkEl: HTMLButtonElement;
  private talkLabel: HTMLElement;
  /** The name shown under the orb. */
  private nameEl: HTMLElement;
  private captionEl: HTMLElement;
  private canvas: HTMLCanvasElement;
  private g: CanvasRenderingContext2D;
  private outer = makeMesh(2, 11);
  private inner = makeMesh(1, 5);
  private ox = new Float32Array(this.outer.count);
  private oy = new Float32Array(this.outer.count);
  private oz = new Float32Array(this.outer.count);
  private vx = new Float32Array(this.outer.count);
  private vy = new Float32Array(this.outer.count);
  private vz = new Float32Array(this.outer.count);
  private flash = new Float32Array(this.outer.count);
  private ix = new Float32Array(this.inner.count);
  private iy = new Float32Array(this.inner.count);
  private iz = new Float32Array(this.inner.count);
  private beats: Beat[] = [];
  private nextBeat = -1;
  private waves: Wave[] = [];
  private pulses: Pulse[] = [];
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
  private look: Look = { ...LOOKS.idle };
  private spin = 0.6;
  private breathPhase = Math.random() * 6;
  private amp = 0;
  private lastAmp = 0;
  private glitchUntil = 0;
  private errorMix = 0;
  private captionAt = 0;
  private spokeAt = 0;
  private speak = 0;
  private colour: RGB = [53, 240, 112];
  private alertColour: RGB = [255, 181, 61];
  private frames = 0;
  private calm = false;
  private watcher: ResizeObserver | null = null;
  private bands: Path2D[] = [];

  constructor(private source: VoiceSource, name: string) {
    this.el = document.createElement("div");
    this.el.className = "orb";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "orb-canvas";
    this.canvas.title = "Click to talk, or to make it stop talking";
    this.canvas.addEventListener("click", () => this.onTap());
    this.g = this.canvas.getContext("2d")!;
    this.nameEl = document.createElement("div");
    this.nameEl.className = "orb-name";
    this.nameEl.textContent = name;
    this.captionEl = document.createElement("div");
    this.captionEl.className = "orb-caption";
    this.captionEl.setAttribute("aria-live", "polite");
    this.talkEl = document.createElement("button");
    this.talkEl.type = "button";
    this.talkEl.className = "orb-talk";
    this.talkEl.innerHTML =
      '<svg viewBox="0 0 12 14"><path d="M4 2.5a2 2 0 0 1 4 0v4a2 2 0 0 1-4 0z"/><path d="M1.5 6.5a4.5 4.5 0 0 0 9 0M6 11v2.5"/></svg><span></span>';
    this.talkLabel = this.talkEl.querySelector("span")!;
    this.talkEl.addEventListener("click", () => this.onTalk());
    this.setTalk("off");
    this.el.append(this.canvas, this.nameEl, this.captionEl, this.talkEl);
    this.calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  setName(name: string): void {
    this.nameEl.textContent = name;
  }

  setState(state: OrbState): void {
    this.state = state;
  }

  /** Something failed: a short red glitch. */
  glitch(): void {
    this.glitchUntil = this.last / 1000 + 0.8;
  }

  /** The microphone button: ready, listening to you, or writing down what you said. */
  setTalk(state: "off" | "listening" | "writing", note = ""): void {
    this.talkEl.dataset.state = state;
    this.talkLabel.textContent =
      note || (state === "listening" ? "LISTENING · TAP TO SEND" : state === "writing" ? "WRITING IT DOWN…" : "TALK");
    this.talkEl.title =
      state === "listening"
        ? "Speak now. It sends by itself when you pause, or tap to send now (Esc cancels)"
        : "Talk to Claude (Ctrl+Shift+M)";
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
    this.readTheme();
    this.last = performance.now();
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      if (document.hidden) {
        this.last = now;
        return;
      }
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
    this.readTheme();
    this.last = (seconds - 2.4) * 1000;
    for (let i = 0; i < 150; i++) this.frame((seconds - 2.4) * 1000 + i * 16);
  }

  private readTheme(): void {
    const style = getComputedStyle(document.documentElement);
    this.colour = readColour(style, "--fg-rgb", this.colour);
    this.alertColour = readColour(style, "--alert", this.alertColour);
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
    this.radius = Math.max(40, Math.min(w * 0.28, h * 0.28, 250));
    this.cx = w / 2;
    this.cy = h * 0.44;
    const under = this.cy + this.radius * 1.46;
    this.nameEl.style.top = `${under}px`;
    this.captionEl.style.top = `${under + 30}px`;
    // Never over the TALK button at the bottom.
    this.captionEl.style.maxHeight = `${Math.max(20, h - (under + 30) - 64)}px`;
  }

  private frame(now: number): void {
    const dt = Math.min(0.05, Math.max(0.001, (now - this.last) / 1000));
    this.last = now;
    const t = now / 1000;
    if (++this.frames % 120 === 0) this.readTheme();

    const speaking = this.source.speaking();
    if (speaking) this.spokeAt = now;
    const level = speaking ? this.source.level() : 0;
    this.amp += (level - this.amp) * 0.4;
    this.speak += ((speaking ? SPEAK_SHARE : 0) - this.speak) * (1 - Math.exp(-dt * 6));
    // A sudden rise in loudness sends a wave across the mesh and a ring off the edge.
    if (this.amp - this.lastAmp > 0.16) {
      if (this.ripples.length < 4) this.ripples.push({ born: t, power: this.amp });
      this.addWave(t, 0.5 + this.amp * 0.5);
    }
    this.lastAmp = this.amp;

    // Ease every setting toward the current state's look.
    const target = LOOKS[this.state];
    const k = 1 - Math.exp(-dt * 2.6);
    const look = this.look;
    for (const key of Object.keys(target) as (keyof Look)[]) look[key] += (target[key] - look[key]) * k;
    this.errorMix += ((t < this.glitchUntil ? 1 : 0) - this.errorMix) * (1 - Math.exp(-dt * 14));

    const slow = this.calm ? 0.4 : 1;
    this.spin += dt * (look.spin + this.speak * 0.35 + this.amp * 0.5) * slow;
    const fade = speaking || now - Math.max(this.captionAt, this.spokeAt) < 9000;
    this.captionEl.classList.toggle("show", fade && this.captionEl.textContent !== "");
    this.nameEl.classList.toggle("on", speaking);

    this.schedule(t, dt, speaking);
    this.draw(t, dt);
  }

  private addWave(t: number, power: number): void {
    if (this.waves.length >= 7) this.waves.shift();
    const a = Math.random() * Math.PI * 2;
    const z = 0.15 + Math.random() * 0.85;
    const r = Math.sqrt(1 - z * z);
    this.waves.push({ o: [Math.cos(a) * r, Math.sin(a) * r, z], born: t, speed: 1.6 + Math.random() * 1.1, power });
  }

  /** Heartbeats, waves and data pulses: the things that happen at random. */
  private schedule(t: number, dt: number, speaking: boolean): void {
    const look = this.look;
    // The heart: a lub and a dub, then a pause that is never quite the same.
    if (this.nextBeat < 0) this.nextBeat = t + 0.25;
    if (t >= this.nextBeat) {
      const hard = look.beat + this.speak * 0.4 + this.amp * 0.3;
      const strength = hard * (0.85 + Math.random() * 0.3);
      this.beats.push({ at: this.nextBeat, power: strength });
      this.beats.push({ at: this.nextBeat + 0.16 + Math.random() * 0.08, power: strength * (0.5 + Math.random() * 0.25) });
      let period = look.period * (1 - this.speak * 0.22);
      period *= 1 + (Math.random() - 0.5) * 2 * look.irregular;
      const roll = Math.random();
      if (roll < 0.045 + look.irregular * 0.1) period *= 1.7;
      else if (roll > 0.955 - look.irregular * 0.1) period *= 0.5;
      this.nextBeat += Math.max(0.28, period);
      if (this.nextBeat < t) this.nextBeat = t + 0.3;
    }
    this.beats = this.beats.filter((b) => t - b.at < 1.3);

    const rate = (n: number) => Math.random() < n * dt * (this.calm ? 0.5 : 1);
    if (rate(look.waves)) this.addWave(t, 0.45 + Math.random() * 0.4);
    this.waves = this.waves.filter((w) => t - w.born < 3.2);
    if (rate(look.pulses + (speaking ? this.amp * 6 : 0)) && this.pulses.length < 28) {
      const from = Math.floor(Math.random() * this.outer.count);
      const list = this.outer.neighbours[from];
      this.pulses.push({ from, to: list[Math.floor(Math.random() * list.length)], t: 0, speed: 1.6 + Math.random() * 1.8, hops: 3 + Math.floor(Math.random() * 6) });
    }
    for (const p of this.pulses) {
      p.t += dt * p.speed;
      if (p.t >= 1) {
        const list = this.outer.neighbours[p.to].filter((n) => n !== p.from);
        p.from = p.to;
        p.to = list[Math.floor(Math.random() * list.length)];
        p.t -= 1;
        p.hops--;
      }
    }
    this.pulses = this.pulses.filter((p) => p.hops > 0);
  }

  /** How hard the heart is beating right now, 0 to about 1.6. */
  private heartLevel(t: number): number {
    let sum = 0;
    for (const b of this.beats) {
      const age = t - b.at;
      if (age < 0) continue;
      sum += b.power * (age < 0.045 ? age / 0.045 : Math.exp(-(age - 0.045) / 0.15));
    }
    return Math.min(1.6, sum);
  }

  private draw(t: number, dt: number): void {
    const g = this.g;
    const { w, h, dpr } = this;
    const look = this.look;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.globalCompositeOperation = "source-over";
    g.clearRect(0, 0, w, h);
    g.globalAlpha = look.dim;

    // Colour: the theme's, leaning to its alert colour when it needs you, red on a failure.
    const col = mix(mix(this.colour, this.alertColour, Math.min(1, look.alert)), RED, this.errorMix);
    const hot = mix(col, [255, 255, 255], 0.72);

    const R = this.radius;
    const heart = this.heartLevel(t);
    const slow = this.calm ? 0.4 : 1;
    // Breathing: its own uneven rhythm, deeper and shallower at random.
    this.breathPhase += dt * Math.PI * 2 * look.breathRate * (1 + 0.45 * drift(t * 0.13)) * slow;
    const breathing = (Math.sin(this.breathPhase) + 0.3 * Math.sin(this.breathPhase * 2 + 1.1)) / 1.3;
    const depth = look.breathDepth * (1 + 0.5 * drift(t * 0.07 + 3));
    const amp = this.amp;
    const wild = this.errorMix;
    const Rb = R * (1 + breathing * depth + heart * 0.014 + amp * 0.06) * (1 - (1 - look.tight) * 0.6);

    // The whole body drifts a little; on a failure it shakes.
    const shake = this.calm ? 0 : wild * R * 0.05;
    const jitter = this.calm ? 0 : R * 0.004 * (0.4 + look.flicker + this.speak * 0.5);
    const cx = this.cx + Math.sin(t * 0.33) * R * 0.03 + drift(t * 9) * jitter + (Math.random() - 0.5) * shake;
    const cy = this.cy + Math.cos(t * 0.27) * R * 0.03 + drift(t * 8 + 2) * jitter + look.lean * R * 0.05 + (Math.random() - 0.5) * shake;

    // Glow around everything, pushed out a little by each heartbeat.
    const glowR = Rb * (1.5 + heart * 0.07 + amp * 0.3);
    const ga = 0.07 + look.glow * 0.17 + heart * 0.04 + amp * 0.16;
    g.globalCompositeOperation = "lighter";
    const halo = g.createRadialGradient(cx, cy, Rb * 0.3, cx, cy, glowR);
    halo.addColorStop(0, rgba(col, ga * 0.9));
    halo.addColorStop(0.6, rgba(col, ga * 0.32));
    halo.addColorStop(1, rgba(col, 0));
    g.fillStyle = halo;
    g.fillRect(0, 0, w, h);

    // Rings off the edge while it speaks.
    this.ripples = this.ripples.filter((r) => t - r.born < 1.3);
    for (const r of this.ripples) {
      const age = (t - r.born) / 1.3;
      g.strokeStyle = rgba(col, (1 - age) * 0.5 * Math.min(1, r.power + 0.3));
      g.lineWidth = 1.6 - age;
      g.beginPath();
      g.arc(cx, cy, Rb * (1.04 + age * 0.4), 0, Math.PI * 2);
      g.stroke();
    }

    this.drawHeart(t, cx, cy, Rb, col, hot, heart);
    this.drawInner(t, cx, cy, Rb, col, heart);
    this.drawOuter(t, cx, cy, Rb, col, hot, heart);
    if (look.scan > 0.02) this.drawScan(t, cx, cy, Rb, col, hot);

    // The rim: a thin bright edge, brighter with the voice.
    g.lineWidth = 1;
    g.strokeStyle = rgba(col, 0.14 + this.speak * 0.12 + amp * 0.55 + heart * 0.05);
    g.beginPath();
    g.arc(cx, cy, Rb * 1.005, 0, Math.PI * 2);
    g.stroke();
    if (amp > 0.03) {
      g.lineWidth = 3;
      g.strokeStyle = rgba(hot, amp * 0.25);
      g.beginPath();
      g.arc(cx, cy, Rb * 1.012, 0, Math.PI * 2);
      g.stroke();
    }

    g.globalCompositeOperation = "source-over";
    g.globalAlpha = 1;
  }

  /** The heart: a hot core and a ring that leaves it with every beat. */
  private drawHeart(t: number, cx: number, cy: number, Rb: number, col: RGB, hot: RGB, heart: number): void {
    const g = this.g;
    const amp = this.amp;
    const base = Rb * (0.1 + this.look.glow * 0.04);
    const core = base * (1 + heart * 0.55 + amp * 0.6);
    const reach = core * (3.4 + heart * 1.2);
    const bloom = g.createRadialGradient(cx, cy, 0, cx, cy, reach);
    const a = 0.34 + this.look.glow * 0.3 + heart * 0.22;
    bloom.addColorStop(0, rgba(hot, Math.min(1, a + 0.35)));
    bloom.addColorStop(0.22, rgba(col, a * 0.7));
    bloom.addColorStop(1, rgba(col, 0));
    g.fillStyle = bloom;
    g.beginPath();
    g.arc(cx, cy, reach, 0, Math.PI * 2);
    g.fill();

    // A ring runs from the heart to the surface on each strong beat.
    for (const b of this.beats) {
      const age = t - b.at;
      if (age < 0 || age > 1 || b.power < 0.45) continue;
      const k = age / 1;
      g.strokeStyle = rgba(col, (1 - k) * (1 - k) * 0.4 * Math.min(1, b.power));
      g.lineWidth = 1.5 * (1 - k) + 0.4;
      g.beginPath();
      g.arc(cx, cy, core * 1.2 + k * (Rb * 0.97 - core * 1.2), 0, Math.PI * 2);
      g.stroke();
    }

    // The hot centre, a little uneven like something alive.
    const rx = core * (1 + 0.06 * drift(t * 3));
    const ry = core * (1 + 0.06 * drift(t * 3.4 + 1));
    const centre = g.createRadialGradient(cx, cy, 0, cx, cy, Math.max(rx, ry));
    centre.addColorStop(0, rgba(hot, 1));
    centre.addColorStop(0.55, rgba(hot, 0.8));
    centre.addColorStop(1, rgba(col, 0.1));
    g.fillStyle = centre;
    g.beginPath();
    g.ellipse(cx, cy, rx, ry, t * 0.2, 0, Math.PI * 2);
    g.fill();
  }

  /** A small mesh around the heart, turning the other way. */
  private drawInner(t: number, cx: number, cy: number, Rb: number, col: RGB, heart: number): void {
    const g = this.g;
    const m = this.inner;
    const size = Rb * (0.3 + heart * 0.03 + this.amp * 0.08);
    const spin = -this.spin * 1.7;
    const cs = Math.cos(spin);
    const sn = Math.sin(spin);
    const tilt = 0.6 + Math.sin(t * 0.3) * 0.2;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    for (let i = 0; i < m.count; i++) {
      const x = m.v[i * 3];
      const y = m.v[i * 3 + 1];
      const z = m.v[i * 3 + 2];
      const x1 = x * cs + z * sn;
      const z1 = -x * sn + z * cs;
      this.ix[i] = cx + x1 * size;
      this.iy[i] = cy + (y * ct - z1 * st) * size;
      this.iz[i] = y * st + z1 * ct;
    }
    g.lineWidth = 0.8;
    for (let band = 0; band < 3; band++) {
      g.beginPath();
      for (let e = 0; e < m.edges; e++) {
        const a = m.e[e * 2];
        const b = m.e[e * 2 + 1];
        const near = (this.iz[a] + this.iz[b]) / 2;
        if (Math.min(2, Math.max(0, Math.floor((near + 1) * 1.5))) !== band) continue;
        g.moveTo(this.ix[a], this.iy[a]);
        g.lineTo(this.ix[b], this.iy[b]);
      }
      g.strokeStyle = rgba(col, 0.1 + band * 0.1 + heart * 0.05);
      g.stroke();
    }
  }

  /** The outer lattice: lines, glowing nodes, travelling pulses. */
  private drawOuter(t: number, cx: number, cy: number, Rb: number, col: RGB, hot: RGB, heart: number): void {
    const g = this.g;
    const m = this.outer;
    const look = this.look;
    const amp = this.amp;
    const n = m.count;
    const tilt = 0.32 + Math.sin(t * 0.21) * 0.1;
    const roll = Math.sin(t * 0.17) * 0.12;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    const cs = Math.cos(this.spin);
    const sn = Math.sin(this.spin);
    const glitch = this.errorMix;

    // Where every vertex is: turned, pushed by the breath, the heart, the voice and random wobble.
    for (let i = 0; i < n; i++) {
      const x = m.v[i * 3];
      const y = m.v[i * 3 + 1];
      const z = m.v[i * 3 + 2];
      const ph = m.phase[i];
      const x1 = x * cs + z * sn;
      const z1 = -x * sn + z * cs;
      const y1 = y * ct - z1 * st;
      const z2 = y * st + z1 * ct;
      const x2 = x1 * cr - y1 * sr;
      const y2 = x1 * sr + y1 * cr;
      this.vx[i] = x2;
      this.vy[i] = y2;
      this.vz[i] = z2;
      let f = 0;
      for (const w of this.waves) {
        const age = t - w.born;
        const dist = Math.acos(Math.max(-1, Math.min(1, x2 * w.o[0] + y2 * w.o[1] + z2 * w.o[2])));
        const d = (dist - age * w.speed) / 0.34;
        f += w.power * Math.exp(-d * d) * Math.max(0, 1 - age / 3.2);
      }
      f += heart * 0.18 * (0.4 + 0.6 * Math.max(0, z2));
      f += amp * 0.5 * (0.5 + 0.5 * Math.sin(t * 13 + ph * 1.7));
      if (glitch > 0.05) f += glitch * (hash(i + Math.floor(t * 20)) > 0.7 ? 1.2 : 0);
      f = Math.min(1.15, f);
      this.flash[i] = f;
      const wobble = (0.02 * drift(t * 0.7 + ph * 3.1) * drift(t * 0.43 + ph * 1.9) + 0.012 * drift(t * 2.1 + ph)) * look.wobble;
      const push = 1 + wobble + f * 0.03 + heart * 0.02 + amp * 0.1 * Math.sin(t * 15 + ph * 2.1);
      const persp = 1 / (1 - z2 * 0.1);
      this.ox[i] = cx + x2 * push * Rb * persp;
      this.oy[i] = cy + y2 * push * Rb * persp + look.lean * Rb * 0.04 * (y2 + 1);
      this.oz[i] = z2;
    }

    // Lines, grouped by brightness so they go down in a few strokes.
    if (this.bands.length === 0) this.bands = Array.from({ length: BANDS }, () => new Path2D());
    const paths = this.bands.map(() => new Path2D());
    const flick = look.flicker;
    const stamp = Math.floor(t * 11);
    for (let e = 0; e < m.edges; e++) {
      const a = m.e[e * 2];
      const b = m.e[e * 2 + 1];
      const near = ((this.oz[a] + this.oz[b]) / 2 + 1) / 2;
      let level = 0.1 + 0.62 * near * near + (this.flash[a] + this.flash[b]) * 0.5;
      if (flick > 0.02 && hash(e * 3.7 + stamp) < flick * 0.55) level *= 0.15;
      const band = Math.max(0, Math.min(BANDS - 1, Math.floor(level * BANDS * 0.78)));
      paths[band].moveTo(this.ox[a], this.oy[a]);
      paths[band].lineTo(this.ox[b], this.oy[b]);
    }
    for (let b = 0; b < BANDS; b++) {
      const s = (b + 0.5) / BANDS;
      g.lineWidth = 0.7 + s * 0.9;
      g.strokeStyle = rgba(s > 0.7 ? mix(col, hot, (s - 0.7) * 1.6) : col, 0.06 + s * 0.8);
      g.stroke(paths[b]);
    }

    // Nodes.
    for (let i = 0; i < n; i++) {
      const near = (this.oz[i] + 1) / 2;
      const f = this.flash[i];
      const a = (0.22 + 0.62 * near) * (0.7 + look.glow * 0.5) + f * 0.9;
      const size = (1 + near * 1.3 + f * 1.6) * (Rb / 170 + 0.5);
      if (f > 0.25) {
        g.fillStyle = rgba(col, Math.min(0.32, f * 0.22));
        g.beginPath();
        g.arc(this.ox[i], this.oy[i], size * 2.5, 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = rgba(f > 0.45 ? hot : col, a);
      g.beginPath();
      g.arc(this.ox[i], this.oy[i], size, 0, Math.PI * 2);
      g.fill();
    }

    // Pulses running along the lines.
    for (const p of this.pulses) {
      const x = this.ox[p.from] + (this.ox[p.to] - this.ox[p.from]) * p.t;
      const y = this.oy[p.from] + (this.oy[p.to] - this.oy[p.from]) * p.t;
      const tail = Math.max(0, p.t - 0.35);
      const tx = this.ox[p.from] + (this.ox[p.to] - this.ox[p.from]) * tail;
      const ty = this.oy[p.from] + (this.oy[p.to] - this.oy[p.from]) * tail;
      const k = (this.oz[p.from] + 1) / 2;
      g.strokeStyle = rgba(hot, 0.55 * (0.4 + k));
      g.lineWidth = 1.6;
      g.beginPath();
      g.moveTo(tx, ty);
      g.lineTo(x, y);
      g.stroke();
      g.fillStyle = rgba(hot, 0.95);
      g.beginPath();
      g.arc(x, y, 2.4 * (0.6 + k * 0.7), 0, Math.PI * 2);
      g.fill();
    }
  }

  /** Two rings that turn around the sphere with a bright arc running along each. */
  private drawScan(t: number, cx: number, cy: number, Rb: number, col: RGB, hot: RGB): void {
    const g = this.g;
    const amt = this.look.scan;
    const rings = [
      { r: 1.2, tx: 1.15, tz: 0.35, sp: 0.9 },
      { r: 1.32, tx: 0.55, tz: -0.7, sp: -0.65 },
    ];
    const segs = 56;
    rings.forEach((ring, k) => {
      const head = t * ring.sp * 2.2 + k * 2;
      const ctx = Math.cos(ring.tx);
      const stx = Math.sin(ring.tx);
      const ctz = Math.cos(ring.tz);
      const stz = Math.sin(ring.tz);
      let px = 0;
      let py = 0;
      let pz = 0;
      for (let s = 0; s <= segs; s++) {
        const a = (s / segs) * Math.PI * 2;
        const x = Math.cos(a) * ring.r;
        const z0 = Math.sin(a) * ring.r;
        const y1 = -z0 * stx;
        const z1 = z0 * ctx;
        const x2 = x * ctz - y1 * stz;
        const y2 = x * stz + y1 * ctz;
        const sx = cx + x2 * Rb;
        const sy = cy + y2 * Rb;
        if (s > 0) {
          // Brightest right behind the head, fading along the tail.
          let d = (head - a) % (Math.PI * 2);
          if (d < 0) d += Math.PI * 2;
          const trail = d < 2.2 ? 1 - d / 2.2 : 0;
          const near = (z1 + pz) / 2 / ring.r;
          const alpha = (0.08 + trail * 0.7) * (0.55 + near * 0.35) * amt;
          g.strokeStyle = rgba(trail > 0.6 ? hot : col, alpha);
          g.lineWidth = 0.8 + trail * 1.6;
          g.beginPath();
          g.moveTo(px, py);
          g.lineTo(sx, sy);
          g.stroke();
        }
        px = sx;
        py = sy;
        pz = z1;
      }
      // The particle at the head of the arc.
      const hx = Math.cos(head) * ring.r;
      const hz0 = Math.sin(head) * ring.r;
      const hy1 = -hz0 * stx;
      const hx2 = hx * ctz - hy1 * stz;
      const hy2 = hx * stz + hy1 * ctz;
      g.fillStyle = rgba(hot, 0.95 * amt);
      g.beginPath();
      g.arc(cx + hx2 * Rb, cy + hy2 * Rb, 3, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = rgba(col, 0.25 * amt);
      g.beginPath();
      g.arc(cx + hx2 * Rb, cy + hy2 * Rb, 8, 0, Math.PI * 2);
      g.fill();
    });
  }
}
