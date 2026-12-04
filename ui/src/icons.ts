/**
 * The app's own icons: drawn here, on one grid and one line weight, in parts
 * that can move. Each one answers what it stands for: the gear turns, the
 * bell rings, the update fills up as it downloads, the limits ring eases to
 * its new value. Movement is short and only on hover or a real event, and
 * stops when animations are turned off (Settings) or the system asks for less.
 */

import "./icons.css";
import { animationsOn } from "./scramble";

const NS = "http://www.w3.org/2000/svg";

function svg(view: number, size: number, cls: string, inner: string): SVGSVGElement {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", `0 0 ${view} ${view}`);
  s.setAttribute("width", String(size));
  s.setAttribute("height", String(size));
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("class", `ic ${cls}`);
  s.innerHTML = inner;
  return s;
}

// ---- the shared set -------------------------------------------------------------------------

/** Every glyph on the same 20×20 grid; parts carry classes the CSS moves. */
const GLYPHS: Record<string, string> = {
  new: '<g class="p-spin"><path d="M10 4.5v11M4.5 10h11"/></g>',
  edit:
    '<path class="p-ink" pathLength="1" d="M3.5 16.75h5.5"/>' +
    '<g class="p-pen"><path d="M6 14.25h2.25l7.5-7.5-2.25-2.25-7.5 7.5z"/><path d="M11.75 6.25 14 8.5"/></g>',
  side:
    '<rect x="3" y="4.25" width="14" height="11.5" rx="2"/><path class="p-div" d="M8 4.25v11.5"/>' +
    '<path class="p-rows" d="M5 7.5h1M5 10h1M5 12.5h1"/>',
  sideRight:
    '<rect x="3" y="4.25" width="14" height="11.5" rx="2"/><path class="p-div" d="M12 4.25v11.5"/>' +
    '<path class="p-rows" d="M14 7.5h1M14 10h1M14 12.5h1"/>',
  dash:
    '<path class="p-bar b1" d="M4.5 16v-5"/><path class="p-bar b2" d="M8.17 16V5"/>' +
    '<path class="p-bar b3" d="M11.83 16V8.5"/><path class="p-bar b4" d="M15.5 16v-3.5"/>',
  prompts: '<g class="p-drop"><path d="M5.5 3.75h9v12.5l-4.5-3.25-4.5 3.25z"/><path d="M8 7.25h4"/></g>',
  send: '<g class="p-up"><path d="M10 15.5v-11M5.75 8.75 10 4.5l4.25 4.25"/></g>',
  more: '<circle class="p-dot d1" cx="4.75" cy="10" r="1.3"/><circle class="p-dot d2" cx="10" cy="10" r="1.3"/><circle class="p-dot d3" cx="15.25" cy="10" r="1.3"/>',
  close: '<g class="p-spin"><path d="M5.75 5.75l8.5 8.5M14.25 5.75l-8.5 8.5"/></g>',
  chat:
    '<path d="M4.25 4h11.5A1.75 1.75 0 0 1 17.5 5.75v6.5A1.75 1.75 0 0 1 15.75 14H10.5L6.75 16.75V14h-2.5A1.75 1.75 0 0 1 2.5 12.25v-6.5A1.75 1.75 0 0 1 4.25 4z"/>' +
    '<circle class="p-dot d1" cx="7" cy="9" r="1"/><circle class="p-dot d2" cx="10" cy="9" r="1"/><circle class="p-dot d3" cx="13" cy="9" r="1"/>',
  terminal:
    '<rect x="2.5" y="3.75" width="15" height="12.5" rx="2"/><path class="p-chev" d="M6 8l2.25 2L6 12"/><path class="p-cur" d="M10.5 12.25h3.5"/>',
  map:
    '<path class="p-link l1" pathLength="1" d="M5.25 7.5 9 12.5"/><path class="p-link l2" pathLength="1" d="M14.75 7.5 11 12.5"/>' +
    '<rect class="p-node n1" x="2.75" y="3.5" width="5" height="4" rx="1"/><rect class="p-node n2" x="12.25" y="3.5" width="5" height="4" rx="1"/>' +
    '<rect class="p-node n3" x="7.5" y="12.5" width="5" height="4" rx="1"/>',
  plan:
    '<rect x="2.75" y="3.5" width="4" height="4" rx="1"/><rect x="2.75" y="8.75" width="4" height="4" rx="1"/>' +
    '<path d="M9.5 5.5h7.5M9.5 10.75h7.5M9.5 15.5h5"/><rect x="2.75" y="13.75" width="4" height="3.5" rx="1"/>' +
    '<path class="p-tick t1" pathLength="1" d="M3.85 5.6l.9.9 1.2-1.7"/><path class="p-tick t2" pathLength="1" d="M3.85 10.85l.9.9 1.2-1.7"/>',
  local:
    '<path d="M2.75 15.25V4.75a1 1 0 0 1 1-1h3.5l1.75 2h7.25a1 1 0 0 1 1 1v8.5a1 1 0 0 1-1 1H3.75a1 1 0 0 1-1-1z"/>' +
    '<path class="p-lid" d="M2.75 15.75 4.6 9.25h13.65l-1.6 6.5"/>',
  github:
    '<g class="p-cat"><path vector-effect="non-scaling-stroke" transform="translate(0.9 1.95) scale(1.3)" d="M7 0.8a5.4 5.4 0 0 0-1.7 10.5c.3 0 .4-.1.4-.3v-1c-1.5.3-1.8-.7-1.8-.7-.3-.6-.6-.8-.6-.8-.5-.3 0-.3 0-.3.5 0 .8.6.8.6.5.8 1.3.6 1.6.4 0-.3.2-.6.4-.7-1.2-.1-2.4-.6-2.4-2.6 0-.6.2-1 .5-1.4 0-.1-.2-.7.1-1.4 0 0 .4-.1 1.5.5a5 5 0 0 1 2.7 0c1-.6 1.5-.5 1.5-.5.3.7.1 1.3 0 1.4.4.4.6.8.6 1.4 0 2-1.3 2.5-2.4 2.6.2.2.4.5.4 1v1.5c0 .2.1.3.4.3A5.4 5.4 0 0 0 7 .8z"/></g>',
  remote:
    '<rect x="4.75" y="2.75" width="7.5" height="14.5" rx="1.75"/><path d="M7.75 14.5h1.5"/>' +
    '<path class="p-wave w1" d="M14.5 7.75a3 3 0 0 1 0 4.5"/><path class="p-wave w2" d="M16.5 5.75a6 6 0 0 1 0 8.5"/>',
  file:
    '<path d="M5 2.75h6.25L15 6.5v10.75H5z"/><path class="p-fold" d="M11.25 2.75V6.5H15"/>' +
    '<path class="p-ink" pathLength="1" d="M7.5 10.5h5M7.5 13.5h3.5"/>',
  branch:
    '<circle cx="6" cy="4.5" r="1.75"/><circle cx="6" cy="15.5" r="1.75"/><circle class="p-node" cx="14" cy="5.5" r="1.75"/>' +
    '<path d="M6 6.25v7.5"/><path class="p-ink" pathLength="1" d="M14 7.25c0 3.5-8 2.25-8 6.5"/>',
  tag: '<g class="p-swing"><path d="M3.25 3.25h6.25l7.5 7.5-6.25 6.25-7.5-7.5z"/><circle cx="6.9" cy="6.9" r="1.1"/></g>',
  history:
    '<path d="M3.5 10a6.5 6.5 0 1 0 1.9-4.6"/><path d="M3.25 2.75v3h3"/><g class="p-hand"><path d="M10 6.5V10l2.5 1.5"/></g>',
  star: '<g class="p-star"><path d="M10 2.75l2.2 4.5 4.95.7-3.6 3.5.85 4.95L10 14.1l-4.4 2.3.85-4.95-3.6-3.5 4.95-.7z"/></g>',
  fork:
    '<g class="p-swing"><circle cx="5.5" cy="4" r="1.75"/><circle cx="14.5" cy="4" r="1.75"/><circle cx="10" cy="16" r="1.75"/>' +
    '<path d="M5.5 5.75v1.5c0 1.6 1 2.5 2.5 2.5h4c1.5 0 2.5-.9 2.5-2.5v-1.5M10 9.75v4.5"/></g>',
  eye:
    '<g class="p-lids"><path d="M1.75 10S4.75 4.25 10 4.25 18.25 10 18.25 10 15.25 15.75 10 15.75 1.75 10 1.75 10z"/><circle cx="10" cy="10" r="2.5"/></g>',
  book:
    '<path d="M10 5.5C8.5 4.2 6.4 3.75 3.25 3.75v11.5c3.15 0 5.25.45 6.75 1.75zM10 5.5c1.5-1.3 3.6-1.75 6.75-1.75v11.5c-3.15 0-5.25.45-6.75 1.75z"/>' +
    '<path class="p-page" d="M10 5.5c1.5-1.3 3.6-1.75 6.75-1.75v11.5c-3.15 0-5.25.45-6.75 1.75z"/>',
  link:
    '<path class="p-half h1" d="M8.5 11.5a3.25 3.25 0 0 0 4.6 0l2.5-2.5a3.25 3.25 0 0 0-4.6-4.6l-.9.9"/>' +
    '<path class="p-half h2" d="M11.5 8.5a3.25 3.25 0 0 0-4.6 0L4.4 11a3.25 3.25 0 0 0 4.6 4.6l.9-.9"/>',
  up: '<g class="p-up"><path d="M10 15.5v-11M5.75 8.75 10 4.5l4.25 4.25"/></g>',
  down: '<g class="p-down"><path d="M10 4.5v11M5.75 11.25 10 15.5l4.25-4.25"/></g>',
  refresh: '<g class="p-spin"><path d="M16 10a6 6 0 1 1-1.75-4.25"/><path d="M14.75 2.5v3.5h-3.5"/></g>',
  external:
    '<path d="M15.5 11v4.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1H9"/><g class="p-out"><path d="M12 3.5h4.5V8M16.5 3.5l-7 7"/></g>',
  play: '<circle cx="10" cy="10" r="7"/><path class="p-tri" d="M8.5 7v6l5-3z"/>',
};

