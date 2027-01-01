import type { Backend, BrainInfo, Consolidated, LearnProgress, LearnStage, NowReport, Peer, ProjectSync, RemoteIndex, SessionInfo, SyncProgress, SyncReport, ToolItem, ToolReport } from "./backend";
import { Dialog } from "./dialog";
import { LinkFlows } from "./link";
import { isMac } from "./platform";
import { pref, setPref, watchPrefs } from "./prefs";
import { buildMark, nowSummary, type FileSyncMark } from "./syncmark";
import { Transfers } from "./transfer";

export type { FileSyncMark } from "./syncmark";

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
  /** Claude is working in a terminal: files and conversations change, so sync keeps a quick pace. */
  busy(): boolean;
}

/** Learning from the conversations of before, as far as it is. */
export interface PastRun {
  /** Running, or paused or over. */
  on: boolean;
  /** Model calls made, and how many there will be (0: not counted yet). */
  done: number;
  total: number;
  /** The project read last, and what came of it or went wrong. */
  project: string;
  said: string;
  failed: boolean;
  /** Tokens used by this run. */
  input: number;
  output: number;
  stage: LearnStage;
  /** When it was started, 0 when that is not known. */
  since: number;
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

/** Sync only when the owner presses SYNC on a project (nothing but tiny status summaries travels meanwhile). */
export function manualSync(): boolean {
  return pref("netSyncMode") === "manual";
}

/** How often a finished conversation is looked for (one is reviewed at a time). */
const LEARN_EVERY = 3 * 60_000;

/**
 * How often the computers are checked while something is going on (Claude is
 * working, or files just moved) and while it is quiet. A quiet check costs a
 * few hundred bytes; the slower pace saves the walk of the folders and the
 * waking up, and keeps a long idle stretch from adding up.
 */
const FILES_BUSY = 8000;
const FILES_QUIET = 30_000;
const CHATS_BUSY = 3000;
const CHATS_QUIET = 20_000;
/** The project lists of the other computers are only re-read this often (and only when they changed). */
const INDEX_EVERY = 60_000;
/** After something moved, the quick pace goes on this long. */
const HEAT = 120_000;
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
  /** Going through the past conversations: how far it is. Null when nobody started it. */
  past: PastRun | null = null;
  /** Notes about the same thing being put together, when only that was asked for. */
  merging: { done: number; total: number } | null = null;
  private mergedAt = 0;
  /** The last background review of a finished conversation. */
  learned: { at: number; project: string; said: string; changed: number; waiting: number; failed: boolean; problem: string } | null = null;
  /** Projects whose files are kept the same on the connected computers. */
  synced: ProjectSync[] = [];
  private filesBusy = false;
  /** Quick checks go on until this time (something moved lately). */
  private hotUntil = 0;
  /** Projects being synced by their SYNC button right now, by match key. */
  readonly syncingNow = new Map<string, { peer: string; stage: string }>();
  /** The last result of each project's SYNC. */
  readonly lastNow = new Map<string, NowReport>();
  /** Why connecting could not be turned on, if it could not. */
  startError = "";
  /** The dialogs for connecting two computers. */
  readonly flows: LinkFlows;
  /** Listener for the Settings page. */
  onChange: () => void = () => {};
  /** And for whoever else shows some of this while it is open. */
  readonly watchers = new Set<() => void>();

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
    // Live while something is going on, slow while it is quiet.
    this.every(() => this.pull(), () => (manualSync() ? CHATS_QUIET : this.hot() ? CHATS_BUSY : CHATS_QUIET));
    this.every(() => (manualSync() ? Promise.resolve() : this.loadIndexes()), () => INDEX_EVERY);
    window.setInterval(() => void this.syncTools(), TOOLS_EVERY);
    window.setInterval(() => void this.syncBrain(), BRAIN_EVERY);
    this.every(() => this.syncFiles(), () => (manualSync() ? FILES_QUIET : this.hot() ? FILES_BUSY : FILES_QUIET));
    window.setInterval(() => void this.learn(), LEARN_EVERY);
    void this.applyMode();
    host.backend.onFilesyncProgress((p) => this.progress(p));
    void host.backend
      .learnConfigure(learnOn())
      .then(() => host.backend.learnPastState())
      .then((p) => {
        // Running when the app was closed: it goes on by itself. Paused: the Learn panel offers to resume it.
        if (p && !this.past) this.past = { on: p.on, done: p.done, total: p.total, project: "", said: p.why, failed: !!p.why, input: p.inputTokens, output: p.outputTokens, stage: p.stage ?? "", since: Number(pref("learnSince")) || 0 };
        this.tell();
      })
      .catch(() => {});
    host.backend.onLearnProgress((p) => void this.pastMoved(p));
    host.backend.onFilesyncChanged(() => {
      this.heat();
      void this.loadSynced();
    });
    void this.loadSynced();
    void this.configureBrain();
    watchPrefs((key) => {
      if (key === "netTools") void this.syncTools();
      if (key === "netLearn") void this.host.backend.learnConfigure(learnOn()).then(() => this.tell());
      if (key === "netBrain" || key === "netBrainDir") void this.configureBrain();
      if (key === "netSyncMode") void this.applyMode();
      if (key === "netSync") void this.apply(true);
      else if (key === "netName" || key === "netInternet") void this.apply(false);
    });
    void this.apply(true);
  }

  private tell(): void {
    this.onChange();
    for (const watcher of this.watchers) watcher();
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Run `run`, then again after `wait()` ms, for as long as the app lives (one run at a time). */
  private every(run: () => Promise<unknown>, wait: () => number): void {
    const loop = () => {
      void run()
        .catch(() => {})
        .finally(() => window.setTimeout(loop, wait()));
    };
    window.setTimeout(loop, wait());
  }

  /** Something is going on: Claude works here, or files moved lately. */
  private hot(): boolean {
    return Date.now() < this.hotUntil || this.host.busy();
  }

  private heat(): void {
    this.hotUntil = Date.now() + HEAT;
  }

  /** Tell the backend which mode this computer is in, and catch up when it goes back to automatic. */
  async applyMode(): Promise<void> {
    await this.host.backend.filesyncConfigure(manualSync()).catch(() => {});
    if (!manualSync()) {
      void this.syncFiles();
      void this.pull();
    }
    this.host.redraw();
    this.tell();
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
      this.tell();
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
    this.tell();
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
        this.learned = { at: Date.now(), project: r.reviewed, said: r.said, changed: r.changed, waiting: r.waiting, failed: r.failed, problem: r.problem };
        if (r.changed) void this.syncBrain();
        more = r.waiting > 0 && !r.failed;
      }
    } catch {
      /* next time */
    }
    this.learning = false;
    this.tell();
    // A backlog is gone through one after the other, with a short breath in between.
    if (more) window.setTimeout(() => void this.learn(), 15_000);
  }

  /** Start on the conversations from before learning was turned on, in these project folders. */
  async startPast(start: () => Promise<unknown>): Promise<void> {
    const since = Date.now();
    await start();
    setPref("learnSince", String(since));
    // Something may have been said of it already.
    if (!this.past?.on) this.past = { on: true, done: 0, total: 0, project: "", said: "", failed: false, input: 0, output: 0, stage: "", since };
    else this.past.since = since;
    this.tell();
  }

  /** Put notes about the same thing together, and nothing else. */
  async mergeAlike(calls: number): Promise<Consolidated> {
    this.merging = { done: 0, total: calls };
    this.tell();
    try {
      return await this.host.backend.brainConsolidate(false);
    } finally {
      this.merging = null;
      this.mergedAt = Date.now();
      this.tell();
    }
  }

  /** Pause it (the call being made is finished), or go on. */
  async holdPast(hold: boolean): Promise<void> {
    await this.host.backend.learnPast(!hold);
    if (this.past) this.past = { ...this.past, on: !hold, failed: false };
    this.tell();
  }

  /** Put a finished or paused run out of sight. */
  clearPast(): void {
    this.past = null;
    this.tell();
  }

  private async pastMoved(p: LearnProgress): Promise<void> {
    if (this.merging) {
      this.merging = { done: p.done, total: p.total };
      return this.tell();
    }
    // The last word about that may come after its answer.
    if (!this.past && Date.now() - this.mergedAt < 5000) return;
    const was = this.past;
    const on = p.stage ? p.stage !== "done" : p.done < p.total;
    this.past = {
      on,
      done: p.done,
      // While the computers meet, the calls are not counted yet.
      total: p.stage === "join" ? 0 : p.total,
      project: p.project || (was?.project ?? ""),
      said: p.summary || (was?.said ?? ""),
      failed: p.failed,
      input: (was?.input ?? 0) + p.inputTokens,
      output: (was?.output ?? 0) + p.outputTokens,
      stage: p.stage ?? (on ? "learn" : "done"),
      since: was?.since ?? (Number(pref("learnSince")) || 0),
    };
    this.tell();
    // It pauses by itself when it keeps failing.
    const still = await this.host.backend.learnPastOn().catch(() => false);
    if (this.past && this.past.on !== still) {
      this.past = { ...this.past, on: still };
      this.tell();
    }
  }

  // ---- projects whose files are kept in sync ---------------------------------------

  private setSynced(list: ProjectSync[]): void {
    const sig = (l: ProjectSync[]) =>
      JSON.stringify(
        l.map((p) => [
          p.key,
          p.status.with,
          p.status.note,
          p.status.conflicts.length,
          p.status.held,
          p.status.waiting,
          p.status.at > 0,
          p.status.syncing,
          p.status.computer,
          p.status.peers.map((x) => [x.id, x.name, x.online, x.has, x.same, x.behind, x.older, x.manual]),
        ]),
      );
    const changed = sig(list) !== sig(this.synced);
    this.synced = list;
    if (changed) this.host.redraw();
    this.tell();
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
      const before = this.moved();
      this.setSynced(await this.host.backend.filesyncRun(this.host.folders()));
      if (this.moved() !== before) this.heat();
    } catch {
      /* next round */
    } finally {
      this.filesBusy = false;
    }
  }

  /** Files moved since the app started, over every synced project (to see that a round did something). */
  private moved(): number {
    return this.synced.reduce((n, p) => n + p.status.pulled + p.status.pushed + p.status.removed, 0);
  }

  /** The sync mark of a project folder, or null when it is not kept in sync. */
  fileSync(path: string): FileSyncMark | null {
    const key = matchKey(path);
    const p = this.synced.find((s) => s.key === key);
    if (!p) return null;
    return buildMark(p, this.running, this.syncingNow.has(key));
  }

  /** What a project's SYNC is doing right now ("Work PC: files"), or null. */
  syncProgress(path: string): string | null {
    const now = this.syncingNow.get(matchKey(path));
    if (!now) return null;
    return now.peer ? `${now.peer}: ${now.stage === "chats" ? "chats" : "files"}` : "starting";
  }

  private progress(p: SyncProgress): void {
    if (p.stage === "done") this.syncingNow.delete(p.key);
    else if (this.syncingNow.has(p.key)) this.syncingNow.set(p.key, { peer: p.peer, stage: p.stage });
    this.host.redraw();
    this.tell();
  }

  /**
   * The SYNC button: one complete round for this project now, with every
   * reachable computer: its files both ways, then its conversations. A
   * project that is not kept in sync yet is explained first.
   */
  syncNow(path: string): void {
    const key = matchKey(path);
    if (this.syncingNow.has(key)) return;
    if (!this.synced.some((s) => s.key === key)) {
      this.setFileSync(path, true, () => this.syncNow(path));
      return;
    }
    if (!this.running || !this.peers.some((x) => x.paired)) {
      const dialog = new Dialog(`SYNC ${nameOf(path).toUpperCase()}`);
      dialog.text(
        this.running
          ? "No other computer is reachable right now, so there is nothing to sync with. Connected computers that are away catch up when they are back."
          : 'Connecting your computers is off. Turn on "Connect my computers" in Settings > Network first.',
      );
      dialog.button("CLOSE", "primary", () => dialog.close());
      return;
    }
    this.syncingNow.set(key, { peer: "", stage: "files" });
    this.heat();
    this.host.redraw();
    this.tell();
    void this.host.backend
      .projectSyncNow(path, this.host.folders())
      .then((report) => {
        this.lastNow.set(key, report);
        this.showResult(path, report);
        void this.loadIndexes(true);
      })
      .catch((err) => this.showResult(path, null, String(err)))
      .finally(() => {
        this.syncingNow.delete(key);
        void this.loadSynced();
        this.host.synced();
        this.host.redraw();
        this.tell();
      });
  }

  /** The result of a SYNC: what came over, what went, and what could not be done. */
  private showResult(path: string, report: NowReport | null, error = ""): void {
    const dialog = new Dialog(`SYNC ${nameOf(path).toUpperCase()}`);
    if (!report) {
      dialog.text(`The sync could not be done. ${error}`);
    } else {
      const trouble = report.computers.some((c) => c.problems.length || c.older || c.held) || report.offline.length > 0;
      dialog.text(trouble ? "Synced, with something to look at:" : report.computers.length ? "Done. Everything that could be synced was." : "Nothing to sync.");
      for (const line of nowSummary(report)) dialog.text(line);
      if (report.computers.some((c) => c.held)) {
        dialog.button("APPLY THE DELETIONS", "", () => {
          dialog.close();
          this.applyDeletions(report.key);
        });
      }
    }
    dialog.button("CLOSE", "primary", () => dialog.close());
  }

  /** Turn a project's file sync on (after explaining what it does) or off. */
  setFileSync(path: string, on: boolean, after?: () => void): void {
    const apply = () =>
      void this.host.backend
        .filesyncSet(path, on)
        .then((list) => {
          this.setSynced(list);
          if (after) after();
          else void this.syncFiles();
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
    // A real sync of that project carries the approval out, also in manual mode
    // (background rounds only look) and on the computer that is not in charge.
    const project = this.synced.find((p) => p.key === key);
    void this.host.backend.filesyncAllow(key).then(() => (project ? this.syncNow(project.path) : this.syncFiles()));
  }

  /** The owner read about files changed on both computers (both versions were kept). */
  dismissConflicts(key: string): void {
    // The badge calms down at once; the backend confirms below.
    this.synced = this.synced.map((p) => (p.key === key ? { ...p, status: { ...p.status, conflicts: [] } } : p));
    this.host.redraw();
    this.tell();
    void this.host.backend
      .filesyncDismiss(key)
      .then(() => this.loadSynced())
      .catch(() => {});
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
      this.tell();
    } catch {
      /* try again */
    }
  }

  private async loadIndexes(force = false): Promise<void> {
    if (!this.running) return;
    let changed = false;
    for (const peer of this.peers.filter((p) => p.paired)) {
      try {
        this.indexes.set(peer.id, await this.host.backend.netsyncRemoteIndex(peer.id, force));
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
      this.tell();
      return report;
    } catch (err) {
      this.lastReport = { at: Date.now(), report: { computers: 0, files: 0, bytes: 0, errors: [String(err)] } };
      this.tell();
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
          this.tell();
          const ready = toolsOn() ? report.items.filter((i) => i.state === "ready").map((i) => i.key) : [];
          if (ready.length) {
            report = await this.installKeys(peer.id, ready);
            this.tools.set(peer.id, report);
          }
        } catch (err) {
          this.toolErrors.set(peer.id, String(err));
        }
        this.tell();
      }
    } finally {
      this.toolsBusy = false;
    }
  }

  private async installKeys(id: string, keys: string[]): Promise<ToolReport> {
    keys.forEach((k) => this.installing.add(k));
    this.tell();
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
    this.tell();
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
    this.tell();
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
    this.tell();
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
