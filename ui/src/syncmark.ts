import type { NowPeer, NowReport, PeerSyncState, ProjectSync } from "./backend";

/**
 * How a synced project stands, put in words: the mark on its row in the
 * sessions panel, its tooltip and the card that opens when the mark is
 * clicked. Everything here is plain data in, plain data out; names and paths
 * that come from another computer are only ever shown as text.
 */

/** How a project stands, from the most pressing state to the calmest. */
export type SyncState =
  /** A sync of the project is running now. */
  | "syncing"
  /** Conflict kept, deletions held, or a file that would not copy. */
  | "alert"
  /** This computer is behind: another one has newer work. */
  | "me"
  /** Another computer is behind: it lacks this computer's work. */
  | "them"
  /** The computers that have the project cannot be reached. */
  | "offline"
  /** Sync is off or nothing else is connected yet. */
  | "waiting"
  | "ok";

export interface SyncLine {
  name: string;
  /** What to say about that computer. */
  text: string;
  state: "ok" | "me" | "them" | "offline" | "older" | "alert";
}

/** How a synced project stands, for its mark in the sessions panel. */
export interface FileSyncMark {
  key: string;
  state: SyncState;
  /** The short words ("IN SYNC ON 2 COMPUTERS"). */
  label: string;
  /** The computers it is kept on, this one first. */
  on: string[];
  /** The computer that worked on it last, and when. */
  last: { name: string; at: number; here: boolean } | null;
  /** One line per other computer. */
  lines: SyncLine[];
  /** Everything as plain text, for a tooltip. */
  tip: string;
  held: boolean;
  /** What the icon shows: the state, or for an alert the kind of attention it asks for. */
  icon: SyncIconName;
  /** Why it asks for a look, in plain words, with what can be done about it. */
  why: SyncWhy[];
  /** Names of the computers that need to run the sync (this one included). */
  needs: string[];
}

/** The seven pictures of the badge (the generic "waiting" state wears the loop, dimmed). */
export type SyncIconName = "ok" | "syncing" | "me" | "them" | "offline" | "conflict" | "held" | "problem" | "waiting";

const SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" stroke-linejoin="miter">';
const ICONS: Record<SyncIconName, string> = {
  // Two arrows chasing each other: the same everywhere.
  ok: '<path d="M2.5 6.5a5.5 5.5 0 0 1 10-2M13.5 9.5a5.5 5.5 0 0 1-10 2"/><path d="M12.8 1.6v3.2H9.6M3.2 14.4v-3.2h3.2"/>',
  waiting: '<path d="M2.5 6.5a5.5 5.5 0 0 1 10-2M13.5 9.5a5.5 5.5 0 0 1-10 2"/><path d="M12.8 1.6v3.2H9.6M3.2 14.4v-3.2h3.2"/>',
  // One circling arrow: in progress.
  syncing: '<path d="M13.5 8a5.5 5.5 0 1 1-1.9-4.2"/><path d="M13.5 1.8v3.4h-3.4"/>',
  // An arrow down into a tray: something arrives here, this computer must sync.
  me: '<path d="M8 2v8M4.6 6.8 8 10.2l3.4-3.4M3 13.5h10"/>',
  // An arrow up off a tray: this computer has something to give.
  them: '<path d="M8 10V2M4.6 5.2 8 1.8l3.4 3.4M3 13.5h10"/>',
  // A ring with a bar across it: no connection.
  offline: '<path d="M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0M4 12 12 4"/>',
  // A triangle with a mark: both versions kept.
  conflict: '<path d="M8 2 14.5 13.5h-13z"/><path d="M8 6.4v3.3M8 11.6v.3"/>',
  // A bin: deletions wait.
  held: '<path d="M2.5 4.2h11M6.2 4.2V2.5h3.6v1.7M4 4.2l.7 9.3h6.6l.7-9.3M7 7v4M9 7v4"/>',
  // A ring with a mark: something went wrong.
  problem: '<path d="M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 1 0-11 0M8 4.8v3.8M8 10.9v.3"/>',
};

