/**
 * Draws the brain and lets you move in it.
 *
 * The same kind of drawing as the Operator (particle.ts): one cloud of soft
 * dots, a dark solid outlined by light, everything computed per dot in the
 * vertex shader. What is new is a free camera, and notes: each one's state
 * (how bright, filtered out, selected, not born yet) sits in a small texture
 * the shader looks up, so thousands of notes cost the page nothing per frame.
 */
import { buildCells, buildCortex, buildThreads, type Grains, placeNotes, radiusOf, STRIDE, type Thread, threadsOf } from "./brainshape";
import type { BrainLink, BrainNode } from "./backend";
import { compile, smooth } from "./particle";
import { animationsOn } from "./scramble";

const VERT = `
attribute vec3 aPos;
attribute vec3 aNor;
attribute vec3 aCore;
attribute vec4 aInfo;   // x: 0 surface, 1 cell, 2 a cell's middle, 3+ a thread, 4 a spark; y: note

uniform mat3 uTurn;
uniform vec3 uTarget;
uniform float uDist;
uniform vec2 uFocal;    // in clip space
uniform float uFocalPx; // in canvas pixels
uniform float uDpr;
uniform float uTime;
uniform vec3 uTint;
uniform vec3 uAccent;
uniform float uArrive;  // 0 loose dust, 1 assembled
uniform float uQuiet;   // how far the surface steps back for what is picked
uniform float uDense;   // light per dot of the surface
uniform vec4 uRipple;   // where something was learned, and how long ago
uniform sampler2D uNotes;
uniform float uRows;

varying float vAlpha;
varying vec3 vColor;

float hash(float n) {
  return fract(sin(n * 12.9898) * 43758.5453);
}

// A note's state: brightness, matches the filter, present, picked.
vec4 note(float i) {
  return texture2D(uNotes, vec2((mod(i, 64.0) + 0.5) / 64.0, (floor(i / 64.0) + 0.5) / uRows));
}

vec3 curve(vec3 a, vec3 m, vec3 b, float t) {
  return mix(mix(a, m, t), mix(m, b, t), t);
}

void main() {
  float kind = aInfo.x;
  vec3 home = aPos;
  vec3 n = aNor;
  float light = 0.0;
  float size = 1.0;
  float seed = aInfo.z;
  vec3 color = uTint;
  float gone = 0.0;

  if (kind > 2.75) {
    // A THREAD between two notes, or a spark running along it.
    float spark = step(3.75, kind);
    float other = floor(aInfo.w + 0.001);
    float nth = (aInfo.w - other) * 16.0;
    vec4 a = note(aInfo.y);
    vec4 b = note(other);
    float here = a.z * b.z;
    float shown = min(a.y, b.y);
    float picked = smoothstep(0.7, 1.0, max(a.w, b.w));
    float t = aInfo.z;
    if (spark > 0.5) {
      // Most of the time a thread is quiet; now and then one fires.
      float turn = uTime * 0.13 + aInfo.z * 7.0;
      float fires = step(hash(floor(turn) + aInfo.z * 31.0), 0.1 + 0.5 * picked);
      t = fract(turn) * 2.6 - nth * 0.012;
      fires *= step(0.0, t) * step(t, 1.0);
      light = fires * (1.0 - nth / 8.0) * (0.55 + 0.45 * picked) * smoothstep(0.0, 0.1, t) * smoothstep(1.0, 0.9, t);
      size = 2.1 - nth * 0.15;
    } else {
      float weight = (kind - 3.0) * 2.0;
      light = mix(0.2 * weight * (1.0 - 0.5 * uQuiet), 0.62, picked);
    }
    home = curve(aPos, aNor, aCore, t);
    light *= here * mix(0.12, 1.0, shown);
    color = mix(uTint, uAccent, 0.35 + 0.45 * picked);
    light *= smoothstep(0.75, 1.0, uArrive);
  } else if (kind > 0.5) {
    // A CELL: a round body and thin arms, in the colour of its light.
    vec4 s = note(aInfo.y);
    float middle = step(1.5, kind);
    float arm = aInfo.w * (1.0 - middle);
    float breath = 1.0 + 0.05 * sin(uTime * 1.1 + aInfo.y * 2.4);
    vec3 sway = vec3(sin(uTime * 0.7 + aInfo.y), cos(uTime * 0.6 + aInfo.y * 1.7), sin(uTime * 0.5 + aInfo.y * 0.6)) * 0.004 * arm;
    home = aCore + aPos * s.z * breath * (1.0 + 0.16 * s.w) + sway;
    light = mix(0.2, 0.95, s.x) + s.w * 0.45;
    light *= mix(1.0, 0.45, arm) * (0.85 + 0.15 * sin(uTime * 1.3 + seed * 40.0));
    light *= mix(0.1, 1.0, s.y) * s.z;
    color = mix(uTint, uAccent, 0.3 + 0.5 * s.w);
    gone = step(s.z, 0.01);
    light *= smoothstep(0.5, 1.0, uArrive);
    size = middle > 0.5 ? 0.0 : 1.25;
  } else {
    // THE SURFACE, a hair of drift in every dot.
    vec3 drift = vec3(sin(uTime * (0.5 + seed) + seed * 90.0), cos(uTime * (0.4 + seed) + seed * 57.0), sin(uTime * (0.45 + seed) + seed * 31.0));
    home += drift * 0.004;
    float go = clamp(uArrive * 1.7 - seed * 0.7, 0.0, 1.0);
    go = 1.0 - pow(1.0 - go, 3.0);
    vec3 dust = (vec3(hash(seed * 91.0), hash(seed * 47.0 + 1.0), hash(seed * 73.0 + 2.0)) - 0.5) * 5.0;
    home = mix(dust, home, go);
  }

  vec3 e = uTurn * (home - uTarget);
  float depth = uDist - e.z;
  gl_Position = vec4(e.xy * uFocal, 0.0, depth);
  // One unit there, in pixels.
  float unit = uFocalPx / max(depth, 0.02);

  if (kind < 0.5) {
    vec3 m = uTurn * n;
    vec3 eye = normalize(vec3(-e.xy, depth));
    float facing = dot(m, eye);
    float rim = pow(1.0 - clamp(abs(facing), 0.0, 1.0), 2.2);
    float key = max(dot(m, normalize(vec3(-0.5, 0.8, 0.55))), 0.0);
    float bounce = max(dot(m, normalize(vec3(0.0, -0.85, 0.5))), 0.0);
    light = 0.25 + 0.5 * key * key + 0.75 * rim + 0.35 * pow(bounce, 3.0);
    // The furrows are drawn in light, the ridges between them stay dark.
    light *= mix(0.42, 1.15, aInfo.w);
    // The far side is seen through, faintly.
    light *= mix(0.1, 1.0, smoothstep(-0.2, 0.15, facing));
    // Something was learned: a ring of light runs out from it.
    float reach = distance(home, uRipple.xyz);
    light += exp(-pow((reach - uRipple.w * 0.9) * 9.0, 2.0)) * exp(-uRipple.w * 1.8) * 0.5;
    light *= 0.85 + 0.15 * sin(uTime * 1.3 + seed * 40.0);
    light *= uDense * (1.0 - 0.45 * uQuiet);
    // Close to the eye it opens up, so you can go in.
    light *= smoothstep(0.12, 0.9, depth);
    size = 1.0;
  }
  // Farther is dimmer.
  light *= mix(1.0, 0.45, smoothstep(0.0, 1.5, depth - uDist + 0.4));

  vColor = color;
  vAlpha = clamp(light, 0.0, 1.0);
  float grain = clamp(unit * 0.0042, 1.0, 2.6) * size;
  // A cell's middle grows with the cell but always stays a visible dot.
  float middleSize = clamp(unit / uDpr * aInfo.w * 0.62, 2.4, 16.0) * (1.0 + 0.5 * step(1.5, kind) * note(aInfo.y).w);
  gl_PointSize = uDpr * mix(grain / uDpr * max(1.0, uDpr * 0.8), middleSize, step(1.5, kind) * step(kind, 2.5));
  if (gone > 0.5 || depth < 0.02 && kind < 2.75) gl_Position = vec4(9.0, 9.0, 0.0, 1.0);
}
`;

