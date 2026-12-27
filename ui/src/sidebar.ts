import type { Backend, ProjectStat, SearchHit, SessionInfo, SessionStat } from "./backend";
import { matchKey, type FileSyncMark, type RemoteProject } from "./network";
import { mascot } from "./mascot";
import { type MenuEntry, showMenu, showMenuBelow } from "./menu";
import type { Pane } from "./pane";
import { confirmBox } from "./confirm";
import { showSyncCard } from "./synccard";
import { syncIcon } from "./syncmark";
import { chevron as foldArrow, glyph } from "./icons";
import { chatsHome, folderName, isChat } from "./chats";

export interface SidebarHost {
  backend: Backend;
  /** Projects the other computers on the network have (network sync). */
  remote(): RemoteProject[];
  /** Copy a project from another computer (new, or newer files into `local`). */
  getRemote(project: RemoteProject, local: string | null): void;
  /** How a project's file sync stands, or null when its files are not kept in sync. */
  fileSync(path: string): FileSyncMark | null;
  setFileSync(path: string, on: boolean): void;
  /** The SYNC button: files and conversations of this project, now. */
  syncNow(path: string): void;
  /** What a running SYNC of this project is doing ("Work PC: files"), or null. */
  syncProgress(path: string): string | null;
  applyDeletions(key: string): void;
  /** The owner read about files changed on both computers: clear them. */
  dismissConflicts(key: string): void;
  openBackups(path: string): void;
  /** Read a conversation that is on another computer. */
  previewRemote(project: RemoteProject, session: SessionInfo): void;
  panes(): Pane[];
  active(): Pane;
  focus(pane: Pane): void;
  /** Running with no place on screen. */
  away(pane: Pane): boolean;
  /** Claude, or an agent it asked for, waits for an answer there. */
  needsYou(pane: Pane): boolean;
  /** Start a new conversation in a project folder. */
  newSession(cwd: string): void;
  /** Open a past conversation, ready to carry on. */
  resume(cwd: string, session: SessionInfo): void;
  /** Turn this chat into a project. */
  makeProject(chat: SessionInfo): void;
  /** Show a past conversation read-only, with `find` marked in it. */
  preview(cwd: string, session: SessionInfo, find?: string): void;
  /** Open a project's dashboard. */
  dashboard(cwd: string): void;
  /** Look for every project Claude has recorded and list them. */
  findProjects(): void;
  /** Id of the dashboard on screen ("dash:<folder key>"), if any. */
  dashboardShown(): string | null;
  /** Save a past conversation as Markdown or HTML. */
  exportSession(cwd: string, session: SessionInfo, as: "md" | "html"): void;
  /** Id of the conversation the viewer shows, if any. */
  previewing(): string | null;
  /** A conversation was deleted from disk. */
  deleted(id: string): void;
}

const SHOWN = 8;
/** Projects not used for this long fold away under OLDER. */
const OLDER_AFTER = 21 * 24 * 3600_000;
const OLDER = "group:older";
/** Chats listed before "show more", so the projects stay in view. */
const CHATS_SHOWN = 5;
/** Kept in the open groups while the chats are folded away. */
const CHATS_FOLDED = "group:chats-folded";

/** Newest conversation of a project on another computer. */
function latest(r: RemoteProject): number {
  return Math.max(0, ...r.sessions.map((s) => s.modified));
}

/** Temporary and app-internal folders on the other computer: not projects. */
function scratch(path: string): boolean {
  const p = path.replace(/\\/g, "/").toLowerCase();
  return /\/appdata\/|\/tmp\/|\/private\/var\/|\/var\/folders\/|scratch-|\/\.[^/]+(\/|$)/.test(p);
}


/** "3h 20m", "45m", "under a minute". */
export function duration(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  return mins % 60 ? `${h}h ${mins % 60}m` : `${h}h`;
}

