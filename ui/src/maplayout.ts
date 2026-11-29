// Where things go on the project map: one frame per folder, a card per
// file. Frames are placed in columns by dependency (what uses something sits
// left of it), cards inside a frame in the same order, column by column.

import type { MapEdge, MapFile } from "./backend";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Layout {
  frames: Map<string, Box>;
  cards: Map<string, Box>;
  /** Card offsets inside their frame, to move cards with a dragged frame. */
  offsets: Map<string, Point>;
}

export const CARD_W = 214;
export const CARD_H = 78;
const GAP_X = 14;
const GAP_Y = 12;
const PAD = 16;
const HEAD = 36;
const COL_GAP = 170;
const ROW_GAP = 56;
/** Folders deeper than this share the frame of their ancestor. */
const MAX_DEPTH = 3;

/** The frame a file belongs to: its folder, at most MAX_DEPTH levels deep ("" = project root). */
export function groupOf(path: string): string {
  const parts = path.split("/");
  parts.pop();
  return parts.slice(0, MAX_DEPTH).join("/");
}

/** Name of a file inside its frame (keeps sub-folders below the frame's depth). */
export function cardName(path: string): string {
  const group = groupOf(path);
  return group ? path.slice(group.length + 1) : path;
}

/**
 * A column for every node: something that uses another node comes before it.
 * Cycles are broken where a depth-first walk finds them.
 */
export function ranks(nodes: string[], links: [string, string][]): Map<string, number> {
  const out = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const n of nodes) {
    out.set(n, []);
    indeg.set(n, 0);
  }
  for (const [a, b] of links) if (a !== b && out.has(a) && out.has(b)) out.get(a)!.push(b);

  // Drop the links that close a cycle.
  const state = new Map<string, 1 | 2>();
  const kept = new Map<string, string[]>(nodes.map((n) => [n, []]));
  const order = [...nodes].sort((a, b) => out.get(b)!.length - out.get(a)!.length);
  for (const start of order) {
    if (state.has(start)) continue;
    const stack: [string, number][] = [[start, 0]];
    state.set(start, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = out.get(top[0])![top[1]++];
      if (next === undefined) {
        state.set(top[0], 2);
        stack.pop();
      } else if (!state.has(next)) {
        kept.get(top[0])!.push(next);
        state.set(next, 1);
        stack.push([next, 0]);
      } else if (state.get(next) === 2) {
        kept.get(top[0])!.push(next);
      }
    }
  }

  // Longest path from the nodes nothing uses.
  for (const list of kept.values()) for (const b of list) indeg.set(b, indeg.get(b)! + 1);
  const rank = new Map<string, number>(nodes.map((n) => [n, 0]));
  const queue = nodes.filter((n) => indeg.get(n) === 0);
  while (queue.length) {
    const n = queue.shift()!;
    for (const b of kept.get(n)!) {
      rank.set(b, Math.max(rank.get(b)!, rank.get(n)! + 1));
      indeg.set(b, indeg.get(b)! - 1);
      if (indeg.get(b) === 0) queue.push(b);
    }
  }
  return rank;
}

interface FrameShape {
  files: string[];
  cols: number;
  rows: number;
  w: number;
  h: number;
}

function frameShape(files: string[]): FrameShape {
  const n = files.length;
  const cols = Math.max(1, Math.min(6, Math.ceil(Math.sqrt(n * 1.4))));
  const rows = Math.ceil(n / cols);
  return {
    files,
    cols,
    rows,
    w: PAD * 2 + cols * CARD_W + (cols - 1) * GAP_X,
    h: HEAD + PAD + rows * CARD_H + (rows - 1) * GAP_Y,
  };
}

/** Group the files by frame, each frame's files in dependency order. */
export function groupFiles(files: MapFile[], edges: MapEdge[]): Map<string, string[]> {
  const fileRank = ranks(
    files.map((f) => f.path),
    edges.map((e) => [e.from, e.to]),
  );
  const groups = new Map<string, string[]>();
  for (const f of files) {
    const g = groupOf(f.path);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(f.path);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => fileRank.get(a)! - fileRank.get(b)! || a.localeCompare(b));
  }
  return groups;
}

/**
 * Lay the map out. Frames with a saved position keep it; frames that are
 * new since then go in a row under everything else.
 */
