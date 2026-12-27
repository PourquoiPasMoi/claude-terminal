/**
 * What "/" and "@" offer: the lists (read once per folder and kept a while),
 * what was picked lately, and the fuzzy match that orders them.
 */

import type { Backend, MentionList, SlashCommand, SlashCommandList } from "./backend";
import { atRef, isInside, knownCommands, placeOf, TERMINAL_COMMANDS } from "./refs";

export interface Suggestion {
  group: string;
  icon: string;
  label: string;
  /** Matched characters of the label. */
  hits: number[];
  detail: string;
  tag: string;
  /** What replaces the "/word" or "@word" being typed. */
  insert: string;
  /** A folder: Tab goes into it, with this as the new text. */
  into?: string;
  /** Remembered as recently picked under this. */
  key: string;
  /** Takes arguments worth a hint. */
  hint?: string;
}

// ---- matching -------------------------------------------------------------------

const boundary = (text: string, i: number) => i === 0 || /[\s/\\\-_.:]/.test(text[i - 1]) || (text[i] !== text[i].toLowerCase() && text[i - 1] === text[i - 1].toLowerCase());

/** How well `query` matches `text` (higher is better), null when not at all. */
export function fuzzy(query: string, text: string): { score: number; hits: number[] } | null {
  if (!query) return { score: 0, hits: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) {
    const hits = Array.from({ length: q.length }, (_, i) => at + i);
    const score = 1000 - at * 2 - t.length * 0.2 + (at === 0 ? 400 : boundary(text, at) ? 200 : 0) + (t.length === q.length ? 100 : 0);
    return { score, hits };
  }
  // Letters in order, preferring the starts of words.
  const hits: number[] = [];
  let from = 0;
  let score = 300;
  for (const c of q) {
    let found = -1;
    for (let i = from; i < t.length; i++) {
      if (t[i] !== c) continue;
      if (found < 0) found = i;
      if (boundary(text, i) || i === from) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    score += boundary(text, found) ? 30 : found === from ? 20 : -Math.min(20, found - from);
    hits.push(found);
    from = found + 1;
  }
  // Letters scattered over a long name are noise.
  if (hits[hits.length - 1] - hits[0] > q.length * 5 + 6) return null;
  return { score: score - t.length * 0.2, hits };
}

// ---- recently picked --------------------------------------------------------------

function recent(key: string): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, JSON.stringify([value, ...recent(key).filter((v) => v !== value)].slice(0, 8)));
  } catch {
    /* not remembered */
  }
}

export const recentCommandsKey = "recentCommands";
export const recentRefsKey = (cwd: string) => `recentRefs:${cwd}`;

// ---- the lists --------------------------------------------------------------------

interface Kept<T> {
  value: T | null;
  at: number;
  loading: boolean;
  failed: boolean;
  waiting: Set<() => void>;
}

function store<T>(cache: Map<string, Kept<T>>, key: string): Kept<T> {
  let kept = cache.get(key);
  if (!kept) {
    kept = { value: null, at: 0, loading: false, failed: false, waiting: new Set() };
    cache.set(key, kept);
  }
  return kept;
}

const commandCache = new Map<string, Kept<SlashCommandList>>();
const fileCache = new Map<string, Kept<MentionList>>();

/** Tell those waiting. A copy: being told may ask again. */
const tell = (kept: Kept<unknown>) => [...kept.waiting].forEach((changed) => changed());

/**
 * The commands of a folder: what is known now, read again when old. The CLI
 * is asked twice: once without its MCP servers (under a second), then with
 * them for their prompts. `changed` is told about each answer.
 */
export function commandsFor(backend: Backend, cwd: string, changed: () => void): Kept<SlashCommandList> {
  const kept = store(commandCache, cwd);
  if (!kept.loading && Date.now() - kept.at < 5 * 60_000) return kept;
  kept.waiting.add(changed);
  if (kept.loading) return kept;
  kept.loading = true;
  const got = (list: SlashCommandList) => {
    kept.value = list;
    kept.failed = false;
    for (const c of list.commands) knownCommands.add(c.name);
    tell(kept);
  };
  const done = () => {
    kept.loading = false;
    kept.at = Date.now();
    tell(kept);
    kept.waiting.clear();
  };
  backend
    .claudeCommands(cwd, false)
    .then((list) => {
      // Keep the MCP prompts of last time until they are read again.
      const prompts = kept.value?.commands.filter((c) => c.origin === "mcp") ?? [];
      got({ ...list, commands: [...list.commands, ...prompts.filter((p) => !list.commands.some((c) => c.name === p.name))] });
      return backend.claudeCommands(cwd, true).then(got);
    })
    .catch((err) => {
      console.error("list commands", err);
      kept.failed = !kept.value;
    })
    .finally(done);
  return kept;
}