/** Glyph names the set knows. */
export function hasGlyph(name: string): boolean {
  return name in GLYPHS;
}

/** One glyph of the set, `size` pixels square. */
export function glyph(name: string, size = 18): SVGSVGElement {
  return svg(20, size, `ic-g ic-${name}`, GLYPHS[name] ?? "");
}

/** The same, as markup, for places that build their icons from strings. */
export function glyphHTML(name: string, size = 16): string {
  return glyph(name, size).outerHTML;
}

/**
 * Hover and keyboard focus heat the icons of the control under them (clay,
 * the avatar's colour, and their little movement), whatever the control.
 */
export function heatIcons(): void {
  let host: Element | null = null;
  const HOSTS = "button, a, [role='button'], [role='tab'], [role='menuitem'], .repo-row, .repo-stat, label";
  const set = (next: Element | null) => {
    if (next === host) return;
    host?.querySelectorAll(".ic.hot").forEach((icon) => icon.classList.remove("hot"));
    host = next && next.querySelector(".ic") ? next : null;
    host?.querySelectorAll(".ic").forEach((icon) => icon.classList.add("hot"));
  };
  document.addEventListener("pointerover", (event) => {
    const target = event.target as Element | null;
    set(target?.closest?.(HOSTS) ?? null);
  });
  document.addEventListener("pointerleave", () => set(null));
  document.documentElement.addEventListener("pointerleave", () => set(null));
  document.addEventListener("focusin", (event) => {
    const target = event.target as Element | null;
    if (target?.matches?.(":focus-visible")) set(target.closest(HOSTS));
  });
  document.addEventListener("focusout", () => set(null));
}