export function layout(files: MapFile[], edges: MapEdge[], saved: Record<string, Point> = {}): Layout {
  const groups = groupFiles(files, edges);
  const names = [...groups.keys()];
  const groupLinks: [string, string][] = edges.map((e) => [groupOf(e.from), groupOf(e.to)]);
  const groupRank = ranks(names, groupLinks);
  const shapes = new Map(names.map((g) => [g, frameShape(groups.get(g)!)]));

  // Columns by rank; inside a column, frames follow the ones they connect to.
  const columns: string[][] = [];
  for (const g of names) {
    const r = groupRank.get(g)!;
    (columns[r] ??= []).push(g);
  }
  const placedY = new Map<string, number>();
  const frames = new Map<string, Box>();
  let x = 0;
  for (const column of columns.filter(Boolean)) {
    const pull = (g: string) => {
      const ys = groupLinks.filter(([a, b]) => b === g && placedY.has(a)).map(([a]) => placedY.get(a)!);
      return ys.length ? ys.reduce((s, y) => s + y, 0) / ys.length : Infinity;
    };
    column.sort((a, b) => pull(a) - pull(b) || shapes.get(b)!.files.length - shapes.get(a)!.files.length || a.localeCompare(b));
    let y = 0;
    let width = 0;
    for (const g of column) {
      const s = shapes.get(g)!;
      frames.set(g, { x, y, w: s.w, h: s.h });
      placedY.set(g, y);
      y += s.h + ROW_GAP;
      width = Math.max(width, s.w);
    }
    x += width + COL_GAP;
  }

  // Saved positions win; frames new since the last save go under the rest.
  const keptNames = names.filter((g) => saved[g]);
  if (keptNames.length) {
    let bottom = 0;
    let left = Infinity;
    for (const g of keptNames) {
      const box = frames.get(g)!;
      box.x = saved[g].x;
      box.y = saved[g].y;
      bottom = Math.max(bottom, box.y + box.h);
      left = Math.min(left, box.x);
    }
    let nx = left;
    for (const g of names.filter((n) => !saved[n])) {
      const box = frames.get(g)!;
      box.x = nx;
      box.y = bottom + ROW_GAP * 2;
      nx += box.w + COL_GAP / 2;
    }
  }

  const cards = new Map<string, Box>();
  const offsets = new Map<string, Point>();
  for (const [g, s] of shapes) {
    const f = frames.get(g)!;
    s.files.forEach((path, i) => {
      const col = Math.floor(i / s.rows);
      const row = i % s.rows;
      const off = { x: PAD + col * (CARD_W + GAP_X), y: HEAD + row * (CARD_H + GAP_Y) };
      offsets.set(path, off);
      cards.set(path, { x: f.x + off.x, y: f.y + off.y, w: CARD_W, h: CARD_H });
    });
  }
  return { frames, cards, offsets };
}

