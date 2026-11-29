import type { Backend, Peer, RemoteIndex, SessionInfo, SyncReport } from "./backend";
import { pref, setPref, watchPrefs } from "./prefs";

/**
 * Network sync: Claude Terminal copies on the same network find each other
 * (both with sync turned on and the same sync code), keep the conversations
 * of the projects they share in step, and show each other's sessions, live
 * ones first, in a NETWORK section of the sessions panel.
 */
export interface NetworkHost {
  backend: Backend;
  /** Project folders listed on this computer. */
  folders(): string[];
  /** Show a conversation read-only; `resume` continues it here when possible. */
  preview(session: SessionInfo, cwd: string, resume: (() => void) | null): void;
  /** Conversations changed on disk: re-read the lists. */
  synced(): void;
}

const LIVE_MS = 3 * 60_000;
const nameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** A sync code people can read out and type: 4-4 letters and digits. */
export function newCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = () => chars[crypto.getRandomValues(new Uint32Array(1))[0] % chars.length];
  return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`;
}

export function syncOn(): boolean {
  return pref("netSync") === "1";
}

export class Network {
  readonly el: HTMLElement;
  private list: HTMLElement;
  peers: Peer[] = [];
  private running = false;
  private open = new Set<string>();
  private indexes = new Map<string, RemoteIndex | "loading" | { error: string }>();
  lastReport: { at: number; report: SyncReport } | null = null;
  private pulling = false;
  /** Listeners for the Settings page. */
  onChange: () => void = () => {};

  constructor(private host: NetworkHost) {
    this.el = document.createElement("section");
    this.el.className = "netsec";
    this.el.hidden = true;
    this.list = document.createElement("ol");
    this.list.className = "layouts-list";
    window.setInterval(() => void this.refreshPeers(), 3000);
    window.setInterval(() => void this.pull(), 15_000);
    watchPrefs((key) => {
      if (key === "netSync" || key === "netName" || key === "netCode") void this.apply();
    });
    void this.apply();
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Start, restart or stop sync to match the settings. */
  async apply(): Promise<void> {
    if (!syncOn()) {
      if (this.running) await this.host.backend.netsyncStop().catch(() => {});
      this.running = false;
      this.peers = [];
      this.render();
      this.onChange();
      return;
    }
    if (!pref("netCode")) setPref("netCode", newCode());
    const name = pref("netName") || (await this.host.backend.hostname().catch(() => "This computer"));
    try {
      await this.host.backend.netsyncStop();
      await this.host.backend.netsyncStart(name, pref("netCode"));
      this.running = true;
    } catch (err) {
      this.running = false;
      console.error("network sync", err);
    }
    this.render();
    this.onChange();
  }

  private async refreshPeers(): Promise<void> {
    if (!this.running) return;
    try {
      const peers = await this.host.backend.netsyncPeers();
      const before = this.peers.map((p) => `${p.id}${p.paired}`).join();
      this.peers = peers;
      if (before !== peers.map((p) => `${p.id}${p.paired}`).join()) {
        this.render();
        // A computer just appeared: sync with it now.
        if (peers.some((p) => p.paired)) void this.pull();
      }
      this.onChange();
    } catch {
      /* try again */
    }
  }

  /** One sync round; the lists are re-read when something arrived. */
  async pull(): Promise<SyncReport | null> {
    if (!this.running || this.pulling || !this.peers.some((p) => p.paired)) return null;
    this.pulling = true;
    try {
      const report = await this.host.backend.netsyncPull();
      this.lastReport = { at: Date.now(), report };
      if (report.files) this.host.synced();
      // Open computers in the panel show fresh lists too.
      for (const id of this.open) void this.loadIndex(id);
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

  private async loadIndex(id: string): Promise<void> {
    if (!this.indexes.has(id)) this.indexes.set(id, "loading");
    try {
      this.indexes.set(id, await this.host.backend.netsyncRemoteIndex(id));
    } catch (err) {
      this.indexes.set(id, { error: String(err) });
    }
    this.render();
  }

  /** The NETWORK section of the sessions panel. */
  render(): void {
    this.el.hidden = !this.running;
    if (!this.running) return;
    const head = document.createElement("div");
    head.className = "layouts-head";
    const title = document.createElement("span");
    title.className = "layouts-title";
    const paired = this.peers.filter((p) => p.paired);
    title.textContent = `NETWORK ${paired.length}`;
    title.title = "Other computers running Claude Terminal with the same sync code";
    head.append(title);
    const rows: HTMLElement[] = [];
    if (!paired.length) {
      const note = document.createElement("li");
      note.className = "sess-note";
      note.textContent = this.peers.length
        ? "Computers found, but with a different sync code. Use the same code on both (Settings > Network)."
        : "Looking for other computers with network sync on…";
      rows.push(note);
    }
    for (const peer of paired) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "layout net-peer";
      const isOpen = this.open.has(peer.id);
      const name = document.createElement("b");
      name.textContent = `${isOpen ? "▾" : "▸"} ${peer.name}`;
      const meta = document.createElement("span");
      meta.textContent = peer.os;
      b.append(name, meta);
      b.title = `${peer.name} (${peer.os}, ${peer.addr})\nClick to see its sessions`;
      b.addEventListener("click", () => {
        if (this.open.has(peer.id)) this.open.delete(peer.id);
        else {
          this.open.add(peer.id);
          void this.loadIndex(peer.id);
        }
        this.render();
      });
      li.append(b);
      rows.push(li);
      if (isOpen) rows.push(...this.peerSessions(peer));
    }
    this.list.replaceChildren(...rows);
    this.el.replaceChildren(head, this.list);
  }

  private peerSessions(peer: Peer): HTMLElement[] {
    const index = this.indexes.get(peer.id);
    const note = (text: string) => {
      const li = document.createElement("li");
      li.className = "sess-note";
      li.textContent = text;
      return li;
    };
    if (!index || index === "loading") return [note("loading")];
    if ("error" in index) return [note(index.error)];
    // Newest sessions across its projects, live ones first.
    const all = index.projects
      .flatMap((p) => p.sessions.map((s) => ({ project: p, session: s })))
      .sort((a, b) => b.session.modified - a.session.modified)
      .slice(0, 12);
    if (!all.length) return [note("No conversations there yet.")];
    const mine = this.host.folders();
    return all.map(({ project, session }) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      const live = Date.now() - session.modified < LIVE_MS;
      b.className = `sess net-sess${live ? " live" : ""}`;
      const dot = document.createElement("i");
      const title = document.createElement("b");
      title.textContent = session.title;
      const meta = document.createElement("span");
      meta.textContent = live ? "live" : ago(session.modified);
      b.append(dot, title, meta);
      const local = mine.find((f) => nameOf(f).toLowerCase() === project.folder);
      b.title = `${session.title}\n${peer.name}: ${project.cwd}\n` + (local ? "This project is here too: click to read it, then RESUME to continue it here" : "Click to read it");
      b.addEventListener("click", async () => {
        try {
          const path = await this.host.backend.netsyncFetch(peer.id, project.dir, session.id);
          this.host.preview({ ...session, path }, local ?? project.cwd, null);
        } catch (err) {
          console.error("fetch session", err);
        }
      });
      li.append(b);
      return li;
    });
  }
}
