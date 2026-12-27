/**
 * The agents of a conversation, shown in it: a step of the thought chain where
 * Claude started a sub-agent or a connected agent's run, with what it is doing
 * now under it and the pictures a run makes, and a slim line above the prompt
 * box while any of them is at work.
 */

import { conversationId, runAsAgent, agentMark, agentName } from "./agentruns";
import { agentStatusWord, agentTimes, stopButton, type SubAgent } from "./agentview";
import type { AgentRun, ChatEntry } from "./backend";
import { rowSpec } from "./calls";
import type { SceneAgent } from "./particlescene";
import { detailsShown, Row, Step } from "./chain";
import { keyOf, type Shots } from "./chatimages";
import { glyph } from "./icons";
import { sideScroll } from "./sidescroll";

export interface ChatAgents {
  subAgents(transcript: string): Promise<SubAgent[]>;
  runs(sessionId: string): Promise<AgentRun[]>;
  stop(id: string): Promise<void>;
  /** What an agent wrote in its own record since byte `offset`. */
  peek(agent: SubAgent, offset: number): Promise<{ entries: { kind: string; name: string; toolId: string; text: string; input: unknown; error: boolean }[]; offset: number }>;
  /** Show what an agent is doing, read only. */
  open(transcript: string, agent: SubAgent): void;
}

/** Time between looks at the agents' records while one is at work. */
const EVERY_MS = 2000;
/** And when all are done: one can be woken or started without a card here. */
const IDLE_MS = 10_000;
/** How many of an agent's latest calls are listed under its step. */
const FEED = 4;
/** Tool calls that change what an existing agent is doing. */
const TOUCHES = new Set(["SendMessage", "TaskStop"]);

