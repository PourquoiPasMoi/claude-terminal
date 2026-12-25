/** What a row of the thought chain unfolds to: a command, an excerpt, a change, links. */

import { glyph } from "./icons";

/** Lines of output shown before the rest is asked for. */
const OUTPUT_LINES = 24;
const CODE_LINES = 200;
const DIFF_LINES = 600;

export interface DiffRow {
  sign: " " | "+" | "-" | "@";
  /** Line numbers before and after, when the record has them. */
  old?: number;
  now?: number;
  text: string;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function copyButton(text: () => string, title: string): HTMLButtonElement {
  const button = el("button", "tc-copy");
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.append(glyph("copy", 13));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    void navigator.clipboard.writeText(text()).then(() => {
      button.replaceChildren(glyph("check", 13));
      window.setTimeout(() => button.replaceChildren(glyph("copy", 13)), 1500);
    });
  });
  return button;
}

function card(title: Node, ...end: Node[]): HTMLElement {
  const box = el("div", "tc-card");
  const head = el("div", "tc-card-head");
  const side = el("span", "tc-card-end");
  side.append(...end);
  head.append(title, side);
  box.append(head);
  return box;
}

/**
 * Plain lines, the last OUTPUT_LINES of them (errors end there) until the
 * rest is asked for.
 */
export function output(text: string, bad = false): HTMLElement {
  const lines = text.replace(/\s+$/, "").split("\n");
  const box = el("div", `tc-output${bad ? " bad" : ""}`);
  const pre = el("pre", "", lines.slice(-OUTPUT_LINES).join("\n"));
  if (lines.length > OUTPUT_LINES) {
    const more = el("button", "tc-more", `… ${lines.length - OUTPUT_LINES} more lines`);
    more.type = "button";
    more.addEventListener("click", () => {
      pre.textContent = lines.join("\n");
      more.remove();
    });
    box.append(more);
  }
  box.append(pre);
  return box;
}

export function terminal(command: string, text: string, info: { duration: string; tag: string; bad: boolean }): HTMLElement {
  const title = el("span", "tc-card-title");
  title.append(glyph("terminal", 13), el("span", "tc-cmdline", command.split("\n")[0]));
  title.title = command;
  const end: Node[] = [];
  if (info.duration) end.push(el("span", "tc-took", info.duration));
  if (info.tag) end.push(el("span", `tc-exit${info.bad ? " bad" : info.tag === "exit 0" ? " ok" : ""}`, info.tag));
  end.push(copyButton(() => (text ? `$ ${command}\n\n${text}` : command), "Copy the command and what it printed"));
  const box = card(title, ...end);
  // A command of several lines is shown whole above what it printed.
  if (command.trim().includes("\n")) box.append(el("pre", "tc-script", command.trim()));
  if (text.trim()) box.append(output(text, info.bad));
  return box;
}

/** The lines a file read returned, "12→text" or "12<tab>text", with their real numbers. */
export function parseExcerpt(text: string): { n: number; text: string }[] {
  const lines: { n: number; text: string }[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)(?:\t|→)(.*)$/.exec(line);
    if (match) lines.push({ n: Number(match[1]), text: match[2] });
  }
  return lines;
}

/** Colour the lines with the editor's highlighter, fetched when first needed. */
async function colour(cells: HTMLElement[], code: string, path: string): Promise<void> {
  try {
    const [{ highlighted }, { languageOf }] = await Promise.all([import("./editor/codemirror"), import("./editor/languages")]);
    const nodes = await highlighted(code, languageOf(path));
    let row = 0;
    const out: Node[][] = cells.map(() => []);
    for (const node of nodes.childNodes) {
      const cls = node instanceof HTMLElement ? node.className : "";
      (node.textContent ?? "").split("\n").forEach((part, i) => {
        if (i) row++;
        if (part && out[row]) out[row].push(cls ? el("span", cls, part) : document.createTextNode(part));
      });
    }
    cells.forEach((cell, i) => cell.replaceChildren(...out[i]));
  } catch {
    /* plain text is what is already there */
  }
}

