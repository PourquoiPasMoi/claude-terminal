/** Which system the app runs on, and its main shortcut key (Ctrl, or Cmd on a Mac). */

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const isWindows = !isMac && /Win/.test(navigator.platform || navigator.userAgent);

/** The shortcut key is held: Cmd on a Mac, Ctrl elsewhere. */
export function mod(event: KeyboardEvent | MouseEvent): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

/** "Ctrl+Shift+K" as this system writes it ("⌘⇧K" on a Mac). */
export function keys(text: string): string {
  if (!isMac) return text;
  return text
    .replace(/Ctrl\+Shift\+/g, "⌘⇧")
    .replace(/Ctrl\+/g, "⌘")
    .replace(/Shift\+/g, "⇧")
    .replace(/Alt\+/g, "⌥");
}

/** A path with this system's separators. */
export function nativePath(path: string): string {
  return isWindows ? path.replace(/\//g, "\\") : path;
}