const RUN_CALL = /^mcp__claude[-_]terminal__agent_run$/;
const RESULT_CALL = /^mcp__claude[-_]terminal__agent_result$/;
/** A prompt that asks for a picture. */
const WANTS_PICTURE = /\b(image|picture|illustration|mock-?up|icon|logo|photo|drawing|artwork|poster|wallpaper|sprite|banner|thumbnail)s?\b/i;
const MAKES = /\b(make|create|generate|draw|design|render|paint|produce)\b/i;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.replace(/^[\s#>*-]+/, "").replace(/[*`_]/g, "").trim())
    .find(Boolean) ?? "";
const isLive = (status: SubAgent["status"]) => status === "running" || status === "waiting";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

interface Call {
  id: string;
  kind: "agent" | "run";
  input: Record<string, unknown>;
  at: number;
  step: Step;
  /** The latest things it did, from its own record. */
  feed: Row[];
  /** The last of them, in words. */
  doing: string;
  /** Its calls still without an answer. */
  waiting: Map<string, Row>;
  /** The record the feed is read from, and how far. */
  source: string;
  offset: number;
  peeking: boolean;
  /** The line with what came of it. */
  outcome: Row | null;
  /** The record it was matched with: an agent's id or a run's. */
  record: string;
  result: { text: string; error: boolean; async: boolean } | null;
  /** How a background agent ended, from its notification. */
  ended: { status: SubAgent["status"]; text: string } | null;
  /** The user spoke again before this call got an answer. */
  cut: boolean;
  drawn: string;
}

export class AgentCards {
  /** The line above the prompt box. */
  readonly strip: HTMLElement;
  private calls = new Map<string, Call>();
  private records: SubAgent[] = [];
  private runs = new Map<string, AgentRun>();
  private transcript = "";
  /** Calls seen that touch an agent, so their results are noticed too. */
  private touches = new Set<string>();
  private dirty = false;
  private asking = false;
  private askedAt = 0;
  private drawnStrip = "";

  constructor(
    private host: ChatAgents,
    private shots: Shots,
    /** The height of the conversation or of the strip changed. */
    private moved: () => void,
    private openFile: (path: string) => void,
  ) {
    this.strip = el("div", "ch-strip");
    this.strip.hidden = true;
  }

  /** Another conversation. */
  reset(transcript: string | null): void {
    this.transcript = transcript ?? "";
    this.calls.clear();
    this.records = [];
    this.runs.clear();
    this.touches.clear();
    // Agents may be at work already, with no card among the messages shown.
    this.poke();
    this.drawStrip();
  }

  /** The conversation's file moved; the cards on screen stay. */
  move(transcript: string): void {
    this.transcript = transcript;
    this.poke();
  }

  /** Whether this tool call starts an agent or a run. */
  starts(name: string): boolean {
    return name === "Agent" || name === "Task" || RUN_CALL.test(name);
  }

  /** A wait for a run that already has its card needs no row of its own. */
  covers(entry: ChatEntry): boolean {
    if (!RESULT_CALL.test(entry.name)) return false;
    const run = str((entry.input as Record<string, unknown> | null)?.run);
    return [...this.calls.values()].some((call) => call.kind === "run" && call.record === run);
  }

  has(toolId: string): boolean {
    return this.calls.has(toolId);
  }

  /** The user spoke: anything still unanswered was interrupted. */
  spoke(): void {
    for (const call of this.calls.values()) if (!call.result) call.cut = true;
  }

  /** Add the step for a call to the chain. */
  add(entry: ChatEntry, chain: HTMLElement): HTMLElement {
    const step = new Step(() => this.open(call));
    step.el.classList.add("tc-agent");
    step.setState("active");
    chain.append(step.el);

    const input = (entry.input ?? {}) as Record<string, unknown>;
    const call: Call = {
      id: entry.toolId,
      kind: RUN_CALL.test(entry.name) ? "run" : "agent",
      input,
      at: Date.parse(entry.time) || 0,
      step,
      feed: [],
      doing: "",
      waiting: new Map(),
      source: "",
      offset: 0,
      peeking: false,
      outcome: null,
      record: "",
      result: null,
      ended: null,
      cut: false,
      drawn: "",
    };
    this.calls.set(entry.toolId, call);
    step.opened = () => void this.peek(call);
    this.dirty = true;
    this.match();
    this.draw(call);
    return step.el;
  }

  result(entry: ChatEntry): void {
    const call = this.calls.get(entry.toolId);
    if (!call) return;
    const text = entry.text;
    const async = !entry.error && call.kind === "agent" && /\b(launched|running in the background)\b/i.test(text.slice(0, 300));
    call.result = { text, error: entry.error, async };
    call.cut = false;
    const named =
      call.kind === "run"
        ? (/with run "([^"]+)"/.exec(text) ?? /\b(run-[0-9a-f]+-\d+)\b/.exec(text))?.[1]
        : /\bagentId:\s*([\w-]+)/i.exec(text)?.[1];
    if (named) call.record = named;
    this.dirty = true;
    this.match();
    this.draw(call);
    this.drawStrip();
  }

  /** A message to an agent, or a stop, and the answer to it: look again. */
  watch(entry: ChatEntry): void {
    if (entry.kind === "tool" && TOUCHES.has(entry.name)) this.touches.add(entry.toolId);
    else if (entry.kind !== "result" || !this.touches.has(entry.toolId)) return;
    this.poke();
  }

  private poke(): void {
    this.dirty = true;
    this.askedAt = 0;
  }

  /**
   * A background agent reported back (its task notification). After a message
   * woke it, the report names that message's call, so the agent's own id
   * finds the card.
   */
  ended(toolId: string, agentId: string, status: string, text: string): void {
    this.poke();
    const call = this.calls.get(toolId) ?? [...this.calls.values()].find((c) => c.record !== "" && c.record === agentId);
    if (!call) return;
    const to = status === "completed" ? "completed" : status === "killed" || status === "stopped" ? "stopped" : "failed";
    call.ended = { status: to, text };
    this.draw(call);
    this.drawStrip();
  }

  runChanged(run: AgentRun): void {
    if (!this.transcript || run.sessionId !== conversationId(this.transcript)) return;
    this.runs.set(run.id, run);
    this.match();
    this.drawAll();
  }

  /** Every agent of this conversation, for the Operator's puppets. */
  staged(): SceneAgent[] {
    const stage = (key: string, agent: SubAgent, doing: string, open: () => void): SceneAgent => ({
      key,
      name: agent.description || agent.agentType || "Agent",
      kind: [agent.provider ? agentName(agent.provider) : agent.agentType, agent.model.replace(/^claude-/, "")].filter(Boolean).join(" · "),
      doing: doing || (agent.toolUses ? `${agent.toolUses} tool calls so far` : ""),
      status: agent.status,
      toolUses: agent.toolUses,
      open,
    });
    const out = new Map<string, SceneAgent>();
    const told = new Set<string>();
    for (const call of this.calls.values()) {
      const agent = this.view(call);
      told.add(agent.id);
      out.set(call.id, stage(call.id, agent, call.doing, () => this.open(call)));
    }
    // Agents started by an agent, or by a call that is no longer on screen.
    for (const agent of [...this.records, ...[...this.runs.values()].map(runAsAgent)]) {
      const key = agent.toolUseId ?? agent.id;
      if (told.has(agent.id) || out.has(key)) continue;
      out.set(key, stage(key, agent, "", () => this.host.open(this.transcript, agent)));
    }
    return [...out.values()];
  }

  /** Forget cards that were dropped from the conversation. */
  prune(): void {
    for (const [id, call] of this.calls) if (!call.step.el.isConnected) this.calls.delete(id);
  }

  /** Look at the records again when something may have changed. */
  refresh(): void {
    if (this.asking || !this.transcript) return;
    const live =
      this.records.some((a) => a.status === "running") ||
      [...this.calls.values()].some((call) => isLive(this.view(call).status));
    if (Date.now() - this.askedAt < (this.dirty || live ? EVERY_MS : IDLE_MS)) return;
    void this.read();
  }

  private async read(): Promise<void> {
    const transcript = this.transcript;
    this.asking = true;
    this.askedAt = Date.now();
    this.dirty = false;
    try {
      const [records, runs] = await Promise.all([
        this.host.subAgents(transcript).catch(() => this.records),
        this.host.runs(conversationId(transcript)).catch(() => [] as AgentRun[]),
      ]);
      if (transcript !== this.transcript) return;
      this.records = records;
      for (const run of runs) this.runs.set(run.id, run);
      this.match();
      this.drawAll();
      // Only the lists that are in sight are read.
      for (const call of this.calls.values()) if (call.step.isOpen && isLive(this.view(call).status)) void this.peek(call);
    } finally {
      this.asking = false;
    }
  }

  /** Pair each card with the record of what it started. */
  private match(): void {
    const taken = new Set([...this.calls.values()].map((call) => call.record).filter(Boolean));
    for (const call of this.calls.values()) {
      if (call.kind === "agent") {
        const exact = this.records.find((a) => a.toolUseId === call.id);
        if (exact) {
          call.record = exact.id;
          taken.add(exact.id);
          continue;
        }
        if (call.record) continue;
        // Records without a call id: the same task, started after the call.
        const said = str(call.input.description).trim();
        const near = this.records
          .filter((a) => !taken.has(a.id) && !a.toolUseId && a.depth <= 1 && a.description.trim() === said)
          .filter((a) => !call.at || a.startedAt >= call.at - 10_000)
          .sort((a, b) => a.startedAt - b.startedAt)[0];
        if (near) {
          call.record = near.id;
          taken.add(near.id);
        }
      } else if (!call.record) {
        const asked = str(call.input.prompt).trim().slice(0, 60);
        const near = [...this.runs.values()]
          .filter((r) => !taken.has(r.id) && r.prompt.trim().slice(0, 60) === asked)
          .filter((r) => !call.at || r.startedAt >= call.at - 10_000)
          .sort((a, b) => a.startedAt - b.startedAt)[0];
        if (near) {
          call.record = near.id;
          taken.add(near.id);
        }
      }
    }
  }

  /** What a card stands for now: the record, or what the call itself tells. */
  private view(call: Call): SubAgent {
    if (call.kind === "run") {
      const run = this.runs.get(call.record);
      if (run) return runAsAgent(run);
    } else {
      // The record wins over what the messages said: an agent that reported
      // back can be at work again.
      const record = this.records.find((a) => a.id === call.record);
      if (record) return record;
    }
    const answered = call.result && !call.result.async;
    const status: SubAgent["status"] = call.ended
      ? call.ended.status
      : call.result?.error
        ? "failed"
        : answered && call.kind === "agent"
          ? "completed"
          : call.cut
            ? "stopped"
            : call.kind === "run" && call.result
              ? "stopped"
              : "running";
    const run = call.kind === "run";
    return {
      id: call.record || call.id,
      description: run ? firstLine(str(call.input.prompt)) : str(call.input.description) || "Helper agent",
      agentType: run ? agentName(str(call.input.agent)) : str(call.input.subagent_type) || "general-purpose",
      provider: run ? str(call.input.agent) : undefined,
      model: run ? "" : str(call.input.model),
      status,
      startedAt: isLive(status) ? call.at : 0,
      endedAt: null,
      tokens: 0,
      toolUses: 0,
      transcript: "",
      depth: 1,
    };
  }

  /** The one-line outcome of a finished card. */
  private outcome(call: Call, agent: SubAgent): string {
    if (isLive(agent.status)) return agent.resumedAt ? "Working again on a new message" : "";
    if (call.kind === "run") {
      const run = this.runs.get(call.record);
      if (run) return firstLine(run.status === "done" ? run.text : run.error);
      return call.result?.error ? firstLine(call.result.text) : "";
    }
    if (call.ended?.text) return firstLine(call.ended.text);
    return call.result && !call.result.async ? firstLine(call.result.text) : "";
  }

  private open(call: Call): void {
    const agent = this.view(call);
    if (agent.transcript) this.host.open(this.transcript, agent);
    else {
      this.poke();
      void this.read().then(() => {
        const found = this.view(call);
        if (found.transcript) this.host.open(this.transcript, found);
      });
    }
  }

  private draw(call: Call): void {
    const agent = this.view(call);
    const run = call.kind === "run" ? this.runs.get(call.record) : undefined;
    const outcome = this.outcome(call, agent);
    this.drawPictures(call, agent, run);
    const sig = JSON.stringify([agent.id, agent.status, agent.description, agent.agentType, agent.model, agent.tokens, agent.startedAt, agent.endedAt, agent.run?.tokensIn, agent.run?.tokensOut, outcome, Boolean(agent.transcript)]);
    if (sig === call.drawn) return;
    call.drawn = sig;

    const { step } = call;
    const live = isLive(agent.status);
    const status = agent.status;
    step.setState(
      status === "running" ? "active" : status === "waiting" ? "waiting" : status === "completed" ? "done" : status === "stopped" ? "pending" : "failed",
    );
    step.el.dataset.status = status;
    step.setTitle(agent.description || agent.agentType || "Agent");
    step.tag.hidden = false;
    step.tag.className = `tc-tag${live ? " live" : status === "failed" || status === "denied" ? " bad" : ""}`;
    step.tag.replaceChildren(...(agent.provider ? [agentMark(agent.provider, 11)] : []), agentTimes.kind(agent));
    step.meta.hidden = false;
    step.meta.replaceChildren(...agentTimes.parts(agent));
    step.tools.replaceChildren(...(agent.run && status === "running" ? [stopButton(agent, (id) => this.host.stop(id))] : []));

    call.outcome = null;
    if (outcome && !live) {
      const bad = status === "failed" || status === "denied";
      call.outcome = new Row({ tool: "say", label: bad ? "Error" : "Result", icon: bad ? "warning" : "check", detail: outcome, title: outcome });
      call.outcome.el.classList.add(bad ? "failed" : "done");
    } else if (outcome) {
      step.meta.append(el("span", "", outcome));
    }
    this.drawFeed(call, live);
    // At work it stays open; over, it folds to its title.
    step.auto(live || detailsShown(), true);
    if (live && step.isOpen) void this.peek(call);
    this.moved();
  }

  /** The rows under an agent's step: its latest calls while at work, its outcome after. */
  private drawFeed(call: Call, live = isLive(this.view(call).status)): void {
    const rows = live ? call.feed : call.outcome ? [call.outcome] : [];
    const last = call.feed[call.feed.length - 1];
    for (const row of call.feed) row.setRunning(live && row === last && !row.el.matches(".done, .failed"));
    const shown = call.step.body.children;
    if (shown.length === rows.length && rows.every((row, i) => shown[i] === row.el)) return;
    call.step.body.replaceChildren(...rows.map((row) => row.el));
    this.moved();
  }

  private async peek(call: Call): Promise<void> {
    const agent = this.view(call);
    if (!agent.transcript || call.peeking || !isLive(agent.status)) return;
    if (call.source !== agent.transcript) {
      call.source = agent.transcript;
      call.offset = 0;
      call.feed = [];
      call.waiting.clear();
    }
    call.peeking = true;
    try {
      const chunk = await this.host.peek(agent, call.offset);
      call.offset = chunk.offset;
      // Only the newest are listed: the rest need not be built.
      for (const entry of chunk.entries.slice(-FEED * 4)) {
        if (entry.kind === "tool") {
          const spec = rowSpec(entry.name, (entry.input ?? {}) as Record<string, unknown>, this.openFile);
          const row = new Row(spec);
          call.doing = [spec.label, spec.file?.path.split(/[\\/]/).pop() ?? spec.pill ?? spec.detail].filter(Boolean).join(" ").slice(0, 60);
          if (call.offset) row.enter(0);
          call.waiting.set(entry.toolId, row);
          call.feed.push(row);
        } else if (entry.kind === "result") {
          call.waiting.get(entry.toolId)?.el.classList.add(entry.error ? "failed" : "done");
          call.waiting.delete(entry.toolId);
        } else if (entry.kind === "text" && firstLine(entry.text)) {
          const row = new Row({ tool: "say", label: "Says", icon: "chat", detail: firstLine(entry.text) });
          row.el.classList.add("done");
          call.feed.push(row);
        }
      }
      call.feed = call.feed.slice(-FEED);
      this.drawFeed(call);
    } catch {
      /* its record may not exist yet */
    } finally {
      call.peeking = false;
    }
  }

  /** A run's pictures, or the placeholder while one is being made. */
  private drawPictures(call: Call, agent: SubAgent, run: AgentRun | undefined): void {
    if (call.kind !== "run") return;
    const images = run?.images ?? [];
    let shots = call.step.after.querySelector<HTMLElement>(":scope > .ch-shots");
    if (!shots) call.step.after.append((shots = el("div", "ch-shots")));
    const making = shots.querySelector<HTMLElement>(":scope > .ch-shot.making");
    const prompt = run?.prompt ?? str(call.input.prompt);
    const wanted = agent.status === "running" && !images.length && WANTS_PICTURE.test(prompt) && MAKES.test(prompt);
    if (wanted && !making) {
      shots.append(this.shots.placeholder());
      this.moved();
      return;
    }
    const shown = new Set(Array.from(shots.children, (child) => (child as HTMLElement).dataset.path));
    let spare = making;
    for (const path of images) {
      if (shown.has(keyOf(path))) continue;
      if (spare) {
        this.shots.fill(spare, path);
        spare = null;
      } else {
        const frame = this.shots.frame(path, "run");
        if (frame) shots.append(frame);
      }
    }
    if (making && !images.length && !wanted) making.remove();
  }

  private drawAll(): void {
    for (const call of this.calls.values()) this.draw(call);
    this.drawStrip();
  }

  private drawStrip(): void {
    const live = new Map<string, SubAgent>();
    for (const call of this.calls.values()) {
      const agent = this.view(call);
      if (isLive(agent.status)) live.set(agent.id, agent);
    }
    // Agents started by an agent, or by a call that is no longer on screen.
    const known = new Set([...this.calls.values()].map((call) => call.record));
    for (const agent of [...this.records, ...[...this.runs.values()].map(runAsAgent)]) {
      if (isLive(agent.status) && !known.has(agent.id)) live.set(agent.id, agent);
    }

    const list = [...live.values()];
    const sig = list.map((a) => `${a.id}:${a.status}:${a.description}:${a.transcript !== ""}`).join("|");
    if (sig === this.drawnStrip) return;
    this.drawnStrip = sig;
    const was = this.strip.hidden;
    this.strip.hidden = !list.length;
    if (!list.length) {
      this.strip.replaceChildren();
    } else {
      const waiting = list.every((a) => a.status === "waiting");
      const mark = el("span", `ch-strip-mark ${waiting ? "waiting" : "running"}`);
      mark.append(glyph(waiting ? "clock" : "sync", 13));
      const count = el("span", "ch-strip-count", `${list.length} agent${list.length === 1 ? "" : "s"} ${waiting ? "waiting for you" : "working"}`);
      const names = el("div", "ch-strip-names");
      for (const agent of list) {
        const name = el("button", "ch-strip-name", agent.description || agent.agentType);
        name.type = "button";
        if (agent.provider) name.prepend(agentMark(agent.provider, 12));
        name.title = `${agent.description}\n${agent.agentType}, ${agentStatusWord(agent.status).toLowerCase()}`;
        name.disabled = !agent.transcript;
        name.addEventListener("click", () => this.host.open(this.transcript, agent));
        names.append(name);
      }
      sideScroll(names);
      this.strip.replaceChildren(mark, count, names);
    }
    if (was !== this.strip.hidden) this.moved();
  }
}
