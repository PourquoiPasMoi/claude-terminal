/**
 * What surrounds the particle figure while there is work to show: under it, a
 * marionette bar with a puppet on strings for each helper agent at work; and a
 * keyboard whose keys light as the reply is written. This file only works out where everything is, frame by frame; the
 * engine in particle.ts draws it.
 */
import type { SubAgent } from "./agentview";
import type { Puppet, Rig, Scene } from "./particle";

export interface SceneAgent {
  /** Stays the same for as long as the agent is followed. */
  key: string;
  name: string;
  /** Type and model. */
  kind: string;
  /** What it is doing now, when known. */
  doing: string;
  status: SubAgent["status"];
  toolUses: number;
  open(): void;
}

/** Where a puppet (or the count of the rest) lies, for the page's hit targets. */
export interface SceneMarker {
  agent: SceneAgent;
  left: number;
  top: number;
  width: number;
  height: number;
}

type Ending = "done" | "failed" | "stopped";

interface Doll {
  agent: SceneAgent;
  born: number;
  gone: { at: number; how: Ending } | null;
  /** 1 just after a tool call, fading. */
  heat: number;
  /** Where its place is, eased. */
  x: number;
  y: number;
  unit: number;
  placed: boolean;
  seed: number;
}

/** No more puppets than this; the rest are counted. */
const MOST = 6;
/** Keys stay out this long after the last character. */
const HOLD_KEYS = 1400;
// Coming and going, in milliseconds; a finish flares and a failure slips first.
const JOIN = 180;
const FLARE = 200;
const SLIP = 600;
const RETRACT = 180;
/** How fast a change of place settles: nine tenths of the way in 160 ms. */
const SETTLE = 14;

const live = (status: SubAgent["status"]) => status === "running" || status === "waiting";
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** A weight close enough to an end is at it. */
const settle = (x: number) => (x < 0.004 ? 0 : x > 0.996 ? 1 : x);

// ---- the keyboard -------------------------------------------------------------

/** A key: its legend, and left, row and width in key pitches. */
type Key = [string, number, number, number];

const BOARD_WIDE = 14.5;
const ROW = 0.86;

const KEYS: Key[] = [];
/** A row of keys side by side from `left`; "name:width" is a wide one. */
function row(at: number, left: number, names: string[]): void {
  for (const name of names) {
    const [, label, wide] = /^(.+?)(?::([\d.]+))?$/.exec(name)!;
    const width = wide ? Number(wide) : 1;
    KEYS.push([label, left, at, width]);
    left += width;
  }
}
row(0, 0, [..."`1234567890-=", "back:1.5"]);
row(1, 0, ["tab:1.5", ..."qwertyuiop[]\\"]);
row(2, 0, ["caps:1.75", ..."asdfghjkl;'", "enter:1.75"]);
row(3, 0, ["shift:2.25", ..."zxcvbnm,./", "rshift:2.25"]);
row(4, 3.75, ["space:6"]);

const keyNamed = new Map(KEYS.map(([name], i) => [name, i]));
const key = (name: string) => keyNamed.get(name)!;
const SPACE = key("space");
const ENTER = key("enter");
const SHIFTS = [key("shift"), key("rshift")];

const SHIFTED = '~!@#$%^&*()_+{}|:"<>?';
const BASE = "`1234567890-=[]\\;',./";
const LOOKALIKE: Record<string, string> = { "’": "'", "‘": "'", "“": '"', "”": '"', "—": "-", "–": "-", "…": "." };

/** The key a character is typed on, and whether shift goes with it. */
export function keyFor(ch: string): { key: number; shift: boolean } {
  if (ch === "\n") return { key: ENTER, shift: false };
  let c = LOOKALIKE[ch] ?? ch;
  // An accented letter is pressed as its plain one.
  if (c.charCodeAt(0) > 127) c = c.normalize("NFD")[0];
  const symbol = SHIFTED.indexOf(c);
  if (symbol >= 0) return { key: key(BASE[symbol]), shift: true };
  const found = keyNamed.get(c.toLowerCase());
  // Emoji, other scripts and the space itself go to the space bar.
  if (found === undefined || c.length !== 1) return { key: SPACE, shift: false };
  return { key: found, shift: c !== c.toLowerCase() };
}

