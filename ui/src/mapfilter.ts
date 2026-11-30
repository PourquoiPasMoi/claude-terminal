// What the map shows and what it works out for one file: the folder and
// link-type filters, the blast radius (every file a change could reach),
// and the questions ASK CLAUDE can put in the prompt box.

import type { MapEdge, MapFile } from "./backend";

export const KIND_LABEL: Record<string, string> = {
  imports: "imports",
  calls: "calls",
  instantiates: "creates",
  references: "uses",
  extends: "extends",
  implements: "implements",
  ipc: "front → back",
};

/** The map's filters, saved with the map. */
export interface MapFilter {
  /** Only this folder's files (and their links); null = everything. */
  folder: string | null;
  /** Link kinds turned off. */
  hidden: string[];
}

export const NO_FILTER: MapFilter = { folder: null, hidden: [] };

/** Longest folder list offered (the menu has to fit on screen). */
const FOLDERS_MAX = 24;

export function inFolder(path: string, folder: string | null): boolean {
  return !folder || path === folder || path.startsWith(`${folder}/`);
}

/** Folders worth filtering on (up to two levels deep, the biggest ones), with how many files each holds. */
export function folderChoices(files: MapFile[]): { folder: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const parts = f.path.split("/").slice(0, -1);
    for (let depth = 1; depth <= Math.min(2, parts.length); depth++) {
      const folder = parts.slice(0, depth).join("/");
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
  }
  return [...counts]
    .filter(([, count]) => count > 1)
    .map(([folder, count]) => ({ folder, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, FOLDERS_MAX)
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

/** Does a link pass the filters? Links that touch the folder stay, so you see what it connects to. */
export function edgeShown(edge: MapEdge, filter: MapFilter): boolean {
  if (filter.hidden.includes(edge.kind)) return false;
  return inFolder(edge.from, filter.folder) || inFolder(edge.to, filter.folder);
}

/**
 * Every file a change to `source` could reach: the files that use it, the
 * files that use those, and so on. Each file maps to its distance in steps
 * (the source itself is 0). Only links that pass the kind filter count.
 */
export function blastRadius(edges: MapEdge[], source: string, hidden: string[]): Map<string, number> {
  const usedBy = new Map<string, string[]>();
  for (const e of edges) {
    if (hidden.includes(e.kind) || e.from === e.to) continue;
    if (!usedBy.has(e.to)) usedBy.set(e.to, []);
    usedBy.get(e.to)!.push(e.from);
  }
  const hops = new Map<string, number>([[source, 0]]);
  let ring = [source];
  for (let hop = 1; ring.length; hop++) {
    const next: string[] = [];
    for (const path of ring) {
      for (const user of usedBy.get(path) ?? []) {
        if (hops.has(user)) continue;
        hops.set(user, hop);
        next.push(user);
      }
    }
    ring = next;
  }
  return hops;
}

/** The blast radius as rings: files 1 step away, 2 steps away... */
export function rings(hops: Map<string, number>): string[][] {
  const out: string[][] = [];
  for (const [path, hop] of hops) {
    if (hop === 0) continue;
    (out[hop - 1] ??= []).push(path);
  }
  return out.map((ring) => ring.sort());
}

const LIST_MAX = 30;

function bullets(paths: string[]): string {
  const shown = paths.slice(0, LIST_MAX).map((p) => `- ${p}`);
  if (paths.length > LIST_MAX) shown.push(`- and ${paths.length - LIST_MAX} more`);
  return shown.join("\n");
}

/** The questions ASK CLAUDE offers for a file, with what the map knows about it. */
export function questions(path: string, edges: MapEdge[], hidden: string[]): { label: string; text: string }[] {
  const users = [...new Set(edges.filter((e) => e.to === path && e.from !== path).map((e) => e.from))].sort();
  const uses = [...new Set(edges.filter((e) => e.from === path && e.to !== path).map((e) => e.to))].sort();
  const reach = rings(blastRadius(edges, path, hidden)).flat();
  const usersNote = users.length ? `\n\nThe project map shows these files use it:\n${bullets(users)}` : "\n\nThe project map shows no file using it.";
  const reachNote = reach.length
    ? `\n\nFollowing the links further, a change could reach ${reach.length} file${reach.length === 1 ? "" : "s"}:\n${bullets(reach)}`
    : "";
  return [
    {
      label: "Explain this file",
      text: `Explain what ${path} does and how it connects to the rest of the project.${uses.length ? `\n\nIt uses:\n${bullets(uses)}` : ""}${usersNote}`,
    },
    {
      label: "What depends on it?",
      text: `What in this project depends on ${path}, and how does each of those files use it? Check the code, not only the list below.${usersNote}`,
    },
    {
      label: "What would break if I change it?",
      text: `I want to change ${path}. Look at what depends on it and tell me what could break, what I should check, and which tests cover it.${usersNote}${reachNote}`,
    },
    { label: "Review it for bugs", text: `Review ${path} for bugs, edge cases and risky code. List what you find, most important first, before changing anything.` },
    { label: "Write tests for it", text: `Write tests for ${path}, following the project's existing test setup. Tell me first what you plan to cover.` },
  ];
}
