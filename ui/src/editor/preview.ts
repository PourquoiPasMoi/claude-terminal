/**
 * What a file looks like when it is not its source: rendered Markdown,
 * pictures, HTML with scripts off, data as a tree or a table, PDF.
 */

import DOMPurify from "dompurify";
import { Marked } from "marked";
import type { Backend } from "../backend";
import { button, el } from "./dom";
import { highlighted } from "./codemirror";
import { extensionOf, languageOfFence } from "./languages";

export interface PreviewContext {
  backend: Backend;
  /** The file being previewed (full path). */
  path: string;
  /** Show another file in the viewer. */
  openFile(path: string): void;
}

// ---- paths -------------------------------------------------------------------------------

const ABSOLUTE = /^([A-Za-z]:[\\/]|\/)/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** `link` as written in the file at `from`, as a full path. */
export function resolvePath(from: string, link: string): string {
  let path = link.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    /* a lone % is just a character */
  }
  if (ABSOLUTE.test(path)) return path;
  const parts = from.replace(/\\/g, "/").split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** A file on this computer, as opposed to an address on the web. */
const local = (link: string) => !!link && !link.startsWith("#") && (ABSOLUTE.test(link) || !SCHEME.test(link)) && !link.startsWith("//");

async function imageData(ctx: PreviewContext, link: string): Promise<string | null> {
  const view = await ctx.backend.readFile(resolvePath(ctx.path, link)).catch(() => null);
  return view?.kind === "image" ? view.data : null;
}

/** Clicking a link: the web opens in the browser, a file opens here. */
function follow(ctx: PreviewContext, root: ParentNode, event: Event): void {
  const link = (event.target as Element).closest?.("a");
  const href = link?.getAttribute("href");
  if (!link) return;
  event.preventDefault();
  if (!href) return;
  if (href.startsWith("#")) {
    const id = href.slice(1).toLowerCase();
    (root.querySelector(`[id="md-${CSS.escape(id)}"]`) ?? root.querySelector(`[id="${CSS.escape(href.slice(1))}"]`))?.scrollIntoView();
  } else if (local(href)) ctx.openFile(resolvePath(ctx.path, href));
  else if (/^(https?|mailto):/i.test(href)) void ctx.backend.openUrl(href).catch((err) => console.error("open", err));
}

// ---- Markdown ----------------------------------------------------------------------------

const marked = new Marked({ gfm: true, async: false });

const slug = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

export function markdownView(source: string, ctx: PreviewContext): HTMLElement {
  const root = el("article", "pv-md");
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  const text = front ? `\`\`\`yaml\n${front[1]}\n\`\`\`\n\n${source.slice(front[0].length)}` : source;
  const html = DOMPurify.sanitize(marked.parse(text) as string, {
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "option", "video", "audio"],
    FORBID_ATTR: ["style", "class-name", "name"],
  });
  // Parsed apart from the page, so nothing is fetched before the paths are fixed.
  const doc = new DOMParser().parseFromString(html, "text/html");

  const used = new Set<string>();
  for (const heading of doc.body.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    let id = slug(heading.textContent ?? "");
    for (let n = 1; used.has(id); n++) id = `${slug(heading.textContent ?? "")}-${n}`;
    used.add(id);
    heading.id = `md-${id}`;
  }
  for (const input of doc.body.querySelectorAll("input")) {
    if (input.type !== "checkbox") input.remove();
    else {
      input.disabled = true;
      input.closest("li")?.classList.add("task");
    }
  }
  for (const table of doc.body.querySelectorAll("table")) {
    const box = doc.createElement("div");
    box.className = "pv-scroll";
    table.replaceWith(box);
    box.append(table);
  }
  const pictures: [HTMLImageElement, string][] = [];
  for (const img of doc.body.querySelectorAll("img")) {
    img.removeAttribute("srcset");
    const src = img.getAttribute("src") ?? "";
    if (local(src)) {
      img.removeAttribute("src");
      img.classList.add("pv-waiting");
      pictures.push([img, src]);
    }
  }
  for (const source of doc.body.querySelectorAll("source")) source.remove();

  root.append(...Array.from(doc.body.childNodes));
  for (const [img, src] of pictures) {
    void imageData(ctx, src).then((data) => {
      img.classList.remove("pv-waiting");
      if (data) img.src = data;
      else {
        img.replaceWith(el("span", "pv-missing", `Picture not found: ${src}`));
      }
    });
  }
  for (const code of root.querySelectorAll("pre > code")) {
    const name = /language-([\w+#-]+)/.exec(code.className)?.[1];
    if (!name) continue;
    void highlighted(code.textContent ?? "", languageOfFence(name)).then((nodes) => code.replaceChildren(nodes));
  }
  root.addEventListener("click", (event) => follow(ctx, root, event));
  return root;
}

// ---- pictures ----------------------------------------------------------------------------

export function imageView(src: string, name: string, onSize: (text: string) => void): HTMLElement {
  const box = el("div", "pv-image");
  const stage = el("div", "pv-stage");
  const image = el("img");
  image.alt = name;
  image.draggable = false;
  stage.append(image);

  const label = el("span", "pv-zoom", "Fit");
  /** null: fit the window. */
  let scale: number | null = null;
  const shownScale = () => (image.naturalWidth ? image.clientWidth / image.naturalWidth : 1);
  const apply = () => {
    stage.classList.toggle("fit", scale === null);
    image.style.width = scale === null ? "" : `${Math.round((image.naturalWidth || 400) * scale)}px`;
    fit.setAttribute("aria-pressed", String(scale === null));
    label.textContent = scale === null ? "Fit" : `${Math.round(scale * 100)}%`;
  };
  const zoom = (to: number | null) => {
    scale = to === null ? null : Math.min(16, Math.max(0.1, to));
    apply();
  };
  const fit = button("pv-tool", "Fit", "Fit the window", () => zoom(null));
  const bar = el("div", "pv-bar");
  bar.append(
    fit,
    button("pv-tool", "100%", "Actual size", () => zoom(1)),
    button("pv-tool", "−", "Zoom out", () => zoom((scale ?? shownScale()) / 1.25)),
    button("pv-tool", "+", "Zoom in", () => zoom((scale ?? shownScale()) * 1.25)),
    label,
  );
  stage.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoom((scale ?? shownScale()) * (event.deltaY < 0 ? 1.15 : 1 / 1.15));
    },
    { passive: false },
  );
  // Drag to move around a picture bigger than the window.
  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || scale === null) return;
    const [x, y, left, top] = [event.clientX, event.clientY, stage.scrollLeft, stage.scrollTop];
    stage.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      stage.scrollLeft = left - (e.clientX - x);
      stage.scrollTop = top - (e.clientY - y);
    };
    const up = () => {
      stage.removeEventListener("pointermove", move);
      stage.removeEventListener("pointerup", up);
    };
    stage.addEventListener("pointermove", move);
    stage.addEventListener("pointerup", up);
  });
  image.addEventListener("load", () => {
    if (image.naturalWidth) onSize(`${image.naturalWidth} x ${image.naturalHeight}`);
  });
  image.src = src;
  box.append(bar, stage);
  apply();
  return box;
}

