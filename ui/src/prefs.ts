/**
 * App preferences kept in localStorage, with change listeners so a choice
 * made in Settings (theme, font, notifications) applies right away.
 */

type Listener = (key: string) => void;
const listeners: Listener[] = [];

export function pref(key: string, fallback = ""): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

export function setPref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted, still applied */
  }
  for (const listener of listeners) listener(key);
}

export function watchPrefs(listener: Listener): void {
  listeners.push(listener);
}

export function prefJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function setPrefJson(key: string, value: unknown): void {
  setPref(key, JSON.stringify(value));
}

// ---- terminal font -----------------------------------------------------------

/** Monospace fonts that come with Windows, plus Claude's default. "" = the theme's. */
export const FONTS: [string, string][] = [
  ["", "THEME"],
  ['"Cascadia Mono", monospace', "CASCADIA MONO"],
  ['"Cascadia Code", monospace', "CASCADIA CODE"],
  ["Consolas, monospace", "CONSOLAS"],
  ['"Lucida Console", monospace', "LUCIDA CONSOLE"],
  ['"Courier New", monospace', "COURIER NEW"],
  ['"SF Mono", Menlo, monospace', "SF MONO"],
  ["Menlo, monospace", "MENLO"],
];

export const FONT_MIN = 9;
export const FONT_MAX = 28;

/** Terminal font size, 0 = the theme's. */
export function fontSize(): number {
  const n = Number(pref("fontSize"));
  return Number.isFinite(n) && n >= FONT_MIN && n <= FONT_MAX ? n : 0;
}

export function fontFamily(): string {
  const f = pref("fontFamily");
  return FONTS.some(([id]) => id === f) ? f : "";
}

/** Make the terminal text bigger (+1), smaller (-1) or reset it (0). */
export function zoom(step: -1 | 0 | 1, base: number): void {
  if (step === 0) {
    setPref("fontSize", "");
    return;
  }
  const now = fontSize() || base;
  const next = Math.min(FONT_MAX, Math.max(FONT_MIN, now + step));
  setPref("fontSize", next === base ? "" : String(next));
}

// ---- notifications ----------------------------------------------------------

export function notifyNeeds(): boolean {
  return pref("notifyNeeds") !== "0";
}
export function notifyDone(): boolean {
  return pref("notifyDone") !== "0";
}
export function notifySound(): boolean {
  return pref("notifySound") !== "0";
}
