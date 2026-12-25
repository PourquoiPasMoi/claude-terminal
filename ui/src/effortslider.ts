/**
 * The thinking-effort slider: a small panel with one stop per level the app
 * offers, opened from the control that names the current level.
 *
 * Ported from "Effort Slider" by LumeSec (21st.dev/@lumesec/components/effort-slider).
 * The level name rolls like a picker wheel, the thumb sits on a slightly
 * under-damped spring, and a trail of dots builds up behind it: the higher the
 * level, the longer, brighter and livelier, with a burst on reaching the top.
 * Frames are drawn only while something moves.
 */

import "./effortslider.css";
import { EFFORTS } from "./launch";

export interface EffortOptions {
  /** The level chosen now ("" is Auto). */
  value: string;
  /** The level with the taller tick, and the word under it. */
  recommended: string;
  caption: string;
  /** What effort does here, behind the help button. */
  note: string;
  /** A level was chosen: pointer released, or keys settled. */
  onCommit(id: string): void;
}

/** The levels the app offers, fastest first. */
const LEVELS = EFFORTS.map(([id, label]) => ({ id, name: label.charAt(0) + label.slice(1).toLowerCase() }));
const LAST = LEVELS.length - 1;

export const effortName = (id: string) => LEVELS.find((l) => l.id === id)?.name ?? LEVELS[0].name;

// Geometry in CSS pixels.
const THUMB = 16;
const PAD = THUMB / 2;
const PITCH = 3.5;
const DOT = 1.5;
/** How far burst sparks may fly past the track. */
const FX_X = 32;
const FX_Y = 40;
/** Arrow keys settle this long before the level is sent on, so it is sent once. */
const KEY_SETTLE_MS = 350;

const stillness = window.matchMedia("(prefers-reduced-motion: reduce)");

// What the trail is like at each stop, Auto first and the top level last. A
// thumb between two stops mixes them, so the trail grows and retracts with it.
/** Length, as a share of the track. */
const REACH = [0, 0.17, 0.32, 0.47, 0.61, 0.75];
const DENSITY = [0, 0.66, 0.74, 0.82, 0.91, 1];
const LIGHT = [0, 0.78, 0.8, 0.84, 0.96, 1];
/** How far the dots lean from grey to the accent. */
const TINT = [0, 0.6, 0.7, 0.82, 0.93, 1];
/** The accent wash behind the dots. */
const WASH = [0, 0.1, 0.14, 0.18, 0.22, 0.26];
/** The glow around the thumb. */
const GLOW = [0, 0.14, 0.3, 0.5, 0.74, 1];
/** How fast the light pulses travel, in trail lengths a second. */
const PACE = [0.3, 0.3, 0.3, 0.34, 0.42, 0.48];
/** The level name's share of the accent, in percent. */
/** How deeply the dots twinkle. */
const TWINKLE = [0, 0, 0, 0, 0.6, 1];
const NAME_TINT = [0, 16, 34, 56, 80, 100];
/** Past this the first pulse shows, so frames keep coming. */
const AMBIENT = 2.2;

// ---- small maths ---------------------------------------------------------------------------------