/** The files of a folder, read again after a short while. */
export function filesFor(backend: Backend, cwd: string, changed: () => void): Kept<MentionList> {
  const kept = store(fileCache, cwd);
  if (!kept.loading && Date.now() - kept.at < 15_000) return kept;
  kept.waiting.add(changed);
  if (kept.loading) return kept;
  kept.loading = true;
  backend
    .mentionFiles(cwd)
    .then((list) => {
      kept.value = list;
      kept.failed = false;
    })
    .catch(() => (kept.failed = !kept.value))
    .finally(() => {
      kept.loading = false;
      kept.at = Date.now();
      tell(kept);
      kept.waiting.clear();
    });
  return kept;
}

// ---- suggestions --------------------------------------------------------------------

const ORIGINS: Record<SlashCommand["origin"], string> = {
  project: "Project",
  user: "Yours",
  claude: "Claude Code",
  plugin: "Plugin",
  mcp: "MCP",
  synced: "claude.ai",
};
const ORDER: SlashCommand["origin"][] = ["project", "user", "claude", "plugin", "synced", "mcp"];

/** The CLI's commands and the terminal's own, each name once. */
function allCommands(list: SlashCommandList | null): SlashCommand[] {
  const out = new Map<string, SlashCommand>();
  for (const c of list?.commands ?? []) {
    if (c.description.startsWith("(removed)") || ["workflow-launch-exec", "heapdump", "extra-usage"].includes(c.name)) continue;
    if (!out.has(c.name)) out.set(c.name, c);
  }
  for (const [name, description] of TERMINAL_COMMANDS) {
    if (!out.has(name)) out.set(name, { name, description, hint: "", origin: "claude", aliases: [] });
  }
  return [...out.values()];
}

const suggestionOf = (c: SlashCommand, hits: number[]): Suggestion => ({
  group: "",
  icon: c.origin === "claude" ? "command" : c.origin === "mcp" ? "link" : c.origin === "plugin" || c.origin === "synced" ? "book" : "star",
  label: `/${c.name}`,
  hits: hits.map((i) => i + 1),
  detail: c.description,
  tag: placeOf(c.name) || ORIGINS[c.origin],
  insert: `/${c.name} `,
  key: c.name,
  hint: c.hint,
});

export function commandSuggestions(query: string, list: SlashCommandList | null): Suggestion[] {
  const commands = allCommands(list);
  if (!query) {
    const lately = recent(recentCommandsKey);
    const rank = (c: SlashCommand) => {
      const used = lately.indexOf(c.name);
      return used >= 0 ? used - 100 : ORDER.indexOf(c.origin);
    };
    return commands.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map((c) => suggestionOf(c, []));
  }
  const found: { score: number; item: Suggestion }[] = [];
  for (const c of commands) {
    let best = fuzzy(query, c.name);
    for (const alias of c.aliases) {
      const also = fuzzy(query, alias);
      if (also && (!best || also.score > best.score + 200)) best = { score: also.score, hits: [] };
    }
    if (best) found.push({ score: best.score, item: suggestionOf(c, best.hits) });
    else if (query.length >= 3 && c.description.toLowerCase().includes(query.toLowerCase())) found.push({ score: -100, item: suggestionOf(c, []) });
  }
  return found.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label)).map((f) => f.item);
}

