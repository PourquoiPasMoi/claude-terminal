import type { SubAgent } from "./agentview";
import type { AgentInstallPlan, AgentStatus, AgentUsage } from "./agentsettings";

/** One question in the QUESTIONS tab. */
export interface Question {
  id: string;
  text: string;
  /** Why it is asked. */
  context?: string;
  /** Answers to pick from. */
  options?: string[];
  asked: number;
  status: "open" | "answered" | "skipped";
  answer?: string;
  /** When it was answered or skipped (ms). */
  closed: number;
}

export interface QuestionDoc {
  next: number;
  items: Question[];
}

/** One change to a project's questions. */
export type QuestionOp =
  | { op: "answer"; id: string; answer: string }
  | { op: "skip"; id: string }
  | { op: "reopen"; id: string }
  | { op: "remove"; id: string }
  | { op: "clear" };

/** One step of a plan in the PLAN tab. */
export interface PlanStep {
  id: string;
  text: string;
  status: "todo" | "doing" | "done";
  note?: string;
  /** When it was marked done (ms), 0 if not. */
  done: number;
  /** Who added it: "claude" or "you". */
  by: string;
}

/** A plan in the PLAN tab: a title and its steps. */
export interface Plan {
  id: string;
  title: string;
  created: number;
  items: PlanStep[];
}

export interface PlanDoc {
  next: number;
  plans: Plan[];
}

/** One change to a project's plans. */
export type PlanOp =
  | { op: "add_plan"; title: string; steps: string[] }
  | { op: "add_steps"; plan: string; steps: string[] }
  | { op: "set_status"; id: string; status: PlanStep["status"]; note?: string }
  | { op: "edit"; id: string; text: string }
  | { op: "remove"; id: string };

/** One activity event reported by Claude Code through its hooks. */
export interface HookEvent {
  session: number;
  event: string;
  tool?: string | null;
  detail?: string | null;
  /** Full path of the file a write/edit tool is working on. */
  file?: string | null;
  /** True when that file is being created. */
  fresh?: boolean;
  /** Claude's own session file (source of the usage figures). */
  transcript?: string | null;
  /** Claude's id for the tool call, shared by its Pre and Post events. */
  id?: string | null;
  /** Code, edit, command or output carried by the tool call. */
  work?: Work | null;
  /** The call started a command or helper that keeps running in the background. */
  background?: boolean;
  /** Full path of the file any file tool (Read included) is working on. */
  path?: string | null;
  /** Files a search (Grep, Glob) found. */
  hits?: string[] | null;
}

/** What a tool call contains, shown in a terminal's work panel. */
export type Work =
  | { kind: "write"; text: string; clipped?: boolean }
  | { kind: "edit"; edits: { old: string; new: string }[]; clipped?: boolean }
  | { kind: "bash"; text: string }
  | { kind: "todos"; items: { text: string; status: string }[] }
  | { kind: "output"; text: string; clipped?: boolean };

/** A slash command or skill the user added to Claude Code. */
export interface CommandInfo {
  name: string;
  description: string;
  scope: "project" | "user";
  kind: "command" | "skill";
}

export interface SpawnOptions {
  cols: number;
  rows: number;
  cwd: string;
  /** Extra command-line arguments for claude, e.g. ["--resume", id]. */
  args?: string[];
  /** Claude Code's focus view: tool calls go to the work panel only. */
  focus?: boolean;
  onData: (bytes: Uint8Array) => void;
  onExit: (code: number) => void;
}

/** Where a pane's web page sits in the window, in CSS pixels. */
export interface WebPlace {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type WebAction = "back" | "forward" | "reload" | "stop" | "focus";

export interface Totals {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Dollars at public API prices. */
  cost: number;
  unpriced: number;
}

/** What the bili context proxy reports for one conversation. */
export interface BiliStatus {
  /** Window bili keeps the conversation inside (0 = not reported). */
  window: number;
  /** Tokens bili has folded out of the live context. */
  folded: number;
  blocks: number;
  /** bili's nominal capacity in tokens: a fixed label, not reported by bili. */
  capacity: number;
  origin: string;
}

export interface UsageReport {
  contextTokens: number;
  contextLimit: number;
  model: string;
  /** Thinking effort of the last turn, "" when not recorded. */
  effort: string;
  session: Totals;
  project: Totals;
  sessions: number;
}

export interface PlanLimit {
  label: string;
  /** Percent used, 0-100. */
  used: number;
  resetsAt: string | null;
  warn: boolean;
}

export interface PlanUsage {
  plan: string | null;
  limits: PlanLimit[];
  /** When Anthropic was last read, ms since the epoch. */
  fetchedAt: number;
  /** The last read failed: these are older figures. */
  stale: boolean;
  /** Why they are old and when the next try is. */
  note: string | null;
}

export interface ContextInfo {
  memory: { path: string; bytes: number }[];
  mcp: { name: string; scope: string }[];
}

export interface FileView {
  kind: "text" | "image" | "binary";
  text: string;
  /** data: URL for images. */
  data: string;
  size: number;
  truncated: boolean;
}

/** A file as the editor opens it. */
export interface EditorFile {
  kind: "text" | "image" | "pdf" | "binary" | "large" | "folder" | "missing";
  /** Every line ending as "\n". */
  text: string;
  /** data: URL for images. */
  data: string;
  size: number;
  /** Names the bytes on disk, to notice later changes. */
  hash: string;
  encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "other";
  eol: "lf" | "crlf" | "cr" | "mixed";
  writable: boolean;
  /** Why it cannot be written. */
  reason: string;
}

export interface FileStat {
  exists: boolean;
  modified: number;
  size: number;
}

/** One save made in the editor. */
export interface EditorSave {
  id: number;
  at: number;
  added: number;
  removed: number;
  hunks: string;
  /** Names of the stored texts before and after the save. */
  before: string;
  after: string;
}

export interface FileDiff {
  added: number;
  removed: number;
  hunks: string;
}

export interface DirEntry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
}

/** One conversation Claude Code recorded for a project. */
export interface SessionInfo {
  id: string;
  /** The .jsonl file it is stored in. */
  path: string;
  title: string;
  /** Last change, in ms since the epoch. */
  modified: number;
  prompts: number;
  /** Where it was started: the CLI, the Claude app or the SDK. */
  source: "cli" | "desktop" | "sdk";
}