type Rgb = [number, number, number];

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const easeOut = (t: number) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const hash = (n: number) => {
  const v = Math.sin(n * 12.9898) * 43758.5453;
  return v - Math.floor(v);
};
/** A table's value for a thumb at `level`, which may lie between two stops. */
const atLevel = (table: number[], level: number) => {
  const i = Math.floor(clamp(level, 0, table.length - 1));
  const next = table[Math.min(i + 1, table.length - 1)];
  return table[i] + (next - table[i]) * clamp(level - i, 0, 1);
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const rgba = (c: Rgb, a: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

/** A CSS colour, as the browser computes it, in 0-255 parts. */
function colorOf(host: HTMLElement, value: string): Rgb {
  const probe = document.createElement("i");
  probe.style.color = value;
  host.append(probe);
  const text = getComputedStyle(probe).color;
  probe.remove();
  const n = (text.match(/[\d.]+/g) ?? []).map(Number);
  if (text.startsWith("color(")) {
    // color(srgb r g b): parts from 0 to 1 ("srgb" holds no digits).
    return [n[0] * 255, n[1] * 255, n[2] * 255];
  }
  return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0];
}

// ---- drawing -------------------------------------------------------------------------------------

interface Dot {
  x: number;
  y: number;
  density: number;
  jitter: number;
  phase: number;
  speed: number;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
  tint: number;
}

interface Colors {
  dot: Rgb;
  accent: Rgb;
  glint: Rgb;
}

function lattice(width: number, height: number): Dot[] {
  const columns = Math.floor((width - 4) / PITCH);
  const rows = Math.floor((height - 4) / PITCH);
  const left = (width - (columns - 1) * PITCH) / 2;
  const top = (height - (rows - 1) * PITCH) / 2;
  const dots: Dot[] = [];
  for (let column = 0; column < columns; column++) {
    for (let row = 0; row < rows; row++) {
      const seed = column * 31 + row * 7 + 1;
      dots.push({
        x: left + column * PITCH,
        y: top + row * PITCH,
        density: hash(seed),
        jitter: hash(seed + 1.13),
        phase: hash(seed + 0.37) * TAU,
        speed: 2 + hash(seed + 0.71) * 5,
      });
    }
  }
  return dots;
}

/** Most shoot left along the trail, some spray all around. */
function burst(x: number, y: number): Spark[] {
  return Array.from({ length: 110 }, (_, i) => {
    const along = i < 78;
    const angle = along ? Math.PI + (Math.random() - 0.5) * 1.3 : Math.random() * TAU;
    const speed = along ? 160 + Math.random() * 520 : 70 + Math.random() * 230;
    return {
      x: x + (Math.random() - 0.5) * 6,
      y: y + (Math.random() - 0.5) * 14,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed * (along ? 0.75 : 1),
      age: 0,
      life: 0.45 + Math.random() * 0.75,
      size: Math.random() < 0.25 ? 2.5 : 1.5,
      tint: Math.random(),
    };
  });
}

/** A canvas sized for the screen's pixels; drawing stays in CSS pixels. */
function surface(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const context = canvas.getContext("2d")!;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  return context;
}

// ---- animations ----------------------------------------------------------------------------------

const ROLL: KeyframeAnimationOptions = { duration: 380, easing: "cubic-bezier(.2,.8,.2,1)" };
const rollIn = (way: number): Keyframe[] => [
  { opacity: 0, transform: `rotateX(${-way * 88}deg)`, filter: "blur(1.2px)", offset: 0 },
  { opacity: 1, filter: "blur(0)", offset: 0.55 },
  { opacity: 1, transform: "rotateX(0deg)", filter: "blur(0)", offset: 1 },
];
const rollOut = (way: number): Keyframe[] => [
  { opacity: 1, transform: "rotateX(0deg)", filter: "blur(0)", offset: 0 },
  { opacity: 0.35, offset: 0.45 },
  { opacity: 0, transform: `rotateX(${way * 88}deg)`, filter: "blur(1.2px)", offset: 1 },
];
const TOP_ENTER: Keyframe[] = [
  { opacity: 0, transform: "scale(.8)", filter: "blur(3px)" },
  { opacity: 1, transform: "scale(1)", filter: "blur(0)" },
];
const TOP_EXIT: Keyframe[] = [
  { opacity: 1, transform: "scale(1)", filter: "blur(0)" },
  { opacity: 0, transform: "scale(.85)", filter: "blur(3px)" },
];
const SHIMMER: Keyframe[] = [
  { backgroundPosition: "100% 0", easing: "cubic-bezier(.45,0,.25,1)" },
  { backgroundPosition: "0% 0", offset: 0.7 },
  { backgroundPosition: "0% 0" },
];
const accent = (percent: number) => `color-mix(in srgb, var(--eff-accent) ${percent}%, transparent)`;
const DROP = "0 1px 2px rgba(0,0,0,.28)";
const BREATHE: Keyframe[] = [
  { boxShadow: `${DROP}, 0 0 0 1px ${accent(55)}, 0 0 10px 1px ${accent(40)}`, easing: "ease-in-out" },
  { boxShadow: `${DROP}, 0 0 0 1px ${accent(75)}, 0 0 18px 4px ${accent(60)}`, easing: "ease-in-out", offset: 0.5 },
  { boxShadow: `${DROP}, 0 0 0 1px ${accent(55)}, 0 0 10px 1px ${accent(40)}` },
];
const POP = "cubic-bezier(.2,1.5,.4,1)";
const KNOB_POP: Keyframe[] = [
  { transform: "scale(.82)", easing: POP },
  { transform: "scale(1.28, 1.16)", easing: POP, offset: 0.4 },
  { transform: "scale(1)" },
];
const RINGS = [
  { duration: 900, delay: 80 },
  { duration: 1050, delay: 180 },
  { duration: 750, delay: 0 },
];
const RING: Keyframe[] = [
  { opacity: 1, transform: "scale(1)" },
  { opacity: 0, transform: "scale(4.2, 2.8)" },
];
const FLASH: Keyframe[] = [
  { opacity: 1, transform: "scale(.3)" },
  { opacity: 0, transform: "scale(1.9)" },
];
const PANEL: Keyframe[] = [
  { borderColor: "var(--eff-accent)", boxShadow: `var(--eff-shadow), 0 0 0 1px ${accent(60)}, 0 0 48px 6px ${accent(38)}` },
  { borderColor: "var(--eff-line)", boxShadow: "var(--eff-shadow), 0 0 0 0 transparent, 0 0 0 0 transparent" },
];
const NAME_POP: Keyframe[] = [
  { transform: "scale(.75)", opacity: 0, filter: "blur(3px)" },
  { transform: "scale(1.16)", opacity: 1, filter: "blur(0) brightness(1.7)", offset: 0.45 },
  { transform: "scale(1)", opacity: 1, filter: "blur(0) brightness(1)" },
];

// ---- the panel -----------------------------------------------------------------------------------

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function helpMark(): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const part = (tag: string, attrs: Record<string, string>) => {
    const node = document.createElementNS(NS, tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    svg.append(node);
  };
  part("circle", { cx: "8", cy: "8", r: "6.4" });
  part("path", { d: "M6.3 6.2a1.8 1.8 0 0 1 3.5.5c0 1.2-1.8 1.5-1.8 2.6" });
  part("circle", { cx: "8", cy: "11.4", r: ".5", class: "eff-point" });
  return svg;
}

let ids = 0;

class Slider {
  readonly el = make("div", "eff-panel");
  private readonly track = make("div", "eff-track");
  private readonly names = make("span", "eff-names");
  private readonly dots = make("canvas", "eff-dots");
  private readonly fx = make("canvas", "eff-fx");
  private readonly thumb = make("div", "eff-thumb");
  private readonly knob = make("div", "eff-knob");
  private readonly flash = make("div", "eff-flash");
  private readonly rings = RINGS.map(() => make("div", "eff-ring"));
  private readonly caption = make("span", "eff-caption");

  private committed: number;
  /** Where the thumb was first laid out, as a share of the track. */
  private readonly origin: number;
  /** What the panel shows: the level under the pointer while dragging. */
  private index: number;
  private position: number;
  private velocity = 0;
  private target: number;
  private dragging = false;
  private glide = false;
  /** The thumb has landed on the top level, and not left it since. */
  private arrived: boolean;
  /** How far the light pulses have travelled. */
  private phase = 0;
  private burstAt = -1;
  private sparks: Spark[] = [];
  private fxDirty = false;

  private width = 0;
  private height = 0;
  private lattice: Dot[] = [];
  private colors: Colors | null = null;
  private trailContext: CanvasRenderingContext2D | null = null;
  private fxContext: CanvasRenderingContext2D | null = null;
  private frame = 0;
  private last = 0;
  private settle = 0;
  private breathing: Animation | null = null;
  private arrival: Animation[] = [];

  constructor(private readonly options: EffortOptions) {
    const at = Math.max(0, LEVELS.findIndex((l) => l.id === options.value));
    this.committed = this.index = this.position = this.target = at;
    this.origin = at / LAST;
    // Already at the top: everything is on, with no burst.
    this.arrived = at === LAST;
    this.build();
  }

  private build(): void {
    const recommended = Math.max(0, LEVELS.findIndex((l) => l.id === this.options.recommended));
    const stop = (i: number) => `calc(${PAD}px + (100% - ${PAD * 2}px) * ${i / LAST})`;

    const head = make("div", "eff-head");
    const help = make("button", "eff-help");
    help.type = "button";
    help.setAttribute("aria-label", "About effort");
    help.setAttribute("aria-expanded", "false");
    help.append(helpMark());
    const note = make("p", "eff-note", this.options.note);
    note.id = `eff-note-${++ids}`;
    note.hidden = true;
    help.setAttribute("aria-controls", note.id);
    help.addEventListener("click", () => {
      note.hidden = !note.hidden;
      help.setAttribute("aria-expanded", String(!note.hidden));
    });
    this.names.setAttribute("aria-hidden", "true");
    this.names.append(this.word(this.index));
    head.append(make("span", "eff-title", "Effort"), this.names, help);

    const ends = make("div", "eff-ends");
    ends.setAttribute("aria-hidden", "true");
    ends.append(make("span", "", "Faster"), make("span", "", "Smarter"));

    const track = this.track;
    track.tabIndex = 0;
    track.setAttribute("role", "slider");
    track.setAttribute("aria-label", "Effort");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", String(LAST));
    this.heat(this.index);
    this.describe();
    this.dots.setAttribute("aria-hidden", "true");
    this.fx.setAttribute("aria-hidden", "true");
    const ticks = make("div", "eff-ticks");
    LEVELS.forEach((_, i) => {
      const tick = make("div", i === recommended ? "eff-tick mark" : "eff-tick");
      tick.style.left = stop(i);
      ticks.append(tick);
    });
    this.thumb.style.left = `calc((100% - ${THUMB}px) * ${this.origin})`;
    this.thumb.append(this.flash, ...this.rings, this.knob);
    track.append(this.dots, ticks, this.fx, this.thumb);

    const under = make("div", "eff-under");
    under.setAttribute("aria-hidden", "true");
    this.caption.textContent = this.options.caption;
    this.caption.dataset.stop = String(recommended);
    under.append(this.caption);

    this.el.append(head, note, ends, track, under);
    track.addEventListener("pointerdown", (e) => this.down(e));
    track.addEventListener("pointermove", (e) => this.dragging && this.drag(e.clientX, false));
    track.addEventListener("pointerup", (e) => this.up(e));
    track.addEventListener("pointercancel", (e) => this.up(e));
    track.addEventListener("keydown", (e) => this.key(e));
  }

  /** Once it is on screen: sizes, colours, first frame. */
  start(): void {
    this.width = this.track.clientWidth;
    this.height = this.track.clientHeight;
    this.lattice = lattice(this.width, this.height);
    this.trailContext = surface(this.dots, this.width, this.height);
    this.fxContext = surface(this.fx, this.width + FX_X * 2, this.height + FX_Y * 2);
    const muted = colorOf(this.el, "var(--eff-muted)");
    const card = colorOf(this.el, "var(--eff-card)");
    this.colors = {
      // The lattice grey sits a third of the way from the muted text to the panel.
      dot: mix(muted, card, 1 / 3),
      accent: colorOf(this.el, "var(--eff-accent)"),
      glint: colorOf(this.el, "var(--eff-glint)"),
    };
    // The caption sits under its tick, without leaving the panel.
    const half = this.caption.offsetWidth / 2;
    const i = Number(this.caption.dataset.stop);
    this.caption.style.left = `clamp(${half}px, calc(${PAD}px + (100% - ${PAD * 2}px) * ${i / LAST}), calc(100% - ${half}px))`;
    if (this.arrived) this.breathe(0);
    this.kick();
  }

  focus(): void {
    this.track.focus({ preventScroll: true });
  }

  /** Send on a level chosen by key that is still settling. */
  flush(): void {
    if (!this.settle) return;
    window.clearTimeout(this.settle);
    this.settle = 0;
    this.commit();
  }

  destroy(): void {
    this.flush();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.breathing?.cancel();
    for (const animation of this.arrival) animation.cancel();
  }

  private commit(): void {
    if (this.index === this.committed) return;
    this.committed = this.index;
    this.options.onCommit(LEVELS[this.index].id);
  }

  // ---- the level's name ----

  private word(index: number): HTMLElement {
    const word = make("span", index === LAST ? "eff-word top" : "eff-word", LEVELS[index].name);
    word.style.setProperty("--eff-tint", `${NAME_TINT[index] ?? 0}%`);
    if (index === LAST && !stillness.matches) word.animate(SHIMMER, { duration: 2600, iterations: Infinity });
    return word;
  }

  private describe(): void {
    this.track.setAttribute("aria-valuenow", String(this.index));
    this.track.setAttribute("aria-valuetext", LEVELS[this.index].name);
  }

  /** Show another level: the new name rolls in as the old one rolls away. */
  private show(index: number): void {
    if (index === this.index) return;
    const way = index > this.index ? 1 : -1;
    const wasTop = this.index === LAST;
    this.index = index;
    this.describe();
    const next = this.word(index);
    if (stillness.matches) {
      this.names.replaceChildren(next);
      return;
    }
    // At most one name on its way out, however fast the level changes.
    while (this.names.children.length > 1) this.names.firstElementChild!.remove();
    const old = this.names.lastElementChild as HTMLElement | null;
    this.names.append(next);
    if (index === LAST) next.animate(TOP_ENTER, { duration: 220, easing: "cubic-bezier(.2,.8,.2,1)" });
    else next.animate(rollIn(way), ROLL);
    if (!old) return;
    const out = wasTop ? old.animate(TOP_EXIT, { duration: 200, easing: "ease-out", fill: "forwards" }) : old.animate(rollOut(way), { ...ROLL, fill: "forwards" });
    out.onfinish = () => old.remove();
  }

  // ---- input ----

  private drag(clientX: number, first: boolean): void {
    const box = this.track.getBoundingClientRect();
    const at = clamp((clientX - box.left - PAD) / (box.width - 2 * PAD), 0, 1) * LAST;
    if (first && !stillness.matches) {
      // Glide to the press point instead of jumping.
      this.target = at;
      this.glide = true;
    } else {
      this.glide = false;
      this.position = this.target = at;
      this.velocity = 0;
    }
    this.show(Math.round(at));
    this.kick();
  }

  private down(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    this.focus();
    this.track.setPointerCapture(event.pointerId);
    window.clearTimeout(this.settle);
    this.settle = 0;
    this.dragging = true;
    this.track.toggleAttribute("data-dragging", true);
    this.drag(event.clientX, true);
  }

  private up(event: PointerEvent): void {
    if (!this.dragging) return;
    const at = Math.round(this.glide ? this.target : this.position);
    this.dragging = this.glide = false;
    this.track.toggleAttribute("data-dragging", false);
    if (this.track.hasPointerCapture(event.pointerId)) this.track.releasePointerCapture(event.pointerId);
    this.show(clamp(at, 0, LAST));
    this.target = this.index;
    this.commit();
    this.kick();
  }

  private key(event: KeyboardEvent): void {
    const to: Record<string, number> = {
      ArrowRight: this.index + 1,
      ArrowUp: this.index + 1,
      ArrowLeft: this.index - 1,
      ArrowDown: this.index - 1,
      Home: 0,
      PageDown: 0,
      End: LAST,
      PageUp: LAST,
    };
    if (!(event.key in to) || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    const index = clamp(to[event.key], 0, LAST);
    this.show(index);
    this.target = index;
    if (stillness.matches) {
      this.position = index;
      this.velocity = 0;
    }
    window.clearTimeout(this.settle);
    this.settle = window.setTimeout(() => this.flush(), KEY_SETTLE_MS);
    this.kick();
  }

  // ---- frames ----

  private kick(): void {
    if (this.frame || !this.colors) return;
    this.last = 0;
    this.frame = requestAnimationFrame(this.tick);
  }

  private tick = (now: number): void => {
    const delta = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    this.frame = this.step(now, delta) ? requestAnimationFrame(this.tick) : 0;
  };

  /** One frame; false once nothing moves any more. */
  private step(now: number, delta: number): boolean {
    const reduced = stillness.matches;
    if (!this.dragging || this.glide) {
      if (reduced) {
        this.position = this.target;
        this.velocity = 0;
      } else {
        // A slightly under-damped spring: a small overshoot on the snap.
        for (let i = 0; i < 4; i++) {
          this.velocity += ((this.target - this.position) * 620 - this.velocity * 34) * (delta / 4);
          this.position += this.velocity * (delta / 4);
        }
        this.position = clamp(this.position, -0.15, LAST + 0.15);
      }
    }

    const settled = Math.abs(this.position - this.target) < 0.0005 && Math.abs(this.velocity) < 0.001;
    if (settled) {
      this.position = this.target;
      this.velocity = 0;
    }

    // Reduced motion has one still picture for each level.
    const level = reduced ? this.index : clamp(this.position, 0, LAST);
    const thumbX = PAD + (clamp(this.position, 0, LAST) / LAST) * (this.width - 2 * PAD);
    if (this.index !== LAST) {
      if (this.arrived) {
        this.arrived = false;
        this.breathing?.cancel();
        this.breathing = null;
      }
    } else if (!this.arrived && this.position >= LAST - 0.12) this.arrive(now, thumbX);
    this.heat(level);
    if (!reduced) this.phase += delta * atLevel(PACE, level);

    const offset = (clamp(this.position, 0, LAST) / LAST - this.origin) * (this.width - THUMB);
    this.thumb.style.transform = `translate3d(${offset.toFixed(2)}px,0,0)`;

    this.drawTrail(thumbX, level, now, reduced);
    const flying = this.drawEffects(thumbX, now, delta) || (this.burstAt > 0 && now - this.burstAt < 1300);
    return !settled || (!reduced && level > AMBIENT) || flying;
  }

  /** The thumb's glow and the ticks' fading, for the style sheet. */
  private heat(level: number): void {
    this.track.style.setProperty("--eff-glow", atLevel(GLOW, level).toFixed(3));
    this.track.style.setProperty("--eff-heat", (level / LAST).toFixed(3));
  }

  private breathe(delay: number): void {
    this.breathing?.cancel();
    this.breathing = stillness.matches ? null : this.knob.animate(BREATHE, { duration: 2600, iterations: Infinity, delay });
  }

  /** The thumb landed on the top level: the burst, and the breathing glow. */
  private arrive(now: number, thumbX: number): void {
    this.arrived = true;
    if (stillness.matches) return;
    this.burstAt = now;
    for (const animation of this.arrival) animation.cancel();
    const ease = "cubic-bezier(.1,.8,.3,1)";
    this.arrival = [
      this.flash.animate(FLASH, { duration: 550, easing: ease }),
      ...this.rings.map((ring, i) => ring.animate(RING, { ...RINGS[i], easing: "cubic-bezier(.1,.75,.3,1)" })),
      this.knob.animate(KNOB_POP, { duration: 550 }),
      this.el.animate(PANEL, { duration: 1000, easing: "cubic-bezier(.2,.8,.2,1)" }),
    ];
    const name = this.names.lastElementChild as HTMLElement | null;
    if (name) this.arrival.push(name.animate(NAME_POP, { duration: 560, easing: "cubic-bezier(.2,.8,.2,1)" }));
    this.breathe(550);
    this.sparks.push(...burst(thumbX + FX_X, this.height / 2 + FX_Y));
  }

  /** The trail on the track's dot lattice, as strong as the level under the thumb. */
  private drawTrail(thumbX: number, level: number, now: number, reduced: boolean): void {
    const context = this.trailContext;
    const colors = this.colors;
    if (!context || !colors || !this.width) return;
    context.clearRect(0, 0, this.width, this.height);
    const length = this.width * atLevel(REACH, level);
    if (length < 1) return;
    const { dot, accent: tone, glint } = colors;
    const t = now / 1000;
    const start = thumbX - THUMB / 2;
    const density = atLevel(DENSITY, level);
    const light = atLevel(LIGHT, level);
    const lean = atLevel(TINT, level);

    const wash = context.createLinearGradient(start, 0, start - length, 0);
    wash.addColorStop(0, rgba(tone, atLevel(WASH, level)));
    wash.addColorStop(1, rgba(tone, 0));
    context.fillStyle = wash;
    context.fillRect(Math.max(0, start - length), 0, Math.min(length, start), this.height);

    // Near the top, a soft bloom around the thumb.
    const soft = smooth(3, 4, level);
    if (soft > 0) {
      const halo = context.createRadialGradient(thumbX, this.height / 2, 0, thumbX, this.height / 2, 52);
      halo.addColorStop(0, rgba(tone, 0.32 * soft));
      halo.addColorStop(1, rgba(tone, 0));
      context.fillStyle = halo;
      context.fillRect(0, 0, this.width, this.height);
    }

    // Light pulses travel from the thumb (0) to the end of the trail (1): one
    // from High, a second from Xhigh.
    const pulses = reduced
      ? []
      : [
          { at: this.phase % 1.3, strength: smooth(AMBIENT, 3, level) },
          { at: (this.phase + 0.62) % 1.3, strength: smooth(3.2, 4, level) },
        ];
    const twinkle = reduced ? 0 : atLevel(TWINKLE, level);
    const since = now - this.burstAt;
    const bursting = this.burstAt > 0 && since < 1500 && !reduced;
    const glow = bursting ? Math.exp(-since / 280) : 0;
    // On arrival a bright front runs out along the trail.
    const reach = bursting && since < 600 ? easeOut(since / 450) : 0;

    for (const d of this.lattice) {
      const n = (start - d.x) / length;
      if (n < 0 || n > 1) continue;

      let pulse = 0;
      for (const p of pulses) pulse += Math.exp(-((n - p.at) * (n - p.at)) / (2 * 0.045 * 0.045)) * p.strength;
      pulse = Math.min(1, pulse) * (1 - n * 0.35);
      // Thinner further out, and soft at the limit so dots do not pop as it moves.
      const keep = (0.9 - 0.8 * Math.pow(n, 0.85)) * density + pulse * 0.25 + glow * 0.75;
      const appear = clamp((keep - d.density) / 0.06 + 0.5, 0, 1);
      if (appear <= 0) continue;

      let alpha = (0.95 - 0.68 * n) * light;
      const tint = clamp(1 - smooth(0.2, 1, n) * 0.85, 0, 1) * lean;
      let white = 0;
      if (reach > 0 && n <= reach) {
        const flash = Math.exp(-(reach - n) / 0.08) * (1 - since / 600);
        alpha += flash * 0.5;
        white += flash * 0.7;
      }
      alpha *= 1 - twinkle * 0.34 * (1 - Math.sin(t * d.speed + d.phase));
      alpha += pulse * 0.6 + glow * 0.7;
      white = clamp(white + pulse * 0.55 + glow * 0.55, 0, 1);
      alpha = clamp(alpha * appear * (1 - smooth(0.82, 1, n) * 0.6), 0, 1);
      if (alpha < 0.02) continue;
      context.globalAlpha = alpha;
      context.fillStyle = rgba(mix(mix(dot, tone, tint), glint, white), 1);
      context.fillRect(d.x - DOT / 2, d.y - DOT / 2, DOT, DOT);
    }
    context.globalAlpha = 1;
  }

  /** The arrival streak and sparks, on the canvas reaching past the track. */
  private drawEffects(thumbX: number, now: number, delta: number): boolean {
    const context = this.fxContext;
    const colors = this.colors;
    if (!context || !colors) return false;
    const width = this.width + FX_X * 2;
    const height = this.height + FX_Y * 2;
    const since = now - this.burstAt;
    const shock = this.burstAt > 0 && since < 420;
    if (!this.sparks.length && !shock) {
      if (this.fxDirty) context.clearRect(0, 0, width, height);
      this.fxDirty = false;
      return false;
    }
    this.fxDirty = true;
    context.clearRect(0, 0, width, height);
    const { accent: tone, glint } = colors;
    const cx = thumbX + FX_X;
    const cy = this.height / 2 + FX_Y;
    if (shock) {
      const k = since / 420;
      const reach = easeOut(k * 1.6) * this.width * 0.9;
      const alpha = 0.55 * (1 - k);
      const beam = context.createLinearGradient(cx, 0, cx - reach, 0);
      beam.addColorStop(0, rgba(glint, alpha));
      beam.addColorStop(0.25, rgba(tone, alpha * 0.8));
      beam.addColorStop(1, rgba(tone, 0));
      context.fillStyle = beam;
      const thickness = 3 + 8 * (1 - k);
      context.fillRect(cx - reach, cy - thickness / 2, reach, thickness);
    }
    const drag = Math.exp(-delta * 3.4);
    this.sparks = this.sparks.filter((spark) => {
      spark.age += delta;
      if (spark.age >= spark.life) return false;
      spark.vx *= drag;
      spark.vy *= drag;
      spark.x += spark.vx * delta;
      spark.y += spark.vy * delta;
      const hot = Math.max(0, 1 - spark.age / 0.12);
      context.globalAlpha = Math.pow(1 - spark.age / spark.life, 1.3);
      context.fillStyle = rgba(mix(tone, glint, Math.min(1, spark.tint * 0.6 + hot)), 1);
      context.fillRect(Math.round(spark.x * 2) / 2, Math.round(spark.y * 2) / 2, spark.size, spark.size);
      return true;
    });
    context.globalAlpha = 1;
    return this.sparks.length > 0 || shock;
  }
}

// ---- the popover ---------------------------------------------------------------------------------

let open: { slider: Slider; anchor: HTMLElement; watch: number } | null = null;

export function closeEffort(refocus = false): void {
  if (!open) return;
  const { slider, anchor, watch } = open;
  open = null;
  window.clearInterval(watch);
  slider.destroy();
  slider.el.remove();
  anchor.removeAttribute("data-effort-open");
  if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
}

/** Open the panel beside `anchor`; a second call from the same one closes it. */
export function openEffort(anchor: HTMLElement, options: EffortOptions): void {
  const again = open?.anchor === anchor;
  closeEffort();
  if (again) return;
  const slider = new Slider({
    ...options,
    onCommit(id) {
      options.onCommit(id);
      // Sending it to the terminal moves the focus there; the keys stay here.
      if (open?.slider === slider) slider.focus();
    },
  });
  const panel = slider.el;
  panel.classList.add("eff-pop");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Thinking effort");
  document.body.append(panel);

  // Above the control when there is no room below it, and held by that edge
  // so the help note grows away from the control.
  const box = anchor.getBoundingClientRect();
  const edge = box.left + box.width / 2 < window.innerWidth / 2 ? box.left : box.right - panel.offsetWidth;
  panel.style.left = `${clamp(edge, 8, window.innerWidth - panel.offsetWidth - 8)}px`;
  if (box.bottom + panel.offsetHeight + 12 > window.innerHeight) panel.style.bottom = `${window.innerHeight - box.top + 6}px`;
  else panel.style.top = `${box.bottom + 6}px`;

  anchor.setAttribute("data-effort-open", "");
  // A control that has left the screen takes its panel with it.
  const watch = window.setInterval(() => {
    if (!anchor.isConnected || !anchor.getClientRects().length) closeEffort();
  }, 300);
  open = { slider, anchor, watch };
  slider.start();
  slider.focus();
}

window.addEventListener(
  "pointerdown",
  (event) => {
    const target = event.target as Node;
    // The control's own click toggles, so leave that to it.
    if (open && !open.slider.el.contains(target) && !open.anchor.contains(target)) closeEffort();
  },
  true,
);
window.addEventListener(
  "keydown",
  (event) => {
    if (!open || (event.key !== "Escape" && event.key !== "Tab")) return;
    if (event.key === "Tab") {
      // Tab stays between the panel's two controls.
      const stops = [...open.slider.el.querySelectorAll<HTMLElement>("button, [role=slider]")];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      if (at < 0) return;
      event.preventDefault();
      stops[(at + 1) % stops.length].focus();
      return;
    }
    // Only the panel closes, not what is under it.
    event.preventDefault();
    event.stopImmediatePropagation();
    closeEffort(true);
  },
  true,
);
window.addEventListener("blur", () => closeEffort());
window.addEventListener("resize", () => closeEffort());
