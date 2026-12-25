// Project map: a board of the project's files and how they connect, in the
// app's own colours. CONSTRUCT builds it the first time, UPDATE brings it up
// to date and marks what is new. Two looks: BOARD (every file on its own,
// laid out like a flowchart, every link drawn) and FOLDERS (files packed in a
// frame per folder). Cards or frames can be dragged around; their places and
// the view are saved per project.

import type { Backend, HookEvent, MapEdge, MapFile, MapScan } from "./backend";
import { boardLayout, bounds, type Box, cardName, groupOf, type Layout, layout, type Point, UNLINKED } from "./maplayout";
import { blastRadius, edgeShown, folderChoices, inFolder, KIND_LABEL, type MapFilter, NO_FILTER, questions, rings } from "./mapfilter";
import { LinkLayer } from "./maplinks";
import { type MenuEntry, showMenu, showMenuBelow } from "./menu";
import { MapCrew } from "./mapcrew";
import { ghostBox, ghostCard, ghostFile } from "./mapghost";
import { type Kind, MapWatch } from "./mapwatch";
import { chevron, glyph } from "./icons";

export interface MapHost {
  backend: Backend;
  /** Show a file (absolute path) in the viewer. */
  openFile(path: string): void;
  /** Put text in Claude's prompt box, without sending it. */
  prompt(text: string): void;
  /** Full screen on or off. */
  toggleFull(): void;
}

interface SavedMap {
  v: 1;
  scan: MapScan;
  frames: Record<string, Point>;
  /** BOARD (each file on its own) or FOLDERS (files packed by folder). */
  mode?: "board" | "folders";
  /** Card places on the board. */
  cards?: Record<string, Point>;
  /** The board's direction when `cards` were saved ("down" = top to bottom). */
  boardDir?: "down";
  /** Files new, removed or changed in size at the last UPDATE. */
  fresh: string[];
  gone: string[];
  edited: string[];
  view?: { x: number; y: number; k: number };
  /** Folder and link-kind filters. */
  filter?: MapFilter;
}

const MIN_K = 0.08;
const MAX_K = 2.5;
/** Below this zoom, cards drop their text and frames show big titles. */
const FAR_K = 0.42;
/** Above this many links, only the selected file's links are drawn (plus folder links). */
const DENSE = 450;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function closeButton(action: () => void): HTMLButtonElement {
  const b = button("map-x", "", "Close (Esc)", action);
  b.setAttribute("aria-label", "Close");
  b.append(glyph("close", 12));
  return b;
}

function button(cls: string, text: string, title: string, action: () => void): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.title = title;
  b.addEventListener("click", action);
  return b;
}

