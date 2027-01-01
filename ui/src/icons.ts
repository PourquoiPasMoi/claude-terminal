/**
 * The app's icons: one family (Icons8 Fluent Systems Regular, in ./icons8),
 * drawn as masks over the text colour so every theme tints them by itself.
 * The one exception is the plan-limits ring, which shows a real value.
 * Movement is short, only on hover, press or a real event, and stops when
 * animations are turned off (Settings) or the system asks for less.
 */

import "./icons8.css";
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

/** What the app calls an icon -> the picture it uses. */
const GLYPHS: Record<string, string> = {
  new: "plus",
  plus: "plus",
  "new-chat": "new-chat",
  edit: "pencil",
  side: "panel-left",
  sideRight: "panel-right",
  dash: "chart",
  prompts: "bookmark",
  bell: "bell",
  settings: "settings",
  download: "download",
  send: "up",
  up: "up",
  down: "down",
  more: "more",
  close: "close",
  chat: "chat",
  terminal: "terminal",
  map: "flow",
  plan: "todo",
  local: "folder",
  folder: "folder",
  github: "github",
  remote: "phone",
  work: "work",
  splitRight: "columns",
  splitDown: "columns",
  search: "search",
  chevron: "chevron",
  refresh: "refresh",
  sync: "sync",
  trash: "trash",
  computer: "computer",
  attach: "attach",
  copy: "copy",
  check: "check",
  undo: "undo",
  external: "external",
  clock: "clock",
  file: "file",
  branch: "branch",
  tag: "tag",
  history: "history",
  star: "star",
  fork: "fork",
  eye: "eye",
  book: "book",
  link: "link",
  play: "play",
  user: "user",
  fullscreen: "fullscreen",
  collapse: "collapse",
  minimize: "minimize",
  maximize: "maximize",
  lock: "lock",
  image: "image",
  warning: "warning",
  alert: "alert",
  offline: "offline",
  bot: "bot",
  sound: "sound",
  keyboard: "keyboard",
  palette: "palette",
  pause: "pause",
  stop: "stop",
  globe: "globe",
  brain: "brain",
  wrench: "wrench",
  command: "command",
  "file-zip": "file-zip",
  "file-code": "file-code",
  "file-pdf": "file-pdf",
  "file-sheet": "file-sheet",
};

/** Glyph names the set knows. */
export function hasGlyph(name: string): boolean {
  return name in GLYPHS;
}

/** One icon of the set, `size` pixels square. */
export function glyph(name: string, size = 18): SVGSVGElement {
  return svg(20, size, `i8 i8-${GLYPHS[name] ?? name} ic-${name}`, "");
}

/** The same, as markup, for places that build their icons from strings. */
export function glyphHTML(name: string, size = 16): string {
  return glyph(name, size).outerHTML;
}

/** A fold arrow: points right when closed, down when open. */
export function chevron(open: boolean, size = 12): SVGSVGElement {
  const icon = glyph("chevron", size);
  icon.classList.toggle("open", open);
  return icon;
}

/**
 * Hover and keyboard focus give the icons of the control under them their
 * small movement, whatever the control.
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

export function gearIcon(size = 18): SVGSVGElement {
  return glyph("settings", size);
}

// ---- bell ----------------------------------------------------------------------------------

export function bellIcon(size = 18): SVGSVGElement {
  return glyph("bell", size);
}

/** Ring the bell once when its count goes up. */
export function watchBell(button: HTMLElement, count: HTMLElement): void {
  let last = Number.parseInt(count.textContent ?? "0", 10) || 0;
  new MutationObserver(() => {
    const n = count.hidden ? 0 : Number.parseInt(count.textContent ?? "0", 10) || 0;
    if (n > last) {
      replay(button, "ic-ring", 500);
      replay(count, "ic-pop", 200);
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
      '<circle class="fill" cx="10" cy="10" r="7" pathLength="100"/>',
  );
}

/** Set the ring to `percent`. */
export function setLimits(icon: SVGSVGElement, percent: number): void {
  const p = Math.max(0, Math.min(100, percent));
  icon.querySelector<SVGCircleElement>(".fill")!.style.strokeDasharray = `${p} 100`;
  icon.classList.toggle("empty", p === 0);
}

// ---- update (download) ---------------------------------------------------------------------

/**
 * The download icon over a thin bar. While the update downloads, the bar
 * fills to the real percentage; when it is installing the icon is a check.
 */
export function updateIcon(size = 18): HTMLSpanElement {
  const wrap = document.createElement("span");
  wrap.className = "ic-update";
  const bar = document.createElement("i");
  bar.className = "ic-update-bar";
  const fill = document.createElement("i");
  bar.append(fill);
  wrap.append(glyph("download", size), bar);
  return wrap;
}

/** idle (an update waits), down (0..1 downloaded), or done (installing). */
export function setUpdate(icon: HTMLElement, state: "idle" | "down" | "done", share = 0): void {
  icon.classList.toggle("down", state === "down");
  icon.classList.toggle("done", state === "done");
  const want = state === "done" ? "check" : "download";
  const current = icon.querySelector("svg");
  if (current && !current.classList.contains(`ic-${want}`)) {
    current.replaceWith(glyph(want, Number(current.getAttribute("width")) || 18));
  }
  const p = state === "done" ? 1 : state === "down" ? Math.max(0.04, Math.min(1, share)) : 0;
  icon.querySelector<HTMLElement>(".ic-update-bar > i")!.style.transform = `scaleX(${p.toFixed(3)})`;
}