export const svgData = (text: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;

// ---- HTML, scripts off -------------------------------------------------------------------

export function htmlView(source: string, ctx: PreviewContext): HTMLElement {
  const box = el("div", "pv-html");
  const note = el("div", "pv-note", "Scripts are off in this preview.");
  const frame = el("iframe");
  // Never "allow-scripts": the page cannot run anything. Same origin only so links can be caught.
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.title = "Page preview";
  frame.addEventListener("load", () => {
    const doc = frame.contentDocument;
    doc?.addEventListener("click", (event) => follow(ctx, doc, event));
  });
  box.append(note, frame);

  const doc = new DOMParser().parseFromString(source, "text/html");
  for (const node of doc.querySelectorAll("script, meta[http-equiv], base, iframe, object, embed")) node.remove();
  const jobs: Promise<void>[] = [];
  for (const link of [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].slice(0, 12)) {
    const href = link.getAttribute("href") ?? "";
    if (!local(href)) continue;
    jobs.push(
      ctx.backend
        .readFile(resolvePath(ctx.path, href))
        .then((view) => {
          const style = doc.createElement("style");
          style.textContent = view.text;
          link.replaceWith(style);
        })
        .catch(() => {}),
    );
  }
  for (const img of [...doc.querySelectorAll("img")].slice(0, 40)) {
    const src = img.getAttribute("src") ?? "";
    if (local(src)) jobs.push(imageData(ctx, src).then((data) => void (data && img.setAttribute("src", data))));
  }
  void Promise.all(jobs).then(() => (frame.srcdoc = `<!doctype html>${doc.documentElement.outerHTML}`));
  return box;
}

// ---- data as a tree ----------------------------------------------------------------------

/** JSON with comments and trailing commas (tsconfig, settings files). */
function looseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (first) {
    const bare = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s) => s ?? "");
    try {
      return JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, s) => s ?? ""));
    } catch {
      throw first;
    }
  }
}

async function parseData(text: string, ext: string): Promise<unknown> {
  if (ext === "yaml" || ext === "yml") {
    const { loadAll } = await import("js-yaml");
    const docs = loadAll(text);
    return docs.length === 1 ? docs[0] : docs;
  }
  if (ext === "toml") return (await import("smol-toml")).parse(text);
  return looseJson(text);
}

const PAGE = 300;

function leaf(value: unknown): HTMLElement {
  if (value === null || value === undefined) return el("span", "tk-number", "null");
  if (value instanceof Date) return el("span", "tk-number", value.toISOString());
  if (typeof value === "string") return el("span", "tk-string", JSON.stringify(value));
  return el("span", "tk-number", String(value));
}