/** What turning a chat into a project would do. */
export interface ChatProjectPlan {
  /** Name for a new folder, and where it would go. */
  name: string;
  parent: string;
  /** Folders the chat made or worked in, the likeliest first. */
  suggestions: { path: string; made: boolean }[];
  /** Files and folders it made in the chats folder, named from there. */
  files: { name: string; dir: boolean }[];
}

/** A chat that has become a project. */
export interface ChatProjectMade {
  cwd: string;
  /** The conversation's file now. */
  transcript: string;
  /** Where the places given are in that file. */
  offsets: number[];
  moved: { from: string; to: string; renamed: boolean }[];
  /** Things that stayed behind. */
  warnings: string[];
}

/** Cost and time of one conversation (sub-agents included). */
export interface SessionStat {
  id: string;
  cost: number;
  output: number;
  /** Time worked, ms: gaps of up to 5 minutes between entries, summed. */
  active: number;
  first: number;
  last: number;
  source: "cli" | "desktop" | "sdk";
}

/** Everything recorded for one project folder. */
export interface ProjectStat {
  cwd: string;
  exists: boolean;
  cost: number;
  output: number;
  active: number;
  first: number;
  last: number;
  /** Conversations started from the Claude app. */
  desktop: number;
  sessions: SessionStat[];
}

export interface Turn {
  role: "user" | "assistant" | "tool" | "note";
  text: string;
  time: string;
}

/** A conversation that matched a search. */
export interface SearchHit {
  cwd: string;
  session: SessionInfo;
  /** Text around the first match; start/end mark the match (characters). */
  snippet: string;
  start: number;
  end: number;
  matches: number;
}

export interface GitFile {
  /** Relative to the repository root, forward slashes. */
  path: string;
  full: string;
  orig: string | null;
  /** Porcelain status letters for the index and the work tree. */
  index: string;
  work: string;
}

export interface GhAccount {
  login: string;
  active: boolean;
  signed_in: boolean;
}

export interface RepoCommit {
  sha: string;
  message: string;
  date: string;
  author: string | null;
  avatar: string | null;
  url: string;
}

export interface RepoRun {
  name: string;
  title: string;
  status: string;
  conclusion: string | null;
  branch: string;
  event: string;
  created: string;
  updated: string;
  url: string;
}

/** A repository as GitHub shows it (github_repo). */
export interface GhRepo {
  owner: string;
  name: string;
  /** The signed-in account it was read with (null: read without one). */
  account: string | null;
  repo: {
    full_name: string;
    description: string | null;
    homepage: string | null;
    topics: string[] | null;
    private: boolean;
    visibility: string;
    fork: boolean;
    archived: boolean;
    html_url: string;
    default_branch: string;
    stargazers_count: number;
    forks_count: number;
    subscribers_count: number;
    open_issues_count: number;
    pushed_at: string;
    license: { name: string; spdx_id: string } | null;
  };
  ownerAvatar: string;
  latest: RepoCommit | null;
  counts: { commits: number; branches: number; tags: number; releases: number };
  release: { name: string | null; tag_name: string; published_at: string; html_url: string; prerelease: boolean } | null;
  languages: Record<string, number>;
  contributors: { login: string; avatar_url: string; contributions: number; html_url: string }[];
  runs: RepoRun[];
}

export interface GhEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink" | "submodule";
  size: number;
  message: string;
  date: string;
}

export interface LocalEntry {
  name: string;
  path: string;
  full: string;
  kind: "dir" | "file";
  message: string;
  /** Unix seconds, 0 = never committed. */
  date: number;
  state: "" | "new" | "changed";
}

export interface LocalOverview {
  root: string;
  name: string;
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  remote: string;
  commits: number;
  branches: number;
  tags: number;
  changed: number;
  recent: { sha: string; message: string; author: string; date: number; unpushed: boolean }[];
  readme: string | null;
}

export interface GitStatus {
  repo: boolean;
  root: string;
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFile[];
}

/** Cost of one project in one UTC hour ("2026-11-28T14"). */
export interface HistoryRow {
  cwd: string;
  hour: string;
  model: string;
  cost: number;
  output: number;
}

/** What one of the other connected computers has spent (its last answer when away). */
export interface PeerUsage {
  id: string;
  name: string;
  os: string;
  online: boolean;
  /** When the figures were read from it (ms). */
  at: number;
  stats: ProjectStat[];
  rows: { session: string; cwd: string; hour: string; model: string; cost: number; output: number }[];
}

/** One piece of a conversation, for the chat view. */
export interface ChatEntry {
  /** For an edit's result: the hunks Claude Code recorded, with line numbers. */
  detail?: unknown;
  kind: "user" | "text" | "tool" | "result" | "note" | "thought";
  uuid: string;
  time: string;
  text: string;
  name: string;
  toolId: string;
  input: Record<string, unknown> | null;
  error: boolean;
}

export interface ChatChunk {
  entries: ChatEntry[];
  offset: number;
  skipped: boolean;
  /** Where the first line read starts: older lines lie before it. */
  start: number;
}

/** One task handed to a connected agent. */
export interface AgentRun {
  id: string;
  agent: string;
  /** The conversation that asked (the name of its file). */
  sessionId: string;
  pane: number;
  /** The folder it works in. */
  cwd: string;
  prompt: string;
  mode: "read" | "edit";
  /** "waiting" for the owner's answer; "denied" when it was not given. */
  status: "waiting" | "running" | "done" | "failed" | "stopped" | "denied";
  startedAt: number;
  endedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  /** Pictures it made and files it changed. */
  images: string[];
  files: string[];
  /** Its last message. */
  text: string;
  error: string;
  log: string;
}

/** A run that may not start until the owner says so. */
export interface AgentAsk {
  /** The run's id. */
  ask: string;
  agent: string;
  prompt: string;
  mode: "read" | "edit";
  cwd: string;
  pane: number;
  sessionId: string;
}

/** What a run did since byte `offset`, as chat rows ("image" rows carry a path). */
export interface AgentRunRows {
  entries: (Omit<ChatEntry, "kind"> & { kind: ChatEntry["kind"] | "image" })[];
  offset: number;
  /** The run is over and everything was read. */
  done: boolean;
}

