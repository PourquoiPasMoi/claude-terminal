import type { Backend, DirEntry } from "./backend";
import type { Change, FileEntry, PaneModel } from "./model";
import type { Theme } from "./theme";

const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** A folder's listing: entries, still loading, or the error message. */
type Listing = DirEntry[] | "loading" | { error: string };

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const pad = (n: number) => String(n).padStart(2, "0");

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function money(n: number): string {
  return n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`;
}

/** Context-window sizes the gauge can be measured against. 0 = from the model. */
const LIMITS = [0, 200_000, 1_000_000];

/**
 * The operator panel. It shows one terminal's model at a time (the focused
 * one) and redraws only the part that changed.
 */
export class Hud {
  private model: PaneModel | null = null;
  private shown = 0;
  private typed = "";
  private frame = 0;
  private tab: "log" | "files" = "log";
  private limitChoice = 0;

  // Project file tree for the FILES tab: listings by folder key, folders
  // expanded by key, and the project folder the listings belong to.
  private dirs = new Map<string, Listing>();
  private openDirs = new Set<string>();
  private treeRoot = "";
  private reloadTimer = 0;

  private statusText = el("status-text");
  private detailEl = el("detail");
  private linkEl = el("hud-link");
  private uptimeEl = el("stat-uptime");
  private promptsEl = el("stat-prompts");
  private toolsEl = el("stat-tools");
  private listEl = el("hud-list");
  private tabLog = el("tab-log");
  private tabFiles = el("tab-files");
  private ctxFill = el("ctx-fill");
  private ctxText = el("ctx-text");
  private ctxRow = el("ctx");
  private costSession = el("cost-session");
  private costProject = el("cost-project");

  constructor(
    private theme: Theme,
    private backend: Backend,
    private onOpenFile: (file: FileEntry) => void,
  ) {
    this.tabLog.addEventListener("click", () => this.setTab("log"));
    this.tabFiles.addEventListener("click", () => this.setTab("files"));

    try {
      this.limitChoice = Number(localStorage.getItem("ctxLimit")) || 0;
    } catch {
      /* default */
    }
    this.ctxRow.addEventListener("click", () => {
      this.limitChoice = LIMITS[(LIMITS.indexOf(this.limitChoice) + 1) % LIMITS.length];
      try {
        localStorage.setItem("ctxLimit", String(this.limitChoice));
      } catch {
        /* not persisted */
      }
      this.render("usage");
    });
  }

  /** Show a different terminal's state. */
  bind(model: PaneModel): void {
    this.model = model;
    for (const part of ["activity", "status", "stats", "log", "files", "usage"] as Change[]) {
      this.render(part);
    }
  }

  /** A model changed; redraw if it is the one on screen. */
  changed(model: PaneModel, what: Change): void {
    if (model === this.model) this.render(what);
  }

  private setTab(tab: "log" | "files"): void {
    this.tab = tab;
    this.tabLog.setAttribute("aria-selected", String(tab === "log"));
    this.tabFiles.setAttribute("aria-selected", String(tab === "files"));
    this.renderList();
    if (tab === "files") this.reloadTree(0);
  }

  private render(what: Change): void {
    const model = this.model;
    if (!model) return;
    switch (what) {
      case "activity": {
        document.body.dataset.activity = model.activity;
        const on = model.activity !== "offline";
        this.linkEl.textContent = on ? (this.backend.demo ? "DEMO" : "LINKED") : "NO LINK";
        this.linkEl.classList.toggle("on", on);
        break;
      }
      case "status":
        if (model.status !== this.typed) {
          this.typed = model.status;
          this.shown = 0;
          this.statusText.textContent = "";
        }
        this.detailEl.textContent = model.detail;
        this.detailEl.title = model.detail;
        break;
      case "stats":
        this.promptsEl.textContent = String(model.prompts);
        this.toolsEl.textContent = String(model.tools);
        break;
      case "log":
        if (this.tab === "log") this.renderList();
        break;
      case "files":
        this.tabFiles.textContent = `FILES ${model.files.size || ""}`.trim();
        // Claude created or edited something: the folder listings may be stale.
        if (model.files.size) this.reloadTree(400);
        if (this.tab === "files") this.renderList();
        break;
      case "usage":
        this.renderUsage();
        break;
    }
  }

  private renderUsage(): void {
    const usage = this.model?.usage;
    if (!usage) {
      this.ctxFill.style.width = "0%";
      this.ctxText.textContent = "--";
      this.costSession.textContent = "--";
      this.costProject.textContent = "--";
      return;
    }
    const limit = this.limitChoice || usage.contextLimit || 0;
    if (usage.contextTokens && limit) {
      const share = Math.min(1, usage.contextTokens / limit);
      this.ctxFill.style.width = `${(share * 100).toFixed(1)}%`;
      this.ctxFill.classList.toggle("high", share > 0.8);
      this.ctxText.textContent = `${Math.round(share * 100)}%  ${tokens(usage.contextTokens)} / ${tokens(limit)}`;
    } else {
      this.ctxFill.style.width = "0%";
      this.ctxText.textContent = "after first reply";
    }
    this.ctxRow.title =
      `Context used by this conversation, measured against ` +
      `${this.limitChoice ? "a fixed" : "the model's"} window of ${tokens(limit || 0)} tokens.\n` +
      `Click to switch between the model's window, 200k and 1M.`;

    this.costSession.textContent = usage.contextTokens ? money(usage.session.cost) : "--";
    this.costProject.textContent = money(usage.project.cost);
    const note = usage.project.unpriced
      ? `\n${usage.project.unpriced} replies came from models with no known price and are not included.`
      : "";
    el("cost").title =
      `Estimate at public API prices, from the token counts Claude Code records.\n` +
      `On a subscription plan this is not what you are billed.\n` +
      `Project: ${usage.sessions} sessions, ${tokens(usage.project.output)} output tokens, ` +
      `${tokens(usage.project.cacheRead)} read from cache.${note}`;
  }

  private renderList(): void {
    const model = this.model;
    if (!model) return;
    const items: HTMLElement[] = [];

    if (this.tab === "log") {
      for (const entry of model.log) {
        const item = document.createElement("li");
        const time = document.createElement("time");
        time.textContent = entry.time;
        const name = document.createElement("b");
        name.textContent = entry.label;
        const what = document.createElement("span");
        what.textContent = entry.detail;
        what.title = entry.detail;
        item.append(time, name, what);
        items.push(item);
      }
    } else {
      // Files Claude touched in this session, then the whole project folder.
      const files = [...model.files.values()].reverse();
      if (files.length) items.push(this.heading("CHANGED"));
      for (const file of files) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "file";
        button.title = `${file.path}\nClick to view`;
        const tag = document.createElement("i");
        tag.textContent = file.fresh ? "NEW" : "EDIT";
        if (file.fresh) tag.className = "new";
        const name = document.createElement("b");
        name.textContent = file.rel.split("/").pop() ?? file.rel;
        const where = document.createElement("span");
        const folder = file.rel.split("/").slice(0, -1).join("/");
        where.textContent = `${folder || "."}${file.edits > 1 ? `  x${file.edits}` : ""}`;
        button.append(tag, name, where);
        button.addEventListener("click", () => this.onOpenFile(file));
        item.append(button);
        items.push(item);
      }
      items.push(...this.renderTree(model));
    }
    const scroll = this.listEl.scrollTop;
    this.listEl.className = this.tab;
    this.listEl.replaceChildren(...items);
    this.listEl.scrollTop = scroll;
  }

  private heading(text: string, refresh = false): HTMLElement {
    const item = document.createElement("li");
    item.className = "heading";
    const label = document.createElement("span");
    label.textContent = text;
    item.append(label);
    if (refresh) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "REFRESH";
      button.title = "Read the folder again";
      button.addEventListener("click", () => this.reloadTree(0));
      item.append(button);
    }
    return item;
  }

  // ---- project file tree --------------------------------------------------

  private renderTree(model: PaneModel): HTMLElement[] {
    const root = model.cwd;
    if (!root) return [];
    if (keyOf(root) !== this.treeRoot) {
      this.treeRoot = keyOf(root);
      this.dirs.clear();
    }
    if (!this.dirs.has(this.treeRoot)) this.load(root);

    const name = root.split("/").pop() || root;
    const items = [this.heading(`PROJECT  ${name}`, true)];
    items[0].title = root;

    // Touched files are tagged in the tree too.
    const touched = new Map<string, FileEntry>();
    for (const file of model.files.values()) touched.set(keyOf(file.path), file);

    const walk = (path: string, depth: number) => {
      const listing = this.dirs.get(keyOf(path));
      if (!listing || listing === "loading") {
        items.push(this.treeNote("loading", depth));
        return;
      }
      if (!Array.isArray(listing)) {
        items.push(this.treeNote(listing.error, depth));
        return;
      }
      if (!listing.length && depth === 0) items.push(this.treeNote("This folder is empty.", depth));
      for (const entry of listing) {
        const key = keyOf(entry.path);
        const open = entry.dir && this.openDirs.has(key);
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = `node${entry.dir ? " dir" : ""}`;
        button.style.paddingLeft = `${10 + depth * 12}px`;
        const mark = document.createElement("i");
        const label = document.createElement("b");
        label.textContent = entry.name;
        button.append(mark, label);
        if (entry.dir) {
          mark.textContent = open ? "▾" : "▸";
          button.title = entry.path;
          button.addEventListener("click", () => this.toggleDir(entry.path));
        } else {
          const file = touched.get(key);
          if (file) {
            const tag = document.createElement("em");
            tag.textContent = file.fresh ? "NEW" : "EDIT";
            if (file.fresh) tag.className = "new";
            button.append(tag);
          }
          button.title = `${entry.path}\nClick to view`;
          button.addEventListener("click", () =>
            this.onOpenFile(
              file ?? {
                path: entry.path,
                rel: entry.path.replace(/\\/g, "/").slice(root.length + 1),
                fresh: false,
                edits: 0,
                time: "",
              },
            ),
          );
        }
        item.append(button);
        items.push(item);
        if (open) walk(entry.path, depth + 1);
      }
    };
    walk(root, 0);
    return items;
  }

  private treeNote(text: string, depth: number): HTMLElement {
    const item = document.createElement("li");
    item.className = "empty";
    item.style.paddingLeft = `${10 + depth * 12}px`;
    item.textContent = text;
    return item;
  }

  private toggleDir(path: string): void {
    const key = keyOf(path);
    if (this.openDirs.has(key)) {
      this.openDirs.delete(key);
    } else {
      this.openDirs.add(key);
      if (!Array.isArray(this.dirs.get(key))) this.load(path);
    }
    this.renderList();
  }

  /** Read one folder. `quiet` keeps the old listing on screen meanwhile. */
  private load(path: string, quiet = false): void {
    const key = keyOf(path);
    if (!quiet || !this.dirs.has(key)) this.dirs.set(key, "loading");
    const root = this.treeRoot;
    this.backend
      .listDir(path)
      .then(
        (entries) => entries,
        (err) => ({ error: String(err) }),
      )
      .then((listing) => {
        if (root !== this.treeRoot) return; // another project is on screen now
        this.dirs.set(key, listing);
        if (this.tab === "files") this.renderList();
      });
  }

  /** Re-read the project folder and every open subfolder. */
  private reloadTree(delay: number): void {
    window.clearTimeout(this.reloadTimer);
    this.reloadTimer = window.setTimeout(() => {
      const root = this.model?.cwd;
      if (!root || keyOf(root) !== this.treeRoot) return;
      // Forget closed folders; re-read the visible ones.
      for (const key of [...this.dirs.keys()]) {
        if (key !== this.treeRoot && !this.openDirs.has(key)) this.dirs.delete(key);
      }
      for (const key of [...this.dirs.keys()]) {
        const path = key === this.treeRoot ? root : this.pathOf(key);
        if (path) this.load(path, true);
      }
    }, delay);
  }

  /** The original-case path of a folder key, from its parent's listing. */
  private pathOf(key: string): string | null {
    for (const listing of this.dirs.values()) {
      if (!Array.isArray(listing)) continue;
      const hit = listing.find((e) => e.dir && keyOf(e.path) === key);
      if (hit) return hit.path;
    }
    return null;
  }

  /** Called on every animation frame. */
  tick(now: number): void {
    const model = this.model;
    if (!model) return;
    this.frame++;

    if (this.shown < this.typed.length) {
      this.shown = Math.min(this.typed.length, this.shown + 2);
      this.statusText.textContent = this.typed.slice(0, this.shown);
    }

    // While thinking with nothing specific to show, stream glyphs instead.
    if (model.activity === "thinking" && !model.detail && this.frame % 3 === 0) {
      const glyphs = this.theme.rain.glyphs;
      let stream = "";
      for (let i = 0; i < 22; i++) stream += glyphs[(Math.random() * glyphs.length) | 0];
      this.detailEl.textContent = stream;
    }

    const total = model.startedAt ? Math.floor((now - model.startedAt) / 1000) : 0;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const uptime = h ? `${h}:${pad(m)}:${pad(total % 60)}` : `${pad(m)}:${pad(total % 60)}`;
    if (uptime !== this.uptimeEl.textContent) this.uptimeEl.textContent = uptime;
  }
}
