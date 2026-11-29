// Full screen for the project map. The side panels are eaten away by
// falling glyphs, then the map grows to fill the window; leaving full
// screen shrinks it back and the glyphs rebuild the panels.

const GLYPHS = "ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789<>*+=:";
const PANELS = ["#side", "#side-divider", "#hud-divider", "#hud"];
const COL_W = 14;
const WIPE_MS = 720;
const GROW_MS = 460;
const EASE = "cubic-bezier(0.16, 1, 0.3, 1)";

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function themeColours(): { bg: string; fg: string; bright: string } {
  const css = getComputedStyle(document.documentElement);
  return {
    bg: css.getPropertyValue("--bg").trim() || "#020503",
    fg: css.getPropertyValue("--fg").trim() || "#35f070",
    bright: css.getPropertyValue("--bright").trim() || "#d5ffe1",
  };
}

/**
 * Glyph columns falling over an element. "destroy" leaves the background
 * colour behind them (the element looks eaten away); "build" starts covered
 * and uncovers the element behind the falling heads.
 */
function matrixWipe(target: Element, mode: "destroy" | "build"): Promise<void> {
  const r = target.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return Promise.resolve();
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.className = "map-wipe";
  Object.assign(canvas.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  canvas.width = Math.ceil(r.width * dpr);
  canvas.height = Math.ceil(r.height * dpr);
  document.body.append(canvas);
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  const { bg, fg, bright } = themeColours();
  if (mode === "build") {
    // Covered from the first frame, so the panel never flashes in.
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, r.width, r.height);
  }
  const cols = Math.ceil(r.width / COL_W);
  const trail = 9;
  const columns = Array.from({ length: cols }, () => ({ delay: Math.random() * 0.38, span: 0.45 + Math.random() * 0.17 }));
  ctx.font = `${COL_W - 1}px ${getComputedStyle(document.body).fontFamily}`;
  ctx.textBaseline = "top";
  const glyph = () => GLYPHS[(Math.random() * GLYPHS.length) | 0];

  return new Promise<void>((resolve) => {
    const start = performance.now();
    const frame = (now: number) => {
      const t = Math.min(1, (now - start) / WIPE_MS);
      ctx.clearRect(0, 0, r.width, r.height);
      columns.forEach((c, i) => {
        const p = Math.max(0, Math.min(1, (t - c.delay) / c.span));
        const head = p * (r.height + trail * COL_W);
        const x = i * COL_W;
        ctx.fillStyle = bg;
        if (mode === "destroy") ctx.fillRect(x, 0, COL_W, Math.min(head, r.height));
        else ctx.fillRect(x, head, COL_W, r.height - head);
        if (p <= 0 || p >= 1) return;
        for (let k = 0; k < trail; k++) {
          const y = head - (k + 1) * COL_W;
          if (y < -COL_W || y > r.height) continue;
          ctx.globalAlpha = k === 0 ? 1 : Math.max(0.08, 1 - k / trail);
          ctx.fillStyle = k === 0 ? bright : fg;
          ctx.fillText(glyph(), x, y);
        }
        ctx.globalAlpha = 1;
      });
      if (t < 1) requestAnimationFrame(frame);
      else resolve();
    };
    requestAnimationFrame(frame);
  }).then(() => {
    // The canvas fades away over what is underneath now.
    canvas.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: "ease-out" }).finished.finally(() => canvas.remove());
  });
}

function visiblePanels(): Element[] {
  return PANELS.map((s) => document.querySelector(s)).filter((e): e is Element => {
    if (!e) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(e).display !== "none";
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

/** clip-path inset that shows only `inner` of an element placed at `outer`. */
function insetOf(inner: DOMRect, outer: DOMRect): string {
  return `inset(${inner.top - outer.top}px ${outer.right - inner.right}px ${outer.bottom - inner.bottom}px ${inner.left - outer.left}px)`;
}

let current: HTMLElement | null = null;
let busy = false;
const onResize = () => {
  if (current) place(current);
};

export function isMapFull(pane: HTMLElement): boolean {
  return current === pane;
}

/** Make a pane fill the window: panels dissolve, then the pane grows. */
export async function enterMapFull(pane: HTMLElement, done: () => void): Promise<void> {
  if (busy || current) return;
  busy = true;
  const quick = reducedMotion();
  if (!quick) await Promise.all(visiblePanels().map((p) => matrixWipe(p, "destroy")));
  const from = pane.getBoundingClientRect();
  document.body.classList.add("map-full");
  pane.classList.add("map-full-pane");
  place(pane);
  current = pane;
  window.addEventListener("resize", onResize);
  done();
  if (!quick) {
    await pane.animate([{ clipPath: insetOf(from, fullRect()) }, { clipPath: "inset(0px)" }], { duration: GROW_MS, easing: EASE }).finished.catch(() => {});
  }
  busy = false;
}

/** Back to the normal layout: the pane shrinks to its place, the glyphs rebuild the panels. */
export async function exitMapFull(done: () => void): Promise<void> {
  const pane = current;
  if (busy || !pane) return;
  busy = true;
  const quick = reducedMotion();
  // Where the pane sits in the normal layout (measured without the full-screen class, before any paint).
  pane.classList.remove("map-full-pane");
  const slot = pane.getBoundingClientRect();
  pane.classList.add("map-full-pane");
  if (!quick && slot.width) {
    await pane.animate([{ clipPath: "inset(0px)" }, { clipPath: insetOf(slot, fullRect()) }], { duration: GROW_MS * 0.8, easing: EASE, fill: "forwards" }).finished.catch(() => {});
  }
  window.removeEventListener("resize", onResize);
  pane.classList.remove("map-full-pane");
  pane.getAnimations().forEach((a) => a.cancel());
  for (const k of ["left", "top", "width", "height"] as const) pane.style[k] = "";
  current = null;
  document.body.classList.remove("map-full");
  done();
  if (!quick) await Promise.all(visiblePanels().map((p) => matrixWipe(p, "build")));
  busy = false;
}