const FRAG = `
precision mediump float;
uniform float uSolid;   // 1 for lines, which have no dot to round off
varying float vAlpha;
varying vec3 vColor;

void main() {
  float d = length(gl_PointCoord - 0.5);
  float a = mix(smoothstep(0.5, 0.25, d), 1.0, uSolid) * vAlpha;
  gl_FragColor = vec4(vColor * a, a);
}
`;

/** Half the height of the view, as an angle. */
const SPREAD = Math.tan((21 * Math.PI) / 180);
const CORTEX = 105000;
const NEAREST = 0.16;
const FARTHEST = 7;
/** How it stands when you open it: from the front left, a little above. */
const HOME = { yaw: 0.92, pitch: 0.2, at: [0, -0.02, -0.04] as const };
/** Untouched this long it starts to turn by itself, slowly. */
const IDLE_AFTER = 7000;
const IDLE_TURN = 0.045;
/** After the window loses focus it goes on this long, then holds still. */
const UNFOCUSED_FOR = 20000;
const ARRIVAL = 1.7;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export interface Spot {
  /** Canvas pixels. */
  x: number;
  y: number;
  /** One unit there, in pixels; 0 or less when it is behind you. */
  unit: number;
  depth: number;
}

export interface NoteLook {
  /** 0..1, how recently it was learned or used. */
  light: number;
  /** Passes the search and filters. */
  match: boolean;
  /** Exists at the time shown. */
  there: boolean;
  /** 1 picked, 0.5 next to what is picked, 0 otherwise. */
  picked: number;
}

