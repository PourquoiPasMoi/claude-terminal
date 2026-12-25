/** Browser demo only: a conversation's sub-agents, and the agents of Settings > Agents. */

import type { SubAgent } from "./agentview";
import type { AgentStatus } from "./agentsettings";
import type { AgentAsk, AgentRun, Backend, ChatChunk, ChatEntry } from "./backend";

const root = "C:/demo/project";
const born = Date.now();

function entry(kind: ChatEntry["kind"], uuid: string, extra: Partial<ChatEntry>): ChatEntry {
  return { kind, uuid, time: new Date(born).toISOString(), text: "", name: "", toolId: "", input: null, error: false, ...extra };
}
const said = (id: string, text: string) => entry("text", id, { text });
const task = (id: string, text: string) => entry("user", id, { text });
const call = (id: string, name: string, input: Record<string, unknown>) => entry("tool", id, { name, toolId: id, input });
const result = (id: string, text: string, error = false) => entry("result", `${id}r`, { toolId: id, text, error });

/** What each demo agent wrote, by the path of its conversation file. */
const steps: Record<string, ChatEntry[]> = {
  "demo-agent-running": [
    task("r0", "Find every caller of validateSession and check none of them relies on a token being valid at the moment it expires."),
    said("r1", "I'll start with where it is imported."),
    call("r2", "Grep", { pattern: "validateSession", path: `${root}/src` }),
    result("r2", "src/auth/session.ts\nsrc/api/middleware.ts\nsrc/api/refresh.ts"),
    call("r3", "Read", { file_path: `${root}/src/api/middleware.ts` }),
    result("r3", "1  const session = validateSession(token);"),
    said("r4", "The middleware only checks for null. Looking at the refresh path next."),
    call("r5", "Read", { file_path: `${root}/src/api/refresh.ts` }),
    result("r5", "1  if (token.expires < now()) return renew(token);"),
    said("r6", "`refresh.ts` has its own comparison with `<`. A token expiring now would be neither refreshed nor accepted."),
    call("r7", "Edit", { file_path: `${root}/src/api/refresh.ts`, old_string: "  if (token.expires < now()) return renew(token);", new_string: "  if (token.expires <= now()) return renew(token);" }),
    result("r7", "ok"),
    call("r8", "Bash", { command: "npm test -- refresh" }),
  ],
  "demo-agent-done": [
    task("d0", "Add a test for a token that expires exactly now."),
    call("d1", "Read", { file_path: `${root}/tests/login.test.ts` }),
    result("d1", "1  test('expired token', ...)"),
    said("d2", "The suite covers tokens in the past only. Adding the boundary case."),
    call("d3", "Edit", {
      file_path: `${root}/tests/login.test.ts`,
      old_string: "test('expired token', () => {\n  expect(validateSession(expired)).toBeNull();\n});",
      new_string: "test('expired token', () => {\n  expect(validateSession(expired)).toBeNull();\n});\n\ntest('token expiring now', () => {\n  const token = { user: 'ada', expires: now() };\n  expect(validateSession(token)).toBeNull();\n});",
    }),
    result("d3", "ok"),
    call("d4", "Write", { file_path: `${root}/tests/fixtures/tokens.ts`, content: "import { now } from '../../src/clock';\n\nexport const expiringNow = () => ({ user: 'ada', expires: now() });\n" }),
    result("d4", "ok"),
    call("d5", "Bash", { command: "npm test -- login" }),
    result("d5", "PASS tests/login.test.ts\n  5 passed"),
    said("d6", "Added the boundary test. All 5 tests pass."),
  ],
  "demo-agent-failed": [
    task("f0", "Run the whole test suite and report what fails."),
    call("f1", "Bash", { command: "npm test" }),
    result("f1", "Error: connect ECONNREFUSED 127.0.0.1:5432", true),
    said("f2", "The suite needs a database on port 5432 and none is running, so I could not run it."),
  ],
};

steps["demo-agent-docs"] = [
  task("s0", "Look up how long a session lives and where that is set."),
  call("s1", "Grep", { pattern: "expires", path: `${root}/src` }),
];

