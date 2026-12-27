/**
 * Files, folders and pictures dragged onto the app.
 *
 * Two ways in. Where Tauri catches the drag (macOS) it gives the paths. On
 * Windows the page gets an ordinary drag, and the app asks the webview for
 * the path behind each file. Something with no file behind it (a picture out
 * of a web page) is copied next to the pasted images.
 */

import "./filedrop.css";
import type { Backend, DroppedPath } from "./backend";

/** Where a drop lands. */
export interface DropSpot {
  /** Lit while something is over it. */
  el: HTMLElement;
  label: string;
  take(items: DroppedPath[]): void;
  /** A web address dropped with no file behind it. */
  text?(value: string): void;
}

const MAX_ITEMS = 40;
const MAX_COPY = 100 * 1024 * 1024;

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** A few words over a spot, for a moment. */
export function dropNote(el: HTMLElement, text: string): void {
  const r = el.getBoundingClientRect();
  const note = document.createElement("div");
  note.className = "drop-note";
  note.setAttribute("role", "status");
  note.textContent = text;
  note.style.left = `${r.left + r.width / 2}px`;
  note.style.top = `${Math.max(8, r.top + 12)}px`;
  document.body.append(note);
  window.setTimeout(() => note.remove(), 5000);
}

/** The paths behind file objects (dropped or picked), copying those that have none. */
export async function filesToItems(backend: Backend, files: File[], problem: (text: string) => void = () => {}): Promise<DroppedPath[]> {
  const list = files.slice(0, MAX_ITEMS);
  if (files.length > list.length) problem(`Only the first ${MAX_ITEMS} of ${files.length} were attached`);
  const paths = await backend.dropPaths(list).catch(() => list.map(() => ""));
  const known = await backend.describePaths(paths.filter(Boolean)).catch(() => [] as DroppedPath[]);
  const byPath = new Map(known.map((item) => [item.path, item]));
  const out: DroppedPath[] = [];
  for (const [i, file] of list.entries()) {
    const found = byPath.get(paths[i]);
    if (found) {
      out.push(found);
      continue;
    }
    if (file.size > MAX_COPY) {
      problem(`${file.name} is too large to copy (over 100 MB). Attach it with its file instead`);
      continue;
    }
    try {
      const name = file.name || `dropped.${(file.type.split("/")[1] || "bin").replace("jpeg", "jpg")}`;
      const path = await backend.saveDropped(new Uint8Array(await file.arrayBuffer()), name);
      out.push({ path, name, dir: false, size: file.size });
    } catch {
      problem(`${file.name || "That"} could not be read`);
    }
  }
  return out;
}

export function watchDrops(backend: Backend, spotAt: (x: number, y: number) => DropSpot | null): void {
  let lit: HTMLElement | null = null;
  let fade = 0;
  const light = (spot: DropSpot | null) => {
    window.clearTimeout(fade);
    const next = spot?.el ?? null;
    if (next === lit) return;
    lit?.classList.remove("drop-target");
    next?.classList.add("drop-target");
    if (next) next.dataset.drop = spot!.label;
    lit = next;
  };

  const take = async (spot: DropSpot, items: Promise<DroppedPath[]>) => {
    const got = await items;
    if (got.length) spot.take(got);
  };

  // --- paths from Tauri ---------------------------------------------------------
  backend.onFileDrag((at) => light(at ? spotAt(at.x, at.y) : null));
  backend.onFileDrop((paths, x, y) => {
    light(null);
    const spot = spotAt(x, y);
    if (!spot || !paths.length) return;
    if (paths.length > MAX_ITEMS) dropNote(spot.el, `Only the first ${MAX_ITEMS} of ${paths.length} were attached`);
    void take(spot, backend.describePaths(paths.slice(0, MAX_ITEMS)).catch(() => []));
  });

  // --- an ordinary drag in the page ----------------------------------------------
  /** Something of the page's own is being dragged: it is not an attachment. */
  let own = false;
  window.addEventListener("dragstart", () => (own = true), true);
  window.addEventListener("dragend", () => ((own = false), light(null)), true);

  const kind = (event: DragEvent): "files" | "link" | null => {
    const types = event.dataTransfer?.types ?? [];
    if (types.includes("Files")) return "files";
    return types.includes("text/uri-list") ? "link" : null;
  };
  const inText = (event: DragEvent) => !!(event.target as Element | null)?.closest?.("input, textarea, [contenteditable]");

  const over = (event: DragEvent) => {
    const what = kind(event);
    if (!what) return;
    // Never let the webview leave the app to show a dropped file.
    event.preventDefault();
    const spot = own ? null : spotAt(event.clientX, event.clientY);
    event.dataTransfer!.dropEffect = spot ? "copy" : "none";
    light(spot);
    if (spot) fade = window.setTimeout(() => light(null), 600);
  };
  window.addEventListener("dragenter", over, true);
  window.addEventListener("dragover", over, true);
  window.addEventListener(
    "dragleave",
    (event) => {
      if (!event.relatedTarget) light(null);
    },
    true,
  );
  window.addEventListener(
    "drop",
    (event) => {
      const what = kind(event);
      light(null);
      if (!what) return;
      // A link of the page's own let go in a text box is typed there as usual.
      if (own && what === "link" && inText(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const spot = own ? null : spotAt(event.clientX, event.clientY);
      own = false;
      if (!spot) return;
      // Read now: the data is gone once this handler returns.
      const files = [...(event.dataTransfer?.files ?? [])];
      const link = event.dataTransfer?.getData("text/uri-list").split("\n").find((l) => l && !l.startsWith("#"))?.trim() ?? "";
      if (files.length) {
        void take(spot, filesToItems(backend, files, (text) => dropNote(spot.el, text)));
      } else if (link.startsWith("data:image/")) {
        const picture = dataFile(link);
        if (picture) void take(spot, filesToItems(backend, [picture]));
      } else if (/^https?:/i.test(link)) {
        spot.text?.(link);
      }
    },
    true,
  );
}

/** A "data:image/...;base64," address as a file. */
function dataFile(url: string): File | null {
  const match = /^data:(image\/[\w+.-]+);base64,(.*)$/.exec(url);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
    return new File([bytes], `picture.${match[1].split("/")[1].replace("jpeg", "jpg").replace("+xml", "")}`, { type: match[1] });
  } catch {
    return null;
  }
}
