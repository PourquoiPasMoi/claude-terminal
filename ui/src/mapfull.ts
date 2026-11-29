// Full screen for the project map, in three beats:
//   1. the side panels glitch (flicker, jitter, a bright flash);
//   2. they break into vertical strips that fall away, the ones nearest the
//      map first, each dragging a trail of glyphs, with sparks left behind;
//   3. the map grows from its place to the whole window behind a glowing
//      edge, while a scan line runs down the board.
// Leaving full screen plays it backwards: the map shrinks into its slot,
// strips rain down from above and land in place, and the panels settle.

const GLYPHS = "ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789<>*+=:";
const PANELS = ["#side", "#hud"];
const DIVIDERS = ["#side-divider", "#hud-divider"];
const GLYPH = 13;
const GLITCH_MS = 220;
const FALL_MS = 760;
const GROW_MS = 560;
const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";

type Rgb = { bg: string; fg: string; bright: string };

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function colours(): Rgb {
  const css = getComputedStyle(document.documentElement);
  return {
    bg: css.getPropertyValue("--bg").trim() || "#020503",
    fg: css.getPropertyValue("--fg").trim() || "#35f070",
    bright: css.getPropertyValue("--bright").trim() || "#d5ffe1",
  };
}

const glyph = () => GLYPHS[(Math.random() * GLYPHS.length) | 0];
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const easeIn = (t: number) => t * t * t; // gravity
const easeOutBack = (t: number) => 1 + 2.2 * Math.pow(t - 1, 3) + 1.2 * Math.pow(t - 1, 2); // lands with a small bounce

function shown(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== "none";
}

/** Beat 1: flicker, jitter and a flash on the real panels. */
function glitch(panels: HTMLElement[], strength = 1): Promise<unknown> {
  const j = 3 * strength;
  return Promise.all(
    panels.map((p) =>
      p
        .animate(
          [
            { transform: "translateX(0)", filter: "none" },
            { transform: `translateX(${j}px)`, filter: "brightness(1.9) contrast(1.3)" },
            { transform: `translateX(${-j}px)`, filter: "brightness(0.6) hue-rotate(-10deg)" },
            { transform: `translateX(${j / 2}px) skewX(-1deg)`, filter: "brightness(2.4)" },
            { transform: "translateX(0)", filter: "none" },
          ],
          { duration: GLITCH_MS * strength, easing: "steps(5, end)" },
        )
        .finished.catch(() => {}),
    ),
  );
}

interface Strip {
  el: HTMLElement;
  x: number;
  w: number;
  delay: number;
  dur: number;
  drift: number;
  landed: boolean;
}