/** Keep the body's "calm" class in step with the animations setting. */
export function syncCalm(): void {
  document.body.classList.toggle("ic-calm", !animationsOn());
}

/** Play a one-off animation class again, even if it is still on. */
export function replay(el: Element, cls: string, ms: number): void {
  el.classList.remove(cls);
  void (el as HTMLElement).getBoundingClientRect();
  el.classList.add(cls);
  window.setTimeout(() => el.classList.remove(cls), ms);
}

// ---- gear ----------------------------------------------------------------------------------

/** Eight square-shouldered teeth around a hub; turning by one tooth (45°) lands where it began. */
function gearPath(): string {
  const c = 10;
  const pt = (r: number, deg: number) => {
    const a = ((deg - 90) * Math.PI) / 180;
    return `${(c + r * Math.cos(a)).toFixed(2)} ${(c + r * Math.sin(a)).toFixed(2)}`;
  };
  const out = 8.1;
  const inn = 6.1;
  let d = "";
  for (let i = 0; i < 8; i++) {
    const a = i * 45;
    d += `${i ? "L" : "M"}${pt(inn, a - 12)}L${pt(out, a - 7)}L${pt(out, a + 7)}L${pt(inn, a + 12)}`;
  }
  return `${d}Z`;
}

export function gearIcon(size = 18): SVGSVGElement {
  return svg(
    20,
    size,
    "ic-gear",
    `<g class="ic-gear-turn"><path d="${gearPath()}"/></g><circle class="ic-gear-hub" cx="10" cy="10" r="2.4"/>`,
  );
}

// ---- bell ----------------------------------------------------------------------------------