const LEGEND: Record<string, string> = { enter: "↵", shift: "⇧", rshift: "⇧" };

/** The grains of every key at this pitch: edge, legend and face. */
function keyGrains(pitch: number): Float32Array {
  const out: number[] = [];
  const size = Math.ceil(pitch * 1.6);
  const sheet = document.createElement("canvas");
  sheet.width = sheet.height = size;
  const ink = sheet.getContext("2d", { willReadFrequently: true })!;
  ink.font = `700 ${(pitch * 0.68).toFixed(1)}px Consolas, ui-monospace, monospace`;
  ink.textAlign = "center";
  ink.textBaseline = "middle";
  ink.fillStyle = "#fff";

  KEYS.forEach(([name, column, line, wide], k) => {
    const x = column * pitch + 0.8;
    const y = line * pitch * ROW + 0.8;
    const w = wide * pitch - 1.6;
    const h = pitch * ROW - 1.6;
    const add = (px: number, py: number, part: number) => out.push(px, py, k, part);
    for (let d = 0; d <= w; d += 1.35) {
      add(x + d, y, 0);
      add(x + d, y + h, 0);
    }
    for (let d = 1.35; d < h; d += 1.35) {
      add(x, y + d, 0);
      add(x + w, y + d, 0);
    }
    for (let py = 1.5; py < h - 0.5; py += 2) for (let px = 1.5; px < w - 0.5; px += 2) add(x + px, y + py, 2);

    const legend = LEGEND[name] ?? (name.length === 1 ? name.toUpperCase() : "");
    if (!legend) return;
    ink.clearRect(0, 0, size, size);
    ink.fillText(legend, size / 2, size / 2);
    const dots = ink.getImageData(0, 0, size, size).data;
    for (let py = 0; py < size; py++)
      for (let px = 0; px < size; px++)
        if (dots[(py * size + px) * 4 + 3] > 105) add(x + w / 2 + px - size / 2 + 0.5, y + h / 2 + py - size / 2 + 0.5, 1);
  });
  return new Float32Array(out);
}

// ---- the scene ----------------------------------------------------------------

export class FigureScene implements Scene {
  readonly rig: Rig = {
    x: 0, y: 0, u: 1, yaw: 0, pitch: 0, roll: 0,
    occL: 0, occT: 0, occR: 0, occB: 0, occOn: 0,
    hug: 0, hugL: 0, hugT: 0, hugR: 0, hugB: 0, hugScan: 0, hugScanY: 0, hugFlow: 0, hugRad: 14,
  };
  readonly lines = {
    ends: new Float32Array(64),
    look: new Float32Array(64),
    width: new Float32Array(16),
    count: 0,
  };
  readonly keyboard = { left: 0, top: 0, presence: 0, heat: new Float32Array(64), grains: new Float32Array(0) as Float32Array, version: 0 };
  puppets: Puppet[] = [];
  typing = 0;
  alert: [number, number, number] = [1, 0.36, 0.3];
  /** Reduced motion: everything is where it belongs, and nothing travels. */
  still = false;

  /** The puppets' places, and the agents that did not fit. */
  markers: SceneMarker[] = [];
  more: { count: number; left: number; top: number } | null = null;

  private dolls = new Map<string, Doll>();
  private held = 0;
  private extra = 0;
  private typedAt = -Infinity;
  private pitch = 0;
  /** 0..1: puppets are out. */
  private weight = 0;
  /** Half the bar's length, eased. */
  private half = 0;

  /** A reply is being typed, or was a moment ago. */
  isTyping(now = performance.now()): boolean {
    return now - this.typedAt < HOLD_KEYS;
  }

