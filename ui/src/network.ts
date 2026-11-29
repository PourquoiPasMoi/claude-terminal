import type { Backend, Peer, RemoteIndex, SessionInfo, SyncReport } from "./backend";
import { isMac } from "./platform";
import { pref, setPref, watchPrefs } from "./prefs";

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
  /** Start Claude in a folder and give it a first prompt. */
  startWith(cwd: string, prompt: string): void;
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
  private busyCopy = false;
  /** Listener for the Settings page. */
  onChange: () => void = () => {};

  constructor(private host: NetworkHost) {
    window.setInterval(() => void this.refreshPeers(), 3000);
    // Live: every few seconds, both ways.
    window.setInterval(() => void this.pull(), 3000);
    window.setInterval(() => void this.loadIndexes(), 20_000);
    watchPrefs((key) => {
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
        void this.loadIndexes();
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
    if (this.busyCopy) return;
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
    go.addEventListener("click", async () => {
      this.busyCopy = true;
      dlg.lock();
      const stop = this.host.backend.onNetProgress((p) => {
        info.textContent = `Copying… ${p.done.toLocaleString()} of ${p.total.toLocaleString()} file(s), ${size(p.bytes)}`;
      });
      try {
        const r = await this.host.backend.netsyncGetProject(project.peer.id, project.cwd, target, git);
        stop();
        if (fresh) this.host.addProject(target);
        await this.pull();
        info.textContent =
          `Done: ${r.copied.toLocaleString()} file(s) copied (${size(r.bytes)}), ${r.skipped.toLocaleString()} already up to date.` +
          (r.errors.length ? ` ${r.errors.length} could not be copied, for example ${r.errors[0]}` : "");
        dlg.finish();
        if (prepare.checked) {
          const from = project.peer.os || "another computer";
          this.host.startWith(
            target,
            `This project was just copied over the network from my other computer (${project.peer.name}, ${from}). ` +
              `Make it work on this one (${isMac ? "macOS" : "Windows"}): install its dependencies and fix anything that only works on ${from} ` +
              `(paths, scripts, config). Do not change what the project does, and tell me what you changed.`,
          );
        }
      } catch (err) {
        stop();
        info.textContent = String(err);
        dlg.finish();
      } finally {
        this.busyCopy = false;
      }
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

  /** While copying: no buttons. */
  lock(): void {
    this.box.classList.add("locked");
    this.row.replaceChildren();
    this.body.querySelectorAll("input").forEach((i) => ((i as HTMLInputElement).disabled = true));
  }

  /** Finished: one button to close. */
  finish(): void {
    this.box.classList.remove("locked");
    this.row.replaceChildren();
    this.button("CLOSE", "primary", () => this.close());
  }

  close(): void {
    this.shade.remove();
  }
}