export function fileIcon(name: string, dir: boolean): string {
  if (dir) return "folder";
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (/^(png|jpe?g|gif|webp|bmp|svg|heic|avif|ico)$/.test(ext)) return "image";
  if (ext === "pdf") return "file-pdf";
  if (/^(zip|7z|rar|tar|gz|tgz|bz2|xz|iso)$/.test(ext)) return "file-zip";
  if (/^(xlsx?|csv|tsv|ods|numbers)$/.test(ext)) return "file-sheet";
  if (/^(ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|swift|c|h|cpp|cs|php|rb|sh|ps1|html|css|scss|json|toml|yaml|yml|xml|sql|ipynb)$/.test(ext)) return "file-code";
  return "file";
}

const MAX_SHOWN = 60;

function pathSuggestion(path: string, dir: boolean, group: string, cwd: string, hits: number[]): Suggestion {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const ref = atRef(path, cwd, dir);
  return {
    group,
    icon: fileIcon(name, dir),
    label: dir ? `${name}/` : name,
    hits: hits.filter((i) => i > slash).map((i) => i - slash - 1),
    detail: slash < 0 ? "" : path.slice(0, slash),
    tag: "",
    insert: `${ref} `,
    // Stays unfinished (an open quote) so that more can be typed.
    into: dir ? ref.replace(/"$/, "") : undefined,
    key: dir ? `${path}/` : path,
  };
}

export function mentionSuggestions(query: string, cwd: string, list: MentionList | null, agents: string[], touched: string[]): Suggestion[] {
  const paths = list?.paths ?? [];
  const typed = query.replace(/\\/g, "/");
  const out: Suggestion[] = [];
  const agentItem = (name: string, hits: number[]): Suggestion => ({
    group: "Agents",
    icon: "bot",
    label: `@agent-${name}`,
    hits,
    detail: "Sub-agent",
    tag: "",
    insert: `@agent-${name} `,
    key: `agent-${name}`,
  });

  // Inside a folder: what lies directly in it.
  if (typed.endsWith("/")) {
    const under = typed.toLowerCase();
    const children = paths.filter((p) => {
      const path = p.path.toLowerCase();
      return path.startsWith(under) && !path.slice(under.length).includes("/");
    });
    children.sort((a, b) => Number(b.dir) - Number(a.dir) || a.path.localeCompare(b.path));
    return children.slice(0, MAX_SHOWN).map((p) => pathSuggestion(p.path, p.dir, "Files", cwd, []));
  }

  if (!typed) {
    const known = new Map(paths.map((p) => [p.path, p.dir]));
    const lately = new Set<string>();
    for (const item of [...recent(recentRefsKey(cwd)), ...touched]) {
      const path = (isInside(item, cwd) ? item.replace(/\\/g, "/").slice(cwd.length + 1) : item.replace(/\\/g, "/")).replace(/\/$/, "");
      if (known.has(path)) lately.add(path);
    }
    for (const path of [...lately].slice(0, 6)) out.push(pathSuggestion(path, known.get(path)!, "Recent", cwd, []));
    const top = paths.filter((p) => !p.path.includes("/") && !lately.has(p.path));
    top.sort((a, b) => Number(b.dir) - Number(a.dir) || a.path.localeCompare(b.path));
    out.push(...top.slice(0, MAX_SHOWN).map((p) => pathSuggestion(p.path, p.dir, "Files", cwd, [])));
    out.push(...agents.map((a) => agentItem(a, [])));
    return out;
  }

  const found: { score: number; path: string; dir: boolean; hits: number[] }[] = [];
  for (const p of paths) {
    const start = p.path.lastIndexOf("/") + 1;
    const name = typed.includes("/") ? null : fuzzy(typed, p.path.slice(start));
    if (name) {
      found.push({ score: name.score + 500 - p.path.length * 0.1, path: p.path, dir: p.dir, hits: name.hits.map((i) => i + start) });
      continue;
    }
    const whole = fuzzy(typed, p.path);
    if (whole) found.push({ score: whole.score, path: p.path, dir: p.dir, hits: whole.hits });
  }
  found.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  out.push(...found.slice(0, MAX_SHOWN).map((f) => pathSuggestion(f.path, f.dir, "Files", cwd, f.hits)));
  const wanted = typed.replace(/^agent-/i, "");
  for (const name of agents) {
    const match = "agent-".startsWith(typed.toLowerCase()) ? { hits: [] } : fuzzy(wanted, name);
    if (match) out.push(agentItem(name, match.hits.map((i) => i + 7)));
  }
  return out;
}