/** An image Claude saw (a tool's screenshot or image) or one you pasted. */
export interface VisionItem {
  uuid: string;
  kind: "tool" | "pasted";
  toolId: string;
  time: string;
  data: string;
}

export interface VisionCall {
  id: string;
  name: string;
  target: string;
}

export interface VisionChunk {
  items: VisionItem[];
  calls: VisionCall[];
  offset: number;
}

/** One of your other computers, or a Claude Terminal heard on this network. */
export interface Peer {
  /** Its identity on the secure link (stays the same across restarts). */
  id: string;
  name: string;
  os: string;
  version: string;
  /** Connected to this computer and reachable right now: it syncs. */
  paired: boolean;
  /** You connected it to this computer (it may be away). */
  known: boolean;
  /** Heard on this network a moment ago. */
  nearby: boolean;
  /** How it is reached: same network, straight across the internet, or through a relay. */
  route: "lan" | "direct" | "relay" | "";
  /** It runs an older Claude Terminal that cannot connect securely. */
  outdated: boolean;
}

/** What happens while two computers are being connected. */
export type LinkEvent =
  | { type: "pair"; id: string; name: string; os: string; code: string; incoming: boolean; nearby?: boolean }
  | { type: "pair-done"; id: string; ok: boolean; name?: string; reason?: string }
  | { type: "invite"; state: "used" | "expired"; name?: string }
  | { type: "changed" };

/** A project whose files are kept the same on the connected computers. */
export interface ProjectSync {
  path: string;
  /** How the project is matched between computers (its folder name, simplified). */
  key: string;
  status: {
    /** When it was last found (or made) the same as another computer; 0 = not yet. */
    at: number;
    /** The computers it is in step with. */
    with: string[];
    pulled: number;
    pushed: number;
    removed: number;
    /** Files changed on both computers, where the newer one won. */
    conflicts: string[];
    /** Something to know: a problem, or deletions waiting. */
    note: string;
    /** Many deletions wait for APPLY. */
    held: boolean;
    /** How many files wait to be deleted (0: none, or not known). */
    waiting: number;
    /** This computer's name, and when a file of the project last changed here. */
    computer: string;
    changed: number;
    /** A sync of this project is running now. */
    syncing: boolean;
    /** Background rounds only look; the SYNC button does the work. */
    manual: boolean;
    /** How the project stands with each computer connected to this one. */
    peers: PeerSyncState[];
  };
}

/** How a synced project stands with one other computer. */
export interface PeerSyncState {
  id: string;
  name: string;
  /** Reachable now. */
  online: boolean;
  /** It has the project marked as kept in sync. */
  has: boolean;
  /** It runs a version that does not report how it stands. */
  older: boolean;
  /** It only syncs when its owner presses SYNC. */
  manual: boolean;
  /** When a file of the project last changed there (ms), as last heard. */
  changed: number;
  /** When the two were last found the same (ms); 0 = never. */
  lastSync: number;
  /** The files and the conversations are the same here and there. */
  same: boolean;
  /** "": nothing to do. "me": this computer is behind. "them": it is. "either": both changed. */
  behind: "" | "me" | "them" | "either";
  heard: number;
}

/** What one project's SYNC did with one computer. */
export interface NowPeer {
  id: string;
  name: string;
  filesIn: number;
  filesOut: number;
  removed: number;
  chatsIn: number;
  chatsOut: number;
  bytesIn: number;
  bytesOut: number;
  conflicts: string[];
  held: boolean;
  problems: string[];
  /** It could not be asked to do its part (an older version, or it lacks the project). */
  older: boolean;
}

/** What the SYNC button of a project did. */
export interface NowReport {
  key: string;
  project: string;
  started: number;
  finished: number;
  computers: NowPeer[];
  /** Connected computers that could not be reached. */
  offline: string[];
}

/** Progress of a SYNC: which computer, and what it is doing ("files", "chats", "done"). */
export interface SyncProgress {
  key: string;
  peer: string;
  stage: "files" | "chats" | "done";
}

/** One entry of the notification centre. */
export interface Notice {
  id: number;
  at: number;
  kind: string;
  title: string;
  body: string;
  /** The project folder it is about, or "". */
  project: string;
  /** What clicking it does: "project", "sync", "apply", "settings" or "". */
  action: string;
  read: boolean;
  tag: string;
  /** How many times this same entry was posted. */
  count?: number;
}

/** What something posts to the notification centre. */
export interface NoticeSpec {
  kind: string;
  title: string;
  body?: string;
  project?: string;
  action?: string;
  tag?: string;
}

/** What one background review of a finished conversation did. */
export interface LearnReport {
  /** The project whose conversation was reviewed ("" when none was due). */
  reviewed: string;
  /** Notes added or changed. */
  changed: number;
  /** Conversations still waiting for a review. */
  waiting: number;
  /** What was saved, in one line, or what went wrong. */
  said: string;
  failed: boolean;
  /** What kind of failure: "auth", "limit", "reply", "time" or "run" ("" when it worked). */
  problem: string;
}

/** What learning from every past conversation of this computer would take. */
export interface LearnEstimate {
  conversations: number;
  rawBytes: number;
  digestChars: number;
  calls: number;
  inputTokens: number;
  /** What real reviews came to, rather than the usual four characters a token. */
  inputTokensLikely: number;
  /** Largest first. */
  perProject: { project: string; cwd: string; conversations: number; digestChars: number; calls: number }[];
  skipped: { automated: number; empty: number };
}

/** What can be learned from besides the conversations. "chats" needs the account's data export. */
export type LearnSource = "memory" | "docs" | "codex" | "chats" | "subagents";

export interface SourceEstimate {
  source: LearnSource;
  /** Projects, sessions or chats with something new. */
  items: number;
  digestChars: number;
  calls: number;
  inputTokensLikely: number;
  /** What an export holds, by kind. */
  parts: ExportPart[];
  /** Why it could not be read ("" when it could). */
  problem: string;
}

/** One kind of thing in the account's data export. */
export interface ExportPart {
  kind: "chats" | "projects" | "memories" | "cloud" | "pages" | "profile";
  /** How many there are, and how many of them have something new. */
  found: number;
  new: number;
  digestChars: number;
}