/** How long the resumed demo agent keeps working. */
const WOKEN_MS = 30_000;

/** The running agent's steps appear one by one. */
const seen = (path: string) => {
  const all = steps[path]?.length ?? 0;
  return path === "demo-agent-running" ? Math.min(all, 4 + Math.floor((Date.now() - born) / 2500)) : all;
};

export function demoChat(path: string, offset: number): ChatChunk {
  const end = Math.max(offset, seen(path));
  return { entries: (steps[path] ?? []).slice(offset, end), offset: end, skipped: false, start: offset };
}

export function demoSubAgents(transcript: string): SubAgent[] {
  if (transcript !== "demo-1") return [];
  // The test writer was sent a message after it had finished: at work again for a while.
  const woken = Date.now() - born < WOKEN_MS;
  const agent = (id: string, description: string, agentType: string, extra: Partial<SubAgent>): SubAgent => ({
    id,
    description,
    agentType,
    model: "claude-sonnet-5-5",
    status: "completed",
    startedAt: born - 200_000,
    endedAt: born - 90_000,
    tokens: 0,
    toolUses: 0,
    transcript: `demo-agent-${id}`,
    depth: 1,
    ...extra,
  });
  const calls = steps["demo-agent-running"].slice(0, seen("demo-agent-running")).filter((e) => e.kind === "tool").length;
  return [
    agent("running", "Check the callers of validateSession", "Explore", {
      toolUseId: "call-running",
      status: "running",
      startedAt: born - 48_000,
      endedAt: null,
      tokens: 18_400 + Math.floor((Date.now() - born) / 1000) * 210,
      toolUses: calls,
    }),
    agent("done", "Add a test for the expiry edge", "general-purpose", {
      toolUseId: "call-done",
      tokens: 42_300,
      toolUses: 4,
      ...(woken ? { status: "running" as const, startedAt: born - 6_000, resumedAt: born - 6_000, endedAt: null } : {}),
    }),
    agent("failed", "Run the whole test suite", "general-purpose", { toolUseId: "call-failed", status: "failed", model: "claude-haiku-5-5", startedAt: born - 300_000, endedAt: born - 288_000, tokens: 6_100, toolUses: 1 }),
    agent("docs", "Look up how sessions expire", "Explore", {
      toolUseId: "call-docs",
      status: "running",
      startedAt: born - 21_000,
      endedAt: null,
      tokens: 7_900 + Math.floor((Date.now() - born) / 1000) * 90,
      toolUses: 1,
    }),
  ];
}

// ---- a Codex run that makes a picture ------------------------------------------------------------

/** How long the demo run works before it ends. */
const RUN_MS = 16_000;
const picture = "C:/demo/agents/images/demo-1/run-1-1.png";

const run: AgentRun = {
  id: "run-1",
  agent: "codex",
  sessionId: "demo-1",
  pane: 1,
  prompt: "Make an illustration for the sign-in screen: a small padlock on a dark background.\nThen add it to the README.",
  cwd: root,
  mode: "edit",
  status: "running",
  startedAt: born - 9_000,
  endedAt: null,
  inputTokens: 0,
  outputTokens: 0,
  images: [],
  files: [],
  text: "",
  error: "",
  log: "C:/demo/agents/runs/run-1/events.jsonl",
};

const working: ChatEntry[] = [
  task("c0", run.prompt),
  said("c1", "I'll make the picture first, then link it from the README."),
  call("c2", "Bash", { command: "cat README.md" }),
  result("c2", "# Demo project"),
];
const ending: ChatEntry[] = [
  call("c3", "Edit", { file_path: `${root}/README.md` }),
  result("c3", ""),
  said("c4", "The illustration is ready and the README now shows it."),
];