/** A copy of a panel cut into vertical strips, each its own element. */
function shatter(panel: HTMLElement, mapSide: "left" | "right"): { layer: HTMLElement; strips: Strip[]; rect: DOMRect } {
  const rect = panel.getBoundingClientRect();
  const layer = document.createElement("div");
  layer.className = "map-shards";
  Object.assign(layer.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  const count = Math.max(6, Math.min(12, Math.round(rect.width / 24)));
  const w = rect.width / count;
  const sources = [...panel.querySelectorAll("canvas")];
  const strips: Strip[] = [];
  for (let i = 0; i < count; i++) {
    const copy = panel.cloneNode(true) as HTMLElement;
    // The copy keeps the panel's id so it keeps its look; the real panel comes
    // first in the page, so lookups by id still find the real one.
    copy.classList.add("map-shard-copy");
    copy.style.visibility = "visible";
    copy.setAttribute("aria-hidden", "true");
    copy.style.width = `${rect.width}px`;
    copy.style.height = `${rect.height}px`;
    // Canvas pixels are not cloned: copy them.
    copy.querySelectorAll("canvas").forEach((c, k) => {
      const src = sources[k];
      if (src?.width) c.getContext("2d")?.drawImage(src, 0, 0);
    });
    const strip = document.createElement("div");
    strip.className = "map-shard";
    strip.style.clipPath = `inset(0 ${rect.width - (i + 1) * w}px 0 ${i * w}px)`;
    strip.append(copy);
    layer.append(strip);
    // Strips next to the map go first, the far edge last.
    const fromMap = mapSide === "right" ? count - 1 - i : i;
    strips.push({ el: strip, x: i * w, w, delay: fromMap * 38 + Math.random() * 90, dur: FALL_MS * (0.75 + Math.random() * 0.35), drift: (Math.random() - 0.5) * 14, landed: false });
  }
  document.body.append(layer);
  return { layer, strips, rect };
}

/** A canvas laid over a rectangle, for glyph trails and sparks. */
function overlay(rect: DOMRect): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.className = "map-wipe";
  Object.assign(canvas.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  canvas.width = Math.ceil(rect.width * dpr);
  canvas.height = Math.ceil(rect.height * dpr);
  document.body.append(canvas);
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  ctx.font = `${GLYPH}px ${getComputedStyle(document.body).fontFamily}`;
  ctx.textBaseline = "top";
  return { canvas, ctx };
}

/** Glyphs trailing a strip edge at `edge` (px from the panel top), brightest at the edge. */
function trail(ctx: CanvasRenderingContext2D, c: Rgb, x: number, w: number, edge: number, up: boolean, len: number, alpha: number): void {
  const cx = x + Math.max(0, (w - GLYPH) / 2);
  for (let k = 0; k < len; k++) {
    const y = up ? edge - (k + 1) * GLYPH : edge + k * GLYPH;
    ctx.globalAlpha = alpha * (k === 0 ? 1 : Math.max(0.06, 1 - k / len));
    ctx.fillStyle = k === 0 ? c.bright : c.fg;
    ctx.shadowColor = c.fg;
    ctx.shadowBlur = k === 0 ? 8 : 0;
    ctx.fillText(glyph(), cx, y);
  }
  ctx.shadowBlur = 0;
  ctx.globalAlpha = 1;
}

/** Beat 2 (and its reverse): the strips fall away, or rain down and land. */
function fall(panel: HTMLElement, mapSide: "left" | "right", mode: "out" | "in"): Promise<void> {
  const { layer, strips, rect } = shatter(panel, mapSide);
  const { canvas, ctx } = overlay(rect);
  const c = colours();
  const h = rect.height;
  const sparks: { x: number; y: number; life: number }[] = [];
  panel.style.visibility = "hidden";
  const total = Math.max(...strips.map((s) => s.delay + s.dur));

  return new Promise<void>((resolve) => {
    const start = performance.now();
    const frame = (now: number) => {
      const t = now - start;
      ctx.clearRect(0, 0, rect.width, h);
      for (const s of strips) {
        const p = clamp01((t - s.delay) / s.dur);
        if (mode === "out") {
          const y = easeIn(p) * h * 1.15;
          s.el.style.transform = `translate3d(${s.drift * p}px, ${y}px, 0)`;
          s.el.style.opacity = String(1 - Math.pow(p, 4));
          s.el.style.filter = p > 0 && p < 0.25 ? "brightness(1.8)" : "";
          if (p > 0 && p < 1) {
            trail(ctx, c, s.x, s.w, y, true, 10, 1 - p * 0.6);
            if (Math.random() < 0.35) sparks.push({ x: s.x + Math.random() * s.w, y: Math.random() * y, life: 1 });
          }
        } else {
          const y = (easeOutBack(p) - 1) * h * 1.1;
          s.el.style.transform = `translate3d(${s.drift * (1 - p)}px, ${y}px, 0)`;
          s.el.style.opacity = String(p <= 0 ? 0 : Math.min(1, p * 3));
          if (p > 0 && p < 1) trail(ctx, c, s.x, s.w, y, true, 8, 1 - p * 0.5);
          if (p >= 1 && !s.landed) {
            s.landed = true;
            s.el.animate([{ filter: "brightness(2.2)" }, { filter: "none" }], { duration: 260, easing: "ease-out" });
            for (let k = 0; k < 4; k++) sparks.push({ x: s.x + Math.random() * s.w, y: h - 4 - Math.random() * 30, life: 1 });
          }
        }
      }
      // Sparks: single glyphs that flicker and fade where the panel was.
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.life -= 0.06;
        if (sp.life <= 0) {
          sparks.splice(i, 1);
          continue;
        }
        ctx.globalAlpha = sp.life * 0.8;
        ctx.fillStyle = sp.life > 0.7 ? c.bright : c.fg;
        ctx.fillText(glyph(), sp.x, sp.y);
      }
      ctx.globalAlpha = 1;
      if (t < total + 120) requestAnimationFrame(frame);
      else resolve();
    };
    requestAnimationFrame(frame);
  }).then(() => {
    if (mode === "in") panel.style.visibility = "";
    layer.remove();
    canvas.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 240 }).finished.finally(() => canvas.remove());
  });
}

/** The area the full-screen map fills: everything under the title bar. */
function fullRect(): DOMRect {
  return document.getElementById("stage")!.getBoundingClientRect();
}