/** The encrypted part of the memory. */
export interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  notes: number;
  /** Notes of a vault made on another computer, whose passphrase is needed too. */
  unreadable: number;
  /** It opens by itself on this computer. */
  remembered: boolean;
  /** How many passphrases open it: two, after it was changed on two computers at once. */
  passphrases: number;
  /** Key files of another computer that wait for their passphrase. */
  pending: number;
  /** To be shown where the passphrase is chosen. */
  warning: string;
}

/** How this memory compares with the ones of the connected computers. */
export interface JoinStatus {
  computers: {
    computer: string;
    /** They met before. */
    joined: boolean;
    onlyThere: number;
    onlyHere: number;
    differ: number;
    /** It has a version of the app that cannot merge yet. */
    older: boolean;
    problem: string;
  }[];
  /** Notes with two versions that wait for a review. */
  queued: { note: string; computer: string; since: number }[];
  /** Protected notes that wait for the vault to be opened. */
  protectedWaiting: number;
}

/** What learning everything that is left on this computer would take. */
export interface LearnPlan {
  join: JoinStatus;
  vault: VaultStatus;
  conversations: LearnEstimate;
  sources: SourceEstimate[];
  /** Notes with two versions, and groups that may be one note: a call each. */
  reconcile: number;
  consolidate: number;
  calls: number;
  inputTokensLikely: number;
}

/** Notes that may be about one thing, and what came of them. */
export interface Consolidated {
  groups: { notes: string[]; why: "title" | "folder"; chars: number }[];
  calls: number;
  inputTokensLikely: number;
  done: string[];
  changed: number;
  inputTokens: number;
  outputTokens: number;
}

/** What a run is doing. */
export type LearnStage = "" | "join" | "learn" | "sources" | "reconcile" | "consolidate" | "done";

/** A run through the past conversations that is not over. */
export interface PastState {
  /** Running, or paused: `learnPast(true)` goes on with it. */
  on: boolean;
  done: number;
  /** 0: not counted yet. */
  total: number;
  projects: string[];
  maxCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Why it paused by itself. */
  why: string;
  stage?: LearnStage;
  sources?: LearnSource[];
}

/** One model call of the past was made. An empty `project`: it is over and nobody was asked. */
export interface LearnProgress {
  stage?: LearnStage;
  done: number;
  total: number;
  project: string;
  session: string;
  summary: string;
  /** Of this call alone. */
  inputTokens: number;
  outputTokens: number;
  failed: boolean;
}

/** One installer run for a project that just arrived. */
export interface SetupStep {
  label: string;
  ok: boolean;
  /** What went wrong, in one line. */
  note: string;
}

export interface SetupProgress {
  root: string;
  step: number;
  of: number;
  label: string;
}

/** What another computer has, project by project. */
export interface RemoteIndex {
  name: string;
  os: string;
  projects: { dir: string; cwd: string; folder: string; sessions: SessionInfo[] }[];
}

/** What a note of the memory is about. */
export type BrainKind = "soul" | "project" | "lesson" | "design" | "skill" | "index" | "protected" | "other";

/** One note of the memory folder. */
export interface BrainNode {
  /** Its path in the folder, "lessons/x.md". */
  id: string;
  kind: BrainKind;
  title: string;
  summary: string;
  bytes: number;
  lines: number;
  modified: number;
  created: number;
  /** How many times something was learned into it, and how often it was read again. */
  learned: number;
  recalled: number;
  lastLearned: number | null;
}

export interface BrainLink {
  from: string;
  to: string;
  /** "ref": one note names the other. "project": both came from the same project. */
  kind: "ref" | "project";
}

/** The memory as a whole: its notes and what joins them. */
export interface BrainGraph {
  dir: string;
  nodes: BrainNode[];
  links: BrainLink[];
  stats: { notes: number; bytes: number; events: number; conversations: number; lastEvent: number | null };
}

export interface BrainNote {
  id: string;
  text: string;
  modified: number;
  /** From the vault, while it is open. */
  protected?: { path: string; title: string; partOfNote: boolean };
}

/** What one event did to one note. */
export interface BrainChange {
  note: string;
  op: "new" | "append" | "replace" | "merge" | "protect";
  /** It is in the vault: nothing is said about it here. */
  protected?: boolean;
  /** The lines that were written. */
  added: string;
  learned: string;
  /** The mistake, or the words that led to it. */
  why: string;
  kind: string;
}

/** One entry of the memory's journal. */
export interface BrainEvent {
  time: number;
  kind: "learn" | "write" | "recall" | "delete" | "merge";
  computer: string;
  project: string;
  cwd: string;
  session: string;
  transcript: string;
  model: string;
  summary: string;
  digestChars: number;
  inputTokens: number;
  outputTokens: number;
  changes: BrainChange[];
  /** What was not saved, and why. */
  refused?: { note: string; why: string }[];
  /** Of a deletion: the note, and who did it. */
  note?: string;
  by?: "session" | "user" | "folder" | "purge" | "protect" | "merged";
}

/** Something just happened to a note. */
export interface BrainActivity {
  time: number;
  /** "held": deletions from another computer wait for an answer. "pending": so does a line about the user. */
  kind: BrainEvent["kind"] | "held" | "pending";
  note: string;
}

/** Many notes deleted at once on another computer: they stay here until the user decides. */
export interface HeldDeletion {
  id: string;
  /** "purge": with every kept version. */
  kind: "delete" | "purge";
  /** The computer they were deleted on. */
  from: string;
  notes: string[];
  time: number;
  /** Goes back with the answer, so that it is about this list and no other. */
  digest: string;
}

/**
 * A line that would change what is known of the user: proposed by a review, which
 * writes it nowhere, or changed on another computer. Nobody goes by it until they accept it.
 */
export interface PendingLine {
  id: string;
  /** Where it would go: "soul/SOUL.md" or "design/taste.md". */
  note: string;
  text: string;
  learned: string;
  why: string;
  project: string;
  session: string;
  time: number;
  /** Another of the user's computers added this line, or removed it. Missing: a review proposes it. */
  there?: "added" | "removed";
}

/** What deleting a note for good took with it. */
export interface BrainPurged {
  note: string;
  /** Kept versions that were erased. */
  historyRemoved: number;
  journalLinesBlanked: number;
}