function ago(at: number): string {
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export class ProjectMap {
  readonly el: HTMLElement;
  private root = "";
  private saved: SavedMap | null = null;
  private lay: Layout | null = null;
  private files = new Map<string, MapFile>();
  private view = { x: 40, y: 80, k: 0.8 };
  private selected: string | null = null;
  private hovered: string | null = null;
  private busy = false;

  private stage: HTMLElement;
  private board: HTMLElement;
  private links = new LinkLayer();
  private bar: HTMLElement;
  private title: HTMLElement;
  private meta: HTMLElement;
  private search: HTMLInputElement;
  private updateButton: HTMLButtonElement;
  private fullButton: HTMLButtonElement;
  private full = false;
  private boardButton: HTMLButtonElement;
  private foldersButton: HTMLButtonElement;
  private zoomLabel: HTMLElement;
  private legend: HTMLElement;
  private info: HTMLElement;
  private empty: HTMLElement;
  private status: HTMLElement;
  private cardEls = new Map<string, HTMLElement>();
  private frameEls = new Map<string, HTMLElement>();
  /** Each file's neighbours (both directions), for lighting a file's links. */
  private adj = new Map<string, Set<string>>();
  /** What applyFocus last lit, so only the changes touch the page. */
  private lit = { sel: null as string | null, linked: new Set<string>(), match: new Set<string>(), q: "" };
  private saveTimer = 0;
  /** Claude's live moves on the board. */
  private watch: MapWatch;
  /** Little Claudes acting out the work on the board. */
  private crew: MapCrew;
  /** Cards for files Claude created since the last UPDATE (not saved). */
  private ghosts = new Map<string, MapFile>();
  /** The file Claude is on now, and the files this turn touched (for LIVE). */
  private liveNow: string | null = null;
  private touched: ReadonlyMap<string, Kind> = new Map();
  private folderButton: HTMLButtonElement;
  private searchCount: HTMLElement;
  private matchIndex = -1;
  /** BLAST RADIUS is on: the selected file's reach is shown. */
  private blastOn = false;
  private blast: Map<string, number> | null = null;

  constructor(private host: MapHost) {
    this.el = el("div", "map");
    this.stage = el("div", "map-stage");
    this.stage.tabIndex = 0;
    this.board = el("div", "map-board");
    // Links are drawn on canvases under the cards (fast with thousands of them).
    this.stage.append(this.links.el, this.board);

    // Toolbar, top left.
    this.bar = el("div", "map-bar");
    const mark = el("span", "map-mark");
    mark.append(glyph("map", 16));
    const names = el("div", "map-names");
    this.title = el("span", "map-title");
    this.meta = el("span", "map-meta");
    names.append(this.title, this.meta);
    this.search = el("input", "map-search");
    this.search.type = "search";
    this.search.placeholder = "FIND A FILE";
    this.search.spellcheck = false;
    this.search.addEventListener("input", () => {
      this.matchIndex = -1;
      this.applyFocus();
    });
    this.search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.jumpToMatch(e.shiftKey ? -1 : 1);
      if (e.key === "Escape") {
        this.search.value = "";
        this.applyFocus();
        this.stage.focus();
      }
      e.stopPropagation();
    });
    this.searchCount = el("span", "map-search-count");
    this.folderButton = button("map-btn map-folder-btn", "ALL FOLDERS", "Show one folder only (its links to the rest stay)", () => this.chooseFolder());
    this.updateButton = button("map-btn map-primary", "UPDATE", "Read the project again and mark what is new", () => void this.build());
    const tidy = button("map-btn", "TIDY", "Put everything back in its place", () => this.tidy());
    const modes = el("div", "map-modes");
    this.boardButton = button("map-btn", "BOARD", "Every file on its own, with every link", () => this.setMode("board"));
    this.foldersButton = button("map-btn", "FOLDERS", "Files packed in a frame per folder", () => this.setMode("folders"));
    modes.append(this.boardButton, this.foldersButton);
    this.fullButton = button("map-btn map-full-btn", "", "Full screen (Esc to leave)", () => this.host.toggleFull());
    this.fullButton.append(glyph("fullscreen", 12), el("span", "", "FULL"));
    this.folderButton.append(chevron(true, 11));
    const find = el("div", "map-find");
    find.append(this.search, this.searchCount);
    this.bar.append(mark, names, find, this.folderButton, modes, this.updateButton, tidy, this.fullButton);

    // Zoom, bottom right.
    const zoom = el("div", "map-zoom");
    this.zoomLabel = el("span", "map-zoom-label", "100%");
    zoom.append(
      button("map-btn", "−", "Zoom out", () => this.zoomBy(1 / 1.25)),
      this.zoomLabel,
      button("map-btn", "+", "Zoom in", () => this.zoomBy(1.25)),
      button("map-btn", "FIT", "Show the whole map (F)", () => this.fit(true)),
    );

    this.legend = el("div", "map-legend");
    this.info = el("aside", "map-info");
    this.info.hidden = true;
    this.status = el("div", "map-status");
    this.status.hidden = true;

    // First time: nothing to show yet.
    this.empty = el("div", "map-empty");
    const art = el("div", "map-empty-art");
    art.innerHTML =
      '<svg viewBox="0 0 120 70"><rect x="4" y="6" width="34" height="20"/><rect x="82" y="6" width="34" height="20"/><rect x="43" y="44" width="34" height="20"/><path d="M38 16h44M21 26c0 16 22 18 22 28M99 26c0 16-22 18-22 28"/></svg>';
    const head = el("h2", "", "NO MAP YET");
    const text = el("p", "", "Builds a board of this project: a frame for each folder, a card for each file, and lines for what uses what. Drag folders around, click a file to see its links.");
    const go = button("map-btn map-primary map-construct", "CONSTRUCT", "Build the map of this project", () => void this.build());
    const hint = el("p", "map-hint", "Uses CodeGraph when it is installed (it indexes the project first), otherwise reads each file's imports. Nothing leaves this computer.");
    this.empty.append(art, head, text, go, hint);

    this.crew = new MapCrew({ box: (path) => this.lay?.cards.get(path), board: () => this.isBoard });
    this.watch = new MapWatch({
      crew: this.crew,
      ghost: (path, near) => this.addGhost(path, near),
      live: (current, touched) => this.setLive(current, touched),
      root: () => this.root,
      card: (path) => this.cardEls.get(path),
      neighbours: (path) => this.adj.get(path),
      travel: (route, jump, edit) => this.links.travel(route, jump, edit),
      follow: (path) => this.followCard(path),
      show: (path) => {
        this.select(path);
        this.centerOn(path);
      },
    });

    this.el.append(this.stage, this.bar, zoom, this.legend, this.watch.el, this.info, this.status, this.empty);
    this.wire();
  }

  /** Show the map of a project folder (loads it when the folder changed). */
  async open(root: string): Promise<void> {
    if (root === this.root && this.saved) {
      this.drawMeta();
      return;
    }
    this.root = root;
    this.ghosts.clear();
    this.watch.reset();
    this.links.clearLive();
    this.title.textContent = root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root;
    this.saved = null;
    this.clearBoard();
    this.showEmpty(false);
    let text: string | null = null;
    try {
      text = await this.host.backend.mapLoad(root);
    } catch {
      text = null;
    }
    if (root !== this.root) return;
    if (text) {
      try {
        const data = JSON.parse(text) as SavedMap;
        if (data?.v === 1 && data.scan?.files) {
          this.saved = data;
          this.render(!data.view);
          if (data.view) this.setView(data.view);
          return;
        }
      } catch {
        /* a broken file: build again */
      }
    }
    this.showEmpty(true);
  }

  focus(): void {
    this.stage.focus({ preventScroll: true });
  }

  /** A hook event from this terminal's Claude: shown live on the board. */
  activity(event: HookEvent): void {
    this.watch.handle(event);
  }

  /** The pane went full screen or came back. */
  setFull(on: boolean): void {
    this.full = on;
    this.fullButton.setAttribute("aria-pressed", String(on));
    this.fullButton.querySelector("span")!.textContent = on ? "EXIT" : "FULL";
    this.fullButton.querySelector("svg")?.replaceWith(glyph(on ? "collapse" : "fullscreen", 12));
    this.fullButton.title = on ? "Leave full screen (Esc)" : "Full screen (Esc to leave)";
    this.focus();
    // The board has a new size: show all of it again.
    requestAnimationFrame(() => this.fit(true));
  }

  // ---- building ----------------------------------------------------------

  /** CONSTRUCT or UPDATE: read the project, compare with the last map, draw. */
  private async build(): Promise<void> {
    if (this.busy || !this.root) return;
    const root = this.root;
    const first = !this.saved;
    this.setBusy(true, first ? "CONSTRUCTING · indexing the project with CodeGraph and reading its files" : "UPDATING · syncing the index and reading the files again");
    try {
      const scan = await this.host.backend.mapScan(root, true);
      if (root !== this.root) return;
      const before = this.saved;
      const fresh: string[] = [];
      const gone: string[] = [];
      const edited: string[] = [];
      if (before) {
        const old = new Map(before.scan.files.map((f) => [f.path, f]));
        const now = new Set(scan.files.map((f) => f.path));
        for (const f of scan.files) {
          const was = old.get(f.path);
          if (!was) fresh.push(f.path);
          else if (was.lines !== f.lines) edited.push(f.path);
        }
        for (const path of old.keys()) if (!now.has(path)) gone.push(path);
      }
      this.saved = { ...before, v: 1, scan, frames: before?.frames ?? {}, fresh, gone, edited, view: before?.view };
      this.showEmpty(false);
      this.render(first);
      this.persist();
      const what = first
        ? `${scan.files.length} files · ${scan.edges.length} links`
        : fresh.length + gone.length + edited.length
          ? [fresh.length && `${fresh.length} new`, edited.length && `${edited.length} changed`, gone.length && `${gone.length} removed`].filter(Boolean).join(" · ")
          : "nothing changed";
      this.flash(scan.note ? `${what}. ${scan.note}` : what);
    } catch (e) {
      this.flash(`Could not map this folder: ${e instanceof Error ? e.message : String(e)}`, true);
      if (first) this.showEmpty(true);
    } finally {
      this.setBusy(false);
    }
  }

  private setBusy(on: boolean, text = ""): void {
    this.busy = on;
    this.el.classList.toggle("busy", on);
    this.updateButton.disabled = on;
    this.empty.querySelector<HTMLButtonElement>(".map-construct")!.disabled = on;
    if (on) {
      this.status.textContent = text;
      this.status.classList.remove("error");
      this.status.hidden = false;
    }
  }

  private flashTimer = 0;
  private flash(text: string, error = false): void {
    this.status.textContent = text;
    this.status.classList.toggle("error", error);
    this.status.hidden = false;
    window.clearTimeout(this.flashTimer);
    this.flashTimer = window.setTimeout(() => (this.status.hidden = true), error ? 9000 : 5000);
  }

  private showEmpty(on: boolean): void {
    this.empty.hidden = !on;
    this.el.classList.toggle("blank", on);
  }

  private persist(): void {
    if (!this.saved) return;
    window.clearTimeout(this.saveTimer);
    const root = this.root;
    const data = JSON.stringify(this.saved);
    this.saveTimer = window.setTimeout(() => {
      this.host.backend.mapSave(root, data).catch(() => {});
    }, 400);
  }

  // ---- drawing -----------------------------------------------------------

  private clearBoard(): void {
    for (const e of [...this.cardEls.values(), ...this.frameEls.values()]) e.remove();
    this.cardEls.clear();
    this.frameEls.clear();
    this.links.setData([], null, { board: true, dense: false });
    this.adj = new Map();
    this.lit = { sel: null, linked: new Set(), match: new Set(), q: "" };
    this.selected = null;
    this.hovered = null;
    this.blastOn = false;
    this.blast = null;
    this.links.setBlast(null);
    this.el.classList.remove("blasting", "filtered");
    this.info.hidden = true;
    this.legend.replaceChildren();
    this.meta.textContent = "";
  }

  private render(fit: boolean): void {
    const saved = this.saved!;
    this.clearBoard();
    const { files, edges } = saved.scan;
    this.files = new Map(files.map((f) => [f.path, f]));
    const board = this.isBoard;
    this.el.classList.toggle("board", board);
    this.boardButton.setAttribute("aria-pressed", String(board));
    this.foldersButton.setAttribute("aria-pressed", String(!board));
    if (saved.boardDir !== "down") {
      // Places saved on the old left-to-right board don't fit the top-to-bottom one.
      saved.cards = {};
      saved.boardDir = "down";
    }
    this.lay = board ? boardLayout(files, edges, saved.cards ?? {}) : layout(files, edges, saved.frames);
    const linkedFiles = new Set(edges.flatMap((e) => [e.from, e.to]));
    const fresh = new Set(saved.fresh);
    const edited = new Set(saved.edited);

    for (const [group, box] of this.lay.frames) {
      const frame = el("div", "map-frame");
      frame.dataset.group = group;
      const label = el("div", "map-frame-label");
      const count = board ? files.filter((f) => !linkedFiles.has(f.path)).length : [...this.lay.cards.keys()].filter((p) => groupOf(p) === group).length;
      label.append(el("span", "map-frame-name", group || "/ (project root)"), el("span", "map-frame-count", String(count)));
      if (group === UNLINKED) frame.classList.add("unlinked");
      frame.append(label);
      this.place(frame, box);
      this.board.append(frame);
      this.frameEls.set(group, frame);
    }

    const ins = new Map<string, number>();
    const outs = new Map<string, number>();
    for (const e of edges) {
      ins.set(e.to, (ins.get(e.to) ?? 0) + 1);
      outs.set(e.from, (outs.get(e.from) ?? 0) + 1);
    }
    for (const [path, box] of this.lay.cards) {
      const f = this.files.get(path)!;
      const card = el("div", "map-card");
      card.dataset.path = path;
      card.dataset.lang = f.lang;
      if (fresh.has(path)) card.classList.add("fresh");
      else if (edited.has(path)) card.classList.add("edited");
      const top = el("div", "map-card-top");
      top.append(el("span", "map-card-name", cardName(path)), el("span", "map-card-lang", f.lang.toUpperCase()));
      const dir = el("div", "map-card-dir", groupOf(path) || "/");
      const doc = el("div", "map-card-doc", f.doc || `${f.lines} lines`);
      const foot = el("div", "map-card-foot");
      foot.append(el("span", "", `${f.lines} LN`), el("span", "", `${f.symbols} SYM`), el("span", "", `↙${ins.get(path) ?? 0} ↗${outs.get(path) ?? 0}`));
      card.append(dir, top, doc, foot);
      if (fresh.has(path)) card.append(el("span", "map-badge", "NEW"));
      card.title = f.doc ? `${path}\n${f.doc}` : path;
      this.place(card, box);
      this.board.append(card);
      this.cardEls.set(path, card);
    }

    // Files Claude created since: keep their cards until UPDATE reads them.
    for (const g of [...this.ghosts.values()]) {
      if (this.files.has(g.path)) this.ghosts.delete(g.path);
      else this.placeGhost(g, null);
    }
    this.board.append(this.crew.el);

    // Links: every file link, or (dense projects) folder links plus the selection's.
    const dense = !board && edges.length > DENSE;
    this.el.classList.toggle("dense", dense);
    this.el.classList.toggle("big", files.length > 300);
    for (const e of edges) {
      if (!this.adj.has(e.from)) this.adj.set(e.from, new Set());
      if (!this.adj.has(e.to)) this.adj.set(e.to, new Set());
      this.adj.get(e.from)!.add(e.to);
      this.adj.get(e.to)!.add(e.from);
    }
    this.links.setData(edges, this.lay, { board, dense });
    this.applyFilter();
    this.drawLegend();
    this.drawMeta();
    this.watch.reapply();
    this.crew.reposition();
    this.setLive(this.liveNow, this.touched);
    if (fit) requestAnimationFrame(() => this.fit(false));
  }

  private place(e: HTMLElement, b: Box): void {
    e.style.transform = `translate(${b.x}px, ${b.y}px)`;
    e.style.width = `${b.w}px`;
    e.style.height = `${b.h}px`;
  }

  private drawMeta(): void {
    const s = this.saved?.scan;
    if (!s) return;
    const source = s.source === "codegraph" ? "CODEGRAPH" : "IMPORTS";
    this.meta.textContent = `${s.files.length} FILES · ${s.edges.length} LINKS · ${source} · ${ago(s.at).toUpperCase()}`;
    this.meta.title = s.note || (s.source === "codegraph" ? "Links come from CodeGraph's index of this project." : "Links come from each file's imports.");
  }

  private drawLegend(): void {
    const saved = this.saved!;
    const kinds = new Set(saved.scan.edges.map((e) => e.kind));
    const items: HTMLElement[] = [];
    const key = (cls: string, label: string) => {
      const row = el("span", "map-key");
      row.append(el("i", cls), document.createTextNode(label));
      return row;
    };
    items.push(key("line", kinds.has("calls") ? "uses / calls" : "imports"));
    if (kinds.has("ipc")) items.push(key("line ipc", "front end → backend"));
    items.push(...this.kindChips());
    if (saved.fresh.length) {
      const chip = button("map-chip fresh", `NEW ${saved.fresh.length}`, "Show the new files", () => this.cycle(saved.fresh));
      items.push(chip);
    }
    if (saved.edited.length) items.push(button("map-chip edited", `CHANGED ${saved.edited.length}`, "Show the files that changed size", () => this.cycle(saved.edited)));
    if (saved.gone.length) {
      const chip = el("span", "map-chip gone", `REMOVED ${saved.gone.length}`);
      chip.title = saved.gone.slice(0, 30).join("\n") + (saved.gone.length > 30 ? `\n+${saved.gone.length - 30} more` : "");
      items.push(chip);
    }
    if (saved.fresh.length || saved.edited.length || saved.gone.length) {
      items.push(
        button("map-chip", "CLEAR", "Stop marking what changed", () => {
          saved.fresh = [];
          saved.edited = [];
          saved.gone = [];
          this.persist();
          this.cardEls.forEach((c) => {
            c.classList.remove("fresh", "edited");
            c.querySelector(".map-badge")?.remove();
          });
          this.drawLegend();
        }),
      );
    }
    this.legend.replaceChildren(...items);
  }

  private cycleIndex = 0;
  /** Jump to the next file of a list (NEW / CHANGED chips). */
  private cycle(list: string[]): void {
    const live = list.filter((p) => this.cardEls.has(p));
    if (!live.length) return;
    const path = live[this.cycleIndex++ % live.length];
    this.select(path);
    this.centerOn(path);
  }

  // ---- selection ---------------------------------------------------------

  private select(path: string | null): void {
    this.selected = path;
    if (!path) this.blastOn = false;
    this.applyFocus();
    this.applyBlast();
    this.drawInfo();
  }

  /** Light the selected (or hovered) file, its links and neighbours; dim the rest. */
  private applyFocus(): void {
    // LIVE: with nothing picked, the file Claude is on lights up with its links.
    const focus = this.selected ?? this.hovered ?? (this.el.classList.contains("live-mode") ? this.liveNow : null);
    const q = this.search.value.trim().toLowerCase();
    const linked = new Set<string>(focus ? [focus, ...(this.adj.get(focus) ?? [])] : []);
    const match = q === this.lit.q ? this.lit.match : new Set(q ? [...this.cardEls.keys()].filter((p) => p.toLowerCase().includes(q)) : []);
    this.el.classList.toggle("focusing", !!focus || !!q);
    // Touch only the cards whose state changed (big maps have hundreds).
    const touched = new Set<string>([...this.lit.linked, ...linked, ...this.lit.match, ...match]);
    if (this.lit.sel) touched.add(this.lit.sel);
    if (this.selected) touched.add(this.selected);
    for (const path of touched) {
      const card = this.cardEls.get(path);
      if (!card) continue;
      card.classList.toggle("sel", path === this.selected);
      card.classList.toggle("linked", linked.has(path));
      card.classList.toggle("match", match.has(path));
    }
    this.lit = { sel: this.selected, linked, match, q };
    this.searchCount.textContent = !q ? "" : this.matchIndex >= 0 && match.size ? `${Math.min(this.matchIndex + 1, match.size)}/${match.size}` : String(match.size);
    this.searchCount.classList.toggle("none", !!q && !match.size);
    this.links.setFocus(focus, !!focus || !!q);
  }

  private drawInfo(): void {
    const path = this.selected;
    const f = path ? this.files.get(path) : null;
    if (!path || !f || !this.saved) {
      this.info.hidden = true;
      return;
    }
    const edges = this.saved.scan.edges;
    const head = el("div", "map-info-head");
    head.append(el("span", "map-info-name", cardName(path)), closeButton(() => this.select(null)));
    const where = el("div", "map-info-path", path);
    const stats = el("div", "map-info-stats", `${f.lang.toUpperCase()} · ${f.lines} LINES · ${f.symbols} SYMBOLS`);
    const parts: HTMLElement[] = [head, where, stats];
    if (f.doc) parts.push(el("p", "map-info-doc", f.doc));
    const list = (title: string, items: MapEdge[], other: (e: MapEdge) => string) => {
      const box = el("div", "map-info-list");
      box.append(el("div", "map-info-title", `${title} · ${items.length}`));
      const sorted = [...items].sort((a, b) => b.weight - a.weight);
      for (const e of sorted.slice(0, 40)) {
        const target = other(e);
        const row = button("map-info-row", "", target, () => {
          this.select(target);
          this.centerOn(target);
        });
        row.append(el("span", "map-info-file", cardName(target)), el("span", `map-info-kind k-${e.kind}`, KIND_LABEL[e.kind] ?? e.kind));
        box.append(row);
      }
      if (!items.length) box.append(el("div", "map-info-none", "nothing"));
      return box;
    };
    const shown = edges.filter((e) => edgeShown(e, this.filter));
    if (this.blast) parts.push(this.blastList(this.blast));
    else
      parts.push(
        list("USES", shown.filter((e) => e.from === path), (e) => e.to),
        list("USED BY", shown.filter((e) => e.to === path), (e) => e.from),
      );
    const actions = el("div", "map-info-actions");
    const ask = button("map-btn", "ASK CLAUDE", "Put a question about this file in Claude's prompt box (nothing is sent)", () =>
      showMenuBelow(ask, this.askEntries(path)),
    );
    const blast = button("map-btn map-blast-btn", "BLAST RADIUS", "Everything a change to this file could reach (B)", () => this.toggleBlast());
    blast.setAttribute("aria-pressed", String(this.blastOn));
    ask.append(chevron(true, 11));
    actions.append(button("map-btn map-primary", "OPEN", "Show the file", () => this.host.openFile(this.absolute(path))), ask, blast);
    parts.push(actions);
    this.info.replaceChildren(...parts);
    this.info.hidden = false;
  }

  /** The blast radius as rings of files, nearest first. */
  private blastList(hops: Map<string, number>): HTMLElement {
    const box = el("div", "map-info-list map-blast-list");
    const all = rings(hops);
    const total = all.reduce((n, r) => n + r.length, 0);
    box.append(el("div", "map-info-title", total ? `A CHANGE CAN REACH · ${total} FILE${total === 1 ? "" : "S"}` : "A CHANGE CAN REACH · NOTHING"));
    if (!total) box.append(el("div", "map-info-none", "No file uses this one, as far as the map can tell."));
    all.forEach((ring, i) => {
      const head = el("div", "map-blast-ring", `${i + 1} STEP${i ? "S" : ""} AWAY · ${ring.length}`);
      head.dataset.hop = String(Math.min(i + 1, 3));
      box.append(head);
      for (const target of ring.slice(0, 40)) {
        const row = button("map-info-row", "", target, () => this.centerOn(target));
        row.append(el("span", "map-info-file", cardName(target)), el("span", "map-info-kind", groupOf(target) || "/"));
        box.append(row);
      }
      if (ring.length > 40) box.append(el("div", "map-info-none", `+${ring.length - 40} more`));
    });
    return box;
  }

  private toggleBlast(on = !this.blastOn): void {
    this.blastOn = on && !!this.selected;
    this.applyBlast();
    this.drawInfo();
    // Bring the whole reach into view.
    const boxes = [...(this.blast?.keys() ?? [])].map((p) => this.lay?.cards.get(p)).filter((b): b is Box => !!b);
    if (boxes.length > 1) this.fitBoxes(boxes, true);
  }

  /** Mark every file the selected one's change can reach, by distance; dim the rest. */
  private applyBlast(): void {
    const hops = this.blastOn && this.selected && this.saved ? blastRadius(this.saved.scan.edges, this.selected, this.filter.hidden) : null;
    const before = this.blast;
    this.blast = hops;
    for (const path of new Set([...(before?.keys() ?? []), ...(hops?.keys() ?? [])])) {
      const card = this.cardEls.get(path);
      if (!card) continue;
      const hop = hops?.get(path);
      card.classList.toggle("blast", hop !== undefined);
      if (hop === undefined) delete card.dataset.hop;
      else card.dataset.hop = String(Math.min(hop, 3));
    }
    this.el.classList.toggle("blasting", !!hops);
    this.links.setBlast(hops);
  }

  private askEntries(path: string): MenuEntry[] {
    return questions(path, this.saved?.scan.edges ?? [], this.filter.hidden).map((q) => ({
      label: q.label,
      title: "Put this question in the prompt box, ready to edit or send",
      action: () => this.host.prompt(q.text),
    }));
  }

  /** Right-click on a file. */
  private fileMenu(path: string): MenuEntry[] {
    const folder = groupOf(path);
    return [
      { label: "Open", hint: "double-click", action: () => this.host.openFile(this.absolute(path)) },
      { label: this.blastOn ? "Hide the blast radius" : "Blast radius", hint: "B", action: () => this.toggleBlast() },
      ...(folder && this.filter.folder !== folder ? [{ label: `Show only ${folder}`, action: () => this.showFolder(folder) }] : []),
      { heading: "ASK CLAUDE" },
      ...this.askEntries(path),
    ];
  }

  // ---- filters -----------------------------------------------------------

  private get filter(): MapFilter {
    return this.saved?.filter ?? NO_FILTER;
  }

  private setFilter(filter: MapFilter): void {
    if (!this.saved) return;
    this.saved.filter = filter;
    this.persist();
    this.applyFilter();
    this.drawLegend();
    this.applyBlast();
    this.drawInfo();
  }

  private showFolder(folder: string | null): void {
    this.setFilter({ ...this.filter, folder });
    this.fit(true);
  }

  /** Dim the files outside the folder filter; the link layer drops hidden links. */
  private applyFilter(): void {
    const { folder } = this.filter;
    for (const [path, card] of this.cardEls) card.classList.toggle("out", !inFolder(path, folder));
    for (const [group, frame] of this.frameEls) frame.classList.toggle("out", !!folder && group !== UNLINKED && !inFolder(group, folder));
    this.el.classList.toggle("filtered", !!folder);
    this.folderButton.replaceChildren(folder ? (folder.split("/").pop() ?? folder) : "ALL FOLDERS", chevron(true, 11));
    this.folderButton.title = folder ? `Showing ${folder} only (and its links to the rest). Click to change.` : "Show one folder only (its links to the rest stay)";
    this.folderButton.setAttribute("aria-pressed", String(!!folder));
    this.links.setFilter(this.filter);
  }

  private chooseFolder(): void {
    if (!this.saved) return;
    const current = this.filter.folder;
    showMenuBelow(this.folderButton, [
      { label: "All folders", checked: !current, action: () => this.showFolder(null) },
      "-",
      ...folderChoices(this.saved.scan.files).map(({ folder, count }) => ({
        label: folder,
        hint: String(count),
        title: folder,
        checked: current === folder,
        action: () => this.showFolder(folder),
      })),
    ]);
  }

  /** Link kinds in the legend, each one a switch. */
  private kindChips(): HTMLElement[] {
    const counts = new Map<string, number>();
    for (const e of this.saved?.scan.edges ?? []) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    if (counts.size < 2) return [];
    const hidden = this.filter.hidden;
    return [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([kind, n]) => {
        const off = hidden.includes(kind);
        const chip = button(`map-chip map-kind${kind === "ipc" ? " ipc" : ""}`, `${(KIND_LABEL[kind] ?? kind).toUpperCase()} ${n}`, off ? "Show these links" : "Hide these links", () =>
          this.setFilter({ ...this.filter, hidden: off ? hidden.filter((k) => k !== kind) : [...hidden, kind] }),
        );
        chip.setAttribute("aria-pressed", String(!off));
        return chip;
      });
  }

  // ---- live ---------------------------------------------------------------

  /** Mark the files this turn touched; with LIVE on, everything else dims. */
  private setLive(current: string | null, touched: ReadonlyMap<string, Kind>): void {
    this.liveNow = current;
    this.touched = touched;
    for (const [path, card] of this.cardEls) {
      const kind = touched.get(path);
      card.classList.toggle("touched", !!kind);
      if (kind) card.dataset.touched = kind;
      else delete card.dataset.touched;
    }
    this.el.classList.toggle("live-mode", this.watch.live && touched.size > 0);
    if (!this.selected && !this.hovered) this.applyFocus();
  }

  /** Claude is creating a file the map doesn't have: give it a card now. */
  private addGhost(path: string, near: string | null): boolean {
    if (this.cardEls.has(path)) return true;
    if (!this.lay || !this.saved) return false;
    const file = ghostFile(path);
    this.ghosts.set(path, file);
    this.placeGhost(file, near);
    this.board.append(this.crew.el);
    return true;
  }

  private placeGhost(file: MapFile, near: string | null): void {
    const box = ghostBox(this.lay!, file.path, near);
    this.lay!.cards.set(file.path, box);
    this.files.set(file.path, file);
    const card = ghostCard(file);
    this.place(card, box);
    this.board.append(card);
    this.cardEls.set(file.path, card);
  }

  private absolute(rel: string): string {
    const sep = this.root.includes("\\") ? "\\" : "/";
    return this.root.replace(/[\\/]+$/, "") + sep + rel.split("/").join(sep);
  }

  /** Enter in FIND: go to the next match (Shift+Enter: the one before), names starting with the text first. */
  private jumpToMatch(dir: 1 | -1): void {
    const q = this.search.value.trim().toLowerCase();
    if (!q) return;
    const all = [...this.cardEls.keys()].filter((p) => p.toLowerCase().includes(q));
    if (!all.length) return;
    const starts = (p: string) => cardName(p).toLowerCase().startsWith(q);
    const ranked = [...all.filter(starts).sort(), ...all.filter((p) => !starts(p)).sort()];
    this.matchIndex = this.matchIndex < 0 ? (dir > 0 ? 0 : ranked.length - 1) : (this.matchIndex + dir + ranked.length) % ranked.length;
    const hit = ranked[this.matchIndex];
    this.select(hit);
    this.centerOn(hit);
  }

  // ---- view --------------------------------------------------------------

  private setView(v: { x: number; y: number; k: number }): void {
    this.view = { x: v.x, y: v.y, k: Math.min(MAX_K, Math.max(MIN_K, v.k)) };
    const { x, y, k } = this.view;
    this.board.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    this.stage.style.backgroundPosition = `${x}px ${y}px`;
    this.stage.style.backgroundSize = `${22 * k}px ${22 * k}px`;
    // --k sizes the far-out labels; changing it restyles every card, so only
    // when the zoom moved enough (and once more when zooming stops).
    if (Math.abs(Math.log(k / this.kApplied)) > 0.18) this.applyK(k);
    window.clearTimeout(this.kTimer);
    this.kTimer = window.setTimeout(() => this.applyK(this.view.k), 140);
    const far = k < FAR_K;
    this.el.classList.toggle("far", far);
    this.zoomLabel.textContent = `${Math.round(k * 100)}%`;
    this.links.setView(this.view, far);
  }

  private kApplied = 1;
  private kTimer = 0;
  private applyK(k: number): void {
    if (k === this.kApplied) return;
    this.kApplied = k;
    this.el.style.setProperty("--k", String(k));
  }

  private viewChanged(): void {
    if (!this.saved) return;
    this.saved.view = { ...this.view };
    this.persist();
  }

  private zoomAt(factor: number, cx: number, cy: number): void {
    const { x, y, k } = this.view;
    const nk = Math.min(MAX_K, Math.max(MIN_K, k * factor));
    const f = nk / k;
    this.setView({ x: cx - (cx - x) * f, y: cy - (cy - y) * f, k: nk });
    this.viewChanged();
  }

  private zoomBy(factor: number): void {
    const r = this.stage.getBoundingClientRect();
    this.zoomAt(factor, r.width / 2, r.height / 2);
  }

  /** Fit the whole map in view. */
  fit(animate: boolean): void {
    if (!this.lay) return;
    const folder = this.filter.folder;
    if (folder) {
      const inside = [...this.lay.cards].filter(([p]) => inFolder(p, folder)).map(([, b]) => b);
      if (inside.length) return this.fitBoxes(inside, animate);
    }
    this.fitBoxes([...this.lay.frames.values(), ...this.lay.cards.values()], animate);
  }

  private fitBoxes(boxes: Box[], animate: boolean): void {
    const b = bounds(boxes);
    const r = this.stage.getBoundingClientRect();
    if (!r.width || !b.w) return;
    const k = Math.min(1.1, Math.max(MIN_K, Math.min((r.width - 80) / b.w, (r.height - 150) / b.h)));
    const target = { x: (r.width - b.w * k) / 2 - b.x * k, y: 70 + (r.height - 110 - b.h * k) / 2 - b.y * k, k };
    this.animateTo(target, animate);
  }

  private centerOn(path: string): void {
    const box = this.lay?.cards.get(path);
    if (!box) return;
    const r = this.stage.getBoundingClientRect();
    const k = Math.max(this.view.k, 0.75);
    const right = this.info.hidden ? 0 : 150;
    this.animateTo({ x: (r.width - right) / 2 - (box.x + box.w / 2) * k, y: r.height / 2 - (box.y + box.h / 2) * k, k }, true);
  }

  /** Pan (without zooming) so a file is in view, unless it already is. */
  private followCard(path: string): void {
    const box = this.lay?.cards.get(path);
    const r = this.stage.getBoundingClientRect();
    if (!box || !r.width) return;
    const { x, y, k } = this.view;
    const left = box.x * k + x;
    const top = box.y * k + y;
    const mx = r.width * 0.12;
    const top0 = 64;
    const inside = left > mx && left + box.w * k < r.width - mx && top > top0 && top + box.h * k < r.height - 60;
    if (inside) return;
    this.animateTo({ x: r.width / 2 - (box.x + box.w / 2) * k, y: (r.height + top0 - 60) / 2 - (box.y + box.h / 2) * k, k }, true);
  }

  private animFrame = 0;
  private animateTo(target: { x: number; y: number; k: number }, animate: boolean): void {
    cancelAnimationFrame(this.animFrame);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!animate || reduce) {
      this.setView(target);
      this.viewChanged();
      return;
    }
    const from = { ...this.view };
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / 380);
      const e = 1 - Math.pow(1 - t, 3);
      this.setView({ x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e });
      if (t < 1) this.animFrame = requestAnimationFrame(step);
      else this.viewChanged();
    };
    this.animFrame = requestAnimationFrame(step);
  }

  private get isBoard(): boolean {
    return (this.saved?.mode ?? "board") === "board";
  }

  private setMode(mode: "board" | "folders"): void {
    if (!this.saved || (this.isBoard ? "board" : "folders") === mode) return;
    this.saved.mode = mode;
    this.render(true);
    this.persist();
  }

  private tidy(): void {
    if (!this.saved) return;
    if (this.isBoard) this.saved.cards = {};
    else this.saved.frames = {};
    this.render(true);
    this.persist();
  }

  // ---- input -------------------------------------------------------------

  private wire(): void {
    const stage = this.stage;

    stage.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.watch.handMoved();
        const r = stage.getBoundingClientRect();
        // Pinch (ctrl) and mouse wheels zoom; two-finger trackpad scrolls pan.
        const mouseWheel = e.deltaMode === 1 || (e.deltaX === 0 && Math.abs(e.deltaY) >= 50 && Number.isInteger(e.deltaY));
        if (e.ctrlKey || e.metaKey || mouseWheel) {
          const delta = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
          this.zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0018)), e.clientX - r.left, e.clientY - r.top);
        } else {
          this.setView({ ...this.view, x: this.view.x - e.deltaX, y: this.view.y - e.deltaY });
          this.viewChanged();
        }
      },
      { passive: false },
    );

    stage.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 1) return;
      stage.focus({ preventScroll: true });
      const target = e.target as HTMLElement;
      const card = target.closest<HTMLElement>(".map-card");
      const board = this.isBoard;
      const frame = board ? null : (target.closest<HTMLElement>(".map-frame") ?? (card ? this.frameEls.get(groupOf(card.dataset.path!)) : null));
      const start = { x: e.clientX, y: e.clientY };
      const view = { ...this.view };
      const group = e.button === 0 ? frame?.dataset.group : undefined;
      // On the board a card moves by itself; in FOLDERS its frame moves.
      const dragged = board && card && e.button === 0 ? card.dataset.path! : null;
      const origin = dragged ? { ...this.lay!.cards.get(dragged)! } : group !== undefined ? { ...this.lay!.frames.get(group)! } : null;
      let moved = false;
      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        /* a synthetic event */
      }
      stage.classList.add(origin ? "moving" : "panning");

      const move = (ev: PointerEvent) => {
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        if (origin && dragged) this.moveCard(dragged, origin.x + dx / this.view.k, origin.y + dy / this.view.k);
        else if (origin && group !== undefined) this.moveFrame(group, origin.x + dx / this.view.k, origin.y + dy / this.view.k);
        else {
          this.watch.handMoved();
          this.setView({ ...view, x: view.x + dx, y: view.y + dy });
        }
      };
      const up = () => {
        stage.removeEventListener("pointermove", move);
        stage.removeEventListener("pointerup", up);
        stage.removeEventListener("pointercancel", up);
        stage.classList.remove("moving", "panning");
        if (moved) {
          if (origin && dragged && this.saved) {
            const cards = (this.saved.cards ??= {});
            // Pin every card so a new file never pushes the others around.
            for (const [p, box] of this.lay!.cards) cards[p] = { x: Math.round(box.x), y: Math.round(box.y) };
            this.persist();
          } else if (origin && group !== undefined && this.saved) {
            const f = this.lay!.frames.get(group)!;
            this.saved.frames[group] = { x: Math.round(f.x), y: Math.round(f.y) };
            // Pin every frame so a new folder never pushes the others around.
            for (const [g, box] of this.lay!.frames) this.saved.frames[g] ??= { x: Math.round(box.x), y: Math.round(box.y) };
            this.persist();
          } else this.viewChanged();
        } else if (card) {
          this.select(card.dataset.path === this.selected ? null : card.dataset.path!);
        } else if (!frame || board) {
          this.select(null);
        }
      };
      stage.addEventListener("pointermove", move);
      stage.addEventListener("pointerup", up);
      stage.addEventListener("pointercancel", up);
    });

    stage.addEventListener("contextmenu", (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>(".map-card");
      if (!card) return;
      const path = card.dataset.path!;
      if (path !== this.selected) this.select(path);
      showMenu(e, this.fileMenu(path));
    });

    stage.addEventListener("dblclick", (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>(".map-card");
      if (card) this.host.openFile(this.absolute(card.dataset.path!));
    });

    stage.addEventListener("pointerover", (e) => {
      const card = (e.target as HTMLElement).closest<HTMLElement>(".map-card");
      const path = card?.dataset.path ?? null;
      if (path === this.hovered || stage.classList.contains("panning") || stage.classList.contains("moving")) return;
      this.hovered = path;
      if (!this.selected) this.applyFocus();
    });
    stage.addEventListener("pointerleave", () => {
      this.hovered = null;
      if (!this.selected) this.applyFocus();
    });

    stage.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        if (this.selected || !this.full) this.select(null);
        else this.host.toggleFull();
      }
      else if (e.key === "f" || e.key === "F") this.fit(true);
      else if ((e.key === "b" || e.key === "B") && this.selected) this.toggleBlast();
      else if (e.key === "+" || e.key === "=") this.zoomBy(1.25);
      else if (e.key === "-") this.zoomBy(1 / 1.25);
      else if (e.key === "/") {
        e.preventDefault();
        this.search.focus();
      } else return;
      e.stopPropagation();
    });
  }

  private moveCard(path: string, x: number, y: number): void {
    const box = this.lay!.cards.get(path)!;
    box.x = x;
    box.y = y;
    this.cardEls.get(path)!.style.transform = `translate(${x}px, ${y}px)`;
    this.links.invalidate();
    this.crew.reposition();
  }

  private moveFrame(group: string, x: number, y: number): void {
    const lay = this.lay!;
    const box = lay.frames.get(group)!;
    box.x = x;
    box.y = y;
    this.place(this.frameEls.get(group)!, box);
    for (const [path, card] of lay.cards) {
      if (groupOf(path) !== group) continue;
      const off = lay.offsets.get(path);
      if (!off) continue;
      card.x = x + off.x;
      card.y = y + off.y;
      this.cardEls.get(path)!.style.transform = `translate(${card.x}px, ${card.y}px)`;
    }
    this.links.invalidate();
    this.crew.reposition();
  }
}