/** The badge picture for a state, as SVG markup (fixed strings only). */
export function syncIcon(name: SyncIconName): string {
  return `${SVG}${ICONS[name]}</svg>`;
}

/** One reason a project asks for attention. */
export interface SyncWhy {
  kind: "held" | "problem" | "conflict";
  text: string;
  /** The files it is about (conflicts). */
  files: string[];
}

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function size(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}

function lineFor(p: PeerSyncState, now: number, held: boolean): SyncLine {
  const when = p.lastSync ? `last the same ${ago(p.lastSync, now)}` : "not matched yet";
  if (!p.online) return { name: p.name, state: "offline", text: `offline, ${when}` };
  if (p.older) return { name: p.name, state: "older", text: "older version: it syncs by itself, and cannot say how it stands" };
  if (p.same && held) return { name: p.name, state: "alert", text: "files match, except deletions waiting for approval" };
  if (p.same) return { name: p.name, state: "ok", text: `in sync${p.manual ? ", syncs only on request" : ""}` };
  if (p.behind === "me") return { name: p.name, state: "me", text: `has newer work${p.changed ? ` (${ago(p.changed, now)})` : ""}: this computer needs to sync` };
  if (p.behind === "them") return { name: p.name, state: "them", text: `is behind: it needs to sync${p.manual ? " (it syncs only on request)" : ""}` };
  return { name: p.name, state: "me", text: `differs: both changed since they matched (${when})` };
}

/** The mark of a synced project, or what it would be right now. */
export function buildMark(project: ProjectSync, running: boolean, syncingNow: boolean, now = Date.now()): FileSyncMark {
  const s = project.status;
  const peers = s.peers.filter((p) => p.has || p.online);
  const lines = peers.filter((p) => p.has).map((p) => lineFor(p, now, s.held));
  const computer = s.computer || "This computer";
  const on = [computer, ...peers.filter((p) => p.has).map((p) => p.name)];
  const online = peers.filter((p) => p.has && p.online);
  const needs: string[] = [];
  if (online.some((p) => !p.same && !p.older && (p.behind === "me" || p.behind === "either"))) needs.push(computer);
  for (const p of online) if (!p.same && !p.older && p.behind === "them") needs.push(p.name);

  // Worked on last: the computer whose newest file is the newest.
  const candidates = [{ name: computer, at: s.changed, here: true }, ...peers.filter((p) => p.has).map((p) => ({ name: p.name, at: p.changed, here: false }))].filter((c) => c.at > 0);
  const last = candidates.sort((a, b) => b.at - a.at)[0] ?? null;

  // What asks for a look. A conflict is something that already happened and
  // was settled by keeping both versions: it stays until it is dismissed.
  const why: SyncWhy[] = [];
  if (s.held) {
    const n = s.waiting > 0 ? `${s.waiting} ${s.waiting === 1 ? "deletion is" : "deletions are"}` : "Many deletions are";
    why.push({
      kind: "held",
      text: `${n} waiting for your approval: files were deleted on one computer and are still on the other. Nothing was removed. APPLY deletes them there too; turning sync off and on brings them back.`,
      files: [],
    });
  }
  if (s.note) why.push({ kind: "problem", text: s.note, files: [] });
  if (s.conflicts.length) {
    const shown = s.conflicts.slice(0, 5).join(", ") + (s.conflicts.length > 5 ? `, and ${s.conflicts.length - 5} more` : "");
    why.push({
      kind: "conflict",
      text: `${count(s.conflicts.length, "file was", "files were")} changed on both computers: ${shown}. The newer version was kept and the other is in the backups, so nothing was lost.`,
      files: s.conflicts,
    });
  }

  let state: SyncState;
  if (syncingNow || s.syncing) state = "syncing";
  else if (s.held || s.note) state = "alert";
  else if (!running || !peers.some((p) => p.has)) state = "waiting";
  else if (online.some((p) => !p.same && !p.older && (p.behind === "me" || p.behind === "either"))) state = "me";
  else if (online.some((p) => !p.same && !p.older && p.behind === "them")) state = "them";
  // Only a conflict that was settled long ago is left: said as what it is, below the computers' own state.
  else if (why.length) state = "alert";
  else if (!online.length) state = "offline";
  else state = "ok";

  const inSync = 1 + online.filter((p) => p.same || p.older).length;
  const names = (list: string[]) => list.join(", ");
  const label =
    state === "syncing"
      ? "SYNCING…"
      : state === "alert"
        ? s.held
          ? "DELETIONS WAITING"
          : s.note
            ? "PROBLEM"
            : "BOTH VERSIONS KEPT"
        : state === "waiting"
          ? running
            ? "NO OTHER COMPUTER YET"
            : "PAUSED"
          : state === "me"
            ? "THIS COMPUTER IS BEHIND"
            : state === "them"
              ? `${names(needs).toUpperCase()} ${needs.length === 1 ? "IS" : "ARE"} BEHIND`
              : state === "offline"
                ? `${names(peers.filter((p) => p.has).map((p) => p.name)).toUpperCase()} OFFLINE`
                : `IN SYNC ON ${inSync} ${inSync === 1 ? "COMPUTER" : "COMPUTERS"}`;

  const tip: string[] = [label.charAt(0) + label.slice(1).toLowerCase() + (state === "ok" || state === "offline" ? "" : ".")];
  if (state === "ok") tip[0] = `In sync on ${count(inSync, "computer", "computers")}: ${names(on)}.`;
  for (const l of lines) tip.push(`${l.name}: ${l.text}.`);
  if (last) tip.push(`Worked on last: ${last.here ? "this computer" : last.name}, ${ago(last.at, now)}.`);
  if (needs.length) tip.push(`Needs to run the sync: ${names(needs)}.`);
  for (const w of why) tip.push(w.text);
  if (!running) tip.push('Paused: "Connect my computers" is off.');
  const icon: SyncIconName = state === "alert" ? (s.held ? "held" : s.note ? "problem" : "conflict") : state;
  return { key: project.key, state, label, on, last, lines, tip: tip.join("\n"), held: s.held, icon, why, needs };
}

