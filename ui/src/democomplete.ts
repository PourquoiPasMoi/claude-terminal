/** Made-up commands and files for the browser preview. */

import type { MentionList, SlashCommand, SlashCommandList } from "./backend";

const command = (name: string, origin: SlashCommand["origin"], description: string, hint = "", aliases: string[] = []): SlashCommand => ({
  name,
  origin,
  description,
  hint,
  aliases,
});

export function demoCommands(mcp: boolean): SlashCommandList {
  const commands = [
    command("deploy", "project", "Build and deploy the site to staging", "[environment]"),
    command("release-notes-draft", "project", "Write release notes from the last commits"),
    command("sync", "user", "Sync work to the private repository"),
    command("humanizer", "user", "Rewrite text so it reads like a person wrote it"),
    command("clear", "claude", "Start a new session with empty context", "[name]", ["reset", "new"]),
    command("compact", "claude", "Free up context by summarizing the conversation so far", "<instructions>"),
    command("code-review", "claude", "Review the current diff for correctness bugs", "[low|medium|high] [--fix]"),
    command("context", "claude", "Show current context usage"),
    command("usage", "claude", "Show session cost and plan usage", "", ["cost"]),
    command("model", "claude", "Set the AI model for Claude Code", "<model>"),
    command("effort", "claude", "Set the model's effort level", "<low|medium|high|xhigh|max|auto>"),
    command("init", "claude", "Initialize a new CLAUDE.md file with codebase documentation"),
    command("design:ux-copy", "synced", "Write or review UX copy", "<context or copy to review>"),
    command("frontend-design:frontend-design", "plugin", "Guidance for distinctive, intentional visual design"),
  ];
  if (mcp) commands.push(command("mcp__tracker__open_issues", "mcp", "List the open issues (MCP)"));
  return { commands, agents: ["claude", "Explore", "general-purpose", "Plan"] };
}

const files = (list: string[]): MentionList["paths"] => list.map((p) => ({ path: p.replace(/\/$/, ""), dir: p.endsWith("/") }));

export const demoMentions = files([
  "docs/",
  "scripts/",
  "src/",
  "src/auth/",
  "src/ui/",
  "docs/release plan.md",
  "docs/setup.md",
  "scripts/release.mjs",
  "src/app.ts",
  "src/auth/session.ts",
  "src/auth/token.ts",
  "src/ui/button.ts",
  "src/ui/menu.css",
  "package.json",
  "README.md",
]);

export const demoChatFiles = files(["notes.md", "budget.xlsx"]);

/** Sizes of the files the preview pretends to have. */
export const demoSizes = new Map<string, number>();
