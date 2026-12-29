import type { Backend, HookEvent, LinkEvent, MapScan, Notice, NowReport, Peer, PeerSyncState, PlanDoc, PlanOp, QuestionDoc, QuestionOp, ProjectSync, SpawnOptions, SyncProgress, ToolReport } from "./backend";
import { demoAgentChat, demoAgentMethods, demoChat, demoSubAgents } from "./demoagents";
import { demoEditor, demoProjectFiles } from "./demofiles";
import { demoMap } from "./mapdemo";
import { demoChatFiles, demoCommands, demoMentions, demoSizes } from "./democomplete";

let demoPeers: Peer[] = [
  { id: "mac", name: "MacBook Air", os: "macOS", version: "0.43.0", paired: true, known: true, nearby: true, route: "lan", outdated: false },
  { id: "pc3", name: "Home PC", os: "Windows", version: "0.43.0", paired: false, known: true, nearby: false, route: "", outdated: false },
  { id: "pc2", name: "Office PC", os: "Windows", version: "0.43.0", paired: false, known: false, nearby: true, route: "", outdated: false },
  { id: "old", name: "Old laptop", os: "Windows", version: "0.42.0", paired: false, known: false, nearby: true, route: "", outdated: true },
];
const MIN = 60_000;
const peerState = (p: Partial<PeerSyncState> & { id: string; name: string }): PeerSyncState => ({
  online: true,
  has: true,
  older: false,
  manual: false,
  changed: 0,
  lastSync: 0,
  same: true,
  behind: "",
  heard: Date.now(),
  ...p,
});
// Projects kept in sync, one for each state the badge can show.
const demoSyncedProject = (name: string, extra: Partial<ProjectSync["status"]>, peers: PeerSyncState[]): ProjectSync => ({
  path: `C:/demo/${name}`,
  key: name,
  status: {
    at: Date.now(),
    with: ["MacBook Air"],
    pulled: 0,
    pushed: 0,
    removed: 0,
    conflicts: [],
    note: "",
    held: false,
    waiting: 0,
    computer: "Demo PC",
    changed: Date.now() - 95 * MIN,
    syncing: false,
    manual: false,
    peers,
    ...extra,
  },
});
let demoSynced: ProjectSync[] = [
  // This computer is behind.
  demoSyncedProject("project", { pulled: 3, pushed: 12 }, [
    peerState({ id: "mac", name: "MacBook Air", same: false, behind: "me", changed: Date.now() - 4 * MIN, lastSync: Date.now() - 62 * MIN }),
    peerState({ id: "pc3", name: "Home PC", online: false, same: false, changed: Date.now() - 3 * 24 * 60 * MIN, lastSync: Date.now() - 3 * 24 * 60 * MIN }),
  ]),
  // In sync.
  demoSyncedProject("site", { pushed: 2, changed: Date.now() - 50 * 60 * MIN }, [peerState({ id: "mac", name: "MacBook Air", changed: Date.now() - 52 * 60 * MIN, lastSync: Date.now() - 2 * MIN })]),
  // Syncing now.
  demoSyncedProject("docs", { syncing: true }, [peerState({ id: "mac", name: "MacBook Air", same: false, behind: "them", lastSync: Date.now() - 9 * MIN })]),
  // Another computer is behind.
  demoSyncedProject("api", { changed: Date.now() - 6 * MIN }, [peerState({ id: "mac", name: "MacBook Air", same: false, behind: "them", changed: Date.now() - 3 * 60 * MIN, lastSync: Date.now() - 3 * 60 * MIN })]),
  // The computer that has it is offline.
  demoSyncedProject("archive", {}, [peerState({ id: "mac", name: "MacBook Air", online: false, same: false, changed: Date.now() - 2 * 24 * 60 * MIN, lastSync: Date.now() - 2 * 24 * 60 * MIN })]),
  // A conflict, kept both versions, everything else in step.
  demoSyncedProject("notes", { conflicts: ["src/auth.ts", "README.md"], pulled: 4 }, [peerState({ id: "mac", name: "MacBook Air", changed: Date.now() - 20 * MIN, lastSync: Date.now() - 20 * MIN })]),
  // Many deletions wait for approval.
  demoSyncedProject("assets", { held: true, waiting: 42 }, [peerState({ id: "mac", name: "MacBook Air", changed: Date.now() - 30 * MIN, lastSync: Date.now() - 30 * MIN })]),
];
const demoApproved = new Set<string>();
let demoNotices: Notice[] = [
  { id: 5, at: Date.now() - 4 * MIN, kind: "newer-work", title: "MacBook Air has newer work on project", body: "This computer is behind. Press SYNC on project to bring MacBook Air's work here.", project: "C:/demo/project", action: "sync", read: false, tag: "behind:project|mac" },
  { id: 4, at: Date.now() - 38 * MIN, kind: "conflict", title: "project: 1 file changed on both computers", body: "src/auth.ts. The newer version was kept; the other is in the backups next to the project.", project: "C:/demo/project", action: "project", read: false, tag: "" },
  { id: 1, at: Date.now() - 26 * 60 * MIN, kind: "held", title: "project: deletions are waiting", body: "Many files were deleted on one computer. Nothing was removed on MacBook Air.", project: "C:/demo/project", action: "apply", read: true, tag: "" },
];
let demoNextNotice = 6;
let noticeListener: () => void = () => {};
let progressListener: (p: SyncProgress) => void = () => {};
const demoNotice = (n: Omit<Notice, "id" | "at" | "read">) => {
  const same = (o: Notice) => o.kind === n.kind && o.title === n.title && o.body === n.body && o.project === n.project && o.action === n.action;
  const count = demoNotices.filter(same).reduce((sum, o) => sum + (o.count ?? 1), 1);
  const rest = demoNotices.filter((o) => !same(o) && (!n.tag || o.tag !== n.tag));
  demoNotices = [{ ...n, id: demoNextNotice++, at: Date.now(), read: false, count }, ...rest].slice(0, 200);
  noticeListener();
};
let demoPast = false;
let linkListener: (event: LinkEvent) => void = () => {};
let demoPairDone: () => void = () => {};

