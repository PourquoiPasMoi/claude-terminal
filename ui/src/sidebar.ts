import type { Backend, SessionInfo } from "./backend";
import { mascot } from "./mascot";
import { showMenu } from "./menu";
import type { Pane } from "./pane";

export interface SidebarHost {
  backend: Backend;
  panes(): Pane[];
  active(): Pane;
  focus(pane: Pane): void;
  /** Start a new conversation in a project folder. */
  newSession(cwd: string): void;
  /** Reopen a past conversation in a terminal. */
  resume(cwd: string, session: SessionInfo): void;
  /** Show a past conversation read-only. */
  preview(cwd: string, session: SessionInfo): void;
  /** Id of the conversation the viewer shows, if any. */
  previewing(): string | null;
  /** A conversation was deleted from disk. */
  deleted(id: string): void;
}

const SHOWN = 8;

/** Compare folders regardless of case, slash style and a trailing slash. */
const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const nameOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

function ago(ms: number): string {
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
  private projects: string[] = readList("projects");
  private open = new Set(readList("projectsOpen"));
  private expanded = new Set<string>();
  private sessions = new Map<string, SessionInfo[]>();
  private pending = new Map<string, number>();
  private list: HTMLElement;

  constructor(
    private root: HTMLElement,
    private host: SidebarHost,
  ) {
    const head = document.createElement("div");
    head.className = "side-head";
    const label = document.createElement("span");
    label.textContent = "SESSIONS";
    const add = button("side-add", "Add a project folder");
    add.textContent = "+ PROJECT";
    add.addEventListener("click", () => void this.addProject());
    head.append(label, add);
    this.list = document.createElement("ol");
    this.list.className = "side-list";
    root.append(head, this.list);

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
      if (!this.projects.some((p) => keyOf(p) === key)) {
        this.projects.unshift(pane.cwd);
        this.open.add(key);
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

  /** Redraw markers (focus changed, preview opened or closed). */
  render(): void {
    const panes = this.host.panes();
    const active = this.host.active();
    const shown = this.host.previewing();
    const items: HTMLElement[] = [];

    for (const path of this.projects) {
      const key = keyOf(path);
      const isOpen = this.open.has(key);
      const sessions = this.sessions.get(key);
      const here = panes.filter((p) => keyOf(p.cwd) === key);
      const live = new Map<string, Pane>();
      for (const pane of here) {
        const id = pane.conversation;
        if (pane.isRunning && id) live.set(id, pane);
      }

      const item = document.createElement("li");
      item.className = `project${isOpen ? " open" : ""}${here.some((p) => p === active) ? " current" : ""}`;

      const row = document.createElement("div");
      row.className = "proj-row";
      const toggle = button("proj-name");
      toggle.title = `${path}\nClick to ${isOpen ? "collapse" : "expand"}`;
      const chevron = document.createElement("i");
      chevron.textContent = isOpen ? "▾" : "▸";
      const name = document.createElement("b");
      name.textContent = nameOf(path);
      const count = document.createElement("small");
      count.textContent = sessions ? String(sessions.length) : "";
      toggle.append(chevron, name, count);
      toggle.addEventListener("click", () => this.toggle(key));
      const add = button("proj-btn", "New session in this project");
      add.textContent = "+";
      add.addEventListener("click", () => this.host.newSession(path));
      const remove = button("proj-btn proj-del", "Remove from this list (nothing is deleted)");
      remove.textContent = "×";
      remove.addEventListener("click", () => this.removeProject(key));
      row.append(toggle, add, remove);
      row.addEventListener("contextmenu", (event) =>
        showMenu(event, [
          { label: "New session", action: () => this.host.newSession(path) },
          { label: isOpen ? "Collapse" : "Expand", action: () => this.toggle(key) },
          { label: "Show in Explorer", action: () => void this.host.backend.revealFile(path) },
          "-",
          { label: "Remove from list", action: () => this.removeProject(key) },
        ]),
      );
      item.append(row);

      if (isOpen) {
        const list = document.createElement("ol");
        list.className = "sessions";

        // Terminals that have not said anything yet have no conversation file.
        for (const pane of here) {
          const id = pane.conversation;
          if (!pane.isRunning || (id && sessions?.some((s) => s.id === id))) continue;
          const entry = this.entry("New session", "live", true, pane === active, false, pane.model.working);
          entry.firstElementChild!.addEventListener("click", () => this.host.focus(pane));
          entry.addEventListener("contextmenu", (event) =>
            showMenu(event, [{ label: "Go to terminal", action: () => this.host.focus(pane) }]),
          );
          list.append(entry);
        }

        const all = sessions ?? [];
        const limit = this.expanded.has(key) ? all.length : SHOWN;
        for (const session of all.slice(0, limit)) {
          const pane = live.get(session.id);
          const entry = this.entry(
            session.title,
            pane ? "live" : ago(session.modified),
            Boolean(pane),
            Boolean(pane && pane === active),
            shown === session.id,
            Boolean(pane?.model.working),
          );
          const b = entry.firstElementChild as HTMLElement;
          b.title =
            `${session.title}\n${session.prompts} prompt${session.prompts === 1 ? "" : "s"} - ` +
            `${new Date(session.modified).toLocaleString()}\n` +
            (pane ? "Running - click to go to its terminal" : "Click to read, double-click to resume");
          b.addEventListener("click", () => {
            const running = live.get(session.id);
            if (running) this.host.focus(running);
            else this.host.preview(path, session);
          });
          b.addEventListener("dblclick", () => {
            if (!live.has(session.id)) this.host.resume(path, session);
          });
          entry.addEventListener("contextmenu", (event) => {
            const running = live.get(session.id);
            showMenu(event, [
              running
                ? { label: "Go to terminal", action: () => this.host.focus(running) }
                : { label: "Read", action: () => this.host.preview(path, session) },
              {
                label: "Resume in a terminal",
                disabled: Boolean(running),
                action: () => this.host.resume(path, session),
              },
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
          list.append(this.note("No conversations yet. Press + to start one."));
        }
        item.append(list);
      }
      items.push(item);
    }

    if (!items.length) {
      const empty = document.createElement("li");
      empty.className = "side-empty";
      empty.textContent = "Add a project folder to see its sessions.";
      items.push(empty);
    }
    const scroll = this.list.scrollTop;
    this.list.replaceChildren(...items);
    this.list.scrollTop = scroll;
  }

  private entry(
    title: string,
    side: string,
    live: boolean,
    active: boolean,
    shown: boolean,
    working = false,
  ): HTMLElement {
    const li = document.createElement("li");
    const b = button(`sess${live ? " live" : ""}${active ? " active" : ""}${shown ? " shown" : ""}`);
    // A walking Claude while it works, otherwise a dot.
    const dot = working ? mascot() : document.createElement("i");
    const name = document.createElement("b");
    name.textContent = title;
    const meta = document.createElement("span");
    meta.textContent = side;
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
    const start = this.host.active().cwd;
    const picked = await this.host.backend.pickFolder(start);
    if (!picked) return;
    const key = keyOf(picked);
    if (!this.projects.some((p) => keyOf(p) === key)) this.projects.unshift(picked);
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

  private removeProject(key: string): void {
    this.projects = this.projects.filter((p) => keyOf(p) !== key);
    this.open.delete(key);
    this.save();
    this.render();
  }

  private save(): void {
    writeList("projects", this.projects);
    writeList("projectsOpen", [...this.open]);
  }

  private refreshAll(): void {
    for (const path of this.projects) {
      const key = keyOf(path);
      if (this.open.has(key)) this.refresh(key);
    }
  }

  /** Re-read one project's conversations after `delay` ms (merged if repeated). */
  private refresh(key: string, delay = 0): void {
    const path = this.projects.find((p) => keyOf(p) === key);
    if (!path || this.pending.has(key)) return;
    this.pending.set(
      key,
      window.setTimeout(async () => {
        try {
          this.sessions.set(key, await this.host.backend.listSessions(path));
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