/** What is never learned from: project folders (full paths) and conversations (ids). */
export interface LearnPrivate {
  projects: string[];
  sessions: string[];
}

/** A line of a file in the memory that should be looked at. What it holds is not said. */
export interface PrivacyFinding {
  note: string;
  type: "password" | "key" | "card" | "account" | "personal" | "money";
  /** Counted from 1. */
  line: number;
  /** For `vaultProtect`, so that it is still this line. Null for the journal. */
  hash?: string | null;
}

export interface BrainInfo {
  /** The memory folder in use. */
  dir: string;
  /** Where it goes when none is picked. */
  default: string;
  notes: number;
}

/** One MCP server, skill or plugin another computer has, compared with this one. */
export interface ToolItem {
  /** "mcp:name", "skill:name" or "plugin:name@market". */
  key: string;
  kind: "mcp" | "skill" | "plugin";
  name: string;
  /**
   * here: this computer has it. synced: installed here by sync. removed:
   * sync installed it and it was removed since (not put back on its own).
   * ready: can be installed here. needs: needs a hand. failed: the last try failed.
   */
  state: "here" | "synced" | "removed" | "ready" | "needs" | "failed";
  /** What installing does, or what is needed. */
  note: string;
  /** For a server that needs a hand: its settings over there, secrets hidden. */
  config?: unknown;
}

export interface ToolReport {
  computer: string;
  os: string;
  /** Where ASK CLAUDE starts Claude (a setup folder of the app's own). */
  home: string;
  items: ToolItem[];
}

export interface CopyReport {
  copied: number;
  skipped: number;
  bytes: number;
  errors: string[];
  /** Stopped before the end. */
  stopped: boolean;
}

export interface CopyProgress {
  target: string;
  done: number;
  total: number;
  bytes: number;
  copied: number;
  skipped: number;
}

export interface SyncReport {
  computers: number;
  files: number;
  bytes: number;
  errors: string[];
}

export interface StorageInfo {
  link: string;
  target: string;
  moved: boolean;
  available: boolean;
  bytes: number;
}

export interface UpdateInfo {
  version: string;
  current: string;
  notes: string | null;
  date: string | null;
}

export interface UpdateCheck {
  update: UpdateInfo | null;
  newest: string | null;
  current: string;
}

/** Download progress, then the final stage before the app restarts. */
export type UpdateProgress = { received: number; total: number | null } | { stage: "installing" };

export interface Conversation {
  turns: Turn[];
  truncated: boolean;
}

/** One file on a project map. */
export interface MapFile {
  /** Relative to the project, with "/". */
  path: string;
  lang: string;
  lines: number;
  symbols: number;
  /** The file's leading comment, short. */
  doc: string;
}

/** One file using another: imports, calls, ipc (front end to a Rust command)... */
export interface MapEdge {
  from: string;
  to: string;
  kind: string;
  weight: number;
}

export interface MapScan {
  /** "codegraph" when the links come from CodeGraph's index, "scan" from reading imports. */
  source: string;
  files: MapFile[];
  edges: MapEdge[];
  /** Why CodeGraph was not used. */
  note: string;
  at: number;
}

/** A slash command as the installed CLI lists it. */
export interface SlashCommand {
  name: string;
  description: string;
  /** The arguments it takes, as the CLI words it; "" when none. */
  hint: string;
  origin: "claude" | "project" | "user" | "plugin" | "mcp" | "synced";
  aliases: string[];
}

export interface SlashCommandList {
  commands: SlashCommand[];
  /** Names of the sub-agents that can be mentioned. */
  agents: string[];
}

/** A folder's files for "@", relative with "/". */
export interface MentionList {
  paths: { path: string; dir: boolean }[];
  truncated: boolean;
}

/** A file or folder that was dropped on the app or picked with "+". */
export interface DroppedPath {
  path: string;
  name: string;
  dir: boolean;
  size: number;
}

/**
 * Everything the UI needs from the outside world. The real one talks to the
 * Rust side; the demo one fakes sessions so the skin can be previewed in a
 * normal browser with `npm run dev`.
 */