const demoTools: ToolReport = {
  computer: "MacBook Air",
  os: "macOS",
  home: "/Users/me",
  items: [
    { key: "mcp:context7", kind: "mcp", name: "context7", state: "ready", note: "add it to Claude" },
    { key: "mcp:serena", kind: "mcp", name: "serena", state: "ready", note: "uv tool install serena, then add it to Claude" },
    { key: "mcp:codegraph", kind: "mcp", name: "codegraph", state: "needs", note: "installed by hand at /Users/me/tools/codegraph/bin/codegraph", config: { command: "codegraph", args: ["serve", "--mcp"] } },
    { key: "skill:web-design-sources", kind: "skill", name: "web-design-sources", state: "synced", note: "" },
    { key: "skill:project-log", kind: "skill", name: "project-log", state: "here", note: "" },
    { key: "plugin:floorplan@floorplan", kind: "plugin", name: "floorplan@floorplan", state: "failed", note: "claude plugin install failed: network error" },
  ],
};

/**
 * Browser-only stand-in for the Rust side. Every terminal plays a short fake
 * Claude session on a loop so themes can be designed without building the app.
 */
export function createBackend(): Backend {
  const encoder = new TextEncoder();
  let hookListener: (event: HookEvent) => void = () => {};
  const timers = new Map<number, number[]>();
  let nextId = 0;

  const root = "C:/demo/project";
  const chats = "C:/demo/chats";
  let pasted = 0;
  const reply =
    "The expiry check compared with < instead of <=, so a token that expired exactly now " +
    "was still accepted. I changed the comparison and added a note about it. ";
  const script: { at: number; out?: string; hook?: Omit<HookEvent, "session"> }[] = [
    { at: 600, out: "\x1b[1m> fix the failing login test\x1b[0m\r\n\r\n" },
    { at: 700, hook: { event: "UserPromptSubmit" } },
    { at: 900, hook: { event: "PostToolUse", tool: "Bash", detail: "Build the release", id: "bg1", background: true } },
    { at: 1200, hook: { event: "PostToolUse", tool: "Agent", detail: "Review the code", id: "bg2", background: true } },
    { at: 2600, out: "\x1b[38;5;208m●\x1b[0m I'll look at the test first.\r\n\r\n" },
    { at: 2900, hook: { event: "PreToolUse", tool: "Read", detail: `${root}/tests/login.test.ts` } },
    { at: 3000, out: "  \x1b[2mRead\x1b[0m tests/login.test.ts\r\n" },
    { at: 4500, hook: { event: "PostToolUse", tool: "Read" } },
    { at: 5200, hook: { event: "PreToolUse", tool: "Grep", detail: "validateSession" } },
    { at: 5300, out: "  \x1b[2mSearch\x1b[0m validateSession\r\n" },
    { at: 6800, hook: { event: "PostToolUse", tool: "Grep" } },
    {
      at: 7300,
      hook: {
        event: "PreToolUse",
        tool: "Edit",
        detail: `${root}/src/auth/session.ts`,
        file: `${root}/src/auth/session.ts`,
        id: "t1",
        work: {
          kind: "edit",
          edits: [
            {
              old: `export function validateSession(token: Token): Session | null {
  if (token.expires < now()) return null;
  return { user: token.user };`,
              new: `export function validateSession(token: Token): Session | null {
  // Expired from the exact moment it expires.
  if (token.expires <= now()) return null;
  return { user: token.user };`,
            },
          ],
        },
      },
    },
    {
      at: 7400,
      out:
        "  \x1b[2mEdit\x1b[0m src/auth/session.ts\r\n" +
        "    \x1b[31m- if (token.expires < now) return null\x1b[0m\r\n" +
        "    \x1b[32m+ if (token.expires <= now) return null\x1b[0m\r\n",
    },
    { at: 8800, hook: { event: "PostToolUse", tool: "Edit", file: `${root}/src/auth/session.ts`, id: "t1" } },
    {
      at: 9000,
      hook: {
        event: "PreToolUse",
        tool: "Write",
        detail: `${root}/docs/expiry-note.md`,
        file: `${root}/docs/expiry-note.md`,
        fresh: true,
        id: "t2",
        work: {
          kind: "write",
          text: [
            "# Session expiry",
            "",
            "A token is invalid from the exact moment it expires.",
            "",
            "- `expires` is compared with `<=`",
            "- the login test covers the edge case",
            "",
          ].join("\n"),
        },
      },
    },
    { at: 9100, out: "  \x1b[2mWrite\x1b[0m docs/expiry-note.md\r\n" },
    { at: 10200, hook: { event: "PostToolUse", tool: "Write", file: `${root}/docs/expiry-note.md`, id: "t2" } },
    { at: 10600, hook: { event: "Notification", detail: "Claude needs your permission to use Bash" } },
    { at: 10700, out: "\r\n  \x1b[33mAllow\x1b[0m npm test -- login ?  \x1b[2m(demo answers yes)\x1b[0m\r\n" },
    {
      at: 13000,
      hook: {
        event: "PreToolUse",
        tool: "Bash",
        detail: "npm test -- login",
        id: "t3",
        work: { kind: "bash", text: "npm test -- login" },
      },
    },
    { at: 13100, out: "  \x1b[2mRun\x1b[0m npm test -- login\r\n" },
    { at: 15200, out: "    \x1b[32m✓\x1b[0m 12 tests passed\r\n\r\n" },
    {
      at: 15300,
      hook: {
        event: "PostToolUse",
        tool: "Bash",
        id: "t3",
        work: {
          kind: "output",
          text: [
            "> demo@1.0.0 test",
            "> vitest run login",
            "",
            " ✓ tests/login.test.ts (12)",
            "",
            " Test Files  1 passed (1)",
            "      Tests  12 passed (12)",
          ].join("\n"),
        },
      },
    },
    { at: 16000, out: "\x1b[38;5;208m●\x1b[0m " },
    // The reply streams in over a few seconds, like the real thing.
    ...Array.from({ length: 30 }, (_, i) => ({
      at: 16100 + i * 110,
      out: reply.repeat(8).slice(i * 42, i * 42 + 42),
    })),
    { at: 19600, out: "\r\n\r\n" },
    { at: 19700, hook: { event: "Stop" } },
    // A walk through the app's own files, for the MAP view's live activity.
    ...mapWalk(root, 20100),
  ];
  const loopLength = 27500;

  function stop(id: number): void {
    timers.get(id)?.forEach((t) => window.clearTimeout(t));
    timers.delete(id);
  }

  function play(id: number, options: SpawnOptions): void {
    const mine: number[] = [];
    timers.set(id, mine);
    for (const step of script) {
      mine.push(
        window.setTimeout(() => {
          if (step.out) options.onData(encoder.encode(step.out));
          // A reopened conversation keeps its own file, as the CLI does.
          const args = options.args ?? [];
          const transcript = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "demo-1";
          if (step.hook) hookListener({ session: id, transcript, ...step.hook });
        }, step.at),
      );
    }
    mine.push(window.setTimeout(() => play(id, options), loopLength));
  }

  const sample = demoProjectFiles(root);

  return {
    demo: true,

    async spawn(options) {
      const id = ++nextId;
      options.onData(
        encoder.encode(
          "\x1b[2mDEMO MODE - this is a recorded loop, not a real Claude session.\r\n" +
            "Run the desktop app to talk to Claude.\x1b[0m\r\n\r\n",
        ),
      );
      // A chat sits idle; the recorded loop is work on the demo project.
      if (options.cwd !== chats) play(id, options);
      return id;
    },
    write() {},
    resize() {},
    async kill(id) {
      stop(id);
    },
    async spawnShell(options) {
      options.onData(encoder.encode("\x1b[2mDEMO MODE - your own command line runs here in the desktop app.\x1b[0m\r\n\r\n> "));
      return ++nextId;
    },
    async webOpen() {},
    async webPlace() {},
    async webDo() {},
    async webClose() {},
    onWebPage() {},
    onWebTitle() {},
    onHook(listener) {
      hookListener = listener;
    },
    onFileDrop() {},
    onFileDrag() {},
    async defaultCwd() {
      return root;
    },
    async chatsDir() {
      return chats;
    },
    async chatProjectPlan() {
      return {
        name: "Plan a long weekend away",
        parent: "C:/demo",
        suggestions: [{ path: "C:/demo/weekend-planner", made: true }],
        files: [{ name: "itinerary", dir: true }, { name: "packing-list.md", dir: false }],
      };
    },
    async chatProjectMake(_id, folder) {
      return { cwd: folder, transcript: `${folder}/chat.jsonl`, offsets: [], moved: [], warnings: [] };
    },
    async pickFolder() {
      return null;
    },
    async usage() {
      const totals = { input: 1200, output: 48_000, cacheWrite: 210_000, cacheRead: 3_400_000, unpriced: 0 };
      return {
        contextTokens: 86_400,
        contextLimit: 1_000_000,
        model: "claude-opus-5-5",
        effort: "medium",
        session: { ...totals, cost: 0.42 },
        project: { ...totals, cost: 12.8 },
        sessions: 9,
      };
    },
    async bili() {
      return null;
    },
    async readFile(path) {
      if (/\/agents\/images\/|mockup\.png$/.test(path)) {
        const art = path.endsWith("mockup.png")
          ? '<rect width="960" height="600" fill="#201f1d"/><rect x="280" y="90" width="400" height="420" rx="6" fill="#2c2a27"/><rect x="330" y="150" width="190" height="22" fill="#e9e4da"/><rect x="330" y="220" width="300" height="46" rx="4" fill="#3a3733"/><rect x="330" y="286" width="300" height="46" rx="4" fill="#3a3733"/><rect x="330" y="370" width="300" height="48" rx="4" fill="#c96f4a"/>'
          : '<rect width="960" height="720" fill="#16191f"/><path d="M390 330v-60a90 90 0 0 1 180 0v60" fill="none" stroke="#9aa6b8" stroke-width="34"/><rect x="340" y="330" width="280" height="220" rx="12" fill="#d9a441"/><circle cx="480" cy="420" r="30" fill="#16191f"/><rect x="466" y="430" width="28" height="70" fill="#16191f"/>';
        const size = path.endsWith("mockup.png") ? 'width="960" height="600"' : 'width="960" height="720"';
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${size}>${art}</svg>`;
        return { kind: "image", text: "", data: `data:image/svg+xml;base64,${btoa(svg)}`, size: svg.length, truncated: false };
      }
      if (/\.png$/.test(path)) {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#031"/><rect x="10" y="10" width="90" height="8" fill="#3f8"/><rect x="10" y="26" width="130" height="5" fill="#3f8" opacity=".5"/><rect x="10" y="38" width="110" height="5" fill="#3f8" opacity=".5"/></svg>';
        return { kind: "image", text: "", data: `data:image/svg+xml;base64,${btoa(svg)}`, size: svg.length, truncated: false };
      }
      const text = sample[path] ?? "(demo file)\n";
      if (path.endsWith(".svg")) return { kind: "image", text: "", data: `data:image/svg+xml;base64,${btoa(text)}`, size: text.length, truncated: false };
      return { kind: "text", text, data: "", size: text.length, truncated: false };
    },
    ...demoEditor(root, sample),
    async listDir(path) {
      const tree: Record<string, [string, boolean][]> = {
        [root]: [["assets", true], ["data", true], ["docs", true], ["src", true], ["tests", true], ["Cargo.toml", false], ["config.yaml", false], ["index.html", false], ["package.json", false], ["README.md", false]],
        [`${root}/assets`]: [["logo.svg", false]],
        [`${root}/data`]: [["users.csv", false]],
        [`${root}/docs`]: [["expiry-note.md", false]],
        [`${root}/src`]: [["auth", true], ["clock.ts", false], ["index.ts", false], ["server.rs", false]],
        [`${root}/src/auth`]: [["session.ts", false], ["token.ts", false]],
        [`${root}/tests`]: [["login.test.ts", false]],
      };
      const key = path.replaceAll("\\", "/").replace(/\/$/, "");
      return (tree[key] ?? []).map(([name, dir]) => ({ name, dir, path: `${key}/${name}`, size: dir ? 0 : 1200 }));
    },
    async openSessions() {
      return [];
    },
    async outsideReadsBlocked() {
      return false;
    },
    async allowOutsideReads() {},
    async listSessions(cwd) {
      const hour = 3_600_000;
      const now = Date.now();
      if (cwd === chats) {
        return [
          { id: "chat-1", path: "chat-1", title: "Explain DNS in plain words", modified: now - 1.5 * hour, prompts: 3, source: "cli" as const },
          { id: "chat-2", path: "chat-2", title: "Plan a long weekend away", modified: now - 20 * hour, prompts: 8, source: "cli" as const },
          { id: "chat-3", path: "chat-3", title: "Gift ideas for a ten year old", modified: now - 100 * hour, prompts: 2, source: "cli" as const },
        ];
      }
      return [
        { id: "demo-1", path: "demo-1", title: "Fix the failing login test", modified: now - 0.2 * hour, prompts: 4, source: "cli" as const },
        { id: "demo-2", path: "demo-2", title: "Add rate limiting to the API", modified: now - 26 * hour, prompts: 11, source: "desktop" as const },
        { id: "demo-3", path: "demo-3", title: "Write the README", modified: now - 80 * hour, prompts: 2, source: "cli" as const },
      ];
    },
    async planUsage() {
      const day = 86_400_000;
      return {
        plan: "max",
        fetchedAt: Date.now(),
        stale: false,
        note: null,
        limits: [
          { label: "5-hour limit", used: 26, resetsAt: new Date(Date.now() + 0.1 * day).toISOString(), warn: false },
          { label: "Weekly · all models", used: 71, resetsAt: new Date(Date.now() + 2 * day).toISOString(), warn: false },
          { label: "Weekly · Fable", used: 87, resetsAt: new Date(Date.now() + 2 * day).toISOString(), warn: true },
        ],
      };
    },
    async contextInfo() {
      return {
        memory: [{ path: "~/.claude/CLAUDE.md", bytes: 2400 }],
        mcp: [{ name: "codegraph", scope: "user" }],
      };
    },
    async deleteSession() {
      /* nothing on disk in the demo */
    },
    async readSession() {
      return {
        truncated: false,
        turns: [
          { role: "user", text: "fix the failing login test", time: "" },
          { role: "assistant", text: "I'll look at the test first.", time: "" },
          { role: "tool", text: `Read  ${root}/tests/login.test.ts`, time: "" },
          { role: "tool", text: `Edit  ${root}/src/auth/session.ts`, time: "" },
          { role: "assistant", text: reply.trim(), time: "" },
        ],
      };
    },
    async visionSince(_path, offset) {
      if (offset > 0) return { items: [], calls: [], offset };
      const svg = (fill: string, text: string) =>
        "data:image/svg+xml;base64," +
        btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="${fill}"/><rect x="20" y="20" width="280" height="24" fill="#fff" opacity=".7"/><rect x="20" y="60" width="180" height="110" fill="#fff" opacity=".35"/><text x="220" y="120" font-size="22" fill="#fff">${text}</text></svg>`);
      return {
        offset: 1,
        calls: [{ id: "s1", name: "mcp__chrome__take_screenshot", target: "localhost:3000" }, { id: "r1", name: "Read", target: `${root}/docs/mockup.png` }],
        items: [
          { uuid: "v1", kind: "tool" as const, toolId: "r1", time: new Date(Date.now() - 60_000).toISOString(), data: svg("#3a6ea5", "mockup") },
          { uuid: "v2", kind: "tool" as const, toolId: "s1", time: new Date().toISOString(), data: svg("#7a3a8a", "site") },
        ],
      };
    },
    async chatBefore(_path, before) {
      return { entries: [], offset: before, skipped: false, start: 0 };
    },
    async subAgents(transcript) {
      return demoSubAgents(transcript);
    },
    ...demoAgentMethods(),
    async chatSince(path, offset, agent) {
      if (agent) return demoChat(path, offset);
      if (offset > 0) return { entries: [], offset, skipped: false, start: offset };
      // A few seconds apart, so commands and thoughts show how long they took.
      const e = (kind: "user" | "text" | "tool" | "result" | "thought", uuid: string, extra: object) => ({
        kind, uuid, time: new Date(Date.now() - 600_000 + Number(uuid) * 3_200).toISOString(), text: "", name: "", toolId: "", input: null as Record<string, unknown> | null, error: false, ...extra,
      });
      return {
        offset: 1,
        skipped: false,
        start: 0,
        entries: [
          e("user", "1", { text: "fix the failing login test" }),
          e("text", "2", { text: "I'll look at the test first, then the **session** check in `session.ts`." }),
          e("thought", "2.5", { text: "The test names an expired token, so the comparison in `session.ts` is the first suspect.\nRead the test, then search for every place that compares `expires`." }),
          e("tool", "3", { name: "Read", toolId: "r1", input: { file_path: `${root}/tests/login.test.ts` } }),
          e("result", "4", { toolId: "r1", text: "12\timport { validateSession } from \"../src/auth/session\";\n13\t\n14\t// The token expires at this very moment.\n15\ttest(\"expired token\", () => {\n16\t  const token = { user: \"ada\", expires: now() };\n17\t  expect(validateSession(token)).toBeNull();\n18\t});" }),
          e("tool", "4.1", { name: "Grep", toolId: "g1", input: { pattern: "expires\\s*<", path: `${root}/src` } }),
          e("result", "4.2", { toolId: "g1", text: "src/auth/session.ts:2:  if (token.expires < now()) return null;" }),
          e("tool", "4.3", { name: "WebSearch", toolId: "w1", input: { query: "JWT exp claim boundary is it inclusive" } }),
          e("result", "4.4", { toolId: "w1", text: 'Web search results\n\nLinks: [{"title":"RFC 7519, section 4.1.4","url":"https://www.rfc-editor.org/rfc/rfc7519"},{"title":"Token expiry at the boundary","url":"https://example.com/expiry"}]' }),
          e("tool", "5", { name: "Edit", toolId: "e1", input: { file_path: `${root}/src/auth/session.ts`, old_string: "  if (token.expires < now()) return null;", new_string: "  if (token.expires <= now()) return null;" } }),
          e("result", "6", { toolId: "e1", text: "ok", detail: [{ old: 1, new: 1, lines: [" export function validateSession(token: Token): Session | null {", "-  if (token.expires < now()) return null;", "+  if (token.expires <= now()) return null;", "   return { user: token.user };"] }] }),
          e("tool", "6.1", { name: "Bash", toolId: "b0", input: { command: "npm test -- login" } }),
          e("result", "6.2", { toolId: "b0", error: true, text: "Exit code 1\n> demo@1.0.0 test\n> vitest run login\n\n \u2717 tests/login.test.ts > expired token\n   expected null, received { user: 'ada' }" }),
          e("tool", "7", { name: "Bash", toolId: "b1", input: { command: "npm test" } }),
          e("result", "8", { toolId: "b1", text: "PASS tests/login.test.ts\n  4 passed" }),
          e("text", "9", { text: "Fixed. The check used `<` where an expired token needs `<=`.\n\n- one line changed\n- all 4 tests pass" }),
          e("user", "10", { text: 'make the release\n<pasted_content id="p1">\nnode scripts/release.mjs notes/v1.md\nwhat it printed last time\n</pasted_content id="p1">\n/tmp/claude-terminal/pasted/image-1.png' }),
          e("tool", "11", { name: "Bash", toolId: "b2", input: { command: 'cd "/Users/me/project"; git status --short' } }),
          e("result", "12", { toolId: "b2", text: "M src/auth/session.ts" }),
          e("tool", "13", { name: "Bash", toolId: "b3", input: { command: "cd /Users/me/project && npx tsc --noEmit -p ." } }),
          e("result", "14", { toolId: "b3", text: "" }),
          e("tool", "15", { name: "Read", toolId: "r2", input: { file_path: `${root}/src/clock.ts` } }),
          e("result", "16", { toolId: "r2", text: "1 x" }),
          e("tool", "17", { name: "Bash", toolId: "b4", input: { command: "node scripts/release.mjs notes/v1.md", run_in_background: true } }),
          e("result", "18", { toolId: "b4", text: "Command running in background with ID: abc" }),
          e("user", "19", { text: '<task-notification>\n<task-id>abc</task-id>\n<tool-use-id>b4</tool-use-id>\n<status>completed</status>\n<summary>Background command "cd \"/Users/me/project\"; export X=1; node scripts/release.mjs notes/v1.md 2>&1 | tail -4" completed (exit code 0)</summary>\n</task-notification>' }),
          e("user", "20", { text: '/code-review high @src/auth/session.ts and @"docs/release plan.md"' }),
          ...demoAgentChat(),
        ],
      };
    },
    async revealFile() {},
    async openPath() {},
    async openTerminal() {},
    async saveImage() {
      return `${root}/pasted-${++pasted}.png`;
    },
    async claudeCommands(_cwd, mcp) {
      await new Promise((r) => setTimeout(r, 120));
      return demoCommands(mcp);
    },
    async mentionFiles(cwd) {
      return { paths: cwd === chats ? demoChatFiles : demoMentions, truncated: false };
    },
    async describePaths(paths) {
      return paths.map((path) => {
        const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
        const dir = !/\.[A-Za-z0-9]{1,8}$/.test(name);
        return { path, name, dir, size: dir ? 0 : (demoSizes.get(path) ?? 18_432) };
      });
    },
    async saveDropped(bytes, name) {
      const path = `C:/demo/pasted/${name}`;
      demoSizes.set(path, bytes.length);
      return path;
    },
    async dropPaths(files) {
      // Stand-in for the real paths: files outside the demo project.
      return files.map((f) => {
        const path = `C:/demo/downloads/${f.name}`;
        demoSizes.set(path, f.size);
        return path;
      });
    },
    async listCommands() {
      return [
        { name: "deploy", description: "Build and deploy the site to staging", scope: "project", kind: "command" },
        { name: "humanizer", description: "Rewrite text so it reads like a person wrote it", scope: "user", kind: "skill" },
      ];
    },
    async searchSessions(cwds, query) {
      const q = query.toLowerCase();
      const all = await this.listSessions(root);
      if (cwds.includes(chats)) all.push(...(await this.listSessions(chats)));
      return all
        .filter((s) => s.title.toLowerCase().includes(q) || "the login test was failing".includes(q))
        .map((session) => {
          const snippet = `…we found why the login test was failing: ${session.title.toLowerCase()}`;
          const at = snippet.toLowerCase().indexOf(q);
          return { cwd: session.id.startsWith("chat-") ? chats : root, session, snippet, start: Math.max(0, at), end: at < 0 ? 0 : at + q.length, matches: 1 };
        });
    },
    async mapScan(_root, index) {
      await new Promise((r) => setTimeout(r, index ? 900 : 300));
      const extra = localStorage.getItem("demoMapBuilt") === "1";
      localStorage.setItem("demoMapBuilt", "1");
      return demoMap(extra) as MapScan;
    },
    async planLoad() {
      return demoPlans;
    },
    async planChange(_root, op) {
      demoPlans = demoPlanOp(demoPlans, op);
      return demoPlans;
    },
    async planConfigure() {},
    onPlanChanged() {},
    async questionsLoad() {
      return demoQuestions;
    },
    async questionsChange(_root, op) {
      demoQuestions = demoQuestionOp(demoQuestions, op);
      return demoQuestions;
    },
    onQuestionsChanged() {},
    async mapLoad(r) {
      return localStorage.getItem(`demoMap:${r}`);
    },
    async mapSave(r, data) {
      localStorage.setItem(`demoMap:${r}`, data);
    },
    async gitStatus() {
      return {
        repo: true,
        root,
        branch: "main",
        upstream: "origin/main",
        ahead: 1,
        behind: 0,
        files: [
          { path: "src/auth/session.ts", full: `${root}/src/auth/session.ts`, orig: null, index: " ", work: "M" },
          { path: "docs/expiry-note.md", full: `${root}/docs/expiry-note.md`, orig: null, index: "?", work: "?" },
        ],
      };
    },
    async gitDiff(_root, path) {
      return `diff --git a/${path} b/${path}\n@@ -1,4 +1,4 @@\n export function validateSession(token: Token): Session | null {\n-  if (token.expires < now()) return null;\n+  if (token.expires <= now()) return null;\n   return { user: token.user };\n }\n`;
    },
    async gitCommit() {
      return "[main 1a2b3c4] demo commit";
    },
    async gitDiscard() {},
    async usageHistory() {
      const rows = [];
      const now = Date.now();
      for (let d = 0; d < 40; d++) {
        const hour = new Date(now - d * 86_400_000).toISOString().slice(0, 13);
        rows.push({ cwd: root, hour, model: "claude-opus-5-5", cost: Math.abs(Math.sin(d)) * 6, output: 40_000 });
        if (d % 3 === 0)
          rows.push({ cwd: "C:/projects/site", hour, model: "claude-sonnet-5-5", cost: Math.abs(Math.cos(d)) * 3, output: 9000 });
      }
      return rows;
    },
    async githubAccounts() {
      return [];
    },
    async githubRepo(): Promise<never> {
      throw "local-only";
    },
    async githubTree() {
      return [];
    },
    async githubFile() {
      return "";
    },
    async githubReadme() {
      return "";
    },
    async githubRender(_cwd: string, text: string) {
      return `<pre>${text.replace(/</g, "&lt;")}</pre>`;
    },
    async openUrl() {},
    async gitTree() {
      return [];
    },
    async gitOverview(): Promise<never> {
      throw "not-a-repo";
    },
    async sessionTime() {
      return 0;
    },
    async windowShown() {
      return true;
    },
    async usagePeers() {
      return [];
    },
    async projectStats() {
      const now = Date.now();
      const hour = 3_600_000;
      const sessions = [
        { id: "demo-1", cost: 2.1, output: 40_000, active: 0.8 * hour, first: now - hour, last: now - 0.2 * hour, source: "cli" as const },
        { id: "demo-2", cost: 6.4, output: 90_000, active: 2.5 * hour, first: now - 30 * hour, last: now - 26 * hour, source: "desktop" as const },
        { id: "demo-3", cost: 0.9, output: 12_000, active: 0.3 * hour, first: now - 81 * hour, last: now - 80 * hour, source: "cli" as const },
      ];
      return [
        { cwd: root, exists: true, cost: 9.4, output: 142_000, active: 3.6 * hour, first: now - 81 * hour, last: now - 0.2 * hour, desktop: 1, sessions },
        ...["docs", "api", "archive", "notes", "assets"].map((name, i) => ({ cwd: `C:/demo/${name}`, exists: true, cost: 1 + i, output: 10_000, active: 0.5 * hour, first: now - (100 + i) * hour, last: now - (10 + i * 5) * hour, desktop: 0, sessions: [] })),
        { cwd: "C:/projects/site", exists: true, cost: 3.2, output: 30_000, active: 1.2 * hour, first: now - 200 * hour, last: now - 50 * hour, desktop: 0, sessions: [] },
      ];
    },
    async saveText() {
      return null;
    },
    async attention() {},
    trayState() {},
    onTray() {},
    async autostartGet() {
      return [false, false] as [boolean, boolean];
    },
    async autostartSet() {},
    hideToTray() {},
    quit() {},
    restartApp() {
      location.reload();
    },
    onCloseRequested() {},
    async hostname() {
      return "Demo PC";
    },
    async netsyncStart() {
      return "demo";
    },
    async netsyncStop() {},
    async netsyncPeers() {
      return demoPeers;
    },
    async linkPair(id: string) {
      const peer = demoPeers.find((p) => p.id === id);
      if (!peer) return;
      linkListener({ type: "pair", id, name: peer.name, os: peer.os, code: "482 915", incoming: false });
      await new Promise<void>((done) => (demoPairDone = done));
    },
    async linkPairAnswer(id: string, yes: boolean) {
      const peer = demoPeers.find((p) => p.id === id);
      window.setTimeout(() => {
        if (yes && peer) demoPeers = demoPeers.map((p) => (p.id === id ? { ...p, known: true, paired: true, route: "lan" as const } : p));
        linkListener({ type: "pair-done", id, ok: yes, name: peer?.name, reason: yes ? undefined : "Cancelled. Nothing was connected." });
        linkListener({ type: "changed" });
        demoPairDone();
      }, yes ? 1200 : 0);
    },
    async linkForget(id: string) {
      demoPeers = demoPeers.map((p) => (p.id === id ? { ...p, known: false, paired: false, route: "" as const } : p)).filter((p) => p.nearby);
      linkListener({ type: "changed" });
    },
    async linkInviteStart() {
      return "K7QF-2M9X-PD4T";
    },
    async linkInviteStop() {},
    async linkInviteJoin(code: string) {
      await new Promise((done) => window.setTimeout(done, 900));
      if (code.replace(/[^a-z0-9]/gi, "").length !== 12) throw "That is not an invite code: it has 12 letters and digits.";
      demoPeers = [...demoPeers, { id: "far", name: "Studio iMac", os: "macOS", version: "0.43.0", paired: true, known: true, nearby: false, route: "direct", outdated: false }];
      linkListener({ type: "changed" });
      return "Studio iMac";
    },
    onLink(listener: (event: LinkEvent) => void) {
      linkListener = listener;
    },
    async projectSetupPlan() {
      return ["npm ci", "cargo fetch (in src-tauri)"];
    },
    async projectSetup() {
      return [
        { label: "npm ci", ok: true, note: "" },
        { label: "cargo fetch (in src-tauri)", ok: true, note: "" },
      ];
    },
    onSetupProgress() {},
    async learnConfigure() {},
    async learnPastCount(): Promise<[number, number]> {
      return [60, 21];
    },
    async learnPast(on: boolean) {
      demoPast = on;
    },
    async learnPastOn() {
      return demoPast;
    },
    async learnRun() {
      return { reviewed: "project", changed: 2, waiting: 0, said: "Saved the login fix and the token check decision to projects/project.md.", failed: false };
    },
    async filesyncList() {
      return demoSynced;
    },
    async filesyncSet(path: string, on: boolean) {
      const key = (path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path).toLowerCase().replace(/[^a-z0-9]/g, "");
      demoSynced = demoSynced.filter((p) => p.key !== key);
      if (on) {
        demoSynced = [
          ...demoSynced,
          {
            path,
            key,
            status: { at: Date.now(), with: ["MacBook Air"], pulled: 0, pushed: 0, removed: 0, conflicts: [], note: "", held: false, waiting: 0, computer: "Demo PC", changed: Date.now(), syncing: false, manual: false, peers: [peerState({ id: "mac", name: "MacBook Air", lastSync: Date.now() })] },
          },
        ];
      }
      return demoSynced;
    },
    async filesyncAllow(key: string) {
      demoApproved.add(key);
    },
    async filesyncDismiss(key: string) {
      demoSynced = demoSynced.map((p) => (p.key === key ? { ...p, status: { ...p.status, conflicts: [] } } : p));
    },
    async filesyncBackups(path: string) {
      return `${path}/../.claude-terminal-backups`;
    },
    async filesyncRun() {
      demoSynced = demoSynced.map((p) => ({ ...p, status: { ...p.status, at: Date.now() } }));
      return demoSynced;
    },
    async filesyncConfigure(manual: boolean) {
      demoSynced = demoSynced.map((p) => ({ ...p, status: { ...p.status, manual } }));
    },
    async projectSyncNow(path: string): Promise<NowReport> {
      const key = (path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path).toLowerCase().replace(/[^a-z0-9]/g, "");
      const wait = (ms: number) => new Promise<void>((done) => window.setTimeout(done, ms));
      progressListener({ key, peer: "MacBook Air", stage: "files" });
      await wait(1100);
      progressListener({ key, peer: "MacBook Air", stage: "chats" });
      await wait(900);
      // The round brought a conflict (both versions kept), and many deletions wait for approval
      // (unless the owner just approved them).
      const hold = !demoApproved.delete(key);
      demoSynced = demoSynced.map((p) =>
        p.key === key
          ? {
              ...p,
              status: {
                ...p.status,
                at: Date.now(),
                syncing: false,
                conflicts: [...new Set([...p.status.conflicts, "src/auth.ts"])],
                held: hold,
                waiting: hold ? 12 : 0,
                peers: p.status.peers.map((x) => (x.online ? { ...x, same: true, behind: "" as const, lastSync: Date.now() } : x)),
              },
            }
          : p,
      );
      const report: NowReport = {
        key,
        project: path,
        started: Date.now() - 2000,
        finished: Date.now(),
        computers: [{ id: "mac", name: "MacBook Air", filesIn: 7, filesOut: 2, removed: 0, chatsIn: 2, chatsOut: 1, bytesIn: 412_000, bytesOut: 38_000, conflicts: ["src/auth.ts"], held: hold, problems: [], older: false }],
        offline: ["Home PC"],
      };
      progressListener({ key, peer: "", stage: "done" });
      return report;
    },
    onFilesyncProgress(listener: (p: SyncProgress) => void) {
      progressListener = listener;
    },
    async noticesList() {
      return demoNotices;
    },
    async noticesPost(spec) {
      demoNotice({ kind: spec.kind, title: spec.title, body: spec.body ?? "", project: spec.project ?? "", action: spec.action ?? "", tag: spec.tag ?? "" });
    },
    async noticesRead(ids: number[]) {
      demoNotices = demoNotices.map((n) => (!ids.length || ids.includes(n.id) ? { ...n, read: true } : n));
      noticeListener();
    },
    async noticesClear() {
      demoNotices = [];
      noticeListener();
    },
    onNoticesChanged(listener: () => void) {
      noticeListener = listener;
    },
    onFilesyncChanged() {},
    async netsyncRemoteIndex() {
      const now = Date.now();
      return {
        name: "MacBook Air",
        os: "macOS",
        projects: [
          {
            dir: "-Users-me-claude-terminal",
            cwd: "/Users/me/claude-terminal",
            folder: "claude-terminal",
            sessions: [
              { id: "m1", path: "m1", title: "Fix the full screen button", modified: now - 60_000, prompts: 6, source: "cli" as const },
              { id: "m2", path: "m2", title: "Mac tray icon", modified: now - 5 * 3_600_000, prompts: 3, source: "cli" as const },
            ],
          },
        ],
      };
    },
    async netsyncSync() {
      return { computers: 1, files: 0, bytes: 0, errors: [] };
    },
    async netsyncAllowFirewall() {},
    async netsyncTree() {
      return { files: 1240, bytes: 38_000_000 };
    },
    async netsyncGetProject() {
      return { copied: 1240, skipped: 0, bytes: 38_000_000, errors: [], stopped: false };
    },
    async netsyncStopCopy() {},
    onNetProgress() {
      return () => {};
    },
    async brainConfigure(_enabled: boolean, dir: string) {
      return { dir: dir || "/Users/me/.claude-terminal/brain", default: "/Users/me/.claude-terminal/brain", notes: 12 };
    },
    async brainSync() {
      return { pulled: 0, pushed: 0, errors: [] };
    },
    async toolsyncCheck() {
      return demoTools;
    },
    async toolsyncInstall(_id: string, keys: string[]) {
      demoTools.items = demoTools.items.map((i) => (keys.includes(i.key) ? { ...i, state: "synced" as const, note: "" } : i));
      return demoTools;
    },
    async toolsyncForget() {},
    async toolsyncSetupDir() {
      return "/Users/me/.claude-terminal/tool-setup";
    },
    async netsyncFetch() {
      return "demo-1";
    },
    async storageInfo() {
      return { link: "~/.claude/projects", target: "~/.claude/projects", moved: false, available: true, bytes: 48_000_000 };
    },
    async storageMove(folder) {
      return `${folder}/claude-projects`;
    },
    async appVersion() {
      return "demo";
    },
    async checkUpdate() {
      return { update: null, newest: "demo", current: "demo" };
    },
    async openReleases() {},
    async installUpdate() {
      throw new Error("Updates only work in the desktop app.");
    },
    minimize() {},
    toggleMaximize() {},
    async toggleFullscreen() {
      return false;
    },
    close() {},
  };
}