function place(pane: HTMLElement): void {
  const r = fullRect();
  Object.assign(pane.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
}

function insetOf(inner: DOMRect, outer: DOMRect): string {
  return `inset(${inner.top - outer.top}px ${outer.right - inner.right}px ${outer.bottom - inner.bottom}px ${inner.left - outer.left}px)`;
}

function boxOf(r: DOMRect): Keyframe {
  return { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` };
}

/** Beat 3: the pane's clip grows (or shrinks) behind a glowing frame, with a scan line. */
function grow(pane: HTMLElement, from: DOMRect, to: DOMRect, duration: number): Promise<unknown> {
  const full = fullRect();
  const edge = document.createElement("div");
  edge.className = "map-grow-edge";
  document.body.append(edge);
  const scan = document.createElement("div");
  scan.className = "map-scan";
  Object.assign(scan.style, { left: `${full.left}px`, top: `${full.top}px`, width: `${full.width}px` });
  document.body.append(scan);
  const opts: KeyframeAnimationOptions = { duration, easing: EASE_OUT, fill: "forwards" };
  return Promise.all([
    pane.animate([{ clipPath: insetOf(from, full) }, { clipPath: insetOf(to, full) }], opts).finished,
    edge.animate([{ ...boxOf(from), opacity: 1 }, { ...boxOf(to), opacity: 0.9, offset: 0.8 }, { ...boxOf(to), opacity: 0 }], opts).finished,
    scan.animate([{ transform: "translateY(0)", opacity: 0.9 }, { transform: `translateY(${full.height}px)`, opacity: 0 }], { duration: duration * 1.25, easing: "cubic-bezier(0.4, 0, 0.2, 1)" }).finished,
    pane.animate([{ filter: "brightness(1.6)" }, { filter: "brightness(0.85)", offset: 0.35 }, { filter: "none" }], { duration: duration * 1.1 }).finished,
  ])
    .catch(() => {})
    .finally(() => {
      edge.remove();
      scan.remove();
    });
}

let current: HTMLElement | null = null;
let busy = false;
const onResize = () => {
  if (current) place(current);
};

export function isMapFull(pane: HTMLElement): boolean {
  return current === pane;
}

function sideOfMap(panel: HTMLElement, pane: HTMLElement): "left" | "right" {
  return panel.getBoundingClientRect().left < pane.getBoundingClientRect().left ? "right" : "left";
}

/** Make a pane fill the window: panels glitch and fall apart, then the pane grows. */
export async function enterMapFull(pane: HTMLElement, done: () => void): Promise<void> {
  if (busy || current) return;
  busy = true;
  const quick = reducedMotion();
  const panels = PANELS.map((s) => document.querySelector(s)).filter(shown);
  const from = pane.getBoundingClientRect();
  if (!quick && panels.length) {
    await glitch(panels);
    DIVIDERS.forEach((s) => document.querySelector<HTMLElement>(s)?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: "forwards" }));
    // The map starts growing while the last strips are still falling.
    const falling = Promise.all(panels.map((p) => fall(p, sideOfMap(p, pane), "out")));
    await new Promise((r) => setTimeout(r, FALL_MS * 0.7));
    takeOver(pane, done);
    await Promise.all([falling, grow(pane, from, fullRect(), GROW_MS)]);
    pane.getAnimations().forEach((a) => a.cancel());
  } else {
    takeOver(pane, done);
  }
  panels.forEach((p) => (p.style.visibility = ""));
  DIVIDERS.forEach((s) => document.querySelector<HTMLElement>(s)?.getAnimations().forEach((a) => a.cancel()));
  busy = false;
}

function takeOver(pane: HTMLElement, done: () => void): void {
  document.body.classList.add("map-full");
  pane.classList.add("map-full-pane");
  place(pane);
  current = pane;
  window.addEventListener("resize", onResize);
  done();
}

/** Back to the normal layout: the pane shrinks to its slot, the panels rain back in. */
export async function exitMapFull(done: () => void): Promise<void> {
  const pane = current;
  if (busy || !pane) return;
  busy = true;
  const quick = reducedMotion();
  // Where the pane sits in the normal layout (measured without the class, before any paint).
  pane.classList.remove("map-full-pane");
  const slot = pane.getBoundingClientRect();
  pane.classList.add("map-full-pane");
  if (!quick && slot.width) await grow(pane, fullRect(), slot, GROW_MS * 0.85);
  window.removeEventListener("resize", onResize);
  pane.classList.remove("map-full-pane");
  pane.getAnimations().forEach((a) => a.cancel());
  for (const k of ["left", "top", "width", "height"] as const) pane.style[k] = "";
  current = null;
  const panels = PANELS.map((s) => document.querySelector<HTMLElement>(s)).filter((p): p is HTMLElement => !!p);
  // Keep the panels out of sight until their strips have landed.
  panels.forEach((p) => (p.style.visibility = "hidden"));
  document.body.classList.remove("map-full");
  done();
  const back = panels.filter(shown);
  if (!quick && back.length) {
    DIVIDERS.forEach((s) => document.querySelector<HTMLElement>(s)?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: 300 }));
    await Promise.all(back.map((p) => fall(p, sideOfMap(p, pane), "in")));
    await glitch(back, 0.6);
  }
  panels.forEach((p) => (p.style.visibility = ""));
  busy = false;
}