/** What the demo conversation says about its agents: two back, three at work. */
export function demoAgentChat(): ChatEntry[] {
  const agent = (id: string, description: string, subagent_type: string) => call(id, "Agent", { description, subagent_type, prompt: description });
  return [
    task("m0", "check the edge cases, and make me an illustration for the sign-in screen"),
    said("m1", "Two helpers first: one writes the missing test, one runs the whole suite."),
    agent("call-done", "Add a test for the expiry edge", "general-purpose"),
    agent("call-failed", "Run the whole test suite", "general-purpose"),
    result("call-done", "Async agent launched successfully. agentId: done"),
    result("call-failed", "The suite needs a database on port 5432 and none is running.", true),
    task("m1b", "<task-notification>\n<task-id>done</task-id>\n<tool-use-id>call-done</tool-use-id>\n<status>completed</status>\n<summary>Agent \"Add a test for the expiry edge\" finished</summary>\n<result>Added the boundary test. All 5 tests pass.</result>\n</task-notification>"),
    said("m2", `The screen I am matching is saved at \`${root}/docs/mockup.png\`. Now the callers, the expiry rule and the picture.`),
    agent("call-running", "Check the callers of validateSession", "Explore"),
    agent("call-docs", "Look up how sessions expire", "Explore"),
    call("call-picture", "mcp__claude-terminal__agent_run", { agent: "codex", prompt: run.prompt, mode: "edit" }),
    result("call-picture", `Codex is working. Call agent_result with run "${run.id}" for the answer.`),
    call("call-again", "SendMessage", { to: "done", message: "Also cover a token that expired an hour ago." }),
    result("call-again", "Message delivered; the agent is working again."),
  ];
}

/** How far the run had got when it ended. */
let stoppedAfter = 0;
let began = born;

function demoRunRows(offset: number) {
  const age = Date.now() - began;
  if (run.status === "waiting" || run.status === "denied") {
    const asked = [task("c0", run.prompt)];
    if (run.status === "denied") asked.push(entry("note", "c6", { text: run.error, error: true }));
    return { entries: asked.slice(offset), offset: Math.max(offset, asked.length), done: run.status === "denied" };
  }
  const all =
    run.status === "running"
      ? working.slice(0, 2 + Math.floor(age / 3000))
      : run.status === "stopped"
        ? [...working.slice(0, stoppedAfter), entry("note", "c5", { text: "Stopped." })]
        : [...working, ...ending];
  return { entries: all.slice(offset), offset: Math.max(offset, all.length), done: run.status !== "running" };
}

// ---- Settings > Agents -------------------------------------------------------------------------

type State = "missing" | "outdated" | "signedOut" | "signedIn" | "connected" | "error";

type AgentMethods = Pick<
  Backend,
  | "agentsStatus"
  | "agentInstallPlan"
  | "agentInstall"
  | "agentLogin"
  | "agentLoginCancel"
  | "agentLogout"
  | "agentConnect"
  | "agentUsage"
  | "agentRuns"
  | "agentRunSince"
  | "agentStop"
  | "agentAnswer"
  | "onAgentAsk"
  | "onAgentRun"