function money(n: number): string {
  return n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`;
}

/** Compare folders regardless of case, slash style and a trailing slash. */
const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const nameOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

export function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function readList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}
function writeList(key: string, list: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(list));
  } catch {
    /* not persisted */
  }
}

const button = (className: string, title?: string) => {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  if (title) {
    b.title = title;
    b.setAttribute("aria-label", title);
  }
  return b;
};

/**
 * The left panel: project folders, each with its conversations. Live ones
 * (running in a terminal) are marked; clicking one focuses its terminal,
 * clicking an old one shows it, and RESUME or a double-click reopens it.
 */
export class Sidebar {
  private projects: string[] = readList("projects").filter((p) => !isChat(p));
  /** Folders removed by hand: finding projects again leaves them out. */
  private hidden = new Set(readList("projectsHidden"));
  /** Cost and time of each conversation, by id. */
  private stats = new Map<string, SessionStat>();
  /** When each project was last used (from Claude's records), by key. */
  private lastUsed = new Map<string, number>();
  private open = new Set(readList("projectsOpen"));
  private expanded = new Set<string>();
  /** Terminals out of sight whose folder was already unfolded for them. */
  private unfolded = new WeakSet<Pane>();
  private sessions = new Map<string, SessionInfo[]>();
  /** Conversations open right now in another Claude (a terminal or the Claude app). */
  private elsewhere = new Set<string>();
  private pending = new Map<string, number>();
  private list: HTMLElement;
  /** Adds a project; in Studio it sits on the Projects header. */
  private readonly adder: HTMLElement;
  private search: HTMLInputElement;
  private query = "";
  private hits: SearchHit[] | "loading" | { error: string } = [];
  private searchTimer = 0;
  private searchRun = 0;
  constructor(
    private root: HTMLElement,
    private host: SidebarHost,
  ) {
    const head = document.createElement("div");
    head.className = "side-head";
    const label = document.createElement("span");
    label.textContent = "SESSIONS";
    const plus = button("side-new", "Add or find a project");
    plus.setAttribute("aria-haspopup", "menu");
    plus.append(glyph("plus", 15));
    plus.addEventListener("click", () =>
      showMenuBelow(plus, [
        { label: "Add a project folder…", action: () => void this.addProject() },
        { label: "Find all projects", action: () => this.host.findProjects() },
      ]),
    );
    const add = button("side-add", "Add a project folder");
    add.textContent = "+ PROJECT";
    add.addEventListener("click", () => void this.addProject());
    const findAll = button("side-add side-find", "List every folder you have used Claude in (terminal or Claude app), including ones you removed");
    findAll.textContent = "FIND";
    findAll.addEventListener("click", () => this.host.findProjects());
    head.append(label, findAll, add);
    this.adder = plus;

    // Search across every conversation of every listed project.
    const find = document.createElement("div");
    find.className = "side-search";
    this.search = document.createElement("input");
    this.search.type = "search";
    this.search.placeholder = "Search conversations";
    this.search.spellcheck = false;
    this.search.title = "Finds words in the titles and messages of past conversations (Ctrl+Shift+F)";
    const clear = button("side-search-clear", "Clear the search");
    clear.append(glyph("close", 12));
    clear.hidden = true;
    const run = () => {
      this.query = this.search.value.trim();
      clear.hidden = !this.search.value;
      window.clearTimeout(this.searchTimer);
      if (this.query.length < 2) {
        this.hits = [];
        this.render();
        return;
      }
      this.hits = "loading";
      this.render();
      this.searchTimer = window.setTimeout(() => void this.runSearch(), 250);
    };
    this.search.addEventListener("input", run);
    this.search.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.search.value) {
        event.preventDefault();
        event.stopPropagation();
        this.search.value = "";
        run();
      } else if (event.key === "Enter") {
        const first = Array.isArray(this.hits) ? this.hits[0] : undefined;
        if (first) this.host.resume(first.cwd, first.session);
      }
    });
    clear.addEventListener("click", () => {
      this.search.value = "";
      run();
      this.search.focus();
    });
    find.append(this.search, clear);

    this.list = document.createElement("ol");
    this.list.className = "side-list";
    root.append(head, find, this.list);

    // Keep the times and the list fresh while the panel is visible.
    window.setInterval(() => {
      if (this.visible) this.refreshAll();
    }, 20_000);
  }

  private get visible(): boolean {
    return this.root.offsetParent !== null;
  }

  /** The terminals changed (opened, closed, moved folder). */
  syncPanes(): void {
    let changed = false;
    for (const pane of this.host.panes()) {
      const key = keyOf(pane.cwd);
      if (!isChat(pane.cwd) && !this.projects.some((p) => keyOf(p) === key)) {
        this.projects.unshift(pane.cwd);
        this.open.add(key);
        changed = true;
      }
    }
    // What just left the screen must be easy to find: unfold its folder, once.
    for (const pane of this.host.panes()) {
      if (!this.host.away(pane)) this.unfolded.delete(pane);
      else if (!this.unfolded.has(pane)) {
        this.unfolded.add(pane);
        if (isChat(pane.cwd)) this.open.delete(CHATS_FOLDED);
        else this.open.add(keyOf(pane.cwd));
        changed = true;
      }
    }
    if (changed) this.save();
    this.refreshAll();
    this.render();
  }

  /** Something happened in a terminal; re-read its project's conversations soon. */
  touched(pane: Pane): void {
    this.refresh(keyOf(pane.cwd), 800);
  }

  /** Project folders in the list. */
  get folders(): string[] {
    return [...this.projects];
  }

  /** The project folders worth offering, the last one worked in first. */
  recentFolders(): string[] {
    const used = (path: string) => {
      const key = keyOf(path);
      return Math.max(this.lastUsed.get(key) ?? 0, ...(this.sessions.get(key) ?? []).map((s) => s.modified));
    };
    return this.projects.filter((p) => !scratch(p)).sort((a, b) => used(b) - used(a));
  }

  /**
   * Add the project folders Claude has recorded, from this app, the CLI or
   * the Claude app, that are not listed yet (newest activity first).
   * `all` also brings back folders that were removed by hand.
   */
  discover(found: ProjectStat[], all: boolean): number {
    this.stats.clear();
    for (const project of found) for (const s of project.sessions) this.stats.set(s.id, s);
    this.lastUsed = new Map(found.map((p) => [keyOf(p.cwd), p.last < 1e12 ? p.last * 1000 : p.last]));
    let added = 0;
    for (const project of [...found].sort((a, b) => b.last - a.last)) {
      const key = keyOf(project.cwd);
      if (!project.exists || this.projects.some((p) => keyOf(p) === key)) continue;
      // Temporary and app-internal folders (scratch workspaces, temp files) are not projects.
      if (/\/appdata\/|\/\.[^/]+(\/|$)/.test(key)) continue;
      if (this.hidden.has(key)) {
        if (!all) continue;
        this.hidden.delete(key);
      }
      this.projects.push(project.cwd);
      added++;
    }
    if (added) this.save();
    this.render();
    return added;
  }

  /** Put the cursor in the search box. */
  focusSearch(): void {
    this.search.focus();
    this.search.select();
  }

  private async runSearch(): Promise<void> {
    const mine = ++this.searchRun;
    const query = this.query;
    try {
      const where = chatsHome() ? [...this.projects, chatsHome()] : this.projects;
      const hits = await this.host.backend.searchSessions(where, query);
      if (mine === this.searchRun) this.hits = hits;
    } catch (err) {
      if (mine === this.searchRun) this.hits = { error: String(err) };
    }
    if (mine === this.searchRun) this.render();
  }

  private renderHits(): void {
    const items: HTMLElement[] = [];
    const hits = this.hits;
    const shown = this.host.previewing();
    if (hits === "loading") items.push(this.note("searching…"));
    else if (!Array.isArray(hits)) items.push(this.note(hits.error));
    else if (!hits.length) items.push(this.note(`Nothing found for "${this.query}".`));
    else {
      const head = document.createElement("li");
      head.className = "hit-count";
      head.textContent = `${hits.length}${hits.length >= 200 ? "+" : ""} CONVERSATION${hits.length === 1 ? "" : "S"}`;
      items.push(head);
    }
    for (const hit of Array.isArray(hits) ? hits : []) {
      const li = document.createElement("li");
      const b = button(`hit${shown === hit.session.id ? " shown" : ""}`);
      b.title = `${hit.session.title}\n${hit.cwd}\n${hit.matches} match${hit.matches === 1 ? "" : "es"} - click to open`;
      const top = document.createElement("div");
      top.className = "hit-top";
      const name = document.createElement("b");
      name.textContent = hit.session.title;
      const meta = document.createElement("span");
      meta.textContent = `${folderName(hit.cwd)} · ${ago(hit.session.modified)}`;
      top.append(name, meta);
      b.append(top);
      if (hit.snippet) {
        const chars = [...hit.snippet];
        const p = document.createElement("p");
        const m = document.createElement("mark");
        m.textContent = chars.slice(hit.start, hit.end).join("");
        p.append(chars.slice(0, hit.start).join(""), m, chars.slice(hit.end).join(""));
        b.append(p);
      }
      b.addEventListener("click", () => this.host.resume(hit.cwd, hit.session));
      b.addEventListener("contextmenu", (event) =>
        showMenu(event, [
          { label: "Open", action: () => this.host.resume(hit.cwd, hit.session) },
          { label: "Preview", action: () => this.host.preview(hit.cwd, hit.session, this.query) },
          { label: "Export as Markdown", action: () => this.host.exportSession(hit.cwd, hit.session, "md") },
          { label: "Copy session ID", action: () => void navigator.clipboard.writeText(hit.session.id).catch(() => {}) },
        ]),
      );
      li.append(b);
      items.push(li);
    }
    this.list.replaceChildren(...items);
  }

  /** Redraw markers (focus changed, preview opened or closed). */
  render(): void {
    if (this.query.length >= 2) {
      this.renderHits();
      return;
    }
    const panes = this.host.panes();
    const active = this.host.active();
    const shown = this.host.previewing();
    const items: HTMLElement[] = [];

    // Chats that belong to no project come first, then the projects.
    if (chatsHome()) items.push(...this.chatItems(panes, active, shown));
    items.push(this.projectsHead());

    // Projects used lately first; the rest (old, temporary, the home
    // folder) fold away under OLDER so the list stays short.
    const recent: string[] = [];
    const older: string[] = [];
    for (const path of this.projects) (this.isOlder(path, panes) ? older : recent).push(path);
    for (const path of recent) items.push(this.projectItem(path, panes, active, shown));
    if (older.length) {
      const folded = !this.open.has(OLDER);
      const head = document.createElement("li");
      head.className = "remote-head older-head";
      const b = button("remote-head-btn", "Projects not used in the last few weeks, temporary folders and your home folder");
      b.append(foldArrow(!folded), "OLDER");
      const count = document.createElement("small");
      count.textContent = String(older.length);
      b.append(count);
      b.addEventListener("click", () => {
        if (this.open.has(OLDER)) this.open.delete(OLDER);
        else this.open.add(OLDER);
        this.save();
        this.render();
      });
      head.append(b);
      items.push(head);
      if (!folded) for (const path of older) items.push(this.projectItem(path, panes, active, shown));
    }

    // Projects only another computer has: listed like the others, marked
    // with that computer's name. Their folder comes over when asked.
    // Grouped under each computer's name, so the project names get the room.
    const mine = new Set(this.projects.map((p) => matchKey(p)));
    const byPeer = new Map<string, RemoteProject[]>();
    for (const remote of this.host.remote()) {
      if (mine.has(remote.folder) || !remote.sessions.length || scratch(remote.cwd)) continue;
      const list = byPeer.get(remote.peer.id) ?? [];
      if (list.some((r) => r.folder === remote.folder)) continue;
      list.push(remote);
      byPeer.set(remote.peer.id, list);
    }
    for (const list of byPeer.values()) {
      const peer = list[0].peer;
      const key = `peer:${peer.id}`;
      const folded = !this.open.has(key); // other computers start folded
      const head = document.createElement("li");
      head.className = "remote-head";
      const b = button("remote-head-btn", `${peer.name} (${peer.os})`);
      b.append(foldArrow(!folded), `ON ${peer.name.toUpperCase()}`);
      const count = document.createElement("small");
      count.textContent = String(list.length);
      b.append(count);
      b.addEventListener("click", () => {
        if (this.open.has(key)) this.open.delete(key);
        else this.open.add(key);
        this.render();
      });
      head.append(b);
      items.push(head);
      if (!folded) {
        for (const remote of list.sort((a, z) => latest(z) - latest(a))) items.push(this.remoteItem(remote));
      }
    }

    if (!this.projects.length && !byPeer.size) {
      const empty = document.createElement("li");
      empty.className = "side-empty";
      empty.textContent = "Add a project folder to see its sessions.";
      items.push(empty);
    }
    const scroll = this.list.scrollTop;
    this.list.replaceChildren(...items);
    this.list.scrollTop = scroll;
  }

  /** Not used for a while, a temporary folder, or the home folder (and no terminal open in it). */
  private isOlder(path: string, panes: Pane[]): boolean {
    const key = keyOf(path);
    if (panes.some((p) => keyOf(p.cwd) === key) || this.open.has(key)) return false;
    if (scratch(path) || /^(\/users\/[^/]+|[a-z]:\/users\/[^/]+|\/home\/[^/]+)$/.test(key)) return true;
    const used = Math.max(this.lastUsed.get(key) ?? 0, ...(this.sessions.get(key) ?? []).map((s) => s.modified));
    return used > 0 && Date.now() - used > OLDER_AFTER;
  }

  private projectItem(path: string, panes: Pane[], active: Pane | null, shown: string | null): HTMLElement {
    const key = keyOf(path);
    const isOpen = this.open.has(key);
    const sessions = this.sessions.get(key);
    const here = panes.filter((p) => keyOf(p.cwd) === key);

    const item = document.createElement("li");
    const dashing = this.host.dashboardShown() === `dash:${key}`;
    item.className = `project${isOpen ? " open" : ""}${here.some((p) => p === active) ? " current" : ""}${dashing ? " dash" : ""}`;

    const row = document.createElement("div");
    row.className = "proj-row";
    // The arrow folds the list; the name opens the project's dashboard
    // and unfolds its conversations.
    const chevron = button("proj-chev", isOpen ? "Collapse" : "Expand");
    chevron.append(foldArrow(isOpen));
    chevron.addEventListener("click", () => this.toggle(key));
    const toggle = button("proj-name");
    toggle.title = `${path}\nClick for this project's dashboard`;
    const name = document.createElement("b");
    name.textContent = nameOf(path);
    const count = document.createElement("small");
    count.className = "proj-count";
    count.textContent = sessions ? String(sessions.length) : "";
    toggle.append(name);
    // Two arrows mark a project whose files are kept the same on the other
    // computers, with how many, and a card with the names when clicked.
    const sync = this.host.fileSync(path);
    let syncMark: HTMLElement | null = null;
    let syncButton: HTMLElement | null = null;
    if (sync) {
      const progress = this.host.syncProgress(path);
      const mark = button(`proj-sync ${sync.state} ${sync.icon}`, `${sync.label}\n${sync.tip.split("\n").slice(1).join("\n")}\nClick for the details.`);
      mark.setAttribute("aria-haspopup", "dialog");
      mark.innerHTML = syncIcon(sync.icon);
      const n = document.createElement("span");
      n.className = "proj-sync-n";
      n.textContent = String(sync.on.length);
      mark.append(n);
      mark.addEventListener("click", (event) => {
        event.stopPropagation();
        showSyncCard(mark, nameOf(path), sync, this.host.syncProgress(path), {
          sync: () => this.host.syncNow(path),
          backups: () => this.host.openBackups(path),
          apply: () => this.host.applyDeletions(sync.key),
          dismiss: () => this.host.dismissConflicts(sync.key),
        });
      });
      syncMark = mark;
      const go = button("proj-btn proj-syncnow", progress ? `Syncing: ${progress}` : "Sync this project now with your other computers: its files and its conversations");
      const word = document.createElement("span");
      word.textContent = progress ? "…" : "SYNC";
      go.append(glyph("refresh", 13), word);
      go.classList.toggle("busy", progress !== null);
      go.disabled = progress !== null;
      go.addEventListener("click", (event) => {
        event.stopPropagation();
        this.host.syncNow(path);
      });
      syncButton = go;
    }
    toggle.addEventListener("click", () => {
      if (!this.open.has(key)) this.toggle(key);
      this.host.dashboard(path);
      this.render();
    });
    row.append(chevron);
    const stat = this.projectStat(key);
    if (stat) toggle.title += `\n${money(stat.cost)} · ${duration(stat.active)} worked`;
    const add = button("proj-btn", "New session in this project");
    add.append(glyph("plus", 12));
    add.addEventListener("click", () => this.host.newSession(path));
    const remove = button("proj-btn proj-del", "Remove from this list (nothing is deleted)");
    remove.append(glyph("close", 12));
    remove.addEventListener("click", () => void this.removeProject(key));
    const more = button("proj-btn proj-more", "More");
    more.setAttribute("aria-haspopup", "menu");
    more.append(glyph("more", 14));
    more.addEventListener("click", () => showMenuBelow(more, menu()));
    const tail = document.createElement("span");
    tail.className = "proj-tail";
    if (syncMark) tail.append(syncMark);
    tail.append(count);
    if (syncButton) tail.append(syncButton);
    tail.append(more, add, remove);
    row.append(toggle, tail);
    const menu = (): MenuEntry[] => [
        { label: "New session", action: () => this.host.newSession(path) },
        { label: "Dashboard", action: () => this.host.dashboard(path) },
        { label: isOpen ? "Collapse" : "Expand", action: () => this.toggle(key) },
        ...this.moveEntries(path, panes),
        { label: "Show in Explorer", action: () => void this.host.backend.revealFile(path) },
        ...this.host
          .remote()
          .filter((r) => r.folder === matchKey(path))
          .map((r) => ({ label: `Get newer files from ${r.peer.name}…`, action: () => this.host.getRemote(r, path) })),
        ...(sync
          ? [
              { label: "Sync now", action: () => this.host.syncNow(path) },
              { label: "Stop keeping files in sync", action: () => this.host.setFileSync(path, false) },
              ...(sync.held ? [{ label: "Apply the waiting deletions", action: () => this.host.applyDeletions(sync.key) }] : []),
              { label: "Open sync backups", action: () => this.host.openBackups(path) },
            ]
          : [{ label: "Keep files in sync with my computers…", action: () => this.host.setFileSync(path, true) }]),
        { label: "Open in terminal", action: () => void this.host.backend.openTerminal(path).catch(() => {}) },
        { label: "Copy path", action: () => void navigator.clipboard.writeText(path).catch(() => {}) },
        "-",
        { label: "Remove from list…", action: () => void this.removeProject(key) },
    ];
    row.addEventListener("contextmenu", (event) => showMenu(event, menu()));
    item.append(row);

    if (isOpen) item.append(this.conversations(key, path, panes, active, shown, SHOWN, "New session", "No conversations yet. Press + to start one."));
    return item;
  }

  /**
   * Menu entries that move a project within its part of the list (the
   * projects in use, or OLDER). The order is kept from one start to the next.
   */
  private moveEntries(path: string, panes: Pane[]): MenuEntry[] {
    const older = this.isOlder(path, panes);
    const group = this.projects.filter((p) => this.isOlder(p, panes) === older);
    const at = group.indexOf(path);
    if (at < 0 || group.length < 2) return [];
    // Put the project where `target` stands, before or after it.
    const place = (target: string, after: boolean) => {
      const rest = this.projects.filter((p) => p !== path);
      rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, path);
      this.projects = rest;
      this.save();
      this.render();
    };
    const entries: MenuEntry[] = ["-"];
    if (at > 0) {
      entries.push({ label: "Move up", action: () => place(group[at - 1], false) });
      if (at > 1) entries.push({ label: "Move to top", action: () => place(group[0], false) });
    }
    if (at < group.length - 1) {
      entries.push({ label: "Move down", action: () => place(group[at + 1], true) });
      if (at < group.length - 2) entries.push({ label: "Move to bottom", action: () => place(group[group.length - 1], true) });
    }
    entries.push("-");
    return entries;
  }

  /** The "Chats" header and the conversations that belong to no project. */
  private chatItems(panes: Pane[], active: Pane | null, shown: string | null): HTMLElement[] {
    const home = chatsHome();
    const key = keyOf(home);
    const folded = this.open.has(CHATS_FOLDED);
    const head = document.createElement("li");
    head.className = "remote-head group-head chats-head";
    const fold = button("remote-head-btn", "Conversations that are not attached to a project");
    fold.setAttribute("aria-expanded", String(!folded));
    const count = document.createElement("small");
    count.textContent = String(this.sessions.get(key)?.length || "");
    fold.append(foldArrow(!folded), "CHATS", count);
    fold.addEventListener("click", () => {
      if (folded) this.open.delete(CHATS_FOLDED);
      else this.open.add(CHATS_FOLDED);
      this.save();
      this.render();
    });
    const add = button("group-add", "New chat");
    add.append(glyph("new-chat", 14));
    add.addEventListener("click", () => {
      this.open.delete(CHATS_FOLDED);
      this.save();
      this.host.newSession(home);
    });
    head.append(fold, add);
    if (folded) return [head];
    const body = document.createElement("li");
    body.className = "chats";
    body.append(this.conversations(key, home, panes, active, shown, CHATS_SHOWN, "New chat", "No chats yet."));
    return [head, body];
  }

  private projectsHead(): HTMLElement {
    const head = document.createElement("li");
    head.className = "remote-head group-head projects-head";
    const label = document.createElement("span");
    label.className = "group-label";
    label.textContent = "PROJECTS";
    head.append(label, this.adder);
    return head;
  }

  /** One folder's conversations: those just started, then the newest `most`. */
  private conversations(
    key: string,
    path: string,
    panes: Pane[],
    active: Pane | null,
    shown: string | null,
    most: number,
    unsaved: string,
    empty: string,
  ): HTMLElement {
    const sessions = this.sessions.get(key);
    const here = panes.filter((p) => keyOf(p.cwd) === key);
    const live = new Map<string, Pane>();
    for (const pane of here) {
      const id = pane.conversation;
      if (pane.isRunning && id) live.set(id, pane);
    }
    const list = document.createElement("ol");
    list.className = "sessions";

    // Terminals that have not said anything yet have no conversation file.
    for (const pane of here) {
      const id = pane.conversation;
      if (!pane.isRunning || (id && sessions?.some((s) => s.id === id))) continue;
      const entry = this.entry(unsaved, "live", true, pane === active, false, pane.model.working);
      this.mark(entry, pane);
      entry.firstElementChild!.addEventListener("click", () => this.host.focus(pane));
      entry.addEventListener("contextmenu", (event) =>
        showMenu(event, [{ label: "Go to terminal", action: () => this.host.focus(pane) }, ...this.stopEntry(pane)]),
      );
      list.append(entry);
    }

    const all = sessions ?? [];
    const limit = this.expanded.has(key) ? all.length : most;
    // Running ones stay listed, however old.
    for (const session of all.filter((s, i) => i < limit || live.has(s.id))) {
      const pane = live.get(session.id);
      const entry = this.entry(
        session.title,
        pane ? "live" : ago(session.modified),
        Boolean(pane),
        Boolean(pane && pane === active),
        shown === session.id,
        Boolean(pane?.model.working),
        session.source === "desktop" ? "APP" : "",
      );
      if (pane) this.mark(entry, pane);
      const b = entry.firstElementChild as HTMLElement;
      const stat = this.stats.get(session.id);
      const recent = !pane && this.elsewhere.has(session.id);
      b.title =
        `${session.title}\n${session.prompts} prompt${session.prompts === 1 ? "" : "s"} - ` +
        `${new Date(session.modified).toLocaleString()}\n` +
        (session.source === "desktop" ? "Started in the Claude app\n" : "") +
        (stat ? `${money(stat.cost)} · ${duration(stat.active)} worked\n` : "") +
        (pane
          ? "Running - click to go to its terminal"
          : recent
            ? "Still open in another window (a terminal or the Claude app). Click to open it here too (asks first)."
            : "Click to open");
      b.addEventListener("click", () => {
        const running = live.get(session.id);
        if (running) this.host.focus(running);
        else this.host.resume(path, session);
      });
      entry.addEventListener("contextmenu", (event) => {
        const running = live.get(session.id);
        showMenu(event, [
          running
            ? { label: "Go to terminal", action: () => this.host.focus(running) }
            : { label: "Open", action: () => this.host.resume(path, session) },
          ...(running ? this.stopEntry(running) : []),
          { label: "Preview", action: () => this.host.preview(path, session) },
          ...(isChat(path) ? [{ label: "Make a project…", action: () => this.host.makeProject(session) }] : []),
          { label: "Export as Markdown", action: () => this.host.exportSession(path, session, "md") },
          { label: "Export as web page", action: () => this.host.exportSession(path, session, "html") },
          { label: "Show in Explorer", action: () => void this.host.backend.revealFile(session.path).catch(() => {}) },
          { label: "Copy session ID", action: () => void navigator.clipboard.writeText(session.id).catch(() => {}) },
          "-",
          {
            label: running ? "Delete (close its terminal first)" : "Delete session",
            danger: true,
            disabled: Boolean(running),
            confirm: "Click again to delete for good",
            action: () => void this.deleteSession(key, path, session),
          },
        ]);
      });
      list.append(entry);
    }

    if (all.length > limit) {
      const more = button("sess-more");
      more.textContent = `show ${all.length - limit} more`;
      more.addEventListener("click", () => {
        this.expanded.add(key);
        this.render();
      });
      const li = document.createElement("li");
      li.append(more);
      list.append(li);
    } else if (!sessions) {
      list.append(this.note("loading"));
    } else if (!list.children.length) {
      list.append(this.note(empty));
    }
    return list;
  }

  /** A row whose terminal waits for an answer says so. */
  private mark(entry: HTMLElement, pane: Pane): void {
    if (!this.host.needsYou(pane)) return;
    const row = entry.firstElementChild as HTMLElement;
    row.classList.add("attention");
    row.querySelector(":scope > span")!.textContent = "needs you";
  }

  /** "Stop task" for one working out of sight. */
  private stopEntry(pane: Pane): MenuEntry[] {
    if (!this.host.away(pane)) return [];
    return [{ label: "Stop task", disabled: !pane.model.busy, action: () => pane.stopTask() }];
  }

  private remoteItem(remote: RemoteProject): HTMLElement {
    const key = `remote:${remote.peer.id}:${remote.folder}`;
    const isOpen = this.open.has(key);
    const item = document.createElement("li");
    item.className = `project remote${isOpen ? " open" : ""}`;
    const row = document.createElement("div");
    row.className = "proj-row";
    const chevron = button("proj-chev", isOpen ? "Collapse" : "Expand");
    chevron.append(foldArrow(isOpen));
    const toggle = () => {
      if (this.open.has(key)) this.open.delete(key);
      else this.open.add(key);
      this.render();
    };
    chevron.addEventListener("click", toggle);
    const name = button("proj-name");
    name.title = `${remote.cwd}\nOn ${remote.peer.name} (${remote.peer.os}), not on this computer yet.\nGET copies its folder and conversations here.`;
    const b = document.createElement("b");
    b.textContent = nameOf(remote.cwd);
    const when = document.createElement("small");
    when.textContent = ago(latest(remote));
    name.append(b);
    name.addEventListener("click", toggle);
    const get = button("proj-btn proj-get", `Copy this project from ${remote.peer.name}`);
    get.textContent = "GET";
    get.addEventListener("click", () => this.host.getRemote(remote, null));
    when.className = "proj-count";
    const tail = document.createElement("span");
    tail.className = "proj-tail";
    tail.append(when, get);
    row.append(chevron, name, tail);
    row.addEventListener("contextmenu", (event) =>
      showMenu(event, [
        { label: `Get this project from ${remote.peer.name}…`, action: () => this.host.getRemote(remote, null) },
        { label: isOpen ? "Collapse" : "Expand", action: toggle },
      ]),
    );
    item.append(row);
    if (isOpen) {
      const list = document.createElement("ol");
      list.className = "sessions";
      for (const session of [...remote.sessions].sort((a, z) => z.modified - a.modified).slice(0, 12)) {
        const live = Date.now() - session.modified < 3 * 60_000;
        const entry = this.entry(session.title, live ? "live" : ago(session.modified), live, false, this.host.previewing() === session.id);
        const btn = entry.firstElementChild as HTMLElement;
        btn.title = `${session.title}\nOn ${remote.peer.name}. Click to read it; GET the project to continue it here.`;
        btn.addEventListener("click", () => this.host.previewRemote(remote, session));
        list.append(entry);
      }
      item.append(list);
    }
    return item;
  }

  /** Add a project folder to the list (a project copied from another computer). */
  addPath(path: string): void {
    if (isChat(path)) return;
    const key = keyOf(path);
    if (!this.projects.some((p) => keyOf(p) === key)) this.projects.unshift(path);
    this.hidden.delete(key);
    this.open.add(key);
    this.save();
    this.refresh(key);
    this.render();
  }

  private entry(
    title: string,
    side: string,
    live: boolean,
    active: boolean,
    shown: boolean,
    working = false,
    tag = "",
  ): HTMLElement {
    const li = document.createElement("li");
    const b = button(`sess${live ? " live" : ""}${active ? " active" : ""}${shown ? " shown" : ""}`);
    // A walking Claude while it works, otherwise a dot.
    const dot = working ? mascot() : document.createElement("i");
    const name = document.createElement("b");
    name.textContent = title;
    const meta = document.createElement("span");
    meta.textContent = side;
    if (tag) {
      const t = document.createElement("em");
      t.className = "sess-tag";
      t.textContent = tag;
      meta.prepend(t);
    }
    b.append(dot, name, meta);
    li.append(b);
    return li;
  }

  private note(text: string): HTMLElement {
    const li = document.createElement("li");
    li.className = "sess-note";
    li.textContent = text;
    return li;
  }

  private toggle(key: string): void {
    if (this.open.has(key)) this.open.delete(key);
    else {
      this.open.add(key);
      this.refresh(key);
    }
    this.save();
    this.render();
  }

  private async addProject(): Promise<void> {
    const start = localStorage.getItem("projectsRoot") || this.host.active().cwd;
    const picked = await this.host.backend.pickFolder(start);
    if (!picked || isChat(picked)) return;
    const key = keyOf(picked);
    if (!this.projects.some((p) => keyOf(p) === key)) this.projects.unshift(picked);
    this.hidden.delete(key);
    this.open.add(key);
    this.save();
    this.refresh(key);
    this.render();
  }

  private async deleteSession(key: string, path: string, session: SessionInfo): Promise<void> {
    try {
      await this.host.backend.deleteSession(path, session.id);
      const list = this.sessions.get(key);
      if (list) this.sessions.set(key, list.filter((s) => s.id !== session.id));
      this.host.deleted(session.id);
    } catch (err) {
      console.error("delete session", err);
    }
    this.render();
    this.refresh(key);
  }

  private projectStat(key: string): { cost: number; active: number } | null {
    let cost = 0;
    let active = 0;
    let any = false;
    for (const s of this.sessions.get(key) ?? []) {
      const stat = this.stats.get(s.id);
      if (!stat) continue;
      any = true;
      cost += stat.cost;
      active += stat.active;
    }
    return any ? { cost, active } : null;
  }

  /** Ask first, then take a project off the list (its folder and conversations stay). */
  private async removeProject(key: string): Promise<void> {
    const path = this.projects.find((p) => keyOf(p) === key) ?? key;
    const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
    const yes = await confirmBox({
      title: `REMOVE ${name.toUpperCase()} FROM THE LIST?`,
      text: `Nothing is deleted: the folder, its files and its conversations stay where they are. To bring it back later, use the add button at the top of this panel: find all projects, or add ${path}.`,
      action: "REMOVE",
    });
    if (!yes) return;
    this.projects = this.projects.filter((p) => keyOf(p) !== key);
    this.hidden.add(key);
    this.open.delete(key);
    this.save();
    this.render();
  }

  private save(): void {
    writeList("projects", this.projects);
    writeList("projectsOpen", [...this.open]);
    writeList("projectsHidden", [...this.hidden]);
  }

  /** Re-read every open project's conversations (after a network sync). */
  reload(): void {
    this.refreshAll();
  }

  private refreshAll(): void {
    if (chatsHome()) this.refresh(keyOf(chatsHome()));
    for (const path of this.projects) {
      const key = keyOf(path);
      if (this.open.has(key)) this.refresh(key);
    }
  }

  private openAt = 0;
  private openPending: Promise<string[]> | null = null;

  /** Which conversations are open elsewhere: asked once for all projects refreshed together (it starts a process). */
  private openNow(): Promise<string[]> {
    if (!this.openPending || Date.now() - this.openAt > 3000) {
      this.openAt = Date.now();
      this.openPending = this.host.backend.openSessions().catch(() => [] as string[]);
    }
    return this.openPending;
  }

  /** Re-read one project's conversations after `delay` ms (merged if repeated). */
  private refresh(key: string, delay = 0): void {
    const path = isChat(key) ? chatsHome() : this.projects.find((p) => keyOf(p) === key);
    if (!path || this.pending.has(key)) return;
    this.pending.set(
      key,
      window.setTimeout(async () => {
        try {
          const [sessions, open] = await Promise.all([
            this.host.backend.listSessions(path),
            this.openNow(),
          ]);
          this.sessions.set(key, sessions);
          this.elsewhere = new Set(open);
        } catch (err) {
          console.error("sessions", err);
          this.sessions.set(key, []);
        } finally {
          this.pending.delete(key);
        }
        this.render();
      }, delay),
    );
  }
}