interface View {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  dist: number;
}

/** #rrggbb or rgb() as 0..1. */
function parse(colour: string): [number, number, number] {
  const n = parseInt(colour.slice(1, 7), 16);
  return Number.isNaN(n) ? [1, 1, 1] : [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

let shared: Grains | null = null;

export class BrainEngine {
  readonly canvas = document.createElement("canvas");
  private gl: WebGLRenderingContext | null = null;
  private uniforms = new Map<string, WebGLUniformLocation | null>();
  private attributes: [number, number, number][] = [];
  private buffers: Record<"cortex" | "cells" | "lines" | "sparks", { buffer: WebGLBuffer | null; count: number }> = {
    cortex: { buffer: null, count: 0 },
    cells: { buffer: null, count: 0 },
    lines: { buffer: null, count: 0 },
    sparks: { buffer: null, count: 0 },
  };
  private texture: WebGLTexture | null = null;
  private rows = 1;

  private nodes: BrainNode[] = [];
  private centers: Float32Array = new Float32Array(0);
  private radii = new Float32Array(0);
  private threads: Thread[] = [];
  /** Four numbers a note (see `note()` in the shader): wanted, and shown now. */
  private goal = new Float32Array(0);
  private now = new Float32Array(0);
  private pulses = new Map<number, number>();
  private bytes = new Uint8Array(0);
  private changing = true;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private want: View = { x: 0, y: 0, z: 0, yaw: HOME.yaw, pitch: HOME.pitch, dist: 3 };
  private view: View = { ...this.want };
  /** The view has been moved by hand: a resize must not undo that. */
  private moved = false;
  private turn = new Float32Array(9);
  private time = 0;
  private arrive = 0;
  private quiet = 0;
  private quietGoal = 0;
  private ripple = [0, 0, 0, 99];
  private tint: [number, number, number] = [1, 1, 1];
  private accent: [number, number, number] = [1, 1, 1];
  private touchedAt = performance.now();
  /** Turning by itself is off (a note is open, the cursor is on one). */
  holdStill = false;
  /** How far the dust has settled: names wait for it. 0 to 1. */
  get settled(): number {
    return smooth(0.7, 1, this.arrive);
  }

  private raf = 0;
  private last = 0;
  private asked = 0;
  /** No movement: turned off in Settings, or the system asks for less. */
  private still = !animationsOn();
  private focused = document.hasFocus();
  private awakeUntil = performance.now() + UNFOCUSED_FOR;
  private timer = 0;
  private gone = false;
  private frames = 0;
  private spent = 0;
  private readonly unbind = new AbortController();
  private readonly watcher: ResizeObserver;

  /** `drawn` runs after every frame (labels follow it); `dt` is 0 for a redraw. */
  constructor(
    private host: HTMLElement,
    private drawn: (dt: number) => void,
  ) {
    this.canvas.setAttribute("aria-hidden", "true");
    host.prepend(this.canvas);
    this.build();
    const on = { signal: this.unbind.signal };
    window.addEventListener("focus", () => ((this.focused = true), this.gate()), on);
    window.addEventListener(
      "blur",
      () => {
        this.focused = false;
        this.awakeUntil = performance.now() + UNFOCUSED_FOR;
        this.gate();
      },
      on,
    );
    document.addEventListener("visibilitychange", () => this.gate(), on);
    window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => this.gate(), on);
    this.canvas.addEventListener("webglcontextlost", (e) => (e.preventDefault(), this.stop()), on);
    this.canvas.addEventListener(
      "webglcontextrestored",
      () => {
        this.build();
        this.upload();
        this.gate();
      },
      on,
    );
    this.watcher = new ResizeObserver(() => this.measure());
    this.watcher.observe(host);
    this.measure();
  }

  /** False where WebGL cannot start; the page works without the picture. */
  get works(): boolean {
    return this.gl !== null;
  }

  // ---- set-up ------------------------------------------------------------------------

  private build(): void {
    const gl = this.canvas.getContext("webgl", { alpha: true, antialias: true, premultipliedAlpha: true });
    this.gl = null;
    this.uniforms.clear();
    if (!gl || gl.isContextLost()) return;
    const vert = compile(gl, gl.VERTEX_SHADER, VERT);
    const frag = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram();
    if (!vert || !frag || !program) return;
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
    gl.useProgram(program);
    for (const name of ["uTurn", "uTarget", "uDist", "uFocal", "uFocalPx", "uDpr", "uTime", "uTint", "uAccent", "uArrive", "uQuiet", "uDense", "uRipple", "uNotes", "uRows", "uSolid"]) {
      this.uniforms.set(name, gl.getUniformLocation(program, name));
    }
    this.attributes = ([["aPos", 3, 0], ["aNor", 3, 3], ["aCore", 3, 6], ["aInfo", 4, 9]] as const).map(([name, size, from]) => {
      const at = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(at);
      return [at, size, from * 4];
    });
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    for (const [key, value] of [
      [gl.TEXTURE_MIN_FILTER, gl.NEAREST],
      [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ]) {
      gl.texParameteri(gl.TEXTURE_2D, key, value);
    }
    this.gl = gl;
    this.buffers.cortex = { buffer: null, count: 0 };
    this.buffers.cells = { buffer: null, count: 0 };
    this.buffers.lines = { buffer: null, count: 0 };
    this.buffers.sparks = { buffer: null, count: 0 };
    shared ??= buildCortex(CORTEX);
    this.fill("cortex", shared);
    this.changing = true;
  }

  private fill(name: "cortex" | "cells" | "lines" | "sparks", grains: Grains): void {
    const gl = this.gl;
    if (!gl) return;
    const slot = this.buffers[name];
    slot.buffer ??= gl.createBuffer();
    slot.count = grains.count;
    gl.bindBuffer(gl.ARRAY_BUFFER, slot.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, grains.data, gl.STATIC_DRAW);
  }

  private upload(): void {
    this.fill("cells", buildCells(this.nodes, this.centers));
    const { lines, sparks } = buildThreads(this.threads, this.centers, this.nodes.length);
    this.fill("lines", lines);
    this.fill("sparks", sparks);
    this.changing = true;
  }

  /** Show these notes. What a note looked like before is kept, by id. */
  setNotes(nodes: BrainNode[], links: BrainLink[]): void {
    const before = new Map(this.nodes.map((n, i) => [n.id, this.now.slice(i * 4, i * 4 + 4)]));
    this.nodes = nodes;
    this.centers = placeNotes(nodes);
    this.radii = new Float32Array(nodes.map((n) => radiusOf(n, nodes.length)));
    this.threads = threadsOf(nodes, links);
    this.rows = Math.max(1, Math.ceil(nodes.length / 64));
    this.bytes = new Uint8Array(64 * this.rows * 4);
    this.now = new Float32Array(nodes.length * 4);
    this.goal = new Float32Array(nodes.length * 4);
    nodes.forEach((n, i) => {
      const old = before.get(n.id);
      if (old) this.now.set(old, i * 4);
      else this.now[i * 4 + 1] = 1;
    });
    this.goal.set(this.now);
    this.pulses.clear();
    this.upload();
    this.ask();
  }

  setColours(tint: string, accent: string): void {
    this.tint = parse(tint);
    this.accent = parse(accent);
    this.ask();
  }

  /** How each note should look; it gets there in a moment. */
  setLooks(look: (i: number) => NoteLook, quiet: boolean): void {
    for (let i = 0; i < this.nodes.length; i++) {
      const l = look(i);
      this.goal[i * 4] = l.light;
      this.goal[i * 4 + 1] = l.match ? 1 : 0;
      this.goal[i * 4 + 2] = l.there ? 1 : 0;
      this.goal[i * 4 + 3] = l.picked;
    }
    this.quietGoal = quiet ? 1 : 0;
    this.changing = true;
    this.ask();
  }

  /** Something happened to a note: it flares and a ring runs out from it. */
  pulse(i: number, ring = true): void {
    if (this.still || i < 0 || i >= this.nodes.length) return;
    this.pulses.set(i, 1);
    if (ring) this.ripple = [...this.centers.subarray(i * 3, i * 3 + 3), 0];
    this.changing = true;
    this.ask();
  }

  // ---- the camera --------------------------------------------------------------------

  /** Pixels one unit spans at distance 1. */
  private get focal(): number {
    return this.height / 2 / SPREAD;
  }

  private fitDistance(): number {
    const unit = Math.min(this.height / 1.98, this.width / 2.35);
    return clamp(this.focal / Math.max(unit, 1), 2, FARTHEST);
  }

  private measure(): void {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.width = w;
    this.height = h;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cw = Math.round(w * this.dpr);
    const ch = Math.round(h * this.dpr);
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
      this.gl?.viewport(0, 0, cw, ch);
    }
    if (!this.moved) {
      this.want.dist = this.fitDistance();
      if (!this.frames) this.view.dist = this.want.dist;
    }
    this.gate();
    // Resizing clears the picture: put it back before it is seen.
    this.draw(0);
  }

  private touch(): void {
    this.touchedAt = performance.now();
    this.moved = true;
    this.ask();
  }

  orbit(dx: number, dy: number): void {
    this.want.yaw += dx * 0.0062;
    this.want.pitch = clamp(this.want.pitch + dy * 0.0062, -1.5, 1.5);
    this.touch();
  }

  /** From the eye's directions to the brain's: the turn, undone. */
  private unturn(x: number, y: number, z: number, v = this.want): [number, number, number] {
    const cy = Math.cos(v.yaw);
    const sy = Math.sin(v.yaw);
    const cp = Math.cos(v.pitch);
    const sp = Math.sin(v.pitch);
    const ay = cp * y + sp * z;
    const az = -sp * y + cp * z;
    return [cy * x - sy * az, ay, sy * x + cy * az];
  }

  private shift(dx: number, dy: number, dz: number): void {
    const [x, y, z] = this.unturn(dx, dy, dz);
    this.want.x = clamp(this.want.x + x, -1.6, 1.6);
    this.want.y = clamp(this.want.y + y, -1.6, 1.6);
    this.want.z = clamp(this.want.z + z, -1.8, 1.8);
  }

  /** Slide the brain with the cursor. */
  pan(dx: number, dy: number): void {
    const k = this.want.dist / this.focal;
    this.shift(-dx * k, dy * k, 0);
    this.touch();
  }

  /**
   * Closer (`by` above 1) or farther. What is under (x, y) stays there; with
   * a note under the cursor, you move to that note rather than past it.
   */
  zoom(by: number, x = this.width / 2, y = this.height / 2, toward = -1): void {
    const dist = clamp(this.want.dist / by, NEAREST, FARTHEST);
    const gain = 1 - dist / this.want.dist;
    const k = this.want.dist / this.focal;
    if (toward >= 0 && gain > 0) {
      const c = this.centers;
      this.want.x += (c[toward * 3] - this.want.x) * gain;
      this.want.y += (c[toward * 3 + 1] - this.want.y) * gain;
      this.want.z += (c[toward * 3 + 2] - this.want.z) * gain;
    } else {
      this.shift((x - this.width / 2) * k * gain, -(y - this.height / 2) * k * gain, 0);
    }
    this.want.dist = dist;
    this.touch();
  }

  /** Move to a note. */
  flyTo(i: number): void {
    if (i < 0 || i >= this.nodes.length) return;
    [this.want.x, this.want.y, this.want.z] = this.centers.subarray(i * 3, i * 3 + 3);
    this.want.dist = clamp(0.5 + this.radii[i] * 9, 0.5, 0.95);
    this.touch();
  }

  reset(): void {
    // The short way round.
    const full = Math.PI * 2;
    const yaw = HOME.yaw + Math.round((this.want.yaw - HOME.yaw) / full) * full;
    this.want = { x: HOME.at[0], y: HOME.at[1], z: HOME.at[2], yaw, pitch: HOME.pitch, dist: this.fitDistance() };
    this.touch();
    this.moved = false;
  }

  /** Stand at the opening view at once. */
  home(): void {
    this.measure();
    this.want = { x: HOME.at[0], y: HOME.at[1], z: HOME.at[2], yaw: HOME.yaw, pitch: HOME.pitch, dist: this.fitDistance() };
    this.view = { ...this.want };
    this.moved = false;
  }

  /** Where a point of the brain is on the canvas. */
  project(x: number, y: number, z: number, out: Spot): Spot {
    const t = this.turn;
    const dx = x - this.view.x;
    const dy = y - this.view.y;
    const dz = z - this.view.z;
    const ex = t[0] * dx + t[3] * dy + t[6] * dz;
    const ey = t[1] * dx + t[4] * dy + t[7] * dz;
    const ez = t[2] * dx + t[5] * dy + t[8] * dz;
    out.depth = this.view.dist - ez;
    out.unit = out.depth > 0.03 ? this.focal / out.depth : 0;
    out.x = this.width / 2 + ex * out.unit;
    out.y = this.height / 2 - ey * out.unit;
    return out;
  }

  projectNote(i: number, out: Spot): Spot {
    return this.project(this.centers[i * 3], this.centers[i * 3 + 1], this.centers[i * 3 + 2], out);
  }

  /** Half the width of a note's body on the canvas, at `unit`. */
  bodyOf(i: number, unit: number): number {
    return this.radii[i] * unit;
  }

  /** The note nearest to a point of the canvas, or -1. */
  pick(x: number, y: number): number {
    const spot: Spot = { x: 0, y: 0, unit: 0, depth: 0 };
    let best = -1;
    let score = Infinity;
    for (let i = 0; i < this.nodes.length; i++) {
      if (this.goal[i * 4 + 1] < 0.5 || this.goal[i * 4 + 2] < 0.5) continue;
      this.projectNote(i, spot);
      if (spot.unit <= 0) continue;
      const away = Math.hypot(spot.x - x, spot.y - y);
      const body = this.radii[i] * spot.unit;
      if (away > Math.max(13, body * 1.5)) continue;
      // Of two as close to the cursor, the one in front.
      const s = away / Math.max(13, body) + spot.depth * 0.15;
      if (s < score) {
        score = s;
        best = i;
      }
    }
    return best;
  }

  // ---- drawing -----------------------------------------------------------------------

  private step(dt: number): void {
    const { still } = this;
    this.time += still ? 0 : dt;
    this.ripple[3] += dt;
    this.arrive = still ? 1 : Math.min(1, this.arrive + dt / ARRIVAL);
    const resting = performance.now() - this.touchedAt > IDLE_AFTER;
    if (resting && !this.holdStill && !still) this.want.yaw += dt * IDLE_TURN;
    const ease = still ? 1 : 1 - Math.exp(-dt * 9);
    for (const k of ["x", "y", "z", "yaw", "pitch", "dist"] as const) this.view[k] += (this.want[k] - this.view[k]) * ease;
    this.quiet += (this.quietGoal - this.quiet) * ease;
    if (this.changing) this.settle(still ? 1 : 1 - Math.exp(-dt * 7), dt);
  }

  /** Move every note's look toward the wanted one, and hand them to the shader. */
  private settle(ease: number, dt: number): void {
    const { now, goal, bytes } = this;
    let left = 0;
    for (let i = 0; i < now.length; i++) {
      const gap = goal[i] - now[i];
      if (Math.abs(gap) < 0.004) now[i] = goal[i];
      else {
        now[i] += gap * ease;
        left = 1;
      }
      bytes[i] = now[i] * 255;
    }
    for (const [i, p] of this.pulses) {
      const next = p - dt * 0.45;
      if (next <= 0) this.pulses.delete(i);
      else this.pulses.set(i, next);
      bytes[i * 4 + 3] = Math.max(bytes[i * 4 + 3], Math.max(0, next) * 255);
      bytes[i * 4] = Math.max(bytes[i * 4], Math.max(0, next) * 255);
      left = 1;
    }
    this.changing = left > 0 || this.pulses.size > 0;
    const gl = this.gl;
    if (!gl || !now.length) return;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, this.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  }

  private draw(dt: number): void {
    if (!this.width) return;
    const { yaw, pitch } = this.view;
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    // Yaw about y, then pitch about x, by columns.
    this.turn.set([cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy]);
    const gl = this.gl;
    if (gl) {
      const u = (name: string) => this.uniforms.get(name) ?? null;
      const f = this.focal;
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniformMatrix3fv(u("uTurn"), false, this.turn);
      gl.uniform3f(u("uTarget"), this.view.x, this.view.y, this.view.z);
      gl.uniform1f(u("uDist"), this.view.dist);
      gl.uniform2f(u("uFocal"), (f * 2) / this.width, (f * 2) / this.height);
      gl.uniform1f(u("uFocalPx"), f * this.dpr);
      gl.uniform1f(u("uDpr"), this.dpr);
      gl.uniform1f(u("uTime"), this.time);
      gl.uniform3f(u("uTint"), ...this.tint);
      gl.uniform3f(u("uAccent"), ...this.accent);
      gl.uniform1f(u("uArrive"), this.arrive);
      gl.uniform1f(u("uQuiet"), this.quiet);
      const unit = f / this.view.dist;
      gl.uniform1f(u("uDense"), clamp((unit / 330) ** 0.8, 0.3, 1.25));
      gl.uniform4f(u("uRipple"), this.ripple[0], this.ripple[1], this.ripple[2], this.ripple[3]);
      gl.uniform1f(u("uRows"), this.rows);
      this.part("cortex", gl.POINTS, 0);
      if (this.nodes.length) {
        this.part("lines", gl.LINES, 1);
        this.part("sparks", gl.POINTS, 0);
        this.part("cells", gl.POINTS, 0);
      }
    }
    this.drawn(dt);
  }

  private part(name: "cortex" | "cells" | "lines" | "sparks", how: number, solid: number): void {
    const gl = this.gl;
    const { buffer, count } = this.buffers[name];
    if (!gl || !buffer || !count) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (const [at, size, from] of this.attributes) gl.vertexAttribPointer(at, size, gl.FLOAT, false, STRIDE * 4, from);
    gl.uniform1f(this.uniforms.get("uSolid") ?? null, solid);
    gl.drawArrays(how, 0, count);
  }

  // ---- when it runs ------------------------------------------------------------------

  private tick = (at: number): void => {
    this.raf = requestAnimationFrame(this.tick);
    if (at - this.last < 1000 / 30 - 4) return;
    const dt = clamp((at - this.last) / 1000, 0, 0.066);
    this.last = at;
    const began = performance.now();
    this.step(dt);
    this.draw(dt);
    this.spent += performance.now() - began;
    this.frames++;
  };

  private stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /** Run only while someone can see it: on screen, in front, or left a moment ago. */
  private gate(): void {
    window.clearTimeout(this.timer);
    if (this.gone) return;
    this.still = !animationsOn();
    const left = this.awakeUntil - performance.now();
    const run = !document.hidden && !this.still && (this.focused || left > 0);
    if (!this.focused && left > 0) this.timer = window.setTimeout(() => this.gate(), left + 20);
    if (run && !this.raf) {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.tick);
    } else if (!run && this.raf) this.stop();
    if (!run) this.ask();
  }

  /** The animations setting changed. */
  recheck(): void {
    this.gate();
  }

  /** With no loop running, one frame for what just changed. */
  private ask(): void {
    if (this.raf || this.asked || this.gone) return;
    this.asked = requestAnimationFrame(() => {
      this.asked = 0;
      if (this.raf || this.gone) return;
      // Motion is off or the window is away: go straight to the end of it.
      this.step(this.still ? 0 : 0.5);
      this.draw(0);
      if (this.changing && !document.hidden) this.ask();
    });
  }

  stats(): { running: boolean; frames: number; ms: number } {
    return { running: this.raf !== 0, frames: this.frames, ms: this.frames ? this.spent / this.frames : 0 };
  }

  destroy(): void {
    this.gone = true;
    this.stop();
    cancelAnimationFrame(this.asked);
    window.clearTimeout(this.timer);
    this.unbind.abort();
    this.watcher.disconnect();
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl = null;
    this.canvas.remove();
  }
}
