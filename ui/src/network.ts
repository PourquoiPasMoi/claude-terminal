import type { Backend, BrainInfo, Peer, ProjectSync, RemoteIndex, SessionInfo, SyncReport, ToolItem, ToolReport } from "./backend";
import { Dialog } from "./dialog";
import { LinkFlows } from "./link";
import { isMac } from "./platform";
import { pref, watchPrefs } from "./prefs";
import { Transfers } from "./transfer";

/**
 * Your computers, connected: Claude Terminal on each of them finds the
 * others (on the same network by itself, anywhere else with an invite code)
 * and, once you connected them, keeps the conversations of the projects
 * they share in step. Projects only another computer has show in the
 * sessions panel like any project, marked with that computer's name; their
 * folder is copied over only when you ask, one project at a time.
 */
export interface NetworkHost {
  backend: Backend;
  /** Project folders listed on this computer. */
  folders(): string[];
  /** Add a project folder to the sessions panel. */
  addProject(path: string): void;
  /** Conversations changed on disk, or the remote lists changed: redraw. */
  synced(): void;
  /** Something shown next to a project changed: draw the list again. */
  redraw(): void;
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

/** Reach the other computers when they are not on the same network too. */
export function internetOn(): boolean {
  return pref("netInternet") !== "0";
}

/** Finished conversations are reviewed in the background and what matters goes into the memory. */
export function learnOn(): boolean {
  return pref("netLearn") === "1";
}

/** How often a finished conversation is looked for (one is reviewed at a time). */
const LEARN_EVERY = 3 * 60_000;

/** How often the files of synced projects are compared. */
const FILES_EVERY = 8000;

/** How a synced project stands, for its mark in the sessions panel. */
export interface FileSyncMark {
  key: string;
  /** ok: the same everywhere reachable. waiting: no other computer reachable. alert: something to look at. */
  state: "ok" | "waiting" | "alert";
  tip: string;
  held: boolean;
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
  private applying = false;
  private learning = false;
  /** Past conversations are being caught up on. */
  past = false;
  /** The last background review of a finished conversation. */
  learned: { at: number; project: string; said: string; changed: number; waiting: number; failed: boolean } | null = null;
  /** Projects whose files are kept the same on the connected computers. */
  synced: ProjectSync[] = [];
  private filesBusy = false;
  /** Why connecting could not be turned on, if it could not. */
  startError = "";
  /** The dialogs for connecting two computers. */
  readonly flows: LinkFlows;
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
    this.flows = new LinkFlows(host.backend, () => void this.refreshPeers());
    window.setInterval(() => void this.refreshPeers(), 3000);
    // Live: every few seconds, both ways.
    window.setInterval(() => void this.pull(), 3000);
    window.setInterval(() => void this.loadIndexes(), 20_000);
    window.setInterval(() => void this.syncTools(), TOOLS_EVERY);
    window.setInterval(() => void this.syncBrain(), BRAIN_EVERY);
    window.setInterval(() => void this.syncFiles(), FILES_EVERY);
    window.setInterval(() => void this.learn(), LEARN_EVERY);
    void host.backend
      .learnConfigure(learnOn())
      .then(() => host.backend.learnPastOn())
      .then((on) => {
        this.past = on;
        this.onChange();
        if (on) void this.learn();
      })
      .catch(() => {});
    host.backend.onFilesyncChanged(() => void this.loadSynced());
    void this.loadSynced();
    void this.configureBrain();
    watchPrefs((key) => {
      if (key === "netTools") void this.syncTools();
      if (key === "netLearn") void this.host.backend.learnConfigure(learnOn()).then(() => this.onChange());
      if (key === "netBrain" || key === "netBrainDir") void this.configureBrain();
      if (key === "netSync") void this.apply(true);
      else if (key === "netName" || key === "netInternet") void this.apply(false);
    });
    void this.apply(true);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Match the settings: on or off, this computer's name, and whether the
   * internet may be used. A new name is passed on without a restart.
   */
  async apply(toggle: boolean): Promise<void> {
    this.applying = true;
    try {
      await this.applyNow(toggle);
    } finally {
      this.applying = false;
    }
  }

