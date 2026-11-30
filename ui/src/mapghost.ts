// Files Claude creates while the map is open get a card straight away (a
// "ghost", not saved): placed in a free spot next to the file Claude was on,
// so the move to it can be drawn. UPDATE later reads its real links.

import type { MapFile } from "./backend";
import { type Box, cardName, groupOf, type Layout } from "./maplayout";

const MARGIN = 12;
const RINGS = 8;

/** A free place for a new card near `near` (or near a file of the same folder). */
export function ghostBox(lay: Layout, path: string, near: string | null): Box {
  const cards = [...lay.cards];
  const ref = (near ? lay.cards.get(near) : undefined) ?? cards.find(([p]) => groupOf(p) === groupOf(path))?.[1] ?? cards[0]?.[1];
  const w = ref?.w ?? 160;
  const h = ref?.h ?? 52;
  const ox = ref?.x ?? 0;
  const oy = ref?.y ?? 0;
  const free = (x: number, y: number) =>
    !cards.some(([, b]) => x < b.x + b.w + MARGIN && x + w + MARGIN > b.x && y < b.y + b.h + MARGIN && y + h + MARGIN > b.y);
  const sx = w + 18;
  const sy = h + 26;
  for (let r = 1; r <= RINGS; r++) {
    // Below first (the board runs top to bottom), then beside, then above.
    const spots: [number, number][] = [
      [0, r],
      [r, 0],
      [-r, 0],
      [r, r],
      [-r, r],
      [0, -r],
      [r, -r],
      [-r, -r],
    ];
    for (const [dx, dy] of spots) {
      const x = ox + dx * sx;
      const y = oy + dy * sy;
      if (free(x, y)) return { x, y, w, h };
    }
  }
  return { x: ox, y: oy + (RINGS + 1) * sy, w, h };
}

export function ghostFile(path: string): MapFile {
  const lang = path.includes(".") ? path.split(".").pop()!.toLowerCase() : "";
  return { path, lang, lines: 0, symbols: 0, doc: "New: Claude is writing it. UPDATE reads its links." };
}

export function ghostCard(file: MapFile): HTMLElement {
  const card = document.createElement("div");
  card.className = "map-card ghost fresh";
  card.dataset.path = file.path;
  card.dataset.lang = file.lang;
  const span = (cls: string, text: string) => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    return s;
  };
  const div = (cls: string, text: string) => {
    const d = document.createElement("div");
    d.className = cls;
    d.textContent = text;
    return d;
  };
  const top = div("map-card-top", "");
  top.append(span("map-card-name", cardName(file.path)), span("map-card-lang", file.lang.toUpperCase()));
  card.append(div("map-card-dir", groupOf(file.path) || "/"), top, div("map-card-doc", file.doc), span("map-badge", "NEW"));
  card.title = `${file.path}\nNew file. UPDATE reads its links.`;
  return card;
}