  /** Characters of the reply that have just appeared. */
  type(text: string, now = performance.now()): void {
    if (!text) return;
    this.typedAt = now;
    if (this.still) return;
    const heat = this.keyboard.heat;
    for (const ch of text) {
      const { key: k, shift } = keyFor(ch);
      heat[k] = 1;
      // The shift on the far side from the key lights with it.
      if (shift) heat[SHIFTS[KEYS[k][1] + KEYS[k][3] / 2 < BOARD_WIDE / 2 ? 1 : 0]] = 1;
    }
  }

  /**
   * The agents of the conversation on screen, finished ones included, so that
   * one that leaves can be seen to have finished or failed.
   */
  setAgents(agents: SceneAgent[], now = performance.now()): void {
    const byKey = new Map(agents.map((a) => [a.key, a]));
    for (const [id, doll] of this.dolls) {
      if (doll.gone) continue;
      const next = byKey.get(id);
      if (next && live(next.status)) {
        if (next.toolUses > doll.agent.toolUses || (next.doing && next.doing !== doll.agent.doing)) doll.heat = 1;
        doll.agent = next;
        continue;
      }
      const how: Ending = next?.status === "completed" ? "done" : next?.status === "failed" || next?.status === "denied" ? "failed" : "stopped";
      doll.gone = { at: now, how };
      if (next) doll.agent = next;
    }
    let showing = [...this.dolls.values()].filter((d) => !d.gone).length;
    this.extra = 0;
    for (const agent of agents) {
      if (!live(agent.status)) continue;
      const known = this.dolls.get(agent.key);
      if (known && !known.gone) continue;
      if (showing >= MOST) {
        this.extra++;
        continue;
      }
      showing++;
      this.dolls.delete(agent.key);
      this.dolls.set(agent.key, { agent, born: now, gone: null, heat: 1, x: 0, y: 0, unit: 0, placed: false, seed: (this.held += 2.4) });
    }
  }

  /** Another conversation: nothing of the old one is to be seen finishing. */
  forget(): void {
    this.dolls.clear();
    this.extra = 0;
    this.typedAt = -Infinity;
  }

  update(dt: number, width: number, height: number): void {
    const now = performance.now();
    // A redraw (dt 0) moves nothing; holding still, everything is at its end.
    const snap = this.still;
    const ease = (from: number, to: number, rate: number) => (snap ? to : from + (to - from) * (1 - Math.exp(-dt * rate)));

    for (const [id, doll] of this.dolls) {
      if (!doll.gone) continue;
      const lasts = RETRACT + (doll.gone.how === "done" ? FLARE : doll.gone.how === "failed" ? SLIP : 0);
      if (this.still || now - doll.gone.at > lasts) this.dolls.delete(id);
    }
    const dolls = [...this.dolls.values()];
    const n = dolls.length;

    const typing = this.isTyping(now);
    const wt = (this.typing = settle(ease(this.typing, typing ? 1 : 0, SETTLE)));
    const held = (this.weight = settle(ease(this.weight, n ? 1 : 0, SETTLE)));

    // Where it stands: as it would on its own, or higher and smaller to leave
    // room under it for the bar or the keys.
    const rest = Math.min(height / 2.42, width / 2.3);
    const busy = Math.max(held, wt);
    const u = lerp(rest, lerp(rest * 0.62, rest * 0.6, held), busy);
    const cy = lerp((height - rest * 2.42) / 2 + rest * 1.5, u * 1.27, busy);
    const cx = width / 2;
    const rig = this.rig;
    rig.x = cx;
    rig.y = cy;
    rig.u = u;

    // The keyboard.
    // With puppets out it leaves them a strip at either side.
    const room = n ? width - clamp(width * 0.25, 50, 84) : width * 0.94;
    const pitch = Math.floor(Math.min(room / BOARD_WIDE, (height * (n ? 0.36 : 0.4)) / (5 * ROW)) * 2) / 2;
    if (wt > 0 && pitch !== this.pitch && pitch >= 6) {
      this.pitch = pitch;
      this.keyboard.grains = keyGrains(pitch);
      this.keyboard.version++;
    }
    const wide = pitch * BOARD_WIDE;
    const tall = pitch * ROW * 5;
    const board = this.keyboard;
    board.left = Math.round(cx - wide / 2);
    board.top = Math.round(height - tall - 3 + (1 - wt) * 12);
    board.presence = wt;
    const heat = board.heat;
    for (let i = 0; i < heat.length; i++) heat[i] = snap ? 0 : settle(heat[i] * Math.exp(-dt * 10));

    this.layOut(dolls, ease, dt, now, width, height, wide, wt, u, cy);
  }

