import type { Backend, BrainInfo, Peer, RemoteIndex, SessionInfo, SyncReport, ToolItem, ToolReport } from "./backend";
import { isMac } from "./platform";
import { pref, setPref, watchPrefs } from "./prefs";
import { Transfers } from "./transfer";

/**
 * Network sync: Claude Terminal copies on the same network find each other
 * (sync on, same sync code). Conversations of projects both computers have
 * stay in step on their own. Projects only the other computer has show in
 * the sessions panel like any project, marked with that computer's name;
 * their folder (files and conversations) is copied over only when you ask,
 * one project at a time.
 */
export interface NetworkHost {
  backend: Backend;
  /** Project folders listed on this computer. */
  folders(): string[];
  /** Add a project folder to the sessions panel. */
  addProject(path: string): void;
  /** Conversations changed on disk, or the remote lists changed: redraw. */
  synced(): void;
  /** Start Claude in a folder and give it a first prompt (`terminal`: in the terminal view). */
  startWith(cwd: string, prompt: string, terminal?: boolean): void;
}

/** A project another computer has. */
export interface RemoteProject {
  peer: Peer;
  dir: string;
  cwd: string;
  /** Folder name, lower case: how projects are matched between computers. */
  folder: string;
  sessions: SessionInfo[];
}

const nameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** How projects are matched between computers: "Claude Terminal" = "claude-terminal". */
export function matchKey(path: string): string {
  return nameOf(path).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}
const sep = (p: string) => (p.includes("\\") ? "\\" : "/");

