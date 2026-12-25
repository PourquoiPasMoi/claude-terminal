/** Browser demo only: the runs the trace view shows without a backend. */

import type { TraceData, TraceSpan } from "./agenttrace";

type Extra = Partial<Pick<TraceSpan, "status" | "parentId" | "tokens" | "attempt">>;

function span(id: string, label: string, kind: TraceSpan["kind"], start: number, end: number, detail: string, extra: Extra = {}): TraceSpan {
  return { id, label, kind, start, end, detail, status: "ok", attempt: 1, ...extra };
}

/** Plan, read in parallel, hand a review to an agent, fail the tests, repair, retry, commit. */
const RUN: TraceSpan[] = [
  span("plan", "model.think", "model", 0, 740, "4 calls", { tokens: 1240 }),
  span("search", "Grep", "tool", 780, 1960, "12 matches"),
  span("read-session", "Read", "io", 1120, 1480, "session.ts", { status: "cached" }),
  span("read-token", "Read", "io", 1180, 1610, "token.ts"),
  span("reviewer", "agent.reviewer", "agent", 2000, 5400, "Review the token checks", { tokens: 4820 }),
  span("grep", "Grep", "tool", 2060, 2340, "9 matches", { parentId: "reviewer" }),
  span("review", "model.think", "model", 2380, 4900, "Two places compare with <.", { parentId: "reviewer", tokens: 3480 }),
  span("note", "Write", "io", 4940, 5320, "notes.md", { parentId: "reviewer" }),
  span("tests-1", "Bash", "tool", 5460, 7180, "Run the tests", { status: "error" }),
  span("repair", "model.step", "model", 7220, 8600, "3 calls", { tokens: 2110 }),
  span("tests-2", "Bash", "tool", 8640, 9900, "Run the tests", { attempt: 2 }),
  span("reply", "model.reply", "model", 9940, 10400, "All 42 tests pass.", { tokens: 380 }),
];

const EARLIER: TraceSpan[] = [
  span("m1", "model.think", "model", 0, 2100, "2 calls", { tokens: 960 }),
  span("g1", "Glob", "tool", 2150, 2450, "3 files"),
  span("r1", "Read", "io", 2500, 2900, "session.ts"),
  span("m2", "model.reply", "model", 2950, 7800, "Sessions are checked in one place.", { tokens: 640 }),
];

const AGENT: TraceSpan[] = [
  span("a1", "model.step", "model", 0, 3200, "1 call", { tokens: 2100 }),
  span("a2", "Grep", "tool", 3250, 3900, "3 files"),
  span("a3", "model.step", "model", 3950, 8400, "1 call", { tokens: 1800 }),
  span("a4", "Read", "io", 8450, 8900, "middleware.ts"),
  span("a5", "model.step", "model", 8950, 14_800, "1 call", { tokens: 2300 }),
  span("a6", "Edit", "io", 14_850, 15_400, "refresh.ts"),
  span("a7", "Bash", "tool", 15_450, 26_000, "npm test -- refresh"),
];

const born = Date.now();

export function demoTrace(transcript: string, turn?: number): TraceData {
  const data = (runId: string, title: string, spans: TraceSpan[], at: number, turns: number): TraceData => ({
    runId,
    title,
    model: "claude-sonnet-5-5",
    turn: at,
    turns,
    startedAt: born - 60_000,
    duration: spans.reduce((max, s) => Math.max(max, s.end), 0),
    live: false,
    spans,
  });
  // The agent the demo shows at work: its last command is still going.
  if (transcript === "demo-agent-running") {
    const now = AGENT[AGENT.length - 1].end + Date.now() - born;
    const spans = AGENT.map((s, i): TraceSpan => (i === AGENT.length - 1 ? { ...s, status: "running", end: now } : s));
    return { ...data("run_agent", "Check the callers of validateSession", spans, 0, 1), live: true };
  }
  if (transcript.startsWith("demo-agent")) return data("run_agent", "Check the callers of validateSession", AGENT, 0, 1);
  const runs: [string, string, TraceSpan[]][] = [
    ["run_2b90aa", "Where are sessions checked?", EARLIER],
    ["run_7c41f2", "Fix the token expiry bug and get the tests passing", RUN],
  ];
  const at = Math.min(turn ?? runs.length - 1, runs.length - 1);
  return data(...runs[at], at, runs.length);
}