export interface Backend {
  readonly demo: boolean;
  spawn(options: SpawnOptions): Promise<number>;
  write(id: number, data: string): void;
  resize(id: number, cols: number, rows: number): void;
  kill(id: number): Promise<void>;
  /** Start a command line of the user's own in `cwd` (the SHELL view); written to and ended like a session. */
  spawnShell(options: Pick<SpawnOptions, "cols" | "rows" | "cwd" | "onData" | "onExit">): Promise<number>;
  /** The WEB view: show an address in the page of pane `id`, laid over `place`. */
  webOpen(id: number, url: string, place: WebPlace): Promise<void>;
  /** Move the page, or hide it (null) while the pane is not showing it. */
  webPlace(id: number, place: WebPlace | null): Promise<void>;
  webDo(id: number, action: WebAction): Promise<void>;
  webClose(id: number): Promise<void>;
  /** A page started or finished loading an address. */
  onWebPage(listener: (id: number, url: string, loading: boolean) => void): void;
  onWebTitle(listener: (id: number, title: string) => void): void;
  onHook(listener: (event: HookEvent) => void): void;
  /** Files dropped on the window; x/y are CSS pixels. */
  onFileDrop(listener: (paths: string[], x: number, y: number) => void): void;
  /** Files dragged over the window (x/y in CSS pixels), or null when the drag leaves or ends. */
  onFileDrag(listener: (at: { x: number; y: number } | null) => void): void;
  defaultCwd(): Promise<string>;
  /** The folder conversations outside any project run in. */
  chatsDir(): Promise<string>;
  /** `root`: the projects folder set by the user ("" for the usual one). */
  chatProjectPlan(id: string, title: string, root: string): Promise<ChatProjectPlan>;
  /** Move a chat's conversation (and `files`) into `folder`. Claude must not be running in it. */
  chatProjectMake(id: string, folder: string, files: string[], offsets: number[]): Promise<ChatProjectMade>;
  /** `title`: what the dialog asks for, when it is not a project folder. */
  pickFolder(start: string, title?: string): Promise<string | null>;
  usage(cwd: string, transcript: string | null): Promise<UsageReport>;
  /** Figures from the bili proxy for this conversation, null when it is not in use. */
  bili(transcript: string | null): Promise<BiliStatus | null>;
  readFile(path: string): Promise<FileView>;
  /** The project the Files list shows: its files may be edited. */
  editorFolder(dir: string): Promise<void>;
  editorOpen(path: string): Promise<EditorFile>;
  /** The bytes of a PDF. */
  editorBytes(path: string): Promise<ArrayBuffer>;
  editorStat(path: string): Promise<FileStat>;
  /** Write the file unless it changed since `base` was read (`saved` false then). */
  editorSave(path: string, text: string, base: string, encoding: string, force: boolean): Promise<{ saved: boolean; hash: string }>;
  /** Saves made in the editor, newest first. */
  editorHistory(path: string): Promise<EditorSave[]>;
  editorVersion(name: string): Promise<string>;
  editorDiff(before: string, after: string): Promise<FileDiff>;
  /** One level of a folder, folders first. */
  listDir(path: string): Promise<DirEntry[]>;
  /** Past conversations for a project folder, newest first. */
  listSessions(cwd: string): Promise<SessionInfo[]>;
  /** Ids of the conversations open right now in a running Claude (this app, another terminal or the Claude app). */
  openSessions(): Promise<string[]>;
  /** Claude Code's user settings ask before reads outside the project (blockReadsOutsideWorkingDirectories). */
  outsideReadsBlocked(): Promise<boolean>;
  /** Remove that setting from Claude Code's user settings. */
  allowOutsideReads(): Promise<void>;
  readSession(path: string): Promise<Conversation>;
  /** Images Claude saw, added to a conversation file since byte `offset`. */
  visionSince(path: string, offset: number): Promise<VisionChunk>;
  /** What was added to a conversation file since byte `offset`. `agent`: the file is a sub-agent's. */
  chatSince(path: string, offset: number, agent?: boolean): Promise<ChatChunk>;
  /** About 2 MB of the conversation's lines just before `before`. */
  chatBefore(path: string, before: number, agent?: boolean): Promise<ChatChunk>;
  /** The agents a conversation started, from its file. */
  subAgents(transcript: string): Promise<SubAgent[]>;
  /** The other command-line agents this app can connect to (Settings > Agents). */
  agentsStatus(): Promise<AgentStatus[]>;
  agentInstallPlan(id: string): Promise<AgentInstallPlan>;
  /** Run the installer, one output line at a time. True when it worked. */
  agentInstall(id: string, onLine: (line: string) => void): Promise<boolean>;
  agentLogin(id: string): Promise<boolean>;
  agentLoginCancel(id: string): Promise<void>;
  agentLogout(id: string): Promise<void>;
  agentConnect(id: string, on: boolean): Promise<void>;
  agentUsage(id: string): Promise<AgentUsage | null>;
  /** The tasks a conversation handed to connected agents, oldest first ("" = all). */
  agentRuns(sessionId: string): Promise<AgentRun[]>;
  agentRunSince(id: string, offset: number): Promise<AgentRunRows>;
  agentStop(id: string): Promise<void>;
  /** Allow or refuse a waiting run; `remember` covers later read-only runs. */
  agentAnswer(ask: string, allow: boolean, remember: boolean): Promise<void>;
  onAgentAsk(listener: (ask: AgentAsk) => void): void;
  /** A run started, moved on or ended. */
  onAgentRun(listener: (run: AgentRun) => void): void;
  /** Delete a past conversation's files for good. */
  deleteSession(cwd: string, id: string): Promise<void>;
  revealFile(path: string): Promise<void>;
  /** Open a file or folder with its default program. */
  openPath(path: string): Promise<void>;
  /** Open a system terminal (Windows Terminal or PowerShell) in a folder. */
  openTerminal(dir: string): Promise<void>;
  /** Store pasted image bytes in a temp file and return its path. */
  saveImage(bytes: Uint8Array, extension: string): Promise<string>;
  /** The user's own slash commands and skills (project ones first). */
  listCommands(cwd: string): Promise<CommandInfo[]>;
  /** Every command Claude Code offers in a folder; `mcp` also starts its MCP servers for their prompts. */
  claudeCommands(cwd: string, mcp: boolean): Promise<SlashCommandList>;
  /** The files and folders of a project, without what git ignores. */
  mentionFiles(cwd: string): Promise<MentionList>;
  describePaths(paths: string[]): Promise<DroppedPath[]>;
  /** Keep a dropped thing that has no file of its own; returns its path. */
  saveDropped(bytes: Uint8Array, name: string): Promise<string>;
  /** Where each of these file objects lives on disk ("" when it has no file). */
  dropPaths(files: File[]): Promise<string[]>;
  /** 5-hour and weekly limits of the Claude plan Claude Code is signed in with. */
  planUsage(): Promise<PlanUsage>;
  /** Memory files and MCP servers loaded for a project folder. */
  contextInfo(cwd: string): Promise<ContextInfo>;
  /** Conversations in these project folders that mention `query`. */
  searchSessions(cwds: string[], query: string): Promise<SearchHit[]>;
  /** Files and links of a project. `index` builds or syncs CodeGraph's index first when it is installed. */
  mapScan(root: string, index: boolean): Promise<MapScan>;
  /** The saved map of a project (JSON), null when it was never built. */
  mapLoad(root: string): Promise<string | null>;
  mapSave(root: string, data: string): Promise<void>;
  /** The plans of a project (PLAN tab). */
  planLoad(root: string): Promise<PlanDoc>;
  planChange(root: string, op: PlanOp): Promise<PlanDoc>;
  /** Whether Claude uses the PLAN tab, and whether it asks before adding a plan. */
  planConfigure(enabled: boolean, ask: boolean): Promise<void>;
  /** Claude (or another window) changed a project's plans; `root` is the folder key. */
  onPlanChanged(listener: (root: string, by: string) => void): void;
  /** The questions Claude asked in a project (QUESTIONS tab). */
  questionsLoad(root: string): Promise<QuestionDoc>;
  questionsChange(root: string, op: QuestionOp): Promise<QuestionDoc>;
  /** A project's questions changed; `added` is how many Claude just asked. */
  onQuestionsChanged(listener: (root: string, by: string, added: number) => void): void;
  gitStatus(cwd: string): Promise<GitStatus>;
  gitDiff(root: string, path: string, untracked: boolean): Promise<string>;
  gitCommit(root: string, message: string, paths: string[]): Promise<string>;
  gitDiscard(root: string, path: string, kind: "untracked" | "added" | "tracked"): Promise<void>;
  /** Cost per project and hour since `since` (a UTC hour key). */
  usageHistory(since: string): Promise<HistoryRow[]>;
  /** Every project Claude has recorded (CLI, Claude app, SDK) with cost and time. */
  projectStats(): Promise<ProjectStat[]>;
  /** Cost and time recorded on the other connected computers, for the dashboard. */
  usagePeers(): Promise<PeerUsage[]>;
  /** The window is on screen, not hidden in the tray. */
  windowShown(): Promise<boolean>;
  /** Time worked in one conversation, ms, read from its log. */
  sessionTime(transcript: string): Promise<number>;
  /** GitHub accounts signed in with the GitHub CLI. */
  githubAccounts(): Promise<GhAccount[]>;
  /** The folder's repository on GitHub ("local-only" error when it has none). */
  githubRepo(cwd: string, again?: boolean): Promise<GhRepo>;
  githubTree(cwd: string, path: string): Promise<GhEntry[]>;
  githubFile(cwd: string, path: string): Promise<string>;
  /** The README as GitHub draws it (HTML, "" when there is none). */
  githubReadme(cwd: string): Promise<string>;
  /** Markdown drawn by GitHub's renderer. */
  githubRender(cwd: string, text: string): Promise<string>;
  openUrl(url: string): Promise<void>;
  gitTree(cwd: string, path: string): Promise<LocalEntry[]>;
  gitOverview(cwd: string): Promise<LocalOverview>;
  /** Ask where to save a text file; null when cancelled. */
  saveText(name: string, content: string, kind: "md" | "html"): Promise<string | null>;
  /** Flash the taskbar button and, with `toast`, show a Windows notification. */
  attention(title: string, body: string, toast: boolean, sound: boolean): Promise<void>;
  appVersion(): Promise<string>;
  /** This computer's name. */
  hostname(): Promise<string>;
  /** Turn connecting on (or pass a new name). `internet`: also when not on the same network. */
  netsyncStart(name: string, internet: boolean): Promise<string>;
  netsyncStop(): Promise<void>;
  netsyncPeers(): Promise<Peer[]>;
  /** Live sync round, both ways (pull what grew there, push what grew here). */
  netsyncSync(folders: string[]): Promise<SyncReport>;
  /** Windows: allow the sync server through the firewall (asks for admin rights). */
  netsyncAllowFirewall(): Promise<void>;
  /** Files and bytes in a project's folder on another computer. */
  netsyncTree(id: string, project: string, git: boolean): Promise<{ files: number; bytes: number }>;
  /** Copy a project's folder from another computer into `target` (missing or newer files). */
  netsyncGetProject(
    id: string,
    project: string,
    target: string,
    git: boolean,
  ): Promise<CopyReport>;
  /** Stop a running project copy (what was copied stays; copying again carries on). */
  netsyncStopCopy(target: string): Promise<void>;
  /** Progress of a project copy; returns a function that stops listening. */
  onNetProgress(listener: (p: CopyProgress) => void): () => void;
  /** What another computer has. `force`: read the list even when its fingerprint did not change. */
  netsyncRemoteIndex(id: string, force?: boolean): Promise<RemoteIndex>;
  /** Ask a computer on this network to connect; both then show the same digits. */
  linkPair(id: string): Promise<void>;
  /** Your answer to the digits shown for a connection request. */
  linkPairAnswer(id: string, yes: boolean): Promise<void>;
  /** Disconnect a computer for good. */
  linkForget(id: string): Promise<void>;
  /** Make a one-time invite code for a computer that is somewhere else. */
  linkInviteStart(): Promise<string>;
  linkInviteStop(): Promise<void>;
  /** Connect to the computer showing this invite code; its name. */
  linkInviteJoin(code: string): Promise<string>;
  onLink(listener: (event: LinkEvent) => void): void;
  /** The installers a project needs on this computer, as commands. */
  projectSetupPlan(root: string): Promise<string[]>;
  /** Run them; what worked and what did not. */
  projectSetup(root: string): Promise<SetupStep[]>;
  onSetupProgress(listener: (p: SetupProgress) => void): void;
  /** Turn learning from finished conversations on or off (on starts from now). */
  learnConfigure(on: boolean): Promise<void>;
  /** Reads and digests every past conversation; asks no model. Takes a while the first time. */
  learnEstimate(): Promise<LearnEstimate>;
  /**
   * Go through the conversations from before learning was on. `on` alone goes
   * on with a paused run; with `projects` (folders, none for all) or
   * `maxCalls` (0 for no limit) it starts a new one. Off pauses.
   */
  learnPast(on: boolean, projects?: string[], maxCalls?: number): Promise<void>;
  learnPastOn(): Promise<boolean>;
  /** The run of the past that is going on or was paused, also after a restart. Null when there is none. */
  learnPastState(): Promise<PastState | null>;
  learnPrivate(): Promise<LearnPrivate>;
  /** Put a project folder or a conversation on the private list, or take it off. */
  learnPrivateSet(what: { project?: string; session?: string }, on: boolean): Promise<LearnPrivate>;
  /** Look through the memory for what should not be in it. No model is asked. */
  brainPrivacyScan(): Promise<PrivacyFinding[]>;
  onLearnProgress(listener: (progress: LearnProgress) => void): void;
  /** Meet the other computers, then count what is left to learn from. Asks no model. None given: all sources but the subagents. */
  learnEverythingPlan(sources?: LearnSource[], exportFile?: string): Promise<LearnPlan>;
  /** Meet the other computers, learn, and merge. Paused and gone on with by `learnPast`. */
  learnEverything(sources: LearnSource[], exportFile?: string, projects?: string[], maxCalls?: number): Promise<void>;
  /** What the account's data export has (its folder, or a zip of it); `run` also starts learning from it. */
  learnImportExport(path: string, run: boolean): Promise<SourceEstimate>;
  brainJoinStatus(): Promise<JoinStatus>;
  /** Make one note of those about one thing; `dryRun` only finds them, without a model. */
  brainConsolidate(dryRun: boolean): Promise<Consolidated>;
  vaultStatus(): Promise<VaultStatus>;
  vaultCreate(passphrase: string): Promise<VaultStatus>;
  vaultUnlock(passphrase: string): Promise<VaultStatus>;
  /** Also forgets the key on this computer. */
  vaultLock(): Promise<VaultStatus>;
  vaultChangePassphrase(old: string, next: string): Promise<VaultStatus>;
  /** Move a note, or these lines of it (from 1), into the vault; the id of the sealed note. */
  vaultProtect(id: string, lines?: number[], hash?: string): Promise<string>;
  /** The reverse; the id of the plain note. */
  vaultUnprotect(id: string): Promise<string>;
  /** The model reviews run on; `model` changes it ("" is the usual one). */
  learnModel(model?: string): Promise<string>;
  /** Review one finished conversation that is due, if there is one. */
  learnRun(): Promise<LearnReport>;
  /** The projects kept in sync on this computer. */
  filesyncList(): Promise<ProjectSync[]>;
  /** Keep a project's files in sync with the connected computers, or stop. */
  filesyncSet(path: string, on: boolean): Promise<ProjectSync[]>;
  /** Let a project's waiting deletions go ahead. */
  filesyncAllow(key: string): Promise<void>;
  /** The folder where a project's replaced and deleted files are kept. */
  filesyncBackups(path: string): Promise<string>;
  /** One sync round for every synced project. */
  filesyncRun(folders: string[]): Promise<ProjectSync[]>;
  /** Another computer changed something in a synced project, or its choice. */
  onFilesyncChanged(listener: () => void): void;
  /** Automatic (background rounds do the work) or only when SYNC is pressed. */
  filesyncConfigure(manual: boolean): Promise<void>;
  /** The owner has read about the files changed on both computers: clear that list. */
  filesyncDismiss(key: string): Promise<void>;
  /** The SYNC button: files and conversations of one project, now, with every reachable computer. */
  projectSyncNow(path: string, folders: string[]): Promise<NowReport>;
  onFilesyncProgress(listener: (p: SyncProgress) => void): void;
  /** The notification centre. */
  noticesList(): Promise<Notice[]>;
  noticesPost(spec: NoticeSpec): Promise<void>;
  /** Mark entries read; no ids marks all of them. */
  noticesRead(ids: number[]): Promise<void>;
  noticesClear(): Promise<void>;
  onNoticesChanged(listener: () => void): void;
  /** Copy a conversation from another computer into a temp file; returns its path. */
  netsyncFetch(id: string, dir: string, session: string): Promise<string>;
  /** Shared memory and cross-computer tools: on or off, and the memory folder ("" = default). */
  brainConfigure(enabled: boolean, dir: string): Promise<BrainInfo>;
  /** One memory sync round with the paired computers. */
  brainSync(): Promise<{ pulled: number; pushed: number; merged?: number; queued?: number; errors: string[] }>;
  /** Every note of the memory and the links between them. */
  brainGraph(): Promise<BrainGraph>;
  brainNote(id: string): Promise<BrainNote>;
  /** Delete a note on every computer; it is kept in the history for 30 days. */
  brainDelete(id: string): Promise<void>;
  /** Erase a note, its kept versions and what the journal says of it, on every computer. */
  brainPurge(id: string): Promise<BrainPurged>;
  /** Large deletions of other computers that were not carried out here, and the answer to one. */
  brainHeld(): Promise<HeldDeletion[]>;
  brainHeldResolve(id: string, apply: boolean, digest: string): Promise<void>;
  /** What the brain would like to remember about the user, the newest first. */
  brainPending(): Promise<PendingLine[]>;
  brainPendingResolve(id: string, accept: boolean): Promise<void>;
  /** The memory's journal, newest first; for one note when `id` is given. */
  brainHistory(id: string | null, limit: number): Promise<BrainEvent[]>;
  onBrainActivity(listener: (activity: BrainActivity) => void): void;
  /** Compare Claude's MCP servers, skills and plugins with another computer's. */
  toolsyncCheck(id: string): Promise<ToolReport>;
  /** Install these items (keys) from another computer, the way this system needs. */
  toolsyncInstall(id: string, keys: string[]): Promise<ToolReport>;
  /** The folder ASK CLAUDE starts Claude in (made and marked trusted if needed). */
  toolsyncSetupDir(): Promise<string>;
  /** Forget what sync recorded for an item (removed or failed). */
  toolsyncForget(key: string): Promise<void>;
  /** Where conversations are stored. */
  storageInfo(): Promise<StorageInfo>;
  /** Move the conversations into `folder` ("" = back to the default place). */
  storageMove(folder: string): Promise<string>;
  /** Tray icon: its hover text and the "Mute sounds" tick. */
  trayState(tooltip: string, muted: boolean): void;
  /** Items picked in the tray menu ("new", "dashboard", "settings", "mute"...). */
  onTray(listener: (item: string) => void): void;
  /** Whether the app starts with Windows, and starts hidden in the tray. */
  autostartGet(): Promise<[boolean, boolean]>;
  autostartSet(enabled: boolean, minimized: boolean): Promise<void>;
  /** Hide the window; the tray icon brings it back. */
  hideToTray(): void;
  /** Quit the app for real. */
  quit(): void;
  /** Close the app and open it again. */
  restartApp(): void;
  /** The window was asked to close (X, Alt+F4, taskbar). */
  onCloseRequested(listener: () => void): void;
  /** A newer release (or null) and the newest version GitHub lists. */
  checkUpdate(): Promise<UpdateCheck>;
  /** Open the GitHub releases page in the browser. */
  openReleases(): Promise<void>;
  /** Download and install the update, then restart (does not return on success). */
  installUpdate(onProgress: (progress: UpdateProgress) => void): Promise<void>;
  minimize(): void;
  toggleMaximize(): void;
  /** Enter or leave full screen; resolves to the new state. */
  toggleFullscreen(): Promise<boolean>;
  close(): void;
}

export async function loadBackend(): Promise<Backend> {
  if ("__TAURI_INTERNALS__" in window) {
    return (await import("./backend-tauri")).createBackend();
  }
  return (await import("./backend-demo")).createBackend();
}
