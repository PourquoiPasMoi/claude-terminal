/**
 * Options every new Claude session starts with, chosen on the Settings page
 * and passed as command-line flags. Running sessions are not affected.
 */

export const MODELS: [string, string][] = [
  ["", "DEFAULT"],
  ["fable", "FABLE"],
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

/** Thinking effort (`--effort` / `/effort`). Empty = Claude's default. */
export const EFFORTS: [string, string, string][] = [
  ["", "AUTO", "Let Claude Code pick (its default)."],
  ["low", "LOW", "Quick answers, little thinking. Cheapest and fastest."],
  ["medium", "MEDIUM", "Some thinking before answering."],
  ["high", "HIGH", "Thinks things through. Good for most coding."],
  ["xhigh", "XHIGH", "Thinks longer on hard problems."],
  ["max", "MAX", "As much thinking as the model allows. Slowest and costliest."],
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
export function launchEffort(): string {
  return load("launchEffort");
}

export function setLaunch(key: "launchModel" | "launchMode" | "launchEffort" | "launchFocus" | "launchLatest", value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted */
  }
}

/** Reopen the latest conversation when the app starts (on by default). */
export function launchLatest(): boolean {
  return load("launchLatest") !== "0";
}

/** Focus view for new sessions (on unless turned off in Settings). */
export function launchFocus(): boolean {
  return load("launchFocus") !== "0";
}

/**
 * Extra `claude` arguments for a new session. A terminal passes the model
 * and effort picked in its own header; otherwise the Settings defaults apply.
 */
/** Skip every permission check (`--dangerously-skip-permissions`). Off unless turned on in Settings. */
export function skipPermissions(): boolean {
  return load("skipPermissions") === "1";
}

export function launchArgs(pick?: { model: string; effort: string }): string[] {
  const args: string[] = [];
  const model = pick?.model ?? launchModel();
  const effort = pick?.effort ?? launchEffort();
  const mode = launchMode();
  if (MODELS.some(([id]) => id && id === model)) args.push("--model", model);
  if (EFFORTS.some(([id]) => id && id === effort)) args.push("--effort", effort);
  if (skipPermissions()) args.push("--dangerously-skip-permissions");
  else if (MODES.some(([id]) => id && id === mode)) args.push("--permission-mode", mode);
  return args;
}

/**
 * The model and effort a terminal is really using: what Claude recorded on
 * its last reply, else what was picked, else Claude's default.
 */
export function inUse(
  pick: { model: string; effort: string },
  used: { model: string; effort: string } | null,
): { model: string; effort: string; autoModel: boolean; autoEffort: boolean } {
  const model = used?.model ? modelLabel(used.model) : pick.model ? modelLabel(pick.model) : "DEFAULT";
  const effort = used?.effort ? used.effort.toUpperCase() : pick.effort ? pick.effort.toUpperCase() : "AUTO";
  return { model, effort, autoModel: !pick.model, autoEffort: !pick.effort };
}

/** 1 (Haiku) to 4 (Fable), plus up to 1 for effort: drives the animation. */
export function power(model: string, effort: string): number {
  const m = model.toLowerCase();
  const tier = m.includes("fable") ? 4 : m.includes("opus") ? 3 : m.includes("sonnet") ? 2 : m.includes("haiku") ? 1 : 3;
  const bonus: Record<string, number> = { low: -0.4, medium: 0, high: 0.35, xhigh: 0.7, max: 1 };
  return tier + (bonus[effort.toLowerCase()] ?? 0);
}

/** "claude-opus-5-5" -> "OPUS 5.5"; aliases are upper-cased. */
export function modelLabel(model: string): string {
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(model);
  if (m) return `${m[1].toUpperCase()} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
  return model.toUpperCase();
}