/** Reads and edits across the demo map's files, a second apart, ending with Stop. */
function mapWalk(root: string, at: number): { at: number; hook: Omit<HookEvent, "session"> }[] {
  const steps: [string, string][] = [
    ["Read", "ui/src/main.ts"],
    ["Read", "ui/src/workspace.ts"],
    ["Read", "ui/src/pane.ts"],
    ["Edit", "ui/src/pane.ts"],
    ["Read", "ui/src/backend.ts"],
    ["Edit", "ui/src/chat.ts"],
    ["Write", "ui/src/chatcopy.ts"],
    ["Edit", "ui/src/chat.ts"],
  ];
  const out: { at: number; hook: Omit<HookEvent, "session"> }[] = [{ at, hook: { event: "UserPromptSubmit" } }];
  steps.forEach(([tool, rel], i) => {
    const t = at + 300 + i * 800;
    const path = `${root}/${rel}`;
    const id = `walk${i}`;
    const writes = tool !== "Read";
    const fresh = tool === "Write";
    out.push({ at: t, hook: { event: "PreToolUse", tool, detail: path, path, file: writes ? path : null, fresh, id } });
    out.push({ at: t + 600, hook: { event: "PostToolUse", tool, path, file: writes ? path : null, fresh, id } });
  });
  const grep = at + 300 + steps.length * 800;
  out.push({ at: grep, hook: { event: "PreToolUse", tool: "Grep", detail: "handleHook", id: "walkg" } });
  out.push({
    at: grep + 300,
    hook: { event: "PostToolUse", tool: "Grep", id: "walkg", hits: ["ui/src/pane.ts", "ui/src/model.ts", "ui/src/work.ts", "ui/src/chat.ts"].map((f) => `${root}/${f}`) },
  });
  out.push({ at: grep + 800, hook: { event: "Stop" } });
  return out;
}