>;

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Start in any state with `?codex=outdated` (or localStorage "demoCodex"). */
export function demoAgentMethods(): AgentMethods {
  const asked = new URLSearchParams(location.search).get("codex") ?? localStorage.getItem("demoCodex");
  const known: State[] = ["missing", "outdated", "signedOut", "signedIn", "connected", "error"];
  let state: State = known.find((s) => s === asked) ?? "missing";
  let cancelLogin: (() => void) | null = null;
  let told: (run: AgentRun) => void = () => {};

  const end = (status: AgentRun["status"]) => {
    if (run.status !== "running") return;
    stoppedAfter = demoRunRows(0).entries.length;
    Object.assign(run, { status, endedAt: Date.now() });
    if (status === "done") Object.assign(run, { inputTokens: 48_200, outputTokens: 2_140, images: [picture], files: [`${root}/README.md`] });
    told({ ...run });
  };
  const begin = () => {
    began = Date.now();
    run.status = "running";
    told({ ...run });
    window.setTimeout(() => end("done"), RUN_MS);
  };
  const refuse = (status: AgentRun["status"], why: string) => {
    Object.assign(run, { status, error: why, endedAt: Date.now() });
    told({ ...run });
  };
  /** Until the question is put, the demo has no run to show. */
  let put = true;
  // `?ask=read` or `?ask=edit` (or localStorage "demoAsk") starts with a question.
  const question = new URLSearchParams(location.search).get("ask") ?? localStorage.getItem("demoAsk");
  if (question === "read" || question === "edit") {
    put = false;
    run.status = "waiting";
    run.mode = question;
    run.prompt =
      question === "edit"
        ? `${run.prompt}\nKeep the file under 200 KB.\nUse the colours of the app.\nLeave the other images as they are.\nSay which lines of the README you changed.\nDo not touch anything outside the docs folder.`
        : "Look over the sign-in screen and say what reads badly.\nDo not change any file.";
  } else window.setTimeout(() => end("done"), RUN_MS);

  const status = (): AgentStatus => {
    const base = { id: "codex", name: "Codex", installed: true, version: "0.167.0", path: "codex", plan: null, connected: false };
    switch (state) {
      case "missing":
        return { ...base, installed: false, version: null, path: null, state: "missing", detail: "Codex is not installed on this computer." };
      case "outdated":
        return { ...base, version: "0.111.0", state: "outdated", detail: "This copy of Codex is too old to read its settings on this computer." };
      case "signedOut":
        return { ...base, state: "signedOut", detail: "Not signed in to Codex." };
      case "error":
        return { ...base, state: "error", detail: "Codex did not say whether it is signed in." };
      default:
        return { ...base, state: "signedIn", detail: "Signed in to Codex.", plan: "Plus", connected: state === "connected" };
    }
  };

  return {
    async agentsStatus() {
      await wait(250);
      return [status()];
    },
    async agentInstallPlan() {
      return {
        command: 'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://chatgpt.com/codex/install.ps1 | iex"',
        source: "https://chatgpt.com/codex/install.ps1",
        note: "Installs the Codex command line for this user only. Other copies on this computer are left as they are.",
      };
    },
    async agentInstall(_id, onLine) {
      for (const line of ["Source: https://chatgpt.com/codex/install.ps1", "Downloading Codex 0.167.0", "Checking the download", "Adding codex to your PATH", "Codex 0.167.0 is ready."]) {
        await wait(600);
        onLine(line);
      }
      state = "signedOut";
      return true;
    },
    agentLogin() {
      return new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(() => {
          state = "signedIn";
          resolve(true);
        }, 3000);
        cancelLogin = () => {
          window.clearTimeout(timer);
          resolve(false);
        };
      });
    },
    async agentLoginCancel() {
      cancelLogin?.();
    },
    async agentLogout() {
      state = "signedOut";
    },
    async agentConnect(_id, on) {
      state = on ? "connected" : "signedIn";
    },
    async agentUsage() {
      await wait(200);
      const hour = 3_600_000;
      return { plan: "Plus", primaryPercent: 34, primaryResetsAt: Date.now() + 2 * hour, weeklyPercent: 86, weeklyResetsAt: Date.now() + 71 * hour };
    },
    async agentRuns(sessionId) {
      return put && (!sessionId || sessionId === run.sessionId) ? [{ ...run }] : [];
    },
    async agentRunSince(_id, offset) {
      return demoRunRows(offset);
    },
    async agentStop() {
      await wait(600);
      if (run.status === "waiting") refuse("stopped", "It was stopped before it started.");
      end("stopped");
    },
    async agentAnswer(ask, allow) {
      await wait(500);
      if (ask !== run.id || run.status !== "waiting") throw "This run is no longer waiting for an answer.";
      if (allow) begin();
      else refuse("denied", "The user did not allow it.");
    },
    onAgentAsk(listener: (ask: AgentAsk) => void) {
      const { id, agent, prompt, mode, cwd, pane, sessionId } = run;
      window.setTimeout(() => {
        if (put || run.status !== "waiting") return;
        put = true;
        told({ ...run });
        listener({ ask: id, agent, prompt, mode, cwd, pane, sessionId });
      }, 3500);
    },
    onAgentRun(listener) {
      told = listener;
    },
  };
}
