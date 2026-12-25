/**
 * Tool calls in words: the label, icon and content of each row of the thought
 * chain, and the summary a step carries for the calls under it.
 */

import type { RowSpec } from "./chain";

const base = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? p;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const flat = (text: string, most = 120) => {
  const one = text.trim().split("\n")[0].replace(/\s+/g, " ");
  return one.length > most ? `${one.slice(0, most - 1)}…` : one;
};
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Programs whose first argument says what they do ("git status", "npm run build"). */
const SUBCOMMANDS = new Set(["git", "gh", "npm", "npx", "pnpm", "yarn", "bun", "cargo", "uv", "pip", "brew", "docker", "node", "python", "python3", "xcodebuild", "xcrun", "codegraph", "claude"]);

/**
 * A shell command as a few words, for when Claude gave no description:
 * "git status", "Reading pane.ts", "Searching for foo". Leading `cd` and
 * `export` steps are skipped.
 */
export function commandLabel(command: string): string {
  const parts = command
    .split(/\n|&&|\|\||;/)
    .map((p) => p.trim())
    .filter(Boolean);
  const main = parts.find((p) => !/^(cd|export|set|source|pushd|popd|true)\b|^[A-Za-z_][A-Za-z0-9_]*=\S*$/.test(p)) ?? parts[0] ?? "";
  const words = main
    .replace(/^([A-Z_][A-Z0-9_]*=("[^"]*"|'[^']*'|\S+)\s+)+/, "")
    .split(/\s+/)
    .map((w) => w.replace(/^["']|["']$/g, ""));
  const prog = base(words[0] ?? "");
  const args = words.slice(1).filter((w) => w && !w.startsWith("-"));
  if (!prog) return "Running a command";
  if (["cat", "head", "tail", "sed", "less", "wc"].includes(prog)) {
    const file = [...args].reverse().find((a) => /[./]/.test(a) && !/^\d/.test(a));
    return file ? `Reading ${base(file)}` : "Reading files";
  }
  if (["grep", "rg", "ag"].includes(prog)) return args[0] ? `Searching for "${args[0].slice(0, 40)}"` : "Searching";
  if (["ls", "find", "tree", "du"].includes(prog)) return "Looking around the folders";
  if (prog === "python3" && args[0] === "-") return "Running a script";
  if (["node", "python", "python3", "bash", "sh", "zsh"].includes(prog) && args[0]) return `Running ${base(args[0])}`;
  if (SUBCOMMANDS.has(prog) && args[0]) return `Running ${prog} ${args[0]}`;
  return `Running ${prog}`;
}

export type Kind = "read" | "edit" | "command" | "web" | "plan" | "delegate" | "other" | "think";

/** Which step a row belongs to. */
export function kindOf(tool: string): Kind {
  if (tool === "read" || tool === "search" || tool === "glob") return "read";
  if (tool === "edit" || tool === "write" || tool === "patch" || tool === "delete") return "edit";
  if (tool === "run") return "command";
  if (tool === "fetch" || tool === "web") return "web";
  if (tool === "plan") return "plan";
  if (tool === "agent" || tool === "wait" || tool === "stop") return "delegate";
  if (tool === "thought") return "think";
  return "other";
}

/** What a call does, as a short sentence ("Editing pane.ts"). */
export function phrase(name: string, input: Record<string, unknown>): string {
  const file = str(input.file_path) || str(input.notebook_path);
  const said = str(input.description).trim();
  switch (name) {
    case "Read":
      return `Reading ${base(file)}`;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return `Editing ${base(file)}`;
    case "Write":
      return `Writing ${base(file)}`;
    case "Delete":
      return `Deleting ${base(file)}`;
    case "Bash":
    case "PowerShell":
      return said ? cap(said) : commandLabel(str(input.command));
    case "Grep":
      return `Searching the code for "${flat(str(input.pattern), 40)}"`;
    case "Glob":
      return `Looking for files matching ${flat(str(input.pattern), 40)}`;
    case "WebSearch":
      return `Searching the web for "${flat(str(input.query), 50)}"`;
    case "AskUserQuestion":
      return "Asking you a question";
    case "ExitPlanMode":
      return "Here is the plan";
  }
  if (said) return cap(said);
  const tool = name.startsWith("mcp__") ? (name.split("__").pop() ?? name) : name;
  return cap(tool.replace(/[_-]+/g, " "));
}

/** The row for a call: a short label, then a file, a command or a detail. */
export function rowSpec(name: string, input: Record<string, unknown>, openFile: (path: string) => void): RowSpec {
  const path = str(input.file_path) || str(input.notebook_path);
  const file = path ? { path, open: () => openFile(path) } : undefined;
  const said = str(input.description).trim();
  const row = (tool: string, label: string, icon: string, more: Partial<RowSpec> = {}): RowSpec => ({ tool, label, icon, ...more });

  switch (name) {
    case "Bash":
    case "PowerShell": {
      const command = str(input.command);
      return row("run", "Run", "terminal", { pill: flat(command), title: said ? `${cap(said)}\n${command}` : command });
    }
    case "Read":
      return row("read", "Read", "file", { file });
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      // A connected agent's change names the file without saying what changed.
      return "old_string" in input || "edits" in input || "new_source" in input
        ? row("edit", "Edit", "edit", { file })
        : row("patch", "Patch", "edit", { file });
    case "Write":
      return row("write", "Write", "file", { file });
    case "Delete":
      return row("delete", "Delete", "trash", { file });
    case "Grep": {
      const where = str(input.path);
      return row("search", "Search", "search", { pill: flat(str(input.pattern)), title: where ? `${str(input.pattern)}\nin ${where}` : str(input.pattern) });
    }
    case "Glob":
      return row("glob", "Glob", "search", { pill: flat(str(input.pattern)), title: str(input.pattern) });
    case "WebFetch": {
      const url = str(input.url);
      let host = url;
      try {
        host = new URL(url).host;
      } catch {
        /* shown as given */
      }
      return row("fetch", "Fetch", "globe", { detail: host, title: url });
    }
    case "WebSearch":
      return row("web", "Web", "globe", { detail: flat(str(input.query)), title: str(input.query) });
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
    case "TaskList":
    case "TaskGet":
    case "EnterPlanMode":
      return row("plan", "Plan", "todo", { detail: flat(str(input.subject)) || (Array.isArray(input.todos) ? `${input.todos.length} steps` : "") });
    case "SendMessage":
      return row("agent", "Agent", "bot", { detail: flat(str(input.summary) || str(input.message) || "Sent a message") });
    case "Task":
    case "Agent":
      return row("agent", "Agent", "bot", { detail: flat(said) });
    case "TaskStop":
      return row("stop", "Agent", "bot", { detail: "Stopped a task" });
    case "Skill":
      return row("skill", "Skill", "book", { detail: str(input.skill) });
    case "ToolSearch":
      return row("search", "Search", "search", { detail: flat(str(input.query)) });
  }
  if (name.startsWith("mcp__")) {
    const [, server = "", tool = ""] = name.split("__");
    const words = tool.replace(/[_-]+/g, " ");
    const asked = str(input.query) || str(input.pattern) || str(input.path);
    if (/codegraph/.test(server)) return row("search", "Search", "search", { detail: flat(asked), title: str(input.query) });
    if (tool === "agent_result") return row("wait", "Agent", "bot", { detail: "Waiting for its answer" });
    if (tool === "agent_run") return row("agent", "Agent", "bot", { detail: flat(str(input.prompt)) });
    if (/^plan_/.test(tool)) return row("plan", "Plan", "todo", { detail: flat(str(input.title)) || words });
    return row("mcp", "MCP", "link", { detail: `${server.replace(/[_-]+/g, " ")} · ${words}`, title: name });
  }
  return row("tool", "Tool", "wrench", { detail: phrase(name, input) });
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "ran 2 commands · edited 2 files · read 1 file · 1 failed", from the calls made so far. */
export function summary(calls: { tool: string; path: string; failed: boolean }[]): string {
  const count = (...tools: string[]) => calls.filter((c) => tools.includes(c.tool)).length;
  const edited = new Set(calls.filter((c) => kindOf(c.tool) === "edit").map((c, i) => c.path || String(i))).size;
  const n = {
    run: count("run"),
    read: count("read"),
    search: count("search", "glob", "web"),
    fetch: count("fetch"),
    plan: count("plan"),
    agent: count("agent"),
    wait: count("wait"),
    stop: count("stop"),
    skill: count("skill"),
    other: count("mcp", "tool"),
    failed: calls.filter((c) => c.failed).length,
  };
  return [
    n.run && `ran ${many(n.run, "command")}`,
    edited && `edited ${many(edited, "file")}`,
    n.read && `read ${many(n.read, "file")}`,
    n.search && `searched ${many(n.search, "time")}`,
    n.fetch && `fetched ${many(n.fetch, "page")}`,
    n.plan && (n.plan === 1 ? "updated the plan" : `updated the plan ${n.plan} times`),
    n.agent && (n.agent === 1 ? "messaged an agent" : `messaged agents ${n.agent} times`),
    n.wait && "waited for an agent",
    n.stop && `stopped ${many(n.stop, "task")}`,
    n.skill && `used ${many(n.skill, "skill")}`,
    n.other && `used ${many(n.other, "tool")}`,
    n.failed && `${n.failed} failed`,
  ]
    .filter(Boolean)
    .join(" · ");
}
