/**
 * Claude Code's built-in slash commands, grouped for the Settings page.
 * Clicking one types it into the focused terminal, exactly as if you had.
 */

export interface BuiltIn {
  name: string;
  description: string;
  /** Ask for something first: a folder, or optional text after the command. */
  arg?: "folder" | "text";
  hint?: string;
}

export const GROUPS: { title: string; commands: BuiltIn[] }[] = [
  {
    title: "CONVERSATION",
    commands: [
      { name: "clear", description: "Start over with an empty conversation" },
      {
        name: "compact",
        description: "Summarize the conversation to free up context",
        arg: "text",
        hint: "What to keep (optional)",
      },
      { name: "rewind", description: "Go back to an earlier point, code included" },
      { name: "resume", description: "Pick a past conversation to continue" },
      { name: "export", description: "Save the conversation to a file or the clipboard" },
    ],
  },
  {
    title: "MODEL AND USAGE",
    commands: [
      { name: "model", description: "Choose the model for this conversation" },
      { name: "effort", description: "How hard the model thinks: low to max", arg: "text", hint: "low, medium, high, xhigh, max" },
      { name: "context", description: "See what is filling the context window" },
      { name: "cost", description: "Tokens and cost of this session" },
      { name: "usage", description: "Your plan's usage limits" },
      { name: "status", description: "Version, model, account and connections" },
    ],
  },
  {
    title: "PROJECT",
    commands: [
      { name: "init", description: "Write a CLAUDE.md guide for this project" },
      { name: "memory", description: "Edit Claude's memory files" },
      { name: "add-dir", description: "Let Claude work in another folder too", arg: "folder" },
      { name: "review", description: "Review a pull request" },
      { name: "security-review", description: "Check the pending changes for security problems" },
    ],
  },
  {
    title: "TOOLS",
    commands: [
      { name: "permissions", description: "Allow or deny tools and commands" },
      { name: "mcp", description: "Manage MCP servers" },
      { name: "agents", description: "Create and manage subagents" },
      { name: "hooks", description: "Set up commands that run on Claude's events" },
      { name: "plugin", description: "Browse and install plugins" },
    ],
  },
  {
    title: "CLAUDE CODE",
    commands: [
      { name: "config", description: "Claude Code's own settings" },
      { name: "doctor", description: "Check the installation for problems" },
      { name: "help", description: "All commands and shortcuts" },
      { name: "release-notes", description: "What changed in recent versions" },
      { name: "login", description: "Sign in or switch accounts" },
      { name: "logout", description: "Sign out" },
    ],
  },
];

/** Quick model switches for the running conversation. */
export const MODEL_SWITCHES: [string, string][] = [
  ["fable", "FABLE"],
  ["opus", "OPUS"],
  ["sonnet", "SONNET"],
  ["haiku", "HAIKU"],
];
