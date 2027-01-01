/**
 * The brain's form, as points: two folded hemispheres, a cerebellum and a
 * stem, and a fixed place inside them for every note.
 *
 * Built the way the Operator's bust is (particle.ts): seeded, so it is the same
 * brain every time, and each point carries the direction its surface faces,
 * because the light is what draws the form.
 *
 * UNITS. The brain is about two units long. +x is its left side as you face
 * it, +y is up, +z is its front.
 */
import type { BrainKind, BrainLink, BrainNode } from "./backend";
import { clamp01, mulberry, normalize, smooth, type Vec3 } from "./particle";

/** Numbers per vertex: position, normal, core, info. */
export const STRIDE = 13;

// ---- the surface -------------------------------------------------------------------

/**
 * Waves of one length running every way. Where their sum is zero lies a maze
 * of long winding lines, evenly apart: the furrows of a cortex.
 */
const WAVES = (() => {
  const rand = mulberry(5);
  return Array.from({ length: 16 }, () => {
    const z = rand() * 2 - 1;
    const t = rand() * Math.PI * 2;
    const r = Math.sqrt(1 - z * z);
    const k = 24 + rand() * 7;
    return [r * Math.cos(t) * k, r * Math.sin(t) * k, z * k, rand() * Math.PI * 2];
  });
})();
/** Half the width of a furrow. */
const FURROW = 0.0105;

/** How deep in a furrow a point is: 0 on the ridges between them, 1 at the bottom. */
function fold(x: number, y: number, z: number): number {
  let f = 0;
  let gx = 0;
  let gy = 0;
  let gz = 0;
  for (const [a, b, c, d] of WAVES) {
    const at = a * x + b * y + c * z + d;
    f += Math.sin(at);
    const slope = Math.cos(at);
    gx += a * slope;
    gy += b * slope;
    gz += c * slope;
  }
  // Divided by how fast it changes, this is the distance to the line, so
  // every furrow is as wide as the next.
  const away = Math.abs(f) / (Math.hypot(gx, gy, gz) + 4);
  return Math.exp(-((away / FURROW) ** 2));
}

/** A point of one hemisphere in direction (dx outward, dy up, dz front). */
function cortex(side: number, dx: number, dy: number, dz: number, out: Vec3): number {
  // Narrower in front, fullest a little behind the middle; flat below.
  const wide = 1 - 0.2 * smooth(0.1, 1, dz) - 0.06 * smooth(-0.4, -1, dz);
  let x = dx > 0 ? 0.6 * dx * wide : 0.07 * dx;
  let y = (dy > 0 ? 0.68 : 0.46) * dy * (1 - 0.1 * smooth(0.2, 1, dz));
  let z = 0.98 * dz;
  // The temporal lobe: a bulge low on the outer side, toward the front.
  const t = Math.exp(-(((dy + 0.52) / 0.34) ** 2) - ((dz - 0.22) / 0.55) ** 2) * smooth(0.1, 0.6, dx);
  x += 0.07 * t;
  y -= 0.1 * t;
  // The long cleft above it, rising toward the back.
  const cleft = Math.exp(-(((y + 0.1 + 0.34 * (z - 0.1)) / 0.05) ** 2)) * smooth(0.35, 0.7, dx) * smooth(0.78, 0.5, z) * smooth(-0.5, -0.2, z);
  const f = Math.max(fold(x + side * 3.7, y, z), cleft);
  const sink = 1 - 0.05 * f * (dx > 0 ? 1 : 0.3) - 0.05 * cleft;
  out[0] = side * (0.075 + x * sink);
  out[1] = 0.1 + y * sink;
  out[2] = z * sink;
  return f;
}

function cerebellum(dx: number, dy: number, dz: number, out: Vec3): number {
  // Fine level leaves, and a dip down the middle.
  const leaf = 0.5 + 0.5 * Math.sin((dy * 0.24 + 0.05 * dz + 0.03 * Math.abs(dx)) * 118);
  const mid = Math.exp(-((dx / 0.14) ** 2));
  const sink = 1 - 0.05 * leaf - 0.14 * mid;
  out[0] = 0.48 * dx * sink;
  out[1] = -0.43 + 0.22 * dy * sink;
  out[2] = -0.6 + 0.32 * dz * sink;
  return leaf * 0.8;
}

function stem(along: number, angle: number, out: Vec3): number {
  const r = 0.125 - 0.045 * along + 0.035 * Math.exp(-(((along - 0.25) / 0.16) ** 2));
  out[0] = r * 1.1 * Math.cos(angle);
  out[1] = -0.3 - 0.62 * along;
  out[2] = -0.22 - 0.16 * along + r * Math.sin(angle);
  return 0.2;
}