export function bellIcon(size = 18): SVGSVGElement {
  return svg(
    20,
    size,
    "ic-bell",
    '<g class="ic-bell-body">' +
      '<path d="M10 2.4v1.1"/>' +
      '<path d="M10 3.5c-2.6 0-4.5 2-4.5 4.6v2.7c0 .8-.3 1.5-.9 2.1l-.6.6h12l-.6-.6c-.6-.6-.9-1.3-.9-2.1V8.1c0-2.6-1.9-4.6-4.5-4.6z"/>' +
      "</g>" +
      '<path class="ic-bell-clapper" d="M8.3 15.7a1.8 1.8 0 0 0 3.4 0"/>',
  );
}

/** Ring the bell when its count goes up; hover rings it too (CSS). */
export function watchBell(button: HTMLElement, count: HTMLElement): void {
  let last = Number.parseInt(count.textContent ?? "0", 10) || 0;
  new MutationObserver(() => {
    const n = count.hidden ? 0 : Number.parseInt(count.textContent ?? "0", 10) || 0;
    if (n > last) {
      replay(button, "ic-ring", 900);
      replay(count, "ic-pop", 500);
    }
    last = n;
  }).observe(count, { childList: true, characterData: true, subtree: true, attributes: true });
}

// ---- plan limits ring ----------------------------------------------------------------------

export function limitsIcon(size = 18): SVGSVGElement {
  return svg(
    20,
    size,
    "ic-limits",
    '<circle class="track" cx="10" cy="10" r="7" pathLength="100"/>' +
      '<circle class="fill" cx="10" cy="10" r="7" pathLength="100"/>' +
      '<g class="head"><circle cx="10" cy="3" r="1.9"/></g>',
  );
}

/** Ease the ring and its head to `percent`; a small pulse when it moved. */
export function setLimits(icon: SVGSVGElement, percent: number): void {
  const p = Math.max(0, Math.min(100, percent));
  const before = Number(icon.dataset.p ?? "-1");
  icon.dataset.p = String(p);
  icon.querySelector<SVGCircleElement>(".fill")!.style.strokeDasharray = `${p} 100`;
  icon.querySelector<SVGGElement>(".head")!.style.transform = `rotate(${p * 3.6}deg)`;
  icon.classList.toggle("empty", p === 0);
  if (before >= 0 && before !== p) replay(icon, "ic-moved", 700);
}

// ---- update (download) ---------------------------------------------------------------------

let clipIds = 0;

/**
 * A tray with an arrow on a soft clay tile. While the update downloads the
 * tile fills up from the bottom with a moving liquid line, to the real
 * percentage; when it is installing, a check draws itself.
 */
export function updateIcon(size = 28): SVGSVGElement {
  const id = `ic-up-clip-${++clipIds}`;
  return svg(
    28,
    size,
    "ic-update",
    `<defs><clipPath id="${id}"><rect x="1" y="1" width="26" height="26" rx="8"/></clipPath></defs>` +
      '<rect class="tile" x="1" y="1" width="26" height="26" rx="8"/>' +
      `<g clip-path="url(#${id})"><g class="level"><g class="wave">` +
      '<path d="M-28 0q7-2.4 14 0t14 0 14 0 14 0 14 0 14 0V40H-28z"/>' +
      "</g></g></g>" +
      '<rect class="edge" x="1.5" y="1.5" width="25" height="25" rx="7.5"/>' +
      '<g class="glyph" transform="translate(4 4)">' +
      '<g class="arrow"><path d="M10 3.75v8.5M6.75 9 10 12.25 13.25 9"/></g>' +
      '<path class="tray" d="M3.75 12.5v1.75a2 2 0 0 0 2 2h8.5a2 2 0 0 0 2-2V12.5"/>' +
      '<path class="check" pathLength="1" d="M6.25 9.75 8.75 12.25 13.75 6.75"/>' +
      "</g>",
  );
}

/** idle (an update waits), down (0..1 downloaded), or done (installing). */
export function setUpdate(icon: SVGSVGElement, state: "idle" | "down" | "done", share = 0): void {
  icon.classList.toggle("down", state === "down");
  icon.classList.toggle("done", state === "done");
  const p = state === "done" ? 1 : state === "down" ? Math.max(0.04, Math.min(1, share)) : 0;
  // The liquid's top line sits at 0 inside .level: move it from below the tile (29) to over it (-3).
  icon.querySelector<SVGGElement>(".level")!.style.transform = `translateY(${(29 - 32 * p).toFixed(2)}px)`;
}