const hourAgo = (h: number) => Date.now() - h * 3600_000;
let demoQuestions: QuestionDoc = {
  next: 4,
  items: [
    { id: "Q1", text: "Should a failed login lock the account after five tries, or only slow the next ones down?", context: "Decides how the retry counter is stored", options: ["Lock after five", "Slow down only"], asked: hourAgo(1), status: "open", closed: 0 },
    { id: "Q2", text: "Which browsers does the login page have to work in?", asked: hourAgo(1), status: "open", closed: 0 },
    { id: "Q3", text: "Keep the old session cookie name?", options: ["Yes", "No"], asked: hourAgo(5), status: "answered", answer: "Yes", closed: hourAgo(4) },
  ],
};

/** The demo's own copy of the question changes (the real ones live in questions.rs). */
function demoQuestionOp(doc: QuestionDoc, op: QuestionOp): QuestionDoc {
  if (op.op === "clear") return { ...doc, items: doc.items.filter((q) => q.status === "open") };
  if (op.op === "remove") return { ...doc, items: doc.items.filter((q) => q.id !== op.id) };
  return {
    ...doc,
    items: doc.items.map((q) => {
      if (q.id !== op.id) return q;
      if (op.op === "answer") return { ...q, status: "answered" as const, answer: op.answer, closed: Date.now() };
      if (op.op === "skip") return { ...q, status: "skipped" as const, closed: Date.now() };
      return { ...q, status: "open" as const, closed: 0 };
    }),
  };
}