export interface Grains {
  data: Float32Array;
  count: number;
}

/**
 * The surface. Its points are independent of each other, so any leading run of
 * them is an even, thinner copy of the whole brain.
 */
export function buildCortex(count: number): Grains {
  const rand = mulberry(11);
  const data = new Float32Array(count * STRIDE);
  const EPS = 0.01;
  const p: Vec3 = [0, 0, 0];
  const a: Vec3 = [0, 0, 0];
  const b: Vec3 = [0, 0, 0];
  for (let i = 0; i < count; i++) {
    const pick = rand();
    let depth = 0;
    let n: Vec3;
    if (pick < 0.95) {
      const side = rand() < 0.5 ? -1 : 1;
      let d: Vec3 = [0, 0, 1];
      const small = pick < 0.13;
      const at = (q: Vec3, into: Vec3) => (small ? cerebellum(q[0], q[1], q[2], into) : cortex(side, q[0], q[1], q[2], into));
      // Dots gather along the furrows, which draws them as winding lines.
      // The two inner walls stay thin: you look through them.
      for (let tries = 0; tries < 10; tries++) {
        const z = rand() * 2 - 1;
        const t = rand() * Math.PI * 2;
        const r = Math.sqrt(1 - z * z);
        d = [r * Math.cos(t), r * Math.sin(t), z];
        depth = at(d, p);
        if (rand() < (0.12 + 0.88 * depth) * (small ? 1 : 0.1 + 0.9 * smooth(-0.05, 0.3, d[0]))) break;
      }
      // Two directions square to d, and the surface's slope along each.
      const u = normalize(Math.abs(d[1]) < 0.9 ? [d[2], 0, -d[0]] : [0, -d[2], d[1]]);
      const v: Vec3 = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
      at(normalize([d[0] + u[0] * EPS, d[1] + u[1] * EPS, d[2] + u[2] * EPS]), a);
      at(normalize([d[0] + v[0] * EPS, d[1] + v[1] * EPS, d[2] + v[2] * EPS]), b);
      const ta: Vec3 = [a[0] - p[0], a[1] - p[1], a[2] - p[2]];
      const tb: Vec3 = [b[0] - p[0], b[1] - p[1], b[2] - p[2]];
      n = normalize([ta[1] * tb[2] - ta[2] * tb[1], ta[2] * tb[0] - ta[0] * tb[2], ta[0] * tb[1] - ta[1] * tb[0]]);
      const mirror = small ? 1 : side;
      if (n[0] * d[0] * mirror + n[1] * d[1] + n[2] * d[2] < 0) n = [-n[0], -n[1], -n[2]];
    } else {
      const along = rand();
      const angle = rand() * Math.PI * 2;
      depth = stem(along, angle, p);
      n = [Math.cos(angle), -0.1, Math.sin(angle)];
      // It is cut off below: let it thin out instead of ending.
      if (rand() < along * along) p[1] = 99;
    }
    data.set([...p, ...n, 0, 0, 0, 0, 0, rand(), depth], i * STRIDE);
  }
  return { data, count };
}

// ---- where notes live --------------------------------------------------------------

interface Lobe {
  kind: BrainKind;
  name: string;
  /** Its middle and half size; `pair` puts one in each hemisphere. */
  at: Vec3;
  size: Vec3;
  pair: boolean;
  /** Where its name stands, outside the brain; without one it is not named. */
  tag: Vec3 | null;
}

export const LOBES: Lobe[] = [
  { kind: "project", name: "Projects", at: [0.31, 0.2, 0.47], size: [0.22, 0.42, 0.44], pair: true, tag: [0.3, 0.72, 0.84] },
  { kind: "lesson", name: "Lessons", at: [0.33, 0.34, -0.33], size: [0.22, 0.37, 0.38], pair: true, tag: [0.3, 0.84, -0.66] },
  { kind: "design", name: "Design", at: [0.27, 0.12, -0.74], size: [0.17, 0.26, 0.14], pair: true, tag: [0.2, 0.3, -1.2] },
  { kind: "skill", name: "Skills", at: [0.44, -0.17, 0.14], size: [0.11, 0.1, 0.34], pair: true, tag: [0.46, -0.56, 0.5] },
  { kind: "protected", name: "Protected", at: [0.3, -0.17, -0.42], size: [0.12, 0.11, 0.22], pair: true, tag: [0.46, -0.78, 0.06] },
  { kind: "soul", name: "You", at: [0, 0.06, 0.04], size: [0.03, 0.03, 0.03], pair: false, tag: [0, 0.86, 0.1] },
  { kind: "index", name: "Index", at: [0, -0.3, -0.22], size: [0.03, 0.03, 0.03], pair: false, tag: null },
  { kind: "other", name: "Other notes", at: [0, -0.43, -0.6], size: [0.32, 0.1, 0.18], pair: false, tag: [0, -0.8, -0.72] },
];
const lobeOf = new Map(LOBES.map((l) => [l.kind, l]));

