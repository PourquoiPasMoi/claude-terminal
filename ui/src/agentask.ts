/**
 * The question shown in a conversation before a connected agent may start:
 * who, what it may do, and the task. Nothing runs until it is answered.
 */

import "./agentask.css";
import { agentName, agentMark } from "./agentruns";
import type { AgentAsk, AgentRun } from "./backend";

import type { Pane } from "./pane";

export interface AgentAskHost {
  panes(): Pane[];
  active(): Pane;
  focus(pane: Pane): void;
  answer(ask: string, allow: boolean, remember: boolean): Promise<void>;
  /** A new question; `seen` is false when its card is not on screen. */
  attention(ask: AgentAsk, seen: boolean): void;
}

/** Keys pressed this soon after a card appears were meant for something else. */
const GUARD_MS = 800;

const folderName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** "Read only", or where it may write. */
export function modeWords(mode: AgentAsk["mode"], cwd: string): string {
  return mode === "edit" ? `Can edit files in ${cwd}` : "Read only";
}

interface Card {
  ask: AgentAsk;
  box: HTMLElement;
  away: HTMLElement;
  deny: HTMLButtonElement;
  sizes: ResizeObserver;
  /** An answer is on its way. */
  busy: boolean;
  /** The run stopped waiting while an answer was on its way. */
  settled: boolean;
}

export class AgentAsks {
  private cards = new Map<string, Card>();
  /** Runs that no longer wait, so a late copy of their question is ignored. */
  private over = new Set<string>();

  constructor(private host: AgentAskHost) {}

  /** Does this terminal wait for an answer about another agent? */
  waitingIn(pane: Pane): boolean {
    return [...this.cards.values()].some((card) => this.home(card.ask) === pane);
  }

  /** The oldest open question, for the tray text. */
  first(): AgentAsk | undefined {
    return this.cards.values().next().value?.ask;
  }

  /** Questions still open after the window was reloaded. */
  recover(runs: AgentRun[]): void {
    for (const run of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
      if (run.status !== "waiting") continue;
      const { id, agent, prompt, mode, cwd, pane, sessionId } = run;
      this.add({ ask: id, agent, prompt, mode, cwd, pane, sessionId });
    }
  }

  runChanged(run: AgentRun): void {
    if (run.status === "waiting") return;
    this.over.add(run.id);
    const card = this.cards.get(run.id);
    if (!card) return;
    if (card.busy) card.settled = true;
    else this.remove(run.id);
  }

  add(ask: AgentAsk): void {
    if (this.over.has(ask.ask) || this.cards.has(ask.ask)) return;
    const card = this.build(ask);
    this.cards.set(ask.ask, card);
    this.mount(card);
    // After a layout, to know whether it can be seen.
    window.setTimeout(() => {
      if (!this.cards.has(ask.ask)) return;
      const shown = this.uncovered(card);
      // Focus is taken only in the terminal in use, never from another one.
      // With the window in the background it is there on the way back.
      if (shown && this.home(ask) === this.host.active()) card.deny.focus({ preventScroll: true });
      this.host.attention(ask, shown && !document.hidden && document.hasFocus());
    }, 60);
  }

  /** Terminals opened, closed or changed conversation: keep each card with its own. */
  place(): void {
    for (const card of this.cards.values()) this.mount(card);
  }

  /** Bring a question into view. */
  show(id: string): void {
    const card = this.cards.get(id);
    if (!card) return;
    this.mount(card);
    this.host.focus(this.home(card.ask));
    card.box.scrollIntoView({ block: "nearest" });
    card.deny.focus({ preventScroll: true });
  }

  /** The terminal that asked; the one in use when it is not open here. */
  private home(ask: AgentAsk): Pane {
    const panes = this.host.panes();
    return (
      panes.find((p) => p.isRunning && p.id === ask.pane) ??
      panes.find((p) => p.conversation === ask.sessionId) ??
      this.host.active()
    );
  }

  private mount(card: Card): void {
    const pane = this.home(card.ask);
    const own = (pane.isRunning && pane.id === card.ask.pane) || pane.conversation === card.ask.sessionId;
    card.away.hidden = own;
    let stack = pane.el.querySelector<HTMLElement>(":scope > .ask-stack");
    if (!stack) {
      stack = el("div", "ask-stack");
      pane.el.insertBefore(stack, pane.el.querySelector(":scope > .pane-body"));
    }
    if (card.box.parentElement === stack) return;
    const left = card.box.parentElement;
    stack.append(card.box);
    if (left && !left.children.length) left.remove();
  }

