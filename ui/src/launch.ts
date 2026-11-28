/**
 * Options every new Claude session starts with, chosen on the Settings page
 * and passed as command-line flags. Running sessions are not affected.
 */

export const MODELS: [string, string][] = [
  ["", "DEFAULT"],
  ["opus", "OPUS"],
  ["sonnet", "SONNET"],
  ["haiku", "HAIKU"],
];

export const MODES: [string, string, string][] = [
  ["", "ASK", "Ask before editing files or running commands (Claude's default)."],
  ["acceptEdits", "AUTO-EDIT", "Edit files without asking; still ask before running commands."],
  ["plan", "PLAN", "Read and plan only. Nothing is changed until you approve the plan."],
  ["bypassPermissions", "NO PROMPTS", "Never ask. Claude can change files and run anything. Use with care."],
];

function load(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function launchModel(): string {
  return load("launchModel");
}
export function launchMode(): string {
  return load("launchMode");
}

export function setLaunch(key: "launchModel" | "launchMode", value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted */
  }
}

/** Extra `claude` arguments for a new session. */
export function launchArgs(): string[] {
  const args: string[] = [];
  const model = launchModel();
  const mode = launchMode();
  if (MODELS.some(([id]) => id && id === model)) args.push("--model", model);
  if (MODES.some(([id]) => id && id === mode)) args.push("--permission-mode", mode);
  return args;
}