let demoPlans: PlanDoc = {
  next: 2,
  plans: [
    {
      id: "P1",
      title: "Fix the failing login test",
      created: hourAgo(3),
      items: [
        { id: "P1.1", text: "Find why the session check fails at the expiry moment", status: "done", note: "off by one: <= instead of <", done: hourAgo(1), by: "claude" },
        { id: "P1.2", text: "Fix validateSession in src/auth/session.ts", status: "done", done: hourAgo(0.6), by: "claude" },
        { id: "P1.3", text: "Run the login tests", status: "doing", done: 0, by: "claude" },
        { id: "P1.4", text: "Write a note about token expiry in docs", status: "todo", done: 0, by: "claude" },
      ],
    },
    {
      id: "P2",
      title: "Rate limiting for the API",
      created: hourAgo(26),
      items: [
        { id: "P2.1", text: "Pick a limit per user and per IP", status: "todo", done: 0, by: "you" },
        { id: "P2.2", text: "Add the middleware", status: "todo", done: 0, by: "claude" },
      ],
    },
  ],
};

/** The demo's own copy of the plan changes (the real ones live in plans.rs). */
function demoPlanOp(doc: PlanDoc, op: PlanOp): PlanDoc {
  const plans = doc.plans.map((p) => ({ ...p, items: p.items.map((s) => ({ ...s })) }));
  const steps = (planId: string, texts: string[], start: number) =>
    texts.filter((t) => t.trim()).map((text, i) => ({ id: `${planId}.${start + i + 1}`, text: text.trim(), status: "todo" as const, done: 0, by: "you" }));
  switch (op.op) {
    case "add_plan": {
      const id = `P${doc.next + 1}`;
      return { next: doc.next + 1, plans: [...plans, { id, title: op.title, created: Date.now(), items: steps(id, op.steps, 0) }] };
    }
    case "add_steps":
      return { ...doc, plans: plans.map((p) => (p.id === op.plan ? { ...p, items: [...p.items, ...steps(p.id, op.steps, p.items.length)] } : p)) };
    case "set_status":
      return {
        ...doc,
        plans: plans.map((p) => ({
          ...p,
          items: p.items.map((s) => (s.id === op.id || p.id === op.id ? { ...s, status: op.status, done: op.status === "done" ? Date.now() : 0 } : s)),
        })),
      };
    case "edit":
      return { ...doc, plans: plans.map((p) => (p.id === op.id ? { ...p, title: op.text } : { ...p, items: p.items.map((s) => (s.id === op.id ? { ...s, text: op.text } : s)) })) };
    case "remove":
      return { ...doc, plans: plans.filter((p) => p.id !== op.id).map((p) => ({ ...p, items: p.items.filter((s) => s.id !== op.id) })) };
  }
}