/** Well inside a hemisphere, so a cell never pokes through the surface. */
function within(x: number, y: number, z: number): boolean {
  const wide = 0.6 * (1 - 0.24 * smooth(0.1, 1, z));
  return Math.hypot((Math.abs(x) - 0.075) / wide, (y - 0.1) / (y > 0.1 ? 0.64 : 0.44), z / 0.98) < 0.84;
}

/** A number for a text, the same every time. */
export function seedOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** When a note first came to be. */
export const bornAt = (n: BrainNode) => n.created || n.modified;

/**
 * A place for every note: drawn from its own id inside its kind's lobe, moved
 * on only when an older note is already there. New notes therefore never move
 * the ones you know.
 */
export function placeNotes(nodes: BrainNode[]): Float32Array {
  const centers = new Float32Array(nodes.length * 3);
  const order = nodes.map((_, i) => i).sort((a, b) => bornAt(nodes[a]) - bornAt(nodes[b]) || (nodes[a].id < nodes[b].id ? -1 : 1));
  const placed: number[] = [];
  const GAP = 0.13;
  /** Apart as seen from the side too, which is how you come in. */
  const FLAT = 0.085;
  const TRIES = 20;
  for (const i of order) {
    const lobe = lobeOf.get(nodes[i].kind) ?? LOBES[LOBES.length - 1];
    const rand = mulberry(seedOf(nodes[i].id));
    const first = !placed.some((j) => nodes[j].kind === nodes[i].kind);
    let x = 0;
    let y = 0;
    let z = 0;
    for (let t = 0; t <= TRIES; t++) {
      const side = lobe.pair && rand() < 0.5 ? -1 : 1;
      for (let k = 0; k < 40; k++) {
        // A point in a drum, stretched to the lobe: from the side it is as
        // full in the middle as at the rim.
        const a = rand() * 2 - 1;
        const b = rand() * 2 - 1;
        const c = rand() * 2 - 1;
        if (b * b + c * c > 1) continue;
        x = side * (lobe.at[0] + a * lobe.size[0]);
        y = lobe.at[1] + b * lobe.size[1];
        z = lobe.at[2] + c * lobe.size[2];
        if (!lobe.pair || within(x, y, z)) break;
      }
      if (lobe.kind === "soul" && first) [x, y, z] = lobe.at;
      const ease = 1 - t / TRIES;
      const close = (j: number) => {
        const up = centers[j * 3 + 1] - y;
        const along = centers[j * 3 + 2] - z;
        return Math.hypot(centers[j * 3] - x, up, along) < GAP * ease || Math.hypot(up, along) < FLAT * ease;
      };
      if (!placed.some(close)) break;
    }
    centers.set([x, y, z], i * 3);
    placed.push(i);
  }
  return centers;
}

/** The radius of a note's cell body: longer notes are bigger. */
export function radiusOf(n: BrainNode, total: number): number {
  // A few cells are drawn larger, a great many smaller.
  const crowd = Math.max(0.5, 1.1 * Math.min(1, 80 / total) ** 0.35) + 0.5 * smooth(40, 4, total);
  const base = n.kind === "soul" ? 0.03 : 0.013;
  return (base + 0.021 * Math.sqrt(clamp01(n.bytes / 16000))) * crowd;
}

/**
 * The cells: for each note a round body, thin branching arms and one larger
 * dot at its middle that keeps it visible from afar.
 */
