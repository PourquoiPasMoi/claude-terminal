import { openRunner, runnerTheme } from "./game";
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

// ---- play ------------------------------------------------------------------------

/** How long each reaction to a click takes, in seconds. None comes twice before all have. */
const REACTIONS = {
  hop: 0.9, wave: 1.4, spin: 0.9, surprise: 1.1, dance: 1.8,
  backflip: 1.1, moonwalk: 2.4, peek: 2.6, juggle: 2.4, type: 2, sip: 2.4, shades: 2.4,
  sneeze: 1.7, hiccup: 1.8, crack: 1.8, shy: 2.2, hearts: 2, salute: 1.5, magic: 2.6,
  doze: 3, tall: 1.5, feet: 2.2, glitch: 1.3, victory: 1.8, bow: 1.5, headbang: 1.8,
  pancake: 1.6, balloon: 2.8, kick: 1.4, wink: 1.3,
};
/** How long each move takes: the reactions, the big ones and the idle habits. */
const MOVES = { ...REACTIONS, dizzy: 2.4, laugh: 1.9, blink: 0.15, look: 2.2, stretch: 1.6, yawn: 2.2 };
type Move = keyof typeof MOVES;
/** For a double click or a burst of clicks. */
const BIG: Move[] = ["dizzy", "laugh"];

// Shared by every figure, so another one does not start over with the same tricks.
let bag: Move[] = [];
let dealt: Move | null = null;