function node(name: string | null, value: unknown, depth: number): HTMLElement {
  const item = el("li");
  const label = name === null ? null : el("span", "tk-property", name);
  if (value === null || typeof value !== "object" || value instanceof Date) {
    const row = el("div", "pv-row leaf");
    if (label) row.append(label, el("span", "tk-punct", ":"));
    row.append(leaf(value));
    item.append(row);
    return item;
  }
  const list = Array.isArray(value);
  const entries: [string, unknown][] = list ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  const row = el("button", "pv-row");
  row.type = "button";
  const count = list ? `[ ${entries.length} ]` : `{ ${entries.length} }`;
  if (label) row.append(label);
  row.append(el("span", "pv-count", count));
  const children = el("ul");
  let drawn = 0;
  const more = () => {
    for (const [key, child] of entries.slice(drawn, drawn + PAGE)) children.append(node(key, child, depth + 1));
    drawn = Math.min(entries.length, drawn + PAGE);
    if (drawn < entries.length) {
      const rest = el("li");
      rest.append(
        button("pv-more", `Show ${Math.min(PAGE, entries.length - drawn)} more of ${entries.length - drawn}`, "", () => {
          rest.remove();
          more();
        }),
      );
      children.append(rest);
    }
  };
  const open = (on: boolean) => {
    if (on && !drawn) more();
    item.classList.toggle("open", on);
    row.setAttribute("aria-expanded", String(on));
  };
  row.addEventListener("click", () => open(!item.classList.contains("open")));
  item.addEventListener("pv-all", ((event: CustomEvent<boolean>) => {
    if (event.target !== item) return;
    open(event.detail || depth === 0);
    for (const child of children.children) child.dispatchEvent(new CustomEvent("pv-all", { detail: event.detail }));
  }) as EventListener);
  item.append(row, children);
  open(depth < 2 && entries.length <= 60);
  if (depth === 0) open(true);
  return item;
}

export function treeView(text: string, ext: string): HTMLElement {
  const box = el("div", "pv-tree");
  box.append(el("div", "pv-note", "Reading…"));
  void parseData(text, ext).then(
    (value) => {
      const list = el("ul", "pv-root");
      const top = node(null, value, 0);
      list.append(top);
      const bar = el("div", "pv-bar");
      const all = (on: boolean) => top.dispatchEvent(new CustomEvent("pv-all", { detail: on }));
      bar.append(button("pv-tool", "Expand all", "", () => all(true)), button("pv-tool", "Collapse all", "", () => all(false)));
      box.replaceChildren(bar, list);
    },
    (err: Error) => {
      box.replaceChildren(el("div", "pv-note", `This file could not be read as data: ${err.message.split("\n")[0]}. Switch to Code to fix it.`));
    },
  );
  return box;
}

// ---- tables ------------------------------------------------------------------------------

export function parseCsv(text: string, separator: string, most: number): { rows: string[][]; more: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !field) quoted = true;
    else if (c === separator) {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      if (rows.length >= most) return { rows, more: i < text.length - 1 };
      row = [];
      field = "";
    } else if (c !== "\r") field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  return { rows, more: false };
}

const MAX_ROWS = 2000;

export function tableView(text: string, path: string): HTMLElement {
  const first = text.slice(0, text.indexOf("\n") + 1 || text.length);
  // Some "CSV" files use semicolons (Excel, in many countries).
  const separator = extensionOf(path) === "tsv" ? "\t" : first.split(";").length > first.split(",").length ? ";" : ",";
  const { rows, more } = parseCsv(text, separator, MAX_ROWS + 1);
  const box = el("div", "pv-table");
  if (!rows.length) {
    box.append(el("div", "pv-note", "This file is empty."));
    return box;
  }
  const columns = Math.min(100, Math.max(...rows.map((r) => r.length)));
  const table = el("table");
  const head = el("thead").appendChild(el("tr"));
  head.append(el("th", "pv-n", "#"));
  for (let c = 0; c < columns; c++) head.append(el("th", "", rows[0][c] ?? ""));
  const body = el("tbody");
  rows.slice(1).forEach((r, i) => {
    const tr = el("tr");
    tr.append(el("td", "pv-n", String(i + 1)));
    for (let c = 0; c < columns; c++) tr.append(el("td", "", r[c] ?? ""));
    body.append(tr);
  });
  table.append(head.parentElement!, body);
  box.append(table);
  if (more) box.append(el("div", "pv-note", `The first ${MAX_ROWS} rows are shown. Switch to Code for the rest.`));
  return box;
}

// ---- PDF ---------------------------------------------------------------------------------

/** The webview's own reader. The address is released when the view goes. */
export function pdfView(bytes: ArrayBuffer): { node: HTMLElement; release(): void } {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  const frame = el("iframe", "pv-pdf");
  frame.title = "PDF";
  frame.src = url;
  return { node: frame, release: () => URL.revokeObjectURL(url) };
}
