/** Small builders shared by the file view's parts. */

import { glyph } from "../icons";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function button(className: string, text: string, title: string, run: () => void): HTMLButtonElement {
  const b = el("button", className, text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", run);
  return b;
}

/** A button with one of the app's icons before its words. */
export function iconButton(className: string, icon: string, text: string, title: string, run: () => void): HTMLButtonElement {
  const b = button(className, "", title, run);
  b.append(glyph(icon, 13));
  if (text) b.append(el("span", "", text));
  return b;
}

/** Unified diff hunks, coloured by line. */
export function diffView(hunks: string): HTMLElement {
  const box = el("div", "diff-view");
  const lines = hunks.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines.slice(0, 8000)) {
    const kind = line.startsWith("@@") || line.startsWith("[") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    box.append(el("div", kind, line || " "));
  }
  if (!lines.length) box.append(el("div", "meta", "No differences."));
  return box;
}

export function fileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** "14:02" today, "12 Mar 14:02" before. */
export function shortTime(ms: number): string {
  const date = new Date(ms);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}