/** The next reaction: all of them in a shuffled order, then shuffled again. */
function deal(): Move {
  if (!bag.length) {
    bag = Object.keys(REACTIONS) as Move[];
    for (let i = bag.length - 1; i > 0; i--) {
      const j = (Math.random() * (i + 1)) | 0;
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    // The first of the new round must not be the last of the old one.
    if (bag[bag.length - 1] === dealt) bag.unshift(bag.pop()!);
  }
  return (dealt = bag.pop()!);
}

/** How a move bends the figure at one moment. */
interface Pose {
  dx: number;
  lift: number;
  /** Width and height, anchored at the feet. A negative width shows its back. */
  sx: number;
  sy: number;
  arms: [number, number];
  /** How far each side's legs are pulled up. */
  legs: [number, number];
  eyes: "open" | "shut" | "wide" | "happy" | "cross" | "heart" | "wink";
  look: [number, number] | null;
  mouth: number;
  /** A turn about the middle, in radians. */
  turn: number;
  /** How far it has sunk under the floor. */
  sink: number;
  /** Rows torn sideways, and the whole of it fading. */
  glitch: number;
  alpha: number;
}

const STILL: Pose = { dx: 0, lift: 0, sx: 1, sy: 1, arms: [0, 0], legs: [0, 0], eyes: "open", look: null, mouth: 0, turn: 0, sink: 0, glitch: 0, alpha: 1 };

/** The pose of a move `t` seconds after it began. */
function poseOf(move: Move, t: number): Pose {
  const p = t / MOVES[move];
  const beat = Math.floor(t * 7) % 2;
  const out: Pose = { ...STILL };
  /** 0 to 1 and back, over the whole move. */
  const swell = Math.sin(p * Math.PI);
  /** Eases in at the start and out at the end. */
  const hold = Math.min(1, p * 6, (1 - p) * 6);
  switch (move) {
    case "backflip":
      out.lift = swell * 44;
      out.turn = -Math.PI * 2 * Math.min(1, Math.max(0, (p - 0.1) / 0.8));
      out.arms = [8, 8];
      out.sy = p < 0.1 || p > 0.9 ? 0.82 : 1;
      out.eyes = "happy";
      break;
    case "moonwalk":
      out.dx = p < 0.7 ? 32 - (p / 0.7) * 64 : -32 * (1 - (p - 0.7) / 0.3);
      out.legs = beat ? [0, 5] : [5, 0];
      out.arms = beat ? [3, 0] : [0, 3];
      out.look = [1, 0];
      break;
    case "peek":
      out.sink = p < 0.15 ? (p / 0.15) * 56 : p < 0.3 ? 56 : p < 0.8 ? 28 : 28 * (1 - (p - 0.8) / 0.2);
      out.look = p < 0.5 ? [-1, 0] : p < 0.7 ? [1, 0] : [0, 0];
      break;
    case "juggle":
      out.arms = beat ? [9, 2] : [2, 9];
      out.look = [Math.sin(t * 5), -1];
      break;
    case "type":
      out.arms = Math.floor(t * 16) % 2 ? [-3, 2] : [2, -3];
      out.sy = 1 + Math.sin(t * 40) * 0.025;
      out.look = [Math.sin(t * 9) * 0.5, 1];
      break;
    case "sip":
      out.arms = [0, hold * 8];
      out.eyes = p > 0.3 && p < 0.75 ? "shut" : "open";
      out.turn = p > 0.3 && p < 0.75 ? -0.09 : 0;
      out.look = [1, 0.3];
      break;
    case "shades":
      out.arms = p > 0.45 ? [0, 7] : [0, 0];
      out.turn = p > 0.45 ? 0.08 * hold : 0;
      out.look = [0, -1];
      break;
    case "sneeze": {
      const gone = p > 0.55;
      out.sy = gone ? 0.75 + Math.min(0.25, (p - 0.55) * 1.2) : 1 + (p / 0.55) * 0.18;
      out.dx = gone ? -10 * (1 - p) : 0;
      out.turn = gone ? 0.12 * (1 - p) * 2 : -0.1 * (p / 0.55);
      out.eyes = p > 0.2 && p < 0.75 ? "shut" : "open";
      out.mouth = gone && p < 0.75 ? 8 : 0;
      out.arms = gone ? [7, 7] : [0, 0];
      break;
    }
    case "hiccup": {
      const jerk = (t % 0.6) < 0.18;
      out.lift = jerk ? 9 : 0;
      out.sy = jerk ? 1.1 : 1;
      out.eyes = jerk ? "wide" : "open";
      out.mouth = jerk ? 4 : 0;
      break;
    }
    case "crack":
      if (p < 0.45) {
        out.sx = 1 + Math.sin((p / 0.45) * Math.PI) * 0.3;
        out.arms = [6, 6];
      } else {
        out.turn = (p < 0.65 ? -0.22 : p < 0.85 ? 0.22 : 0) * 1;
        out.dx = p < 0.65 ? -4 : p < 0.85 ? 4 : 0;
      }
      out.eyes = p < 0.85 ? "shut" : "happy";
      break;
    case "shy":
      out.sy = 1 - hold * 0.15;
      out.dx = Math.sin(t * 4) * 3;
      out.eyes = "shut";
      break;
    case "hearts":
      out.lift = Math.abs(Math.sin(t * 6)) * 6;
      out.dx = Math.sin(t * 3) * 6;
      out.eyes = "heart";
      out.arms = [5, 5];
      break;
    case "salute":
      out.sy = 1 + hold * 0.08;
      out.sx = 1 - hold * 0.04;
      out.look = [0, 0];
      break;
    case "magic":
      out.arms = [0, p < 0.55 ? 8 + beat * 5 : 10];
      out.eyes = p > 0.6 ? "happy" : "open";
      out.look = [0.4, -1];
      break;
    case "doze":
      if (p < 0.7) {
        const k = p / 0.7;
        out.eyes = k > 0.2 ? "shut" : "open";
        out.sy = 1 - k * 0.16;
        out.turn = k * 0.16 + Math.sin(t * 2.5) * 0.03;
      } else {
        out.lift = p < 0.85 ? Math.sin(((p - 0.7) / 0.15) * Math.PI) * 18 : 0;
        out.eyes = "wide";
        out.arms = p < 0.85 ? [10, 10] : [0, 0];
      }
      break;
    case "tall":
      if (p < 0.65) {
        const k = Math.min(1, p / 0.4);
        out.sy = 1 + k * 0.75;
        out.sx = 1 - k * 0.3;
        out.eyes = "wide";
      } else {
        const k = (p - 0.65) / 0.35;
        out.sy = 1 - Math.cos(k * Math.PI * 3) * 0.3 * (1 - k);
        out.sx = 1 + Math.cos(k * Math.PI * 3) * 0.2 * (1 - k);
      }
      break;
    case "feet":
      out.look = [p < 0.5 ? -0.8 : 0.8, 1];
      out.turn = (p < 0.5 ? -0.07 : 0.07) * hold;
      out.legs = p < 0.5 ? [beat * 6, 0] : [0, beat * 6];
      break;
    case "glitch":
      out.glitch = hold;
      out.alpha = Math.floor(t * 14) % 5 === 0 ? 0.35 : 1;
      out.eyes = Math.floor(t * 9) % 3 === 0 ? "cross" : "open";
      break;
    case "victory":
      out.lift = Math.abs(Math.sin(p * Math.PI * 3)) * 18;
      out.arms = [13, 13];
      out.eyes = "happy";
      out.mouth = 4;
      break;
    case "bow":
      out.sy = 1 - swell * 0.34;
      out.sx = 1 + swell * 0.1;
      out.arms = [-swell * 4, swell * 6];
      out.eyes = swell > 0.4 ? "shut" : "open";
      break;
    case "headbang": {
      const nod = Math.abs(Math.sin(t * 11));
      out.sy = 1 - nod * 0.22;
      out.sx = 1 + nod * 0.08;
      out.turn = Math.sin(t * 5.5) * 0.1;
      out.arms = [12, 0];
      out.eyes = "shut";
      break;
    }
    case "pancake":
      if (p < 0.55) {
        const k = Math.min(1, p / 0.15);
        out.sy = 1 - k * 0.68;
        out.sx = 1 + k * 0.55;
        out.eyes = "cross";
      } else {
        const k = (p - 0.55) / 0.45;
        out.lift = Math.sin(Math.min(1, k * 2) * Math.PI) * 24;
        out.sy = 1 + Math.sin(k * Math.PI * 3) * 0.2 * (1 - k);
      }
      break;
    case "balloon":
      out.lift = swell * 34;
      out.dx = Math.sin(t * 2.2) * 16 * swell;
      out.turn = Math.sin(t * 2.2 + 1) * 0.1 * swell;
      out.arms = [0, 12];
      out.look = [0.6, -0.8];
      break;
    case "kick":
      out.turn = p > 0.25 && p < 0.7 ? -0.2 : p <= 0.25 ? 0.1 : 0;
      out.legs = p > 0.25 && p < 0.7 ? [0, 9] : [0, 0];
      out.arms = p > 0.25 && p < 0.7 ? [8, 2] : [0, 0];
      out.eyes = p > 0.25 && p < 0.7 ? "happy" : "open";
      break;
    case "wink":
      out.turn = 0.1 * hold;
      out.arms = [0, hold * 9];
      out.eyes = p > 0.2 && p < 0.8 ? "wink" : "open";
      out.mouth = p > 0.2 && p < 0.8 ? 3 : 0;
      break;
    case "hop":
      out.lift = Math.abs(Math.sin(p * Math.PI * 2)) * (p < 0.5 ? 26 : 14);
      out.arms = out.lift > 6 ? [8, 8] : [0, 0];
      out.legs = out.lift > 6 ? [4, 4] : [0, 0];
      out.sy = out.lift < 4 ? 0.9 : 1.05;
      out.eyes = "happy";
      break;
    case "wave":
      out.arms = [0, 11 + (Math.floor(t * 8) % 2) * 5];
      out.dx = Math.sin(t * 9) * 2;
      out.look = [0.5, -0.2];
      break;
    case "spin":
      out.sx = Math.cos(p * Math.PI * 4);
      out.lift = Math.sin(p * Math.PI) * 14;
      out.arms = [4, 4];
      break;
    case "surprise":
      out.lift = p < 0.3 ? Math.sin((p / 0.3) * Math.PI) * 12 : 0;
      out.sy = p < 0.3 ? 1.12 : 1;
      out.arms = p < 0.6 ? [7, 7] : [0, 0];
      out.eyes = p < 0.55 ? "wide" : (p > 0.62 && p < 0.7) || (p > 0.8 && p < 0.88) ? "shut" : "open";
      out.look = [0, 0];
      break;
    case "dance":
      out.dx = Math.sin(t * Math.PI * 3.5) * 14;
      out.lift = Math.abs(Math.sin(t * Math.PI * 7)) * 5;
      out.arms = beat ? [10, 0] : [0, 10];
      out.legs = beat ? [0, 4] : [4, 0];
      out.eyes = "happy";
      break;
    case "dizzy": {
      const fade = 1 - p * p;
      out.dx = Math.sin(t * 7) * 11 * fade;
      out.sx = 1 + Math.sin(t * 14) * 0.07 * fade;
      out.sy = 1 - Math.sin(t * 14) * 0.07 * fade;
      out.arms = [Math.max(0, Math.sin(t * 7)) * 7, Math.max(0, -Math.sin(t * 7)) * 7];
      out.eyes = "cross";
      break;
    }
    case "laugh":
      out.lift = Math.abs(Math.sin(t * 16)) * 5 * (1 - p * 0.6);
      out.sy = 1 + Math.sin(t * 32) * 0.05;
      out.arms = beat ? [6, 6] : [2, 2];
      out.eyes = "happy";
      out.mouth = beat ? 7 : 4;
      break;
    case "blink":
      out.eyes = "shut";
      break;
    case "look":
      out.look = p < 0.4 ? [-1, 0] : p < 0.8 ? [1, -0.2] : [0, 0];
      out.dx = p < 0.4 ? -2 : p < 0.8 ? 2 : 0;
      break;
    case "stretch": {
      const k = Math.sin(p * Math.PI);
      out.sy = 1 + k * 0.2;
      out.sx = 1 - k * 0.09;
      out.arms = [k * 12, k * 12];
      out.eyes = k > 0.5 ? "shut" : "open";
      break;
    }
    case "yawn": {
      const k = Math.sin(p * Math.PI);
      out.sy = 1 + k * 0.08;
      out.arms = [k * 5, k * 10];
      out.mouth = Math.round(k * 9);
      out.eyes = k > 0.35 ? "shut" : "open";
      break;
    }
  }
  return out;
}

const stillness = window.matchMedia("(prefers-reduced-motion: reduce)");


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
  /** The colours of the first figure made, for others mounted later. */
  static theme: Theme | null = null;
  private canvas: HTMLCanvasElement;
  /** Where the drawing sits on the canvas: its zoom and offset, in CSS pixels. */
  private view = { z: 1, x: 0, y: 0, w: 0, h: 0 };
  private unbind = new AbortController();
  private drawnAt = -1e9;
  /** The figure's box as last drawn: left, top, width, height. */
  private box = [0, 0, 0, 0];
  private move: { name: Move; t: number } | null = null;
  private nextBig = 0;
  private clickedAt = -1e9;
  /** Clicks in quick succession; seven find the game. */
  private streak = 0;
  private press: { x: number; y: number; at: number; dragged: boolean } | null = null;
  private pull: [number, number] = [0, 0];
  // Springs for squashing and being pulled about: value and speed.
  private squash = [0, 0];
  private shiftX = [0, 0];
  private shiftY = [0, 0];
  private lean = 0;
  private idleFor = 0;
  private anticIn = 8;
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
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    this.w = parseFloat(canvas.style.width) || canvas.width;
    this.h = parseFloat(canvas.style.height) || canvas.height;
    this.view.w = this.w;
    this.view.h = this.h;
    Character.theme ??= theme;
    runnerTheme(theme);
    this.listen();
  }

  /** Stop listening for the mouse. */
  dispose(): void {
    this.unbind.abort();
  }

  /** Draw in a space of `w` by `h`, fitted and centred in a box of CSS pixels. */
  fit(width: number, height: number, w: number, h: number): { z: number; x: number; y: number } {
    const z = Math.min(width / w, height / h);
    this.w = w;
    this.h = h;
    this.view = { z, x: (width - w * z) / 2, y: (height - h * z) / 2, w: width, h: height };
    return this.view;
  }

  /** A point of the window in drawing coordinates. */
  toLocal(clientX: number, clientY: number): Pt {
    const rect = this.canvas.getBoundingClientRect();
    const { w: width, h: height, x, y, z } = this.view;
    // CSS may show it at another size, letterboxed (object-fit: contain) or stretched.
    let kx = (rect.width || width) / width;
    let ky = (rect.height || height) / height;
    if (getComputedStyle(this.canvas).objectFit === "contain") kx = ky = Math.min(kx, ky);
    const left = rect.left + (rect.width - width * kx) / 2;
    const top = rect.top + (rect.height - height * ky) / 2;
    return [((clientX - left) / kx - x) / z, ((clientY - top) / ky - y) / z];
  }

  private listen(): void {
    // On the window: the canvas may sit inside a button that captures the pointer.
    const options = { capture: true, signal: this.unbind.signal };
    window.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0 || (e.target !== this.canvas && e.target !== this.canvas.parentElement)) return;
        // Not on screen (hidden, or the orb is drawn instead): nothing to play with.
        if (performance.now() - this.drawnAt > 500) return;
        const [x, y] = this.toLocal(e.clientX, e.clientY);
        const [bx, by, bw, bh] = this.box;
        if (x < bx - 14 || x > bx + bw + 14 || y < by - 14 || y > by + bh + 10) return;
        this.press = { x: e.clientX, y: e.clientY, at: performance.now(), dragged: false };
        this.pull = [0, 0];
        this.idleFor = 0;
      },
      options,
    );
    window.addEventListener(
      "pointermove",
      (e) => {
        const press = this.press;
        if (!press) return;
        const dx = e.clientX - press.x;
        const dy = e.clientY - press.y;
        if (Math.hypot(dx, dy) > 5) press.dragged = true;
        this.pull = [Math.max(-18, Math.min(18, dx * 0.35)), Math.max(-10, Math.min(6, dy * 0.25))];
      },
      options,
    );
    const release = (e: Event) => {
      const press = this.press;
      if (!press) return;
      this.press = null;
      this.pull = [0, 0];
      if (e.type === "pointerup" && !press.dragged && performance.now() - press.at < 450) this.click();
    };
    window.addEventListener("pointerup", release, options);
    window.addEventListener("pointercancel", release, options);
    window.addEventListener("blur", release, { signal: this.unbind.signal });
  }

  /** A click on the figure: the next reaction, or a bigger one when clicks come fast. */
  private click(): void {
    const now = performance.now();
    const rapid = now - this.clickedAt < 400;
    this.clickedAt = now;
    this.streak = rapid ? this.streak + 1 : 1;
    if (this.streak === 7) {
      this.streak = 0;
      openRunner(this.canvas, this.theme);
      return;
    }
    // A click plays at any time, work or not.
    if (stillness.matches) this.play("blink");
    else if (!rapid) this.play(deal());
    // Already dizzy or laughing: let it finish.
    else if (!this.move || !BIG.includes(this.move.name)) this.play(BIG[this.nextBig++ % BIG.length]);
  }

  private play(name: Move): void {
    this.move = { name, t: 0 };
  }

  /** Move the play forward by `dt` and give the pose to draw. */
  private animate(dt: number): Pose {
    const still = stillness.matches;
    const free = !still;
    if (this.move && (this.move.t += dt) >= MOVES[this.move.name]) this.move = null;

    // Small things to do when nothing happens, never over work.
    if (this.activity !== "idle" || still || this.press || !document.hasFocus()) this.idleFor = 0;
    else {
      this.idleFor += dt;
      if (!this.move && (this.anticIn -= dt) < 0) {
        const tired = this.idleFor > 90;
        const pool: Move[] = tired ? ["yawn", "yawn", "stretch", "blink"] : ["blink", "look", "look", "stretch"];
        this.play(pool[(Math.random() * pool.length) | 0]);
        this.anticIn = 9 + Math.random() * 12;
      }
    }

    // Lean toward a pointer that is close by.
    let toward = 0;
    if (free && this.pointer && !this.press) {
      const dx = this.pointer[0] - this.w / 2;
      const d = Math.hypot(dx, this.pointer[1] - (this.box[1] + this.box[3] / 2));
      if (d < 130) toward = Math.max(-1, Math.min(1, dx / 60)) * 6 * Math.min(1, (130 - d) / 50);
    }
    this.lean += (toward - this.lean) * Math.min(1, dt * 8);

    const held = this.press && free;
    for (let left = dt; left > 0; left -= 1 / 60) {
      const step = Math.min(left, 1 / 60);
      for (const [spring, target] of [
        [this.squash, held ? 0.24 : 0],
        [this.shiftX, held ? this.pull[0] : 0],
        [this.shiftY, held ? this.pull[1] : 0],
      ] as [number[], number][]) {
        spring[1] += ((target - spring[0]) * 320 - spring[1] * 14) * step;
        spring[0] += spring[1] * step;
      }
    }

    const pose = this.move ? poseOf(this.move.name, this.move.t) : { ...STILL };
    if (still) return { ...STILL, eyes: pose.eyes };
    pose.dx += this.lean + this.shiftX[0];
    pose.lift -= this.shiftY[0];
    pose.sx *= 1 + this.squash[0] * 0.7;
    pose.sy *= 1 - this.squash[0];
    if (held) pose.eyes = "wide";
    return pose;
  }

  setPower(power: number): void {
    this.power = Math.max(0.5, Math.min(5, power));
  }

  setActivity(activity: Activity): void {
    if (activity !== this.activity) {
      this.activity = activity;
      this.since = 0;
      this.fade = 0;
      // Being asked something wins over play, at once.
      if (activity === "waiting") {
        this.move = null;
        this.press = null;
      }
      this.idleFor = 0;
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
    this.drawnAt = performance.now();
    const pose = this.animate(dt);
    const playing = this.move !== null || this.press !== null;

    const alert = a === "waiting";
    const fg = alert ? theme.colors.alert : theme.colors.fg;
    const bright = alert ? theme.colors.alert : theme.colors.bright;
    const dim = theme.colors.dim;
    const bg = theme.colors.bg;
    // Playing with it wakes it for a moment.
    const asleep = a === "offline" && !playing;

    // ---- body placement and motion
    const unit = 10;
    const bw = BODY[0].length * unit;
    const bh = (BODY.length + 1) * unit;
    const busy = !["offline", "idle", "typing", "waiting"].includes(a);
    const bob = asleep
      ? Math.sin(time * 1.2) * 1.2
      : Math.sin(time * (busy ? 7 : 2.4)) * (busy ? 1.5 : 2.2);
    const jumpY = Math.sin(this.jump * Math.PI) * 18 + this.hop * 5 + pose.lift;
    const x0 = Math.round(w / 2 - bw / 2);
    const y0 = Math.round(h - bh - 22 - bob - jumpY);
    this.box = [x0, y0, bw, bh];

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
    ctx.globalAlpha = Math.max(0, 0.25 - jumpY / 120);
    ctx.fillRect(w / 2 - bw / 2 + 6 + jumpY / 3 + pose.dx, h - 20, bw - 12 - jumpY / 1.5, 3);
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

    // The figure bends around its feet.
    const facing = Math.sign(pose.sx) || 1;
    ctx.save();
    if (pose.sink) {
      // Under the floor is out of sight.
      ctx.beginPath();
      ctx.rect(0, 0, w, h - 18);
      ctx.clip();
    }
    ctx.translate(w / 2 + pose.dx, y0 + bh + pose.sink);
    if (pose.turn) {
      ctx.translate(0, -bh / 2);
      ctx.rotate(pose.turn);
      ctx.translate(0, bh / 2);
    }
    ctx.scale(facing * Math.max(0.12, Math.abs(pose.sx)), pose.sy);
    ctx.translate(-w / 2, -(y0 + bh));
    /** How far a row is torn sideways by a glitch. */
    const tear = (row: number) => (pose.glitch ? (((Math.floor(this.move!.t * 18) + row * 7) % 5) - 2) * 4 * pose.glitch : 0);

    ctx.save();
    ctx.globalAlpha = asleep ? 0.45 : pose.alpha;
    ctx.shadowColor = fg;
    ctx.shadowBlur = asleep ? 0 : 6 + this.power * 2;

    // ---- legs
    const walking = a === "run" || a === "agent" || (a === "web" && false);
    const typingLegs = a === "writing";
    LEGS.forEach((lx, i) => {
      let lift = 0;
      if (walking && !this.move) lift = (Math.floor(time * 8) + i) % 2 ? 3 : 0;
      else if (typingLegs) lift = 0;
      else if (this.jump > 0.1) lift = 2;
      if (this.move) lift = pose.legs[i < 2 ? 0 : 1];
      ctx.fillStyle = fg;
      ctx.fillRect(x0 + lx * unit, y0 + BODY.length * unit, unit, unit - lift);
    });

    // ---- body (the side "arms" are the full-width third row)
    const armUp = (side: 0 | 1): number => {
      if (this.move) return Math.round(pose.arms[side]);
      if (a === "writing") return (Math.floor(time * 10) + side) % 2 ? 4 : 0;
      if (a === "waiting") return side === 1 ? 4 + Math.round(Math.sin(time * 10) * 3) : 0;
      if (a === "edit") return side === 1 ? (Math.floor(time * 6) % 2 ? 5 : 1) : 0;
      return this.jump > 0.1 ? 6 : 0;
    };
    BODY.forEach((row, ry) => {
      [...row].forEach((c, rx) => {
        if (c !== "#" && c !== "e") return;
        let dy = 0;
        if (ry === 2 && rx === 0) dy = -armUp(0);
        if (ry === 2 && rx === row.length - 1) dy = -armUp(1);
        ctx.fillStyle = fg;
        ctx.fillRect(x0 + rx * unit + tear(ry), y0 + ry * unit + dy, unit, unit);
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
    if (pose.look) look = pose.look;
    const eyes = asleep ? "shut" : pose.eyes !== "open" ? pose.eyes : blink ? "shut" : "open";
    if (facing > 0) {
      for (const ex of [3, 7]) {
        const one = eyes === "wink" ? (ex === 7 ? "happy" : "open") : eyes;
        this.drawEye(x0 + ex * unit + tear(1), y0 + unit, unit, one, look, bg, bright);
      }
      if (pose.mouth) {
        ctx.fillStyle = bg;
        ctx.fillRect(x0 + 4.5 * unit, y0 + 2 * unit + 1, 2 * unit, pose.mouth);
      }
    }
    this.drawProps(x0, y0, fg, bright, dim, bg, dt);
    ctx.restore();
    this.drawMoveExtras(w / 2 + pose.dx, y0, bright, dt);

    // ---- what it is doing
    ctx.globalAlpha = this.fade;
    const cx = w / 2;
    const top = y0 - 10;
    // The sleeping and listening marks make way for play.
    switch (playing && a !== "waiting" ? "none" : PROPS[a]) {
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

  private drawEye(x: number, y: number, unit: number, eyes: Pose["eyes"], look: Pt, bg: string, bright: string): void {
    const { ctx } = this;
    ctx.fillStyle = bg;
    if (eyes === "shut") {
      ctx.fillRect(x, y + unit / 2, unit, 2);
    } else if (eyes === "happy") {
      // A little arch.
      ctx.fillRect(x + 3, y + 2, 4, 3);
      ctx.fillRect(x, y + 5, 3, 3);
      ctx.fillRect(x + 7, y + 5, 3, 3);
    } else if (eyes === "heart") {
      ctx.fillStyle = this.theme.colors.alert;
      ctx.fillRect(x, y + 1, 4, 4);
      ctx.fillRect(x + 6, y + 1, 4, 4);
      ctx.fillRect(x, y + 3, 10, 3);
      ctx.fillRect(x + 2, y + 6, 6, 2);
      ctx.fillRect(x + 4, y + 8, 2, 2);
    } else if (eyes === "cross") {
      for (let i = 0; i < 4; i++) {
        ctx.fillRect(x + 1 + i * 2, y + 1 + i * 2, 2, 2);
        ctx.fillRect(x + 7 - i * 2, y + 1 + i * 2, 2, 2);
      }
    } else {
      const wide = eyes === "wide";
      const px = wide ? 0 : Math.round(look[0] * 2.5);
      const py = wide ? 0 : Math.round(look[1] * 2.5);
      const edge = wide ? 1 : 2;
      ctx.fillRect(x + edge + px, y + edge + py, unit - edge * 2, unit - edge * 2);
      // A glint.
      ctx.fillStyle = bright;
      ctx.globalAlpha = 0.7;
      ctx.fillRect(x + edge + 1 + px, y + edge + 1 + py, 2, 2);
      ctx.globalAlpha = 1;
    }
  }

  /** The things a reaction is played with, moving with the body. */
  private drawProps(x: number, y: number, fg: string, bright: string, dim: string, bg: string, dt: number): void {
    const move = this.move;
    if (!move || stillness.matches) return;
    const { ctx } = this;
    const t = move.t;
    const p = t / MOVES[move.name];
    const box = (bx: number, by: number, bw: number, bh: number, color: string) => {
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(x + bx), Math.round(y + by), bw, bh);
    };
    const spark = (bx: number, by: number, glyph: string, vx: number, vy: number, life = 0.8) =>
      this.sparks.push({ x: x + bx, y: y + by, vx, vy, life, glyph });
    const now = (every: number) => Math.floor(t / every) !== Math.floor((t - dt) / every);
    switch (move.name) {
      case "juggle":
        for (let i = 0; i < 3; i++) {
          const k = (t * 1.3 + i / 3) % 1;
          box(8 + k * 88, -6 - Math.sin(k * Math.PI) * 42, 7, 7, i === 1 ? fg : bright);
        }
        break;
      case "type":
        box(20, 36, 70, 14, dim);
        for (let r = 0; r < 2; r++) {
          for (let k = 0; k < 8; k++) box(23 + k * 8, 39 + r * 5, 6, 3, (Math.floor(t * 18) * 5 + k * 3 + r) % 11 === 0 ? bright : bg);
        }
        if (now(0.09)) spark(30 + Math.random() * 50, 34, this.glyph(), (Math.random() - 0.5) * 40, -60, 0.6);
        break;
      case "sip": {
        const up = Math.min(1, p * 4, (1 - p) * 4);
        const cx = 110 - up * 34;
        box(cx, 26 - up * 4, 14, 15, bright);
        box(cx + 14, 29 - up * 4, 4, 7, bright);
        box(cx + 3, 29 - up * 4, 8, 2, dim);
        for (let i = 0; i < 2; i++) box(cx + 3 + i * 6 + Math.sin(t * 5 + i) * 2, 16 - up * 4 - ((t * 14 + i * 5) % 10), 2, 4, dim);
        break;
      }
      case "shades": {
        const drop = Math.min(1, p / 0.4);
        const by = -34 + drop * drop * 44;
        box(24, by, 66, 3, bg);
        box(27, by, 18, 11, bg);
        box(67, by, 18, 11, bg);
        box(30, by + 2, 4, 3, bright);
        box(70 + (p > 0.7 ? 8 : 0), by + 2, 4, 3, bright);
        break;
      }
      case "sneeze":
        if (p > 0.55 && p < 0.7) spark(55, 30, "*", (Math.random() - 0.5) * 220, 10 + Math.random() * 60, 0.5);
        break;
      case "hiccup":
        if (now(0.6)) spark(100, -2, "hic", 16, -30);
        break;
      case "crack":
        if (p > 0.45 && p < 0.9 && now(0.3)) spark(p < 0.65 ? 0 : 110, 6, "crk", p < 0.65 ? -20 : 20, -24, 0.6);
        break;
      case "shy": {
        const up = Math.min(1, p * 6, (1 - p) * 6);
        for (const hx of [24, 66]) {
          box(hx, 24 - up * 16, 20, 13, fg);
          box(hx, 24 - up * 16, 20, 2, bright);
          for (let i = 1; i < 3; i++) box(hx + i * 7 - 1, 26 - up * 16, 1, 7, bg);
        }
        for (const bx of [14, 86]) box(bx, 25, 10, 3, this.theme.colors.alert);
        break;
      }
      case "hearts":
        if (now(0.22)) spark(10 + Math.random() * 90, -2, "\u2665", (Math.random() - 0.5) * 20, -34, 1);
        break;
      case "salute": {
        const up = Math.min(1, p * 5, (1 - p) * 5);
        box(100 - up * 14, 22 - up * 20, 14, 7, bright);
        box(108 - up * 10, 24 - up * 12, 7, 7, fg);
        break;
      }
      case "magic": {
        // A top hat, a wand, and what comes out.
        box(34, -5, 42, 5, bright);
        box(42, -25, 26, 20, dim);
        box(42, -11, 26, 4, fg);
        if (p < 0.6) {
          const wx = 104 - Math.abs(Math.sin(t * 9)) * 16;
          box(wx, -8, 3, 22, bright);
          box(wx - 2, -12, 7, 5, fg);
        } else {
          const rise = Math.min(1, (p - 0.6) * 5);
          box(47, -25 - rise * 16, 5, 12, bright);
          box(58, -25 - rise * 16, 5, 12, bright);
          box(47, -25 - rise * 6, 16, 8, bright);
          if (now(0.1)) spark(55, -34, "+", (Math.random() - 0.5) * 120, (Math.random() - 0.6) * 90, 0.6);
        }
        break;
      }
      case "doze":
        if (p > 0.2 && p < 0.65 && now(0.35)) spark(92, 0, "z", 14, -26, 1.1);
        if (p > 0.7 && p < 0.9) {
          box(53, -26, 5, 12, bright);
          box(53, -11, 5, 4, bright);
        }
        break;
      case "feet":
        box(52, -16 + Math.sin(t * 6) * 2, 5, 3, bright);
        box(57, -22 + Math.sin(t * 6) * 2, 3, 7, bright);
        box(50, -24 + Math.sin(t * 6) * 2, 9, 3, bright);
        break;
      case "victory":
        for (const sx of [-10, 112]) {
          const by = -12 - Math.abs(Math.sin(t * 7 + sx)) * 6;
          box(sx + 3, by, 3, 9, bright);
          box(sx, by + 3, 9, 3, bright);
        }
        if (now(0.07)) spark(Math.random() * 110, -20, Math.random() < 0.5 ? "*" : "+", (Math.random() - 0.5) * 50, 30, 0.9);
        break;
      case "headbang":
        if (now(0.25)) spark(Math.random() < 0.5 ? 0 : 108, -4, "\u266a", (Math.random() - 0.5) * 40, -30, 0.9);
        break;
      case "balloon": {
        const sway = Math.sin(t * 3) * 4;
        box(106, -2, 1, 24, dim);
        box(96 + sway, -30, 22, 24, this.theme.colors.alert);
        box(93 + sway, -26, 28, 16, this.theme.colors.alert);
        box(100 + sway, -26, 4, 6, bright);
        box(104 + sway, -6, 6, 4, this.theme.colors.alert);
        break;
      }
      case "kick":
        if (p > 0.25 && p < 0.7) {
          box(90, 38, 30, 8, fg);
          const fly = (p - 0.25) / 0.45;
          box(122 + fly * 44, 36 - Math.sin(fly * Math.PI) * 34, 9, 9, bright);
        } else if (p <= 0.25) box(122, 41, 9, 9, bright);
        break;
      case "wink":
        if (p > 0.25 && p < 0.75) {
          box(104, -6, 3, 9, bright);
          box(101, -3, 9, 3, bright);
        }
        break;
    }
  }

  /** Stars round a dizzy head, laughter, the mark of a surprise. */
  private drawMoveExtras(cx: number, y: number, color: string, dt: number): void {
    const move = this.move;
    if (!move || stillness.matches) return;
    const { ctx } = this;
    ctx.fillStyle = color;
    if (move.name === "dizzy") {
      for (let i = 0; i < 3; i++) {
        const a = move.t * 6 + (i * Math.PI * 2) / 3;
        const x = Math.round(cx + Math.cos(a) * 34);
        const sy = Math.round(y - 8 + Math.sin(a) * 7);
        ctx.fillRect(x - 4, sy - 1, 9, 3);
        ctx.fillRect(x - 1, sy - 4, 3, 9);
      }
    } else if (move.name === "laugh") {
      if (Math.random() < dt * 7) {
        const side = Math.random() < 0.5 ? -1 : 1;
        this.sparks.push({ x: cx + side * 60, y: y + 6, vx: side * 14, vy: -34, life: 0.8, glyph: "ha" });
      }
    } else if (move.name === "surprise" && move.t < 0.6) {
      ctx.fillRect(Math.round(cx) - 2, y - 24, 5, 12);
      ctx.fillRect(Math.round(cx) - 2, y - 9, 5, 4);
    }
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

// ---- a figure of its own ---------------------------------------------------------

export interface AvatarOptions {
  /** Size on screen in CSS pixels. */
  width?: number;
  height?: number;
  /** Its colours; those of the app's figure when left out. */
  theme?: Theme;
}

export interface Avatar {
  /** The figure, for setActivity, pulse, poke and setPower. It starts idle. */
  character: Character;
  dispose(): void;
}

/** The part of the drawing a mounted figure shows. */
const SPACE = [240, 190] as const;

/**
 * A live figure on its own canvas, to play with. It draws itself only while
 * the canvas is in view and the window is focused; dispose it when done.
 */
export function mountAvatar(canvas: HTMLCanvasElement, options: AvatarOptions = {}): Avatar {
  const { width = 192, height = 152, theme = Character.theme } = options;
  if (!theme) throw new Error("mountAvatar needs a theme");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.style.touchAction = "none";
  canvas.style.cursor = "pointer";
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d")!;
  const character = new Character(canvas, theme);
  const view = character.fit(width, height, ...SPACE);
  character.setActivity("idle");

  let frame = 0;
  let last = 0;
  let inView = false;
  let disposed = false;
  const paint = (now: number) => {
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
    last = now;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr * view.z, 0, 0, dpr * view.z, dpr * view.x, dpr * view.y);
    character.draw(now / 1000, dt);
  };
  const loop = (now: number) => {
    frame = requestAnimationFrame(loop);
    if (now - last >= 33) paint(now);
  };
  const run = () => {
    const wanted = !disposed && inView && !document.hidden && document.hasFocus();
    if (wanted && !frame) {
      last = 0;
      // Drawn at once, so the click that focused the window still counts.
      paint(performance.now());
      frame = requestAnimationFrame(loop);
    } else if (!wanted && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };

  const unbind = new AbortController();
  const { signal } = unbind;
  window.addEventListener("focus", run, { signal });
  window.addEventListener("blur", () => (character.setPointer(null), run()), { signal });
  document.addEventListener("visibilitychange", run, { signal });
  window.addEventListener(
    "pointermove",
    (e) => {
      if (frame) character.setPointer(...character.toLocal(e.clientX, e.clientY));
    },
    { signal },
  );
  document.documentElement.addEventListener("pointerleave", () => character.setPointer(null), { signal });
  const seen = new IntersectionObserver((entries) => {
    inView = entries[entries.length - 1].isIntersecting;
    // A still frame even when the window is not focused.
    if (inView) paint(performance.now());
    run();
  });
  seen.observe(canvas);

  return {
    character,
    dispose(): void {
      disposed = true;
      run();
      seen.disconnect();
      unbind.abort();
      character.dispose();
    },
  };
}