  /** Laid out with nothing over it. */
  private uncovered(card: Card): boolean {
    const r = card.box.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(20, r.height / 2));
    return card.box.contains(hit);
  }

  private remove(id: string, hadFocus = false): void {
    const card = this.cards.get(id);
    if (!card) return;
    this.cards.delete(id);
    card.sizes.disconnect();
    const held = hadFocus || card.box.contains(document.activeElement);
    const stack = card.box.parentElement;
    card.box.remove();
    if (stack && !stack.children.length) stack.remove();
    if (!held) return;
    const next = this.cards.values().next().value;
    if (next && this.home(next.ask) === this.home(card.ask)) next.deny.focus({ preventScroll: true });
    else this.home(card.ask).focus();
  }

  private build(ask: AgentAsk): Card {
    const name = agentName(ask.agent);
    const box = el("section", "ask");
    box.setAttribute("role", "alertdialog");
    const label = `${name} wants to run a task`;
    box.setAttribute("aria-label", label);

    const head = el("div", "ask-head");
    head.append(agentMark(ask.agent, 16), el("b", "ask-title", label));
    const mode = el("div", `ask-mode ${ask.mode}`, modeWords(ask.mode, ask.cwd));
    mode.title = `Folder: ${ask.cwd}`;
    const away = el("div", "ask-away", `Asked by a conversation in ${folderName(ask.cwd)} that is not open here.`);

    const prompt = el("div", "ask-prompt", ask.prompt);
    prompt.tabIndex = 0;
    prompt.setAttribute("aria-label", "The task");
    const more = el("button", "ask-more", "Show all");
    more.type = "button";
    more.hidden = true;
    more.setAttribute("aria-expanded", "false");
    more.addEventListener("click", () => {
      const open = prompt.classList.toggle("open");
      more.textContent = open ? "Show less" : "Show all";
      more.setAttribute("aria-expanded", String(open));
      if (!open) prompt.scrollTop = 0;
    });
    const sizes = new ResizeObserver(() => {
      if (!prompt.classList.contains("open")) more.hidden = prompt.scrollHeight <= prompt.clientHeight + 1;
    });
    sizes.observe(prompt);

    const problem = el("p", "ask-problem");
    problem.setAttribute("role", "alert");
    problem.hidden = true;

    const actions = el("div", "ask-actions");
    const button = (text: string, cls: string, allow: boolean, remember: boolean) => {
      const b = el("button", cls, text);
      b.type = "button";
      b.addEventListener("click", () => void answer(allow, remember));
      actions.append(b);
      return b;
    };
    const deny = button("Deny", "ask-btn", false, false);
    button("Allow", "ask-btn ask-allow", true, false);
    if (ask.mode === "read") {
      button("Allow for this conversation", "ask-btn", true, true).title =
        "Read-only tasks from this conversation start without asking until the app closes";
    }

    const answer = async (allow: boolean, remember: boolean) => {
      const card = this.cards.get(ask.ask);
      if (!card || card.busy) return;
      card.busy = true;
      problem.hidden = true;
      // Disabling the buttons drops the focus, so note where it was first.
      const held = box.contains(document.activeElement);
      const lock = (on: boolean) => actions.querySelectorAll("button").forEach((b) => (b.disabled = on));
      lock(true);
      try {
        await this.host.answer(ask.ask, allow, remember);
        this.over.add(ask.ask);
        this.remove(ask.ask, held);
      } catch (error) {
        card.busy = false;
        problem.textContent = error instanceof Error ? error.message : String(error);
        problem.hidden = false;
        if (!card.settled) {
          lock(false);
          return;
        }
        // Nothing left to answer: keep the reason until it is read.
        const close = el("button", "ask-btn", "Close");
        close.type = "button";
        close.addEventListener("click", () => this.remove(ask.ask));
        actions.replaceChildren(close);
        close.focus({ preventScroll: true });
      }
    };

    // Enter never answers unless the user has moved to a button with Tab.
    let tabbed = false;
    const shownAt = performance.now();
    box.addEventListener("keydown", (event) => {
      if (event.key === "Tab") tabbed = true;
      if (event.key !== "Enter" && event.key !== " ") return;
      const early = performance.now() - shownAt < GUARD_MS || event.repeat;
      if (early || (event.key === "Enter" && !tabbed)) event.preventDefault();
    });

    box.append(head, mode, away, prompt, more, problem, actions);
    return { ask, box, away, deny, sizes, busy: false, settled: false };
  }
}