/** What one computer received and sent, in words. */
export function nowLine(c: NowPeer): string {
  const parts: string[] = [];
  if (c.filesIn + c.filesOut + c.removed) {
    parts.push(`${count(c.filesIn, "file", "files")} received, ${c.filesOut} sent${c.removed ? `, ${c.removed} removed` : ""}`);
  }
  if (c.chatsIn + c.chatsOut) parts.push(`${count(c.chatsIn + c.chatsOut, "chat", "chats")} updated`);
  if (c.bytesIn + c.bytesOut) parts.push(`${size(c.bytesIn)} in, ${size(c.bytesOut)} out`);
  return parts.length ? parts.join(", ") : "already the same";
}

/** The whole result of a SYNC as lines of text: nothing here needs the DOM. */
export function nowSummary(r: NowReport): string[] {
  const out: string[] = [];
  for (const c of r.computers) {
    let line = `${c.name}: ${nowLine(c)}.`;
    if (c.older) line += " It did not take part: it runs an older version, or has not marked this project yet.";
    if (c.conflicts.length) line += ` ${count(c.conflicts.length, "file was", "files were")} changed on both computers: the newer one was kept, the other is in the backups.`;
    if (c.held) line += " Many deletions are waiting: nothing was removed.";
    out.push(line);
    for (const p of c.problems.slice(0, 3)) out.push(`  Problem: ${p}`);
  }
  for (const name of r.offline) out.push(`${name}: not reachable, so not synced.`);
  if (!r.computers.length && !r.offline.length) out.push("No other computer is connected to this one.");
  return out;
}