  private layOut(
    dolls: Doll[],
    ease: (from: number, to: number, rate: number) => number,
    dt: number,
    now: number,
    width: number,
    height: number,
    boardWide: number,
    wt: number,
    u: number,
    cy: number,
  ): void {
    const n = dolls.length;
    const cx = width / 2;
    const t = this.still ? 0 : now / 1000;
    const snap = this.still;

    // ---- the puppets' places: a row under the bar; with the keys out, a
    // column at either side of them
    const spare = this.extra ? 26 : 0;
    const unit = clamp((width - spare) / (n * 3.3 || 1), 8, height * 0.1);
    const span = Math.min(width - spare - unit * 2.4, (n - 1) * unit * 3.7);
    const margin = Math.max(25, (width - boardWide) / 2);
    const small = Math.min(height * 0.06, margin / 2.5);
    const leftward = Math.ceil(n / 2);
    dolls.forEach((doll, i) => {
      const rowX = cx - spare / 2 + (n > 1 ? (i / (n - 1) - 0.5) * span : 0);
      const rowY = height - unit * 1.18 - 3;
      const onLeft = i < leftward;
      const column = onLeft ? leftward : n - leftward;
      const at = onLeft ? i : i - leftward;
      const colX = onLeft ? margin / 2 : width - margin / 2;
      // Stacked from the bottom up.
      const colY = height - small * 1.2 - 3 - (column - 1 - at) * small * 2.4;
      const x = lerp(rowX, colX, wt);
      const y = lerp(rowY, colY, wt);
      const size = lerp(unit, small, wt);
      if (!doll.placed) Object.assign(doll, { x, y, unit: size, placed: true });
      doll.x = ease(doll.x, x, SETTLE);
      doll.y = ease(doll.y, y, SETTLE);
      doll.unit = ease(doll.unit, size, SETTLE);
      doll.heat = snap ? 0 : doll.heat * Math.exp(-dt / 3.5);
    });

    // ---- the bar: just under the figure, no wider than its shoulders
    const activity = (side: number) => {
      let sum = 0;
      for (const doll of dolls) {
        if (doll.gone || doll.agent.status === "waiting" || (doll.x - cx) * side < 0) continue;
        sum += 0.3 + 0.7 * doll.heat;
      }
      return this.still || !n ? 0 : sum / n;
    };
    const busyness = activity(1) + activity(-1);
    const full = u * (n > 2 ? 0.95 : n > 1 ? 0.75 : 0.55);
    if (n) this.half = this.half ? ease(this.half, full, SETTLE) : full;
    const half = this.half * this.weight;
    const barY = cy + u * 1.03 + Math.sin(t * 1.5) * 1.2 * busyness;
    const lean = this.still ? 0 : Math.sin(t * 0.9) * 0.025 * busyness + (activity(1) - activity(-1)) * 0.09;
    const barAt = (x: number) => barY + (x - cx) * lean;

    const { ends, look, width: thick } = this.lines;
    let count = 0;
    const line = (x0: number, y0: number, x1: number, y1: number, sag: number, light: number, wobble: number, alert: number, px: number) => {
      if (count >= thick.length) return;
      ends.set([x0, y0, x1, y1], count * 4);
      look.set([sag, light, wobble, alert], count * 4);
      thick[count++] = px;
    };
    if (half > 1) {
      line(cx - half, barAt(cx - half), cx + half, barAt(cx + half), 0, 0.25 * this.weight, 0, 0, 3);
      // From three up, a flat cross: the second bar runs back from the first.
      if (n > 2) line(cx - half * 0.36, barY + 4, cx + half * 0.36, barY - 4, 0, 0.18 * this.weight, 0, 0, 2.4);
    }

    // ---- the puppets and the strings they hang on
    const reach = Math.max(1, ...dolls.map((doll) => Math.abs(doll.x - cx)));
    const puppets: Puppet[] = [];
    this.markers = [];
    for (const doll of dolls) {
      const { agent, gone, unit: size } = doll;
      const slack = !gone && agent.status === "waiting";
      let shown = this.still ? 1 : clamp((now - doll.born) / JOIN, 0, 1);
      let flare = 0;
      let failed = 0;
      if (gone) {
        const age = now - gone.at;
        const lead = gone.how === "done" ? FLARE : gone.how === "failed" ? SLIP : 0;
        if (gone.how === "done" && age < FLARE) flare = Math.sin((age / FLARE) * Math.PI);
        if (gone.how === "failed") failed = clamp(age / 150, 0, 1);
        shown = Math.min(shown, 1 - clamp((age - lead) / RETRACT, 0, 1));
      }
      const grown = shown * shown * (3 - 2 * shown);
      const lively = this.still || slack || gone ? 0 : 0.3 + 0.7 * doll.heat;
      const scale = size / 20;
      const seed = doll.seed;
      const slip = failed ? failed * Math.sin(seed) : 0;
      const x = doll.x + slip * 7 * scale + Math.sin(t * 1.3 + seed) * 1.5 * lively * scale;
      const y = doll.y + failed * 4 * scale + (slack ? 3 * scale : 0) + Math.sin(t * (1.8 + 1.8 * lively) + seed) * (0.4 + 1.8 * lively) * scale;
      const tilt = slack ? 0.12 * Math.sign(Math.sin(seed) || 1) : Math.sin(t * 1.6 + seed * 2) * 0.15 * lively + slip * 0.6;

      // Where its two strings are tied, and it grows down from there.
      const tie = cx + ((doll.x - cx) / reach) * half * (n > 1 ? 0.8 : 0);
      const px = lerp(tie, x, grown);
      const py = lerp(barAt(tie), y, grown);
      const grownUnit = size * (0.25 + 0.75 * grown);
      puppets.push({
        x: px,
        y: py,
        unit: grownUnit,
        tilt,
        swing: slack ? 0 : 0.05 + 0.15 * lively,
        phase: t * (2.4 + 4 * lively) + seed,
        glitch: failed,
        flare,
        light: (slack ? 0.42 : 0.8) * grown,
        alert: failed > 0.3,
      });

      const c = Math.cos(tilt);
      const s = Math.sin(tilt);
      // The tips of its two raised arms, as the engine turns it.
      for (const side of [-1, 1]) {
        const dx = side * 0.74;
        const dy = 0.04;
        const tx = px + (c * dx - s * dy) * grownUnit;
        const ty = py - (s * dx + c * dy + 0.3) * grownUnit;
        const from = tie + side * Math.min(half * 0.2, size * 0.45);
        const bright = (slack ? 0.07 : 0.11) + flare * 0.25;
        line(from, barAt(from), lerp(from, tx, grown), lerp(barAt(from), ty, grown),
          (slack ? 9 : 0) * scale, bright * Math.min(1, shown * 2), lively * doll.heat * 1.2, failed > 0.3 ? 1 : 0, 0.8);
      }
      if (!gone) this.markers.push({ agent, left: doll.x - size * 1.1, top: doll.y - size * 1.15, width: size * 2.2, height: size * 2.3 });
    }
    this.puppets = puppets;
    this.lines.count = count;

    // The count of the rest sits at the end of the bar.
    this.more = this.extra ? { count: this.extra, left: Math.min(width - 28, cx + half + 8), top: barY - 9 } : null;
  }
}