export function excerpt(path: string, lines: { n: number; text: string }[]): HTMLElement {
  const box = el("div", "tc-card tc-code");
  const scroll = el("div", "tc-scroll");
  const shown = lines.slice(0, CODE_LINES);
  const cells = shown.map((line) => {
    const row = el("div", "tc-line-row");
    const cell = el("code", "", line.text);
    row.append(el("span", "tc-num", String(line.n)), cell);
    scroll.append(row);
    return cell;
  });
  if (lines.length > CODE_LINES) scroll.append(el("div", "tc-rest", `… ${lines.length - CODE_LINES} more lines`));
  box.append(scroll);
  void colour(cells, shown.map((line) => line.text).join("\n"), path);
  return box;
}

export function diff(file: string, list: DiffRow[]): HTMLElement {
  const added = list.filter((r) => r.sign === "+").length;
  const removed = list.filter((r) => r.sign === "-").length;
  const title = el("span", "tc-card-title");
  title.append(el("span", "tc-cmdline", file.split(/[\\/]/).filter(Boolean).pop() ?? file));
  title.title = file;
  const figures = el("span", "tc-counts");
  if (added) figures.append(el("span", "add", `+${added}`));
  if (removed) figures.append(el("span", "del", `−${removed}`));
  const box = card(title, figures, copyButton(() => list.filter((r) => r.sign !== "@").map((r) => `${r.sign} ${r.text}`).join("\n"), "Copy the change"));
  box.classList.add("tc-diff");
  const scroll = el("div", "tc-scroll");
  for (const line of list.slice(0, DIFF_LINES)) {
    if (line.sign === "@") {
      scroll.append(el("div", "tc-hunk", line.text));
      continue;
    }
    const row = el("div", `tc-line-row${line.sign === "+" ? " add" : line.sign === "-" ? " del" : ""}`);
    row.append(
      el("span", "tc-num", line.old === undefined ? "" : String(line.old)),
      el("span", "tc-num", line.now === undefined ? "" : String(line.now)),
      el("span", "tc-sign", line.sign === "-" ? "−" : line.sign.trim()),
      el("code", "", line.text),
    );
    scroll.append(row);
  }
  if (list.length > DIFF_LINES) scroll.append(el("div", "tc-rest", `… ${list.length - DIFF_LINES} more lines`));
  box.append(scroll);
  return box;
}

export function sources(links: { title: string; url: string }[], open: ((url: string) => void) | null): HTMLElement {
  const box = el("div", "tc-sources");
  for (const link of links.slice(0, 12)) {
    let name = link.title;
    try {
      name ||= new URL(link.url).host;
    } catch {
      name ||= link.url;
    }
    const button = el("button", "tc-source");
    button.type = "button";
    button.title = open ? link.url : `${link.url}\nCopy the link`;
    button.append(glyph("globe", 12), el("span", "", name), glyph(open ? "external" : "copy", 11));
    button.addEventListener("click", () => (open ? open(link.url) : void navigator.clipboard.writeText(link.url)));
    box.append(button);
  }
  return box;
}

/** What Claude thought: capped, scrolled to its end, fading out at the top. */
export function thought(text: string): HTMLElement {
  const box = el("div", "tc-thought-text");
  for (const part of text.split(/\n+/)) {
    if (!part.trim()) continue;
    // Words in backticks are code; bold marks are dropped, a thought is a record.
    const line = el("p");
    part.trim().replace(/\*\*/g, "").split(/`([^`]+)`/).forEach((piece, i) => piece && line.append(i % 2 ? el("code", "", piece) : piece));
    box.append(line);
  }
  box.addEventListener("scroll", () => box.classList.toggle("faded", box.scrollTop > 1), { passive: true });
  return box;
}