  private async applyNow(toggle: boolean): Promise<void> {
    const { backend } = this.host;
    if (!syncOn()) {
      if (this.running) await backend.netsyncStop().catch(() => {});
      this.running = false;
      this.startError = "";
      this.peers = [];
      this.indexes.clear();
      this.host.synced();
      this.onChange();
      return;
    }
    const name = pref("netName") || (await backend.hostname().catch(() => "This computer"));
    try {
      if (toggle && !this.running) await backend.netsyncStop().catch(() => {});
      await backend.netsyncStart(name, internetOn());
      this.running = true;
      this.startError = "";
      void this.refreshPeers();
    } catch (err) {
      this.running = false;
      this.startError = String(err);
    }
    this.onChange();
  }

  /**
   * Review one finished conversation, if one is due: what is worth keeping
   * goes into the shared memory, which then reaches the other computers.
   */
  async learn(): Promise<void> {
    if (!learnOn() || !brainOn() || this.learning) return;
    this.learning = true;
    let more = false;
    try {
      const r = await this.host.backend.learnRun();
      if (r.reviewed) {
        this.learned = { at: Date.now(), project: r.reviewed, said: r.said, changed: r.changed, waiting: r.waiting, failed: r.failed };
        if (r.changed) void this.syncBrain();
        more = r.waiting > 0 && !r.failed;
      }
      this.past = await this.host.backend.learnPastOn();
    } catch {
      /* next time */
    }
    this.learning = false;
    this.onChange();
    // A backlog is gone through one after the other, with a short breath in between.
    if (more) window.setTimeout(() => void this.learn(), 15_000);
  }

  /** Go through the conversations from before learning was turned on (after saying what it costs), or stop. */
  async learnPast(): Promise<void> {
    const { backend } = this.host;
    if (this.past) {
      await backend.learnPast(false).catch(() => {});
      this.past = false;
      this.onChange();
      return;
    }
    const [talks, projects] = await backend.learnPastCount().catch(() => [0, 0] as [number, number]);
    const dialog = new Dialog("LEARN FROM PAST CONVERSATIONS");
    if (!talks) {
      dialog.text("There is no earlier conversation on this computer left to learn from.");
      dialog.button("CLOSE", "primary", () => dialog.close());
      return;
    }
    dialog.text(
      `${talks} earlier conversation(s) in ${projects} project(s) on this computer have never been reviewed. They are read one after the other, oldest first, in the background, and what is worth remembering goes into the memory.`,
    );
    dialog.text(
      `Each one is a short run of Claude (Sonnet), usually under a minute, so all of them take about ${Math.max(1, Math.round((talks * 1.2) / 60))} hour(s) and use a noticeable part of your plan's Sonnet allowance. You can stop at any time and keep what was learned. Conversations held on your other computer are learned from there: press this on it too.`,
    );
    dialog.button("START", "primary", () => {
      dialog.close();
      void backend.learnPast(true).then(() => {
        this.past = true;
        this.onChange();
        void this.learn();
      });
    });
    dialog.button("CANCEL", "", () => dialog.close());
  }

  // ---- projects whose files are kept in sync ---------------------------------------

  private setSynced(list: ProjectSync[]): void {
    const sig = (l: ProjectSync[]) => JSON.stringify(l.map((p) => [p.key, p.status.with, p.status.note, p.status.conflicts.length, p.status.held, p.status.at > 0]));
    const changed = sig(list) !== sig(this.synced);
    this.synced = list;
    if (changed) this.host.redraw();
    this.onChange();
  }

  private async loadSynced(): Promise<void> {
    try {
      this.setSynced(await this.host.backend.filesyncList());
    } catch {
      /* next time */
    }
  }

  /** One round: every synced project is made the same on the reachable computers. */
  async syncFiles(): Promise<void> {
    if (!this.running || this.filesBusy || !this.synced.length) return;
    this.filesBusy = true;
    try {
      this.setSynced(await this.host.backend.filesyncRun(this.host.folders()));
    } catch {
      /* next round */
    } finally {
      this.filesBusy = false;
    }
  }

