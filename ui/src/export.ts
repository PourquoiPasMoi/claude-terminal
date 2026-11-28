import type { SessionInfo, Turn } from "./backend";

/**
 * A recorded conversation as Markdown or as a self-contained web page,
 * for EXPORT in the conversation view.
 */

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function heading(session: SessionInfo, cwd: string): string[] {
  const prompts = `${session.prompts} prompt${session.prompts === 1 ? "" : "s"}`;
  return [`Project: ${cwd}`, `Last change: ${new Date(session.modified).toLocaleString()}`, prompts];
}

/** A file name from the title: "Fix the login test" -> "fix-the-login-test". */
export function fileName(session: SessionInfo, ext: string): string {
  const base =
    session.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "conversation";
  return `${base}.${ext}`;
}

export function toMarkdown(session: SessionInfo, cwd: string, turns: Turn[]): string {
  const out = [`# ${session.title}`, "", ...heading(session, cwd).map((l) => `- ${l}`), ""];
  let tools: string[] = [];
  const flush = () => {
    if (tools.length) out.push(...tools.map((t) => `> \`${t.replace(/`/g, "'")}\``), "");
    tools = [];
  };
  for (const turn of turns) {
    if (turn.role === "tool") {
      tools.push(turn.text);
      continue;
    }
    flush();
    const time = when(turn.time);
    if (turn.role === "user") out.push(`## You${time ? `  ·  ${time}` : ""}`, "", turn.text, "");
    else if (turn.role === "assistant") out.push(`## Claude${time ? `  ·  ${time}` : ""}`, "", turn.text, "");
    else out.push(`*${turn.text.replace(/\*/g, "\\*")}*`, "");
  }
  flush();
  return out.join("\n");
}

const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function toHtml(session: SessionInfo, cwd: string, turns: Turn[]): string {
  const body = turns
    .map((turn) => {
      const time = when(turn.time);
      const stamp = time ? `<time>${escape(time)}</time>` : "";
      if (turn.role === "tool") return `<div class="tool">${escape(turn.text)}</div>`;
      if (turn.role === "note") return `<div class="note">${escape(turn.text)}</div>`;
      const who = turn.role === "user" ? "You" : "Claude";
      return `<section class="${turn.role}"><h2>${who}${stamp}</h2><div class="text">${escape(turn.text)}</div></section>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(session.title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #fbfbf9; --fg: #1d211f; --dim: #6b736f; --line: #e2e5e2; --you: #eef4ef; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111412; --fg: #e3e8e5; --dim: #8b948f; --line: #262b28; --you: #18211b; } }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 system-ui, "Segoe UI", sans-serif; }
  main { max-width: 820px; margin: 0 auto; padding: 40px 20px 80px; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  .meta { color: var(--dim); font-size: 13px; margin-bottom: 32px; }
  section { margin: 22px 0; }
  section.user { background: var(--you); border-radius: 8px; padding: 10px 14px; }
  h2 { font-size: 13px; letter-spacing: .04em; text-transform: uppercase; color: var(--dim); margin: 0 0 4px; }
  time { font-weight: normal; margin-left: 10px; text-transform: none; letter-spacing: 0; }
  .text { white-space: pre-wrap; word-break: break-word; }
  .tool { font: 12px/1.5 "Cascadia Mono", Consolas, monospace; color: var(--dim); margin: 2px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .note { color: var(--dim); font-style: italic; margin: 10px 0; }
</style>
</head>
<body>
<main>
<h1>${escape(session.title)}</h1>
<div class="meta">${heading(session, cwd).map(escape).join(" &middot; ")}</div>
${body}
</main>
</body>
</html>
`;
}
