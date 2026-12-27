/**
 * The "/" commands and "@" references in a prompt: how they are written for
 * Claude Code, where they stand in a text, and which commands only make sense
 * in the terminal or have a control of their own in the app.
 */

/**
 * Commands the terminal's own "/" menu has that the CLI does not offer to
 * other programs (they open a screen there). Checked against 2.1.358.
 */
export const TERMINAL_COMMANDS: [name: string, description: string][] = [
  ["add-dir", "Add a working directory"],
  ["background", "Send this session to the background and free the terminal"],
  ["branch", "Create a branch of the current conversation at this point"],
  ["btw", "Ask a side question without interrupting Claude"],
  ["buddy", "Pick a buddy to sit by the prompt"],
  ["bug", "Report a bug or share your session"],
  ["chrome", "Open Claude in Chrome settings"],
  ["copy", "Copy the last response to the clipboard"],
  ["desktop", "Continue this session in Claude Desktop"],
  ["diff", "Show the uncommitted changes"],
  ["exit", "Exit the CLI"],
  ["export", "Export this session to a file or the clipboard"],
  ["feedback", "Send feedback to Anthropic"],
  ["fork", "Copy this conversation into a background session"],
  ["help", "Show help and available commands"],
  ["hooks", "View hook settings for tool events"],
  ["ide", "Manage IDE integrations"],
  ["install-github-app", "Set up Claude GitHub Actions for a repository"],
  ["install-slack-app", "Install the Claude Slack app"],
  ["keybindings", "Open the keyboard shortcuts file"],
  ["login", "Sign in with your Anthropic account"],
  ["logout", "Sign out of your Anthropic account"],
  ["memory", "Edit CLAUDE.md files and memory settings"],
  ["mobile", "Show a QR code for the mobile app"],
  ["passes", "Share a free week of Claude Code"],
  ["permissions", "Manage allow and deny rules for tools"],
  ["plan", "Turn on plan mode or view the plan"],
  ["plugin", "Manage Claude Code plugins"],
  ["powerup", "Short lessons on Claude Code features"],
  ["privacy-settings", "View and change your privacy settings"],
  ["radio", "Listen to Claude FM"],
  ["remote-control", "Control this session from your phone or claude.ai"],
  ["remote-env", "Choose the environment for cloud agents"],
  ["resume", "Resume a previous session"],
  ["rewind", "Restore earlier code, conversation, or both"],
  ["sandbox", "Set up the sandbox"],
  ["scroll-speed", "Adjust the mouse wheel speed"],
  ["skills", "List available skills"],
  ["status", "Version, account, model, MCP servers and warnings"],
  ["statusline", "Set up the status line"],
  ["stickers", "Claude Code stickers"],
  ["tasks", "View and manage background work"],
  ["terminal-setup", "Set up Shift+Enter for new lines"],
  ["theme", "Change the terminal theme"],
  ["tui", "Choose the terminal renderer"],
  ["upgrade", "Upgrade your plan"],
  ["voice", "Toggle voice mode"],
  ["web-setup", "Set up cloud sessions with GitHub"],
  ["workflows", "Browse running and finished workflows"],
];

const terminalOnly = new Set(TERMINAL_COMMANDS.map(([name]) => name));
/** Listed by the CLI, but without arguments they open a screen in the terminal. */
const PICKERS = new Set(["config", "mcp", "output-style", "usage", "context", "cost", "color", "agents"]);
/** Never pressed Enter on for you. */
const ONLY_TYPED = new Set(["logout", "exit"]);

/** Every command name seen so far, for marking them in text. */
export const knownCommands = new Set<string>(terminalOnly);
for (const name of ["clear", "compact", "init", "model", "effort", "config", "context", "usage", "mcp", "rename", "code-review", "security-review"]) {
  knownCommands.add(name);
}

export interface Command {
  name: string;
  args: string;
}

/** The command a prompt starts with, when it is one. */
export function commandOf(text: string): Command | null {
  const match = /^\/([\w-]+(?::[\w.-]+)*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1], args: (match[2] ?? "").trim() } : null;
}

/**
 * What happens to a command: "model" and "effort" open the app's own control,
 * "terminal" runs it and shows the terminal, "type" only types it there, and
 * "send" runs it from the chat.
 */
export function route(command: Command): "model" | "effort" | "terminal" | "type" | "send" {
  const { name, args } = command;
  if (!args && name === "model") return "model";
  if (!args && name === "effort") return "effort";
  if (ONLY_TYPED.has(name)) return "type";
  if (terminalOnly.has(name)) return "terminal";
  if (!args && PICKERS.has(name)) return "terminal";
  return "send";
}

/** The tag the "/" menu shows for where a command will take you. */
export function placeOf(name: string): string {
  const where = route({ name, args: "" });
  if (where === "model" || where === "effort") return "opens here";
  return where === "send" ? "" : "opens in terminal";
}

// ---- references ------------------------------------------------------------------

const slashed = (path: string) => path.replace(/\\/g, "/").replace(/(?<=.)\/+$/, "");

export function isInside(path: string, folder: string): boolean {
  const a = slashed(path).toLowerCase();
  const b = slashed(folder).toLowerCase();
  return !!b && (a === b || a.startsWith(b.endsWith("/") ? b : `${b}/`));
}

/** A file or folder as Claude Code reads it in a prompt: relative inside the project. */
export function atRef(path: string, cwd: string, dir: boolean): string {
  let at = slashed(path);
  if (isInside(at, cwd) && at.length > slashed(cwd).length) at = at.slice(slashed(cwd).length).replace(/^\//, "");
  if (dir) at += "/";
  return /[\s"'`()[\]{},;]/.test(at) ? `@"${at}"` : `@${at}`;
}

/** The path inside a reference token. */
export function refPath(token: string): string {
  return token.replace(/^@/, "").replace(/^"|"$/g, "");
}

/** The absolute path a reference points at. */
export function resolveRef(path: string, cwd: string): string {
  if (/^([A-Za-z]:[\\/]|\/|\\\\)/.test(path)) return path;
  const sep = cwd.includes("\\") ? "\\" : "/";
  return `${cwd.replace(/[\\/]+$/, "")}${sep}${path.replace(/\/$/, "").split("/").join(sep)}`;
}

export interface Mark {
  from: number;
  to: number;
  kind: "command" | "ref";
}

/** A reference: "@" after a space or at the start, the path maybe in quotes. */
const REF = /(^|\s)(@(?:"[^"\n]+"|[^\s"]+))/g;

/** Where the commands and references stand in a prompt. */
export function marks(text: string): Mark[] {
  const out: Mark[] = [];
  const command = /^\/([\w-]+(?::[\w.-]+)*)(?=\s|$)/.exec(text);
  if (command && knownCommands.has(command[1])) out.push({ from: 0, to: command[0].length, kind: "command" });
  for (const match of text.matchAll(REF)) {
    let token = match[2];
    // Punctuation after a reference belongs to the sentence, not the path.
    if (!token.endsWith('"')) token = token.replace(/[.,;:!?)]+$/, "");
    const path = refPath(token);
    if (!/[\\/.]/.test(path) && !path.startsWith("agent-")) continue;
    const from = match.index + match[1].length;
    out.push({ from, to: from + token.length, kind: "ref" });
  }
  return out;
}