/** The bounds of a set of boxes. */
export function bounds(boxes: Iterable<Box>): Box {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const b of boxes) {
    x1 = Math.min(x1, b.x);
    y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  return x1 === Infinity ? { x: 0, y: 0, w: 0, h: 0 } : { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/**
 * A curved link between two boxes, leaving and entering on the sides that
 * face each other. `vertical` prefers top/bottom (the board runs top to bottom).
 */
export function linkPath(a: Box, b: Box, vertical = false): string {
  const ax = a.x + a.w / 2;
  const ay = a.y + a.h / 2;
  const bx = b.x + b.w / 2;
  const by = b.y + b.h / 2;
  const sideways = vertical ? Math.abs(by - ay) < (a.h + b.h) / 2 : Math.abs(bx - ax) > (a.w + b.w) / 2;
  let x1: number, y1: number, x2: number, y2: number, c1: Point, c2: Point;
  if (sideways) {
    const dir = bx > ax ? 1 : -1;
    x1 = ax + (dir * a.w) / 2;
    x2 = bx - (dir * b.w) / 2;
    y1 = ay;
    y2 = by;
    const bend = Math.max(40, Math.abs(x2 - x1) * 0.45);
    c1 = { x: x1 + dir * bend, y: y1 };
    c2 = { x: x2 - dir * bend, y: y2 };
  } else {
    const dir = by > ay ? 1 : -1;
    x1 = ax;
    x2 = bx;
    y1 = ay + (dir * a.h) / 2;
    y2 = by - (dir * b.h) / 2;
    const bend = Math.max(30, Math.abs(y2 - y1) * 0.45);
    c1 = { x: x1, y: y1 + dir * bend };
    c2 = { x: x2, y: y2 - dir * bend };
  }
  const r = (n: number) => Math.round(n * 10) / 10;
  return `M${r(x1)} ${r(y1)}C${r(c1.x)} ${r(c1.y)} ${r(c2.x)} ${r(c2.y)} ${r(x2)} ${r(y2)}`;
}

/** Board spacing: between ranks (rows), between wrapped sub-rows, between cards side by side. */
const BOARD_RANK_GAP = 150;
const BOARD_SUB_GAP = 40;
const BOARD_SIDE_GAP = 36;
/** Name of the frame holding the files nothing links to, on the board. */
export const UNLINKED = "(not linked to anything)";

/**
 * The board: every file on its own, laid out like a flowchart, top to
 * bottom. Files that use others sit above them; inside a row, files are
 * ordered to keep links short (a few barycenter sweeps). Files with no links at all go in
 * a block underneath. Cards with a saved position keep it.
 */
export function boardLayout(files: MapFile[], edges: MapEdge[], saved: Record<string, Point> = {}): Layout {
  const linked = new Set<string>();
  for (const e of edges) {
    linked.add(e.from);
    linked.add(e.to);
  }
  const graph = files.map((f) => f.path).filter((p) => linked.has(p));
  const lonely = files
    .map((f) => f.path)
    .filter((p) => !linked.has(p))
    .sort((a, b) => groupOf(a).localeCompare(groupOf(b)) || a.localeCompare(b));
  const rank = ranks(
    graph,
    edges.map((e) => [e.from, e.to]),
  );

  const columns: string[][] = [];
  for (const p of graph) (columns[rank.get(p)!] ??= []).push(p);
  const cols = columns.filter(Boolean);
  for (const c of cols) c.sort((a, b) => groupOf(a).localeCompare(groupOf(b)) || a.localeCompare(b));

  // Order each column by where its neighbours are, a few times each way.
  const preds = new Map<string, string[]>(graph.map((p) => [p, []]));
  const succs = new Map<string, string[]>(graph.map((p) => [p, []]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    succs.get(e.from)?.push(e.to);
    preds.get(e.to)?.push(e.from);
  }
  const pos = new Map<string, number>();
  const measure = (c: string[]) => c.forEach((p, i) => pos.set(p, (i + 0.5) / c.length));
  cols.forEach(measure);
  for (let pass = 0; pass < 6; pass++) {
    const forward = pass % 2 === 0;
    const order = forward ? cols : [...cols].reverse();
    for (const c of order) {
      const centre = (p: string) => {
        const near = (forward ? preds : succs).get(p)!.filter((n) => pos.has(n));
        return near.length ? near.reduce((s, n) => s + pos.get(n)!, 0) / near.length : pos.get(p)!;
      };
      const keyed = c.map((p) => [p, centre(p)] as const);
      keyed.sort((a, b) => a[1] - b[1]);
      c.splice(0, c.length, ...keyed.map(([p]) => p));
      measure(c);
    }
  }

  // Top to bottom: each rank is a row (files that use others above them).
  // A very wide row wraps into stacked sub-rows.
  const maxCols = Math.max(6, Math.ceil(Math.sqrt(graph.length) * 1.4));
  const shapes = cols.map((c) => {
    const sub = Math.ceil(c.length / maxCols);
    return { c, sub, per: Math.ceil(c.length / sub) };
  });
  const colW = CARD_W + BOARD_SIDE_GAP;
  const widest = Math.max(CARD_W, ...shapes.map((s) => s.per * colW - BOARD_SIDE_GAP));
  const cards = new Map<string, Box>();
  let y = 0;
  for (const s of shapes) {
    s.c.forEach((p, i) => {
      const row = Math.floor(i / s.per);
      const inRow = Math.min(s.per, s.c.length - row * s.per);
      const x0 = (widest - (inRow * colW - BOARD_SIDE_GAP)) / 2;
      const col = i % s.per;
      cards.set(p, { x: x0 + col * colW, y: y + row * (CARD_H + BOARD_SUB_GAP), w: CARD_W, h: CARD_H });
    });
    y += s.sub * (CARD_H + BOARD_SUB_GAP) - BOARD_SUB_GAP + BOARD_RANK_GAP;
  }

  // Files with no links: a grid under the board.
  const perRow = Math.max(1, Math.min(lonely.length, Math.floor((widest + GAP_X) / (CARD_W + GAP_X)) || 1, 12));
  const top = (graph.length ? y - BOARD_RANK_GAP + 140 : 0) + HEAD;
  lonely.forEach((p, i) => {
    cards.set(p, {
      x: PAD + (i % perRow) * (CARD_W + GAP_X),
      y: top + Math.floor(i / perRow) * (CARD_H + GAP_Y),
      w: CARD_W,
      h: CARD_H,
    });
  });

  // Saved places win; cards new since then go in a row under everything.
  const keep = [...cards.keys()].filter((p) => saved[p]);
  if (keep.length) {
    let bottom = 0;
    let left = Infinity;
    for (const p of keep) {
      const b = cards.get(p)!;
      b.x = saved[p].x;
      b.y = saved[p].y;
      bottom = Math.max(bottom, b.y + b.h);
      left = Math.min(left, b.x);
    }
    let nx = left;
    for (const p of [...cards.keys()].filter((q) => !saved[q])) {
      const b = cards.get(p)!;
      b.x = nx;
      b.y = bottom + 120;
      nx += CARD_W + GAP_X;
    }
  }

  const frames = new Map<string, Box>();
  if (lonely.length) {
    const b = bounds(lonely.map((p) => cards.get(p)!));
    frames.set(UNLINKED, { x: b.x - PAD, y: b.y - HEAD, w: b.w + PAD * 2, h: b.h + HEAD + PAD });
  }
  return { frames, cards, offsets: new Map() };
}