/** A sync code people can read out and type: 4-4 letters and digits. */
export function newCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = () => chars[crypto.getRandomValues(new Uint32Array(1))[0] % chars.length];
  return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`;
}

export function syncOn(): boolean {
  return pref("netSync") === "1";
}

/** Claude's MCP servers, skills and plugins are set up from the other computers too. */
export function toolsOn(): boolean {
  return pref("netTools") === "1";
}

/** One Claude across the computers: shared memory and the cross-computer tools. */
export function brainOn(): boolean {
  return pref("netBrain") === "1";
}

/** How often the shared memory is synced. */
const BRAIN_EVERY = 30_000;

/** How often the other computers' tools are compared with this one's. */
const TOOLS_EVERY = 60_000;

function size(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}

export class Network {
  peers: Peer[] = [];
  private running = false;
  private indexes = new Map<string, RemoteIndex>();
  lastReport: { at: number; report: SyncReport } | null = null;
  private pulling = false;
  /** Project copies, in the background. */
  readonly transfers: Transfers;
  /** Tool sync: what each paired computer has, compared with this one. */
  tools = new Map<string, ToolReport>();
  toolErrors = new Map<string, string>();
  /** Item keys being installed right now. */
  installing = new Set<string>();
  private toolsBusy = false;
  /** The shared memory: where it is, and the last sync. */
  brain: BrainInfo | null = null;
  brainError = "";
  brainSynced: { at: number; pulled: number; pushed: number } | null = null;
  /** Listener for the Settings page. */
  onChange: () => void = () => {};

  constructor(private host: NetworkHost) {
    this.transfers = new Transfers({
      backend: host.backend,
      peer: (name) => this.peers.find((p) => p.paired && p.name === name),
      addProject: (path) => host.addProject(path),
      pull: () => this.pull(),
      startWith: (cwd, prompt) => host.startWith(cwd, prompt),
    });
    window.setInterval(() => void this.refreshPeers(), 3000);
    // Live: every few seconds, both ways.
    window.setInterval(() => void this.pull(), 3000);
    window.setInterval(() => void this.loadIndexes(), 20_000);
    window.setInterval(() => void this.syncTools(), TOOLS_EVERY);
    window.setInterval(() => void this.syncBrain(), BRAIN_EVERY);
    void this.configureBrain();
    watchPrefs((key) => {
      if (key === "netTools") void this.syncTools();
      if (key === "netBrain" || key === "netBrainDir") void this.configureBrain();
      if (key === "netSync") void this.apply(true);
      else if (key === "netName" || key === "netCode") void this.apply(false);
    });
    void this.apply(true);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Match the settings. Turning sync on or off starts or stops it; a new
   * name or code is passed to the running sync without restarting it (a
   * restart could leave this computer unable to hear the others).
   */
  async apply(toggle: boolean): Promise<void> {
    const { backend } = this.host;
    if (!syncOn()) {
      if (this.running) await backend.netsyncStop().catch(() => {});
      this.running = false;
      this.peers = [];
      this.indexes.clear();
      this.host.synced();
      this.onChange();
      return;
    }
    if (!pref("netCode")) setPref("netCode", newCode());
    const name = pref("netName") || (await backend.hostname().catch(() => "This computer"));
    try {
      if (toggle && !this.running) await backend.netsyncStop().catch(() => {});
      await backend.netsyncStart(name, pref("netCode"));
      this.running = true;
    } catch (err) {
      this.running = false;
      console.error("network sync", err);
    }
    this.onChange();
  }

  private async refreshPeers(): Promise<void> {
    if (!this.running) return;
    try {
      const peers = await this.host.backend.netsyncPeers();
      const key = (list: Peer[]) => list.map((p) => `${p.id}${p.paired}`).join();
      const changed = key(peers) !== key(this.peers);
      this.peers = peers;
      if (changed) {
        // Forget computers that left or no longer share the code.
        for (const id of [...this.indexes.keys()]) if (!peers.some((p) => p.id === id && p.paired)) this.indexes.delete(id);
        for (const id of [...this.tools.keys()]) if (!peers.some((p) => p.id === id && p.paired)) this.tools.delete(id);
        void this.loadIndexes();
        void this.syncTools();
        void this.pull();
      }
      this.onChange();
    } catch {
      /* try again */
    }
  }

  private async loadIndexes(): Promise<void> {
    if (!this.running) return;
    let changed = false;
    for (const peer of this.peers.filter((p) => p.paired)) {
      try {
        this.indexes.set(peer.id, await this.host.backend.netsyncRemoteIndex(peer.id));
        changed = true;
      } catch {
        /* next time */
      }
    }
    if (changed) this.host.synced();
  }

  /** Projects the paired computers have, matched by folder name. */
  projects(): RemoteProject[] {
    const out: RemoteProject[] = [];
    for (const peer of this.peers.filter((p) => p.paired)) {
      const index = this.indexes.get(peer.id);
      for (const p of index?.projects ?? []) out.push({ peer, dir: p.dir, cwd: p.cwd, folder: p.folder, sessions: p.sessions });
    }
    return out;
  }

  /** One sync round; the lists are re-read when something arrived. */
  async pull(): Promise<SyncReport | null> {
    if (!this.running || this.pulling || !this.peers.some((p) => p.paired)) return null;
    this.pulling = true;
    try {
      const report = await this.host.backend.netsyncSync(this.host.folders());
      this.lastReport = { at: Date.now(), report };
      if (report.files) this.host.synced();
      this.onChange();
      return report;
    } catch (err) {
      this.lastReport = { at: Date.now(), report: { computers: 0, files: 0, bytes: 0, errors: [String(err)] } };
      this.onChange();
      return null;
    } finally {
      this.pulling = false;
    }
  }

  /**
   * Tool sync round: compare with every paired computer and, when tool sync
   * is on, install what can be installed here on its own. Things removed by
   * hand after sync installed them, and failed tries, are left alone.
   */
  async syncTools(force = false): Promise<void> {
    if (!this.running || this.toolsBusy || (!toolsOn() && !force)) return;
    this.toolsBusy = true;
    try {
      for (const peer of this.peers.filter((p) => p.paired)) {
        try {
          let report = await this.host.backend.toolsyncCheck(peer.id);
          this.tools.set(peer.id, report);
          this.toolErrors.delete(peer.id);
          this.onChange();
          const ready = toolsOn() ? report.items.filter((i) => i.state === "ready").map((i) => i.key) : [];
          if (ready.length) {
            report = await this.installKeys(peer.id, ready);
            this.tools.set(peer.id, report);
          }
        } catch (err) {
          this.toolErrors.set(peer.id, String(err));
        }
        this.onChange();
      }
    } finally {
      this.toolsBusy = false;
    }
  }

  private async installKeys(id: string, keys: string[]): Promise<ToolReport> {
    keys.forEach((k) => this.installing.add(k));
    this.onChange();
    try {
      return await this.host.backend.toolsyncInstall(id, keys);
    } finally {
      keys.forEach((k) => this.installing.delete(k));
    }
  }

  /** Install items from one computer now (a button); failed or removed ones are tried again. */
  async installTools(id: string, items: ToolItem[]): Promise<void> {
    for (const item of items) if (item.state === "failed" || item.state === "removed") await this.host.backend.toolsyncForget(item.key);
    try {
      this.tools.set(id, await this.installKeys(id, items.map((i) => i.key)));
      this.toolErrors.delete(id);
    } catch (err) {
      this.toolErrors.set(id, String(err));
    }
    this.onChange();
  }

  /** Something sync can't install on its own: Claude finds how to do it on this system. */
  async askClaude(report: ToolReport, item: ToolItem): Promise<void> {
    // The app's own folder, marked trusted, so Claude starts without asking first.
    const dir = await this.host.backend.toolsyncSetupDir().catch(() => report.home);
    const here = isMac ? "macOS" : "Windows";
    const what =
      item.kind === "mcp"
        ? `the MCP server "${item.name}" for Claude Code. On ${report.computer} (${report.os}) its settings are:\n${JSON.stringify(item.config ?? {}, null, 2)}\n` +
          `Values marked "<set on the other computer>" are secrets I will give you if needed.`
        : item.kind === "plugin"
          ? `the Claude Code plugin "${item.name}" (it is installed on ${report.computer}, ${report.os}).`
          : `the Claude Code skill "${item.name}" (it is in ~/.claude/skills on ${report.computer}, ${report.os}).`;
    this.host.startWith(
      dir,
      `Set up ${what}\nWhy it could not be installed automatically: ${item.note}.\n` +
        `Find out how it is installed on this computer (${here}), install what it needs, then add it for my user ` +
        (item.kind === "mcp" ? "with `claude mcp add-json -s user`" : "") +
        `. Ask me before anything that needs administrator rights or a paid account, and tell me what you did.`,
      true,
    );
  }

  /** Pass the shared memory settings to the app's backend (new sessions get the tools). */
  async configureBrain(): Promise<void> {
    try {
      this.brain = await this.host.backend.brainConfigure(brainOn(), pref("netBrainDir"));
      this.brainError = "";
      if (brainOn()) void this.syncBrain();
    } catch (err) {
      this.brainError = String(err);
    }
    this.onChange();
  }

  /** One memory sync round: newer notes come over, newer notes here go there. */
  async syncBrain(): Promise<void> {
    if (!brainOn() || !this.running || !this.peers.some((p) => p.paired)) return;
    try {
      const r = await this.host.backend.brainSync();
      this.brainSynced = { at: Date.now(), pulled: r.pulled, pushed: r.pushed };
      this.brainError = r.errors[0] ?? "";
    } catch (err) {
      this.brainError = String(err);
    }
    this.onChange();
  }

  /** Read a conversation from another computer (copied to a temp file). */
  async fetch(project: RemoteProject, session: SessionInfo): Promise<SessionInfo> {
    const path = await this.host.backend.netsyncFetch(project.peer.id, project.dir, session.id);
    return { ...session, path };
  }

  /**
   * Copy a project's folder from another computer, after asking: a new
   * project (into the projects folder) or newer files of one this computer
   * has too (`localPath`).
   */
  async getProject(project: RemoteProject, localPath: string | null): Promise<void> {
    const fresh = !localPath;
    const defaultParent = pref("projectsRoot") || this.parentGuess();
    let target = localPath ?? `${defaultParent}${sep(defaultParent)}${nameOf(project.cwd)}`;
    let git = fresh;
    const dlg = new Dialog(fresh ? `GET ${nameOf(project.cwd).toUpperCase()}` : `NEWER FILES FROM ${project.peer.name.toUpperCase()}`);
    const info = dlg.text("Counting the files on the other computer…");
    const where = dlg.text("");
    const drawWhere = () => (where.textContent = fresh ? `Copy to: ${target}` : `Into: ${target} (files missing here or newer there; nothing here is deleted)`);
    drawWhere();
    const gitBox = dlg.check("Include git history (.git)", git, (v) => {
      git = v;
      void count();
    });
    gitBox.title = fresh
      ? "A complete copy, history included"
      : "Usually better left off for a project you have on both: keep its history in step with git push and pull";
    const prepare = dlg.check(`Then let Claude make it work on this ${isMac ? "Mac" : "PC"}`, true, () => {});
    prepare.title = "Starts Claude in the project to install its dependencies and fix anything set up only for the other system";
    dlg.text("It copies in the background: you can keep working, pause it, or close the app and it carries on later from where it was.");
    const go = dlg.button("COPY", "primary");
    if (fresh) {
      dlg.button("CHANGE FOLDER", "", async () => {
        const parent = await this.host.backend.pickFolder(defaultParent);
        if (parent) {
          target = `${parent}${sep(parent)}${nameOf(project.cwd)}`;
          drawWhere();
        }
      });
    }
    dlg.button("CANCEL", "", () => dlg.close());
    go.disabled = true;
    const count = async () => {
      go.disabled = true;
      try {
        const t = await this.host.backend.netsyncTree(project.peer.id, project.cwd, git);
        info.textContent = `${project.peer.name} has ${t.files.toLocaleString()} file(s), ${size(t.bytes)}, in ${project.cwd}. Packages and build output (node_modules, target, dist...) are left out and rebuilt here.`;
        go.disabled = false;
      } catch (err) {
        info.textContent = String(err);
      }
    };
    void count();
    go.addEventListener("click", () => {
      // Runs in the background (corner panel); saved until done, so it
      // carries on after a pause or a restart.
      this.transfers.add({
        peerName: project.peer.name,
        peerOs: project.peer.os,
        project: project.cwd,
        target,
        git,
        fresh,
        prepare: prepare.checked,
      });
      dlg.close();
    });
  }

  /** Where new projects go when no projects folder is set: next to the others. */
  private parentGuess(): string {
    const first = this.host.folders()[0] ?? "";
    const parts = first.split(/[\\/]/);
    parts.pop();
    return parts.join(sep(first)) || first;
  }
}

/** A small themed dialog (no browser pop-ups). */
class Dialog {
  private shade: HTMLElement;
  private box: HTMLElement;
  private row: HTMLElement;
  private body: HTMLElement;

  constructor(title: string) {
    this.shade = document.createElement("div");
    this.shade.className = "confirm-shade";
    this.box = document.createElement("div");
    this.box.className = "confirm-box net-dialog";
    const t = document.createElement("b");
    t.textContent = title;
    this.body = document.createElement("div");
    this.row = document.createElement("div");
    this.row.className = "confirm-actions";
    this.box.append(t, this.body, this.row);
    this.shade.append(this.box);
    this.shade.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.box.classList.contains("locked")) this.close();
    });
    document.body.append(this.shade);
  }

  text(content: string): HTMLElement {
    const p = document.createElement("p");
    p.textContent = content;
    this.body.append(p);
    return p;
  }

  check(label: string, on: boolean, change: (v: boolean) => void): HTMLInputElement {
    const l = document.createElement("label");
    l.className = "set-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = on;
    box.addEventListener("change", () => change(box.checked));
    l.append(box, ` ${label}`);
    this.body.append(l);
    return box;
  }

  button(label: string, kind: string, click?: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    if (kind) b.className = kind;
    b.textContent = label;
    if (click) b.addEventListener("click", click);
    this.row.append(b);
    if (kind === "primary") queueMicrotask(() => b.focus());
    return b;
  }

  close(): void {
    this.shade.remove();
  }
}
