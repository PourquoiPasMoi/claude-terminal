/**
 * The demo project's files, held in memory, with saving and a history, so the
 * viewer and editor can be tried in a browser. `window.demoTouch(path, text)`
 * changes a file "on disk", as Claude would.
 */

import type { EditorFile, EditorSave, FileDiff, FileStat } from "./backend";

const session = `import { now } from "../clock";

/** A signed-in user's session. */
export interface Session {
  user: string;
  renewed: boolean;
}

export interface Token {
  user: string;
  /** When it stops being valid, ms since 1970. */
  expires: number;
}

const GRACE = 5_000;

export function validateSession(token: Token): Session | null {
  if (token.expires <= now()) return null;
  return { user: token.user, renewed: false };
}

export class SessionStore {
  private sessions = new Map<string, Session>();

  add(token: Token): boolean {
    const session = validateSession(token);
    if (!session) {
      console.warn(\`expired token for \${token.user}\`);
      return false;
    }
    this.sessions.set(token.user, session);
    return true;
  }

  get size(): number {
    return this.sessions.size;
  }
}
`;

const server = `use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Allows \`limit\` requests per \`window\` for each client.
pub struct RateLimiter {
    limit: u32,
    window: Duration,
    seen: HashMap<String, (Instant, u32)>,
}

impl RateLimiter {
    pub fn new(limit: u32, window: Duration) -> Self {
        Self { limit, window, seen: HashMap::new() }
    }

    pub fn allow(&mut self, client: &str) -> bool {
        let now = Instant::now();
        let entry = self.seen.entry(client.to_string()).or_insert((now, 0));
        if now.duration_since(entry.0) > self.window {
            *entry = (now, 0); // a new window starts
        }
        entry.1 += 1;
        entry.1 <= self.limit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_third_request_is_refused() {
        let mut limiter = RateLimiter::new(2, Duration::from_secs(60));
        assert!(limiter.allow("a"));
        assert!(limiter.allow("a"));
        assert!(!limiter.allow("a"));
    }
}
`;

const readme = `# Login service

A small service that **signs people in** and keeps their sessions. See the [expiry note](docs/expiry-note.md) or the [site](https://example.com).

![logo](assets/logo.svg)

## Getting started

1. Install the packages
2. Start the server
   - \`npm run dev\` for the local one
   - \`npm test\` runs the checks

\`\`\`ts
import { validateSession } from "./src/auth/session";

const ok = validateSession({ user: "sam", expires: Date.now() + 60_000 }) !== null;
\`\`\`

## What is left

- [x] Refuse expired tokens
- [x] Rate limiting
- [ ] Remember me
- [ ] Password reset by mail

| Route | Method | Signed in |
| --- | --- | --- |
| \`/login\` | POST | no |
| \`/me\` | GET | yes |
| \`/logout\` | POST | yes |

> A token is invalid from the exact moment it expires.
`;

const logo =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="96" viewBox="0 0 240 96">\n' +
  '  <rect width="240" height="96" rx="6" fill="#1f2937"/>\n' +
  '  <path d="M36 46v-8a14 14 0 0 1 28 0v8" fill="none" stroke="#94a3b8" stroke-width="6"/>\n' +
  '  <rect x="28" y="46" width="44" height="32" rx="4" fill="#d9a441"/>\n' +
  '  <text x="92" y="57" font-family="sans-serif" font-size="22" fill="#f8fafc">Login</text>\n' +
  "</svg>\n";

export const demoProjectFiles = (root: string): Record<string, string> => ({
  [`${root}/README.md`]: readme,
  [`${root}/docs/expiry-note.md`]: "# Session expiry\n\nA token is invalid from the exact moment it expires.\n",
  [`${root}/src/auth/session.ts`]: session,
  [`${root}/src/auth/token.ts`]: 'export const issue = (user: string) => ({ user, expires: Date.now() + 3_600_000 });\n',
  [`${root}/src/server.rs`]: server,
  [`${root}/src/clock.ts`]: "export const now = () => Date.now();\n",
  [`${root}/src/index.ts`]: 'export * from "./auth/session";\n',
  [`${root}/tests/login.test.ts`]:
    'import { validateSession } from "../src/auth/session";\n\nit("refuses an expired token", () => {\n  expect(validateSession({ user: "ada", expires: Date.now() })).toBeNull();\n});\n',
  [`${root}/assets/logo.svg`]: logo,
  [`${root}/data/users.csv`]: 'name,role,signed in\nSam,admin,"yes"\n"Lee, Ann",editor,no\nOmar,viewer,yes\n',
  [`${root}/config.yaml`]: "server:\n  port: 8080\n  hosts:\n    - localhost\n    - login.example.com\nsession:\n  minutes: 60\n  renew: true\n",
  [`${root}/Cargo.toml`]: '[package]\nname = "login"\nversion = "0.3.0"\nedition = "2021"\n\n[dependencies]\nserde = { version = "1", features = ["derive"] }\n',
  [`${root}/package.json`]: '{\n  "name": "login",\n  "version": "0.3.0",\n  "scripts": {\n    "dev": "vite",\n    "test": "vitest"\n  },\n  "dependencies": {}\n}\n',
  [`${root}/index.html`]:
    '<!doctype html>\n<html>\n  <head>\n    <style>body { font: 16px system-ui; margin: 32px; } button { border-radius: 4px; padding: 8px 16px; }</style>\n  </head>\n  <body>\n    <h1>Sign in</h1>\n    <p>Scripts never run in the preview.</p>\n    <button>Continue</button>\n    <script>document.body.innerHTML = "ran";</script>\n  </body>\n</html>\n',
});