  /** The sync mark of a project folder, or null when it is not kept in sync. */
  fileSync(path: string): FileSyncMark | null {
    const p = this.synced.find((s) => s.key === matchKey(path));
    if (!p) return null;
    const s = p.status;
    const moved = [s.pulled && `${s.pulled} file(s) brought here`, s.pushed && `${s.pushed} sent`, s.removed && `${s.removed} removed`].filter(Boolean).join(", ");
    const lines = ["Files kept in sync with your connected computers (packages, build output and .git are not)."];
    if (!this.running) lines.push('Paused: "Connect my computers" is off.');
    else if (s.with.length) lines.push(`In step with ${s.with.join(", ")}${s.at ? `, checked ${new Date(s.at).toLocaleTimeString()}` : ""}.`);
    else if (!s.note) lines.push("No other computer is reachable right now. It catches up when one is.");
    if (moved) lines.push(`Since the app started: ${moved}.`);
    if (s.conflicts.length) lines.push(`Changed on both computers, newer kept: ${s.conflicts.slice(0, 5).join(", ")}${s.conflicts.length > 5 ? "…" : ""}. The other versions are in the backups.`);
    if (s.note) lines.push(s.note);
    const state = s.note || s.held ? "alert" : this.running && s.with.length ? "ok" : "waiting";
    return { key: p.key, state, tip: lines.join("\n"), held: s.held };
  }

  /** Turn a project's file sync on (after explaining what it does) or off. */
  setFileSync(path: string, on: boolean): void {
    const apply = () =>
      void this.host.backend
        .filesyncSet(path, on)
        .then((list) => {
          this.setSynced(list);
          void this.syncFiles();
        })
        .catch(() => {});
    if (!on) return apply();
    const dialog = new Dialog(`KEEP ${nameOf(path).toUpperCase()} IN SYNC`);
    dialog.text(
      "The files of this project are kept the same on every connected computer that has it, a few seconds after each change, in both directions. Packages and build output are left out: each computer installs its own. So is the .git folder: commit and push from one computer, and Claude brings git up to date on the other.",
    );
    dialog.text(
      "If the copies differ now, the newer version of each file wins. When both computers changed the same file while they were apart, the newer one is kept as well. Either way the file that is replaced or deleted is first put in a backup folder next to the project (.claude-terminal-backups, kept two weeks); a file that cannot be backed up is left alone.",
    );
    dialog.text("A computer that does not have the project yet can GET it from the sessions panel; it then joins the sync by itself.");
    dialog.button("KEEP IN SYNC", "primary", () => {
      dialog.close();
      apply();
    });
    dialog.button("CANCEL", "", () => dialog.close());
  }

  /** Let the deletions that were held back go ahead. */
  applyDeletions(key: string): void {
    void this.host.backend.filesyncAllow(key).then(() => this.syncFiles());
  }

  openBackups(path: string): void {
    void this.host.backend
      .filesyncBackups(path)
      .then((dir) => this.host.backend.openPath(dir))
      .catch(() => {});
  }

  /** Disconnect a computer for good (after asking). */
  forget(peer: Peer): void {
    const dialog = new Dialog(`DISCONNECT ${peer.name.toUpperCase()}`);
    dialog.text(`${peer.name} will no longer be able to reach this computer, and this one will stop syncing with it. What was already copied stays where it is. To connect it again later, press CONNECT or use an invite code.`);
    dialog.button("DISCONNECT", "primary", () => {
      dialog.close();
      void this.host.backend
        .linkForget(peer.id)
        .catch(() => {})
        .then(() => this.refreshPeers());
    });
    dialog.button("CANCEL", "", () => dialog.close());
  }

  private async refreshPeers(): Promise<void> {
    if (!this.running) {
      // Turned on but not running (a start that failed or overlapped): try again.
      if (syncOn() && !this.applying) void this.apply(false);
      return;
    }
    try {
      const peers = await this.host.backend.netsyncPeers();
      const key = (list: Peer[]) => list.map((p) => `${p.id}${p.paired}${p.known}`).join();
      const changed = key(peers) !== key(this.peers);
      this.peers = peers;
      if (changed) {
        // Drop what was known about computers that left or were disconnected.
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
    const prepare = dlg.check(`Install its packages on this ${isMac ? "Mac" : "PC"} when it arrives`, true, () => {});
    prepare.title = "Runs the project's own installers here (npm, pnpm, yarn, bun, pip, uv, cargo, go and the like), from its lock files";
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
        info.textContent = `${t.files.toLocaleString()} file(s), ${size(t.bytes)}, will travel from ${project.peer.name} (${project.cwd}), packed and encrypted. Packages, build output and what the project's .gitignore leaves out (node_modules, target, dist...) stay there and are rebuilt here.`;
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