export function buildCells(nodes: BrainNode[], centers: Float32Array): Grains & { each: number } {
  const each = Math.round(Math.min(320, Math.max(28, 90000 / Math.max(1, nodes.length))));
  const data = new Float32Array(nodes.length * each * STRIDE);
  nodes.forEach((node, i) => {
    const rand = mulberry(seedOf(node.id) ^ 0x5bd1);
    const r = radiusOf(node, nodes.length);
    const c = [centers[i * 3], centers[i * 3 + 1], centers[i * 3 + 2]];
    const ball = (): Vec3 => {
      const z = rand() * 2 - 1;
      const t = rand() * Math.PI * 2;
      const q = Math.sqrt(1 - z * z);
      return [q * Math.cos(t), q * Math.sin(t), z];
    };
    const arms = Array.from({ length: 5 + Math.floor(rand() * 4) }, () => ({ way: ball(), bend: ball(), long: r * (2.2 + rand() * 2.6) }));
    const body = Math.round(each * 0.42);
    for (let g = 0; g < each; g++) {
      const at = (i * each + g) * STRIDE;
      if (g === 0) {
        data.set([0, 0, 0, 0, 0, 1, ...c, 2, i, 0.5, r], at);
      } else if (g < body) {
        const n = ball();
        data.set([n[0] * r, n[1] * r, n[2] * r, ...n, ...c, 1, i, rand(), 0], at);
      } else {
        const arm = arms[g % arms.length];
        // Denser near the body, thinning toward the tip, and forking halfway.
        const t = rand() ** 1.5;
        const fork = t > 0.5 ? (rand() < 0.5 ? 1 : -1) * (t - 0.5) * 0.8 : 0;
        const s = r * 0.9 + arm.long * t;
        const q = (k: number) => arm.way[k] * s + arm.bend[k] * arm.long * (0.35 * t * t) + arm.bend[(k + 1) % 3] * arm.long * fork;
        const loose = r * 0.12 * (1 - t);
        const n = ball();
        data.set([q(0) + n[0] * loose, q(1) + n[1] * loose, q(2) + n[2] * loose, ...n, ...c, 1, i, rand(), 0.25 + 0.75 * t], at);
      }
    }
  });
  return { data, count: nodes.length * each, each };
}

/** A link between two notes, by their places in the list. */
export interface Thread {
  a: number;
  b: number;
}

/** Each pair once, and only between notes that exist. */
export function threadsOf(nodes: BrainNode[], links: BrainLink[]): Thread[] {
  const at = new Map(nodes.map((n, i) => [n.id, i]));
  const seen = new Set<number>();
  const out: Thread[] = [];
  for (const link of links) {
    const a = at.get(link.from);
    const b = at.get(link.to);
    if (a === undefined || b === undefined || a === b) continue;
    const key = Math.min(a, b) * 65536 + Math.max(a, b);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ a, b });
  }
  return out;
}

/** Dots in the short train that runs along a link. */
const SPARKS = 7;

/**
 * The threads, as line pieces, and the sparks that travel them. Both hold the
 * two ends and a middle that pulls the curve inward; the shader bends them.
 */
export function buildThreads(threads: Thread[], centers: Float32Array, notes: number): { lines: Grains; sparks: Grains } {
  const degree = new Uint16Array(notes);
  for (const t of threads) {
    degree[t.a]++;
    degree[t.b]++;
  }
  const pieces = Math.round(Math.min(22, Math.max(6, 40000 / Math.max(1, threads.length))));
  const lines = new Float32Array(threads.length * pieces * 2 * STRIDE);
  const sparks = new Float32Array(threads.length * SPARKS * STRIDE);
  let l = 0;
  let s = 0;
  threads.forEach(({ a, b }, i) => {
    const rand = mulberry(i * 7919 + 3);
    const p = Array.from(centers.subarray(a * 3, a * 3 + 3));
    const q = Array.from(centers.subarray(b * 3, b * 3 + 3));
    const long = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    const mid = [0, 1, 2].map((k) => ((p[k] + q[k]) / 2) * 0.72 + (rand() - 0.5) * long * 0.3);
    // A note that everything links to (the index) keeps its threads quiet.
    // So do all of them when there are thousands.
    const weight = Math.min(0.9, Math.max(0.05, 5 / Math.max(degree[a], degree[b]))) * Math.min(1, (200 / threads.length) ** 0.8);
    for (let k = 0; k < pieces; k++) {
      for (const t of [k / pieces, (k + 1) / pieces]) {
        lines.set([...p, ...mid, ...q, 3 + weight * 0.5, a, t, b], l);
        l += STRIDE;
      }
    }
    const phase = rand();
    for (let k = 0; k < SPARKS; k++) {
      sparks.set([...p, ...mid, ...q, 4, a, phase, b + k / 16], s);
      s += STRIDE;
    }
  });
  return {
    lines: { data: lines, count: threads.length * pieces * 2 },
    sparks: { data: sparks, count: threads.length * SPARKS },
  };
}