// ---- the stand-in for the Rust side ------------------------------------------------------

function hashOf(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return `${(h >>> 0).toString(16)}-${text.length}`;
}

function diffOf(before: string, after: string): FileDiff {
  const split = (t: string) => (t ? t.replace(/\n$/, "").split("\n") : []);
  const a = split(before);
  const b = split(after);
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const ops: { sign: " " | "-" | "+"; line: string; i: number; j: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ sign: " ", line: a[i], i: i++, j: j++ });
    else if (i < a.length && (j >= b.length || lcs[i + 1][j] >= lcs[i][j + 1])) ops.push({ sign: "-", line: a[i], i: i++, j });
    else ops.push({ sign: "+", line: b[j], i, j: j++ });
  }
  let hunks = "";
  for (let n = 0; n < ops.length; n++) {
    if (ops[n].sign === " ") continue;
    const start = Math.max(0, n - 3);
    let last = n;
    for (let k = n + 1; k < ops.length && k - last <= 7; k++) if (ops[k].sign !== " ") last = k;
    const part = ops.slice(start, last + 4);
    hunks += `@@ -${part[0].i + 1},${part.filter((o) => o.sign !== "+").length} +${part[0].j + 1},${part.filter((o) => o.sign !== "-").length} @@\n`;
    hunks += part.map((o) => `${o.sign}${o.line}\n`).join("");
    n = last + 3;
  }
  return { added: ops.filter((o) => o.sign === "+").length, removed: ops.filter((o) => o.sign === "-").length, hunks };
}

export function demoEditor(root: string, files: Record<string, string>) {
  const texts = new Map<string, string>();
  const saves: (EditorSave & { path: string })[] = [];
  const modified = new Map<string, number>();
  let next = 0;
  const slashed = (path: string) => path.replaceAll("\\", "/");
  const keep = (text: string) => {
    texts.set(hashOf(text), text);
    return hashOf(text);
  };
  const record = (path: string, before: string, after: string, at = Date.now()) =>
    saves.unshift({ path, id: ++next, at, ...diffOf(before, after), before: keep(before), after: keep(after) });

  // One save from earlier, so the history has something in it.
  const sessionPath = `${root}/src/auth/session.ts`;
  record(sessionPath, files[sessionPath].replace("const GRACE = 5_000;", "const GRACE = 1_000;").replace("renewed: false };", "renewed: true };"), files[sessionPath], Date.now() - 3 * 3_600_000);

  const write = (path: string, text: string) => {
    files[path] = text;
    modified.set(path, (modified.get(path) ?? 0) + 1);
  };
  (window as unknown as { demoTouch(path: string, text: string): void }).demoTouch = (path, text) => write(slashed(path), text);

  return {
    async editorFolder(): Promise<void> {},
    async editorOpen(path: string): Promise<EditorFile> {
      const key = slashed(path);
      const file: EditorFile = { kind: "text", text: "", data: "", size: 0, hash: "", encoding: "utf-8", eol: "lf", writable: true, reason: "" };
      if (/\.png$/.test(key)) {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="600"><rect width="960" height="600" fill="#201f1d"/><rect x="280" y="90" width="400" height="420" rx="6" fill="#2c2a27"/><rect x="330" y="370" width="300" height="48" rx="4" fill="#c96f4a"/></svg>';
        return { ...file, kind: "image", data: `data:image/svg+xml;base64,${btoa(svg)}`, size: svg.length };
      }
      if (/\.(zip|exe|bin)$/.test(key)) return { ...file, kind: "binary", size: 3_400_000 };
      const text = files[key];
      if (text === undefined) {
        const folder = Object.keys(files).some((p) => p.startsWith(`${key}/`));
        return { ...file, kind: folder ? "folder" : "missing" };
      }
      return { ...file, text, size: text.length, hash: hashOf(text) };
    },
    async editorBytes(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
    async editorStat(path: string): Promise<FileStat> {
      const key = slashed(path);
      const text = files[key];
      if (text === undefined) return { exists: /\.(png|zip|exe|bin)$/.test(key), modified: 0, size: 0 };
      return { exists: true, modified: modified.get(key) ?? 0, size: text.length };
    },
    async editorSave(path: string, text: string, base: string, _encoding: string, force: boolean) {
      const key = slashed(path);
      const old = files[key];
      const current = old === undefined ? "" : hashOf(old);
      if (current !== base && !force) return { saved: false, hash: current };
      if (old !== text) {
        record(key, old ?? "", text);
        write(key, text);
      }
      return { saved: true, hash: hashOf(text) };
    },
    async editorHistory(path: string): Promise<EditorSave[]> {
      return saves.filter((s) => s.path === slashed(path));
    },
    async editorVersion(name: string) {
      return texts.get(name) ?? "";
    },
    async editorDiff(before: string, after: string) {
      return diffOf(before, after);
    },
  };
}
