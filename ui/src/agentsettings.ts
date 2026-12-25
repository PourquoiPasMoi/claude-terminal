/**
 * Settings > Agents: the other command-line agents the app can connect to,
 * one card each, with sign in, plan limits and sign out.
 */

import { agentMark, PROVIDERS } from "./agentruns";
import "./agentsettings.css";
import { glyph } from "./icons";

export interface AgentStatus {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
  state: "missing" | "outdated" | "signedOut" | "signedIn" | "error";
  detail: string | null;
  plan: string | null;
  connected: boolean;
}

export interface AgentUsage {
  plan: string | null;
  primaryPercent: number | null;
  primaryResetsAt: number | null;
  weeklyPercent: number | null;
  weeklyResetsAt: number | null;
}

export interface AgentInstallPlan {
  command: string;
  source: string;
  /** What the installer does and leaves alone. */
  note?: string;
}

export interface AgentsHost {
  status(): Promise<AgentStatus[]>;
  installPlan(id: string): Promise<AgentInstallPlan>;
  install(id: string, onLine: (line: string) => void): Promise<boolean>;
  /** Stop a running install. Without it the install has no Cancel button. */
  installCancel?(id: string): Promise<void>;
  login(id: string): Promise<boolean>;
  loginCancel(id: string): Promise<void>;
  logout(id: string): Promise<void>;
  connect(id: string, on: boolean): Promise<void>;
  usage(id: string): Promise<AgentUsage | null>;
  confirm(title: string, text: string, action: string): Promise<boolean>;
}

const MAX_LINES = 200;

/** What a card is doing right now, on top of what the last status said. */
type Step =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "plan"; plan: AgentInstallPlan }
  | { kind: "installing"; lines: string[]; cancelled: boolean }
  | { kind: "signingIn"; cancelled: boolean };

interface Card {
  id: string;
  root: HTMLElement;
  status: AgentStatus | null;
  step: Step;
  /** The last action's failure, shown until the next action. */
  problem: string;
  /** Installer output kept after a failed install. */
  log: string[];
  usage: AgentUsage | null | undefined;
  /** What is on screen, so only a real change fades in. */
  view: string;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function button(label: string, onClick: () => void, icon = "", primary = false): HTMLButtonElement {
  const b = make("button", primary ? "set-btn agent-btn primary" : "set-btn agent-btn");
  b.type = "button";
  if (icon) b.append(glyph(icon, 14));
  b.append(label);
  b.addEventListener("click", onClick);
  return b;
}

function actions(...buttons: HTMLElement[]): HTMLElement {
  const row = make("div", "agent-actions");
  row.append(...buttons);
  return row;
}

function note(text: string, cls = "agent-note"): HTMLElement {
  return make("p", cls, text);
}

/** Label and value pairs, such as plan and version. */
function facts(pairs: [string, string | null][]): HTMLElement {
  const list = make("dl", "agent-facts");
  for (const [label, value] of pairs) {
    if (!value) continue;
    const item = make("div");
    item.append(make("dt", "", label), make("dd", "", value));
    list.append(item);
  }
  return list;
}

function resetText(at: number | null): string {
  if (!at) return "";
  // Seconds or milliseconds since 1970.
  const date = new Date(at < 1e12 ? at * 1000 : at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return `Resets at ${time}`;
  return `Resets ${date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}

function limit(label: string, percent: number | null, resetsAt: number | null): HTMLElement {
  const known = percent !== null && Number.isFinite(percent);
  const share = known ? Math.max(0, Math.min(100, percent)) : 0;
  const row = make("div", share >= 80 ? "agent-limit high" : "agent-limit");
  const head = make("div", "agent-limit-head");
  head.append(make("span", "", label), make("span", "agent-limit-value", known ? `${Math.round(share)}% used` : "Not reported"));
  const bar = make("div", "agent-bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", label);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  if (known) bar.setAttribute("aria-valuenow", String(Math.round(share)));
  const fill = make("i");
  fill.style.transform = `scaleX(${share / 100})`;
  bar.append(fill);
  row.append(head, bar);
  const resets = resetText(resetsAt);
  if (resets) row.append(make("div", "agent-limit-reset", resets));
  return row;
}

export function agentsSection(host: AgentsHost): HTMLElement {
  const section = make("section", "set-pane");
  section.dataset.tab = "agents";
  section.hidden = true;
  section.append(make("h2", "", "AGENTS"));
  const list = make("div", "agent-list");
  section.append(list);

  const cards = new Map<string, Card>();
  let asked = 0;

  const card = (id: string): Card => {
    let found = cards.get(id);
    if (!found) {
      const root = make("div", "set-row agent-card");
      root.dataset.k = `agents connect ${id} openai chatgpt install sign in limits usage`;
      found = { id, root, status: null, step: { kind: "idle" }, problem: "", log: [], usage: undefined, view: "" };
      cards.set(id, found);
      list.append(root);
    }
    return found;
  };

  const loadUsage = async (c: Card) => {
    let usage: AgentUsage | null = null;
    try {
      usage = await host.usage(c.id);
    } catch {
      /* shown as not available */
    }
    c.usage = usage;
    draw(c);
  };

  const refresh = async () => {
    const turn = ++asked;
    let list: AgentStatus[];
    try {
      list = await host.status();
    } catch (err) {
      if (turn !== asked) return;
      for (const c of cards.values()) {
        const name = c.status?.name ?? (c.id === "codex" ? "Codex" : c.id);
        c.status = {
          ...(c.status ?? { id: c.id, name, installed: false, version: null, path: null, plan: null, connected: false }),
          state: "error",
          detail: String(err),
        };
        draw(c);
      }
      return;
    }
    if (turn !== asked) return;
    for (const [id, c] of cards) {
      if (list.some((s) => s.id === id)) continue;
      c.root.remove();
      cards.delete(id);
    }
    for (const status of list) {
      const c = card(status.id);
      c.status = status;
      draw(c);
      if (status.state === "signedIn" && status.connected) void loadUsage(c);
      else c.usage = undefined;
    }
  };

  /** Run one action on a card, keep its failure, then ask for the status again. */
  const act = async (c: Card, work: () => Promise<void>) => {
    c.problem = "";
    c.log = [];
    try {
      await work();
    } catch (err) {
      c.problem = String(err);
    }
    c.step = { kind: "idle" };
    await refresh();
    draw(c);
  };

  const simple = (c: Card, work: () => Promise<void>) => {
    c.step = { kind: "working" };
    draw(c);
    void act(c, work);
  };

  const showPlan = async (c: Card) => {
    c.problem = "";
    c.log = [];
    c.step = { kind: "working" };
    draw(c);
    try {
      c.step = { kind: "plan", plan: await host.installPlan(c.id) };
    } catch (err) {
      c.step = { kind: "idle" };
      c.problem = String(err);
    }
    draw(c);
  };

  const install = (c: Card) => {
    const step: Step = { kind: "installing", lines: [], cancelled: false };
    c.step = step;
    draw(c);
    void act(c, async () => {
      const ok = await host.install(c.id, (line) => {
        step.lines.push(line);
        if (step.lines.length > MAX_LINES) step.lines.shift();
        const log = c.root.querySelector<HTMLElement>(".agent-log");
        if (!log) return;
        log.textContent = step.lines.join("\n");
        log.scrollTop = log.scrollHeight;
      }).catch((err) => {
        if (step.cancelled) return false;
        c.log = step.lines;
        throw err;
      });
      if (!ok && !step.cancelled) {
        c.log = step.lines;
        c.problem = "The installation did not finish.";
      }
    });
  };

  const signIn = (c: Card) => {
    const step: Step = { kind: "signingIn", cancelled: false };
    c.step = step;
    draw(c);
    void act(c, async () => {
      const ok = await host.login(c.id).catch((err) => {
        if (step.cancelled) return false;
        throw err;
      });
      if (!ok && !step.cancelled) c.problem = "Sign in did not finish.";
    });
  };

  const signOut = async (c: Card, name: string) => {
    const yes = await host.confirm(
      `Sign out of ${name}?`,
      c.id === "codex"
        ? "This also signs you out of the Codex desktop app on this computer."
        : `${name} will need a new sign in on this computer.`,
      "Sign out",
    );
    if (yes) simple(c, () => host.logout(c.id));
  };

  const body = (c: Card, s: AgentStatus): { view: string; nodes: HTMLElement[] } => {
    const step = c.step;
    switch (step.kind) {
      case "working":
        return { view: "working", nodes: [note("Working…")] };
      case "plan": {
        const command = make("pre", "agent-command", step.plan.command);
        return {
          view: "plan",
          nodes: [
            note("This command will run on this computer:"),
            command,
            ...(step.plan.note ? [note(step.plan.note)] : []),
            note(`Source: ${step.plan.source}`, "agent-source"),
            actions(
              button(s.state === "outdated" ? "Update now" : "Install now", () => install(c), "download", true),
              button("Cancel", () => {
                c.step = { kind: "idle" };
                draw(c);
              }),
            ),
          ],
        };
      }
      case "installing": {
        const log = make("pre", "agent-command agent-log", step.lines.join("\n"));
        log.setAttribute("role", "log");
        const nodes: HTMLElement[] = [note(s.state === "outdated" ? "Updating…" : "Installing…"), log];
        const stop = host.installCancel?.bind(host);
        if (stop) {
          const cancel = button(step.cancelled ? "Cancelling…" : "Cancel", () => {
            step.cancelled = true;
            cancel.disabled = true;
            cancel.textContent = "Cancelling…";
            void stop(c.id).catch(() => {});
          });
          cancel.disabled = step.cancelled;
          nodes.push(actions(cancel));
        }
        return { view: "installing", nodes };
      }
      case "signingIn": {
        const cancel = button("Cancel", () => {
          step.cancelled = true;
          cancel.disabled = true;
          void host.loginCancel(c.id).catch(() => {});
        });
        cancel.disabled = step.cancelled;
        return { view: "signingIn", nodes: [note("Waiting for your browser…"), actions(cancel)] };
      }
    }

    switch (s.state) {
      case "missing":
        return {
          view: "missing",
          nodes: [
            ...(s.detail ? [note(s.detail)] : []),
            actions(button("Install", () => void showPlan(c), "download", true)),
          ],
        };
      case "outdated":
        return {
          view: "outdated",
          nodes: [
            note(s.detail ?? "This version is too old to connect."),
            facts([["Version", s.version]]),
            actions(button("Update", () => void showPlan(c), "download", true)),
          ],
        };
      case "signedOut":
        return {
          view: "signedOut",
          nodes: [
            ...(s.detail ? [note(s.detail)] : []),
            facts([["Version", s.version]]),
            actions(button("Sign in", () => signIn(c), "external", true)),
          ],
        };
      case "error":
        return {
          view: "error",
          nodes: [
            note(s.detail ?? "Something went wrong.", "agent-problem"),
            actions(button("Retry", () => simple(c, async () => {}), "refresh")),
          ],
        };
      case "signedIn": {
        const out = button("Sign out of " + s.name, () => void signOut(c, s.name));
        out.classList.add("agent-out");
        const more = s.detail && s.detail !== `Signed in to ${s.name}.` ? [note(s.detail)] : [];
        if (!s.connected) {
          return {
            view: "signedIn",
            nodes: [
              ...more,
              facts([["Plan", s.plan], ["Version", s.version]]),
              actions(button("Connect to Claude Terminal", () => simple(c, () => host.connect(c.id, true)), "link", true), out),
            ],
          };
        }
        const limits = make("div", "agent-limits");
        const u = c.usage;
        if (u === undefined) limits.append(note("Reading limits…"));
        else if (u === null) limits.append(note("Limits are not available right now."));
        else {
          limits.append(
            limit("5-hour limit", u.primaryPercent, u.primaryResetsAt),
            limit("Weekly limit", u.weeklyPercent, u.weeklyResetsAt),
          );
        }
        const asks = note(
          `Claude Terminal asks you before ${s.name} starts a task. For read-only tasks you can allow a whole conversation until the app closes.`,
          "agent-asks",
        );
        asks.prepend(glyph("lock", 14));
        return {
          view: "connected",
          nodes: [
            ...more,
            facts([["Plan", u?.plan ?? s.plan], ["Version", s.version]]),
            limits,
            asks,
            note(`Conversations already open need to be reopened before Claude can use ${s.name}.`),
            actions(button("Disconnect", () => simple(c, () => host.connect(c.id, false))), out),
          ],
        };
      }
    }
  };

  const STATE: Record<AgentStatus["state"], string> = {
    missing: "Not installed",
    outdated: "Needs update",
    signedOut: "Signed out",
    signedIn: "Signed in",
    error: "Error",
  };

  function draw(c: Card): void {
    const s = c.status;
    const name = s?.name ?? (c.id === "codex" ? "Codex" : c.id);
    const head = make("div", "agent-head");
    const mark = make("span", "agent-mark");
    mark.append(agentMark(c.id, 20));
    const text = make("div", "set-text");
    text.append(make("b", "", name));
    const about = PROVIDERS[c.id]?.about;
    if (about) text.append(make("p", "", about));
    head.append(mark, text);

    const { view, nodes } = s ? body(c, s) : { view: "checking", nodes: [note("Checking…")] };
    if (s) {
      const on = s.state === "signedIn" && s.connected;
      const state = make("span", `agent-state ${on ? "on" : s.state}`, on ? "Connected" : STATE[s.state]);
      if (on) state.prepend(glyph("check", 12));
      head.append(state);
    }

    const content = make("div", c.view && c.view !== view ? "agent-body enter" : "agent-body");
    content.setAttribute("aria-live", "polite");
    if (c.problem && c.step.kind === "idle") content.append(note(c.problem, "agent-problem"));
    if (c.log.length && c.step.kind === "idle") content.append(make("pre", "agent-command agent-log", c.log.join("\n")));
    content.append(...nodes);
    c.view = view;

    // Keep the keyboard in the card when its buttons are replaced.
    const held = c.root.contains(document.activeElement);
    c.root.replaceChildren(head, content);
    if (held) c.root.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }

  draw(card("codex"));

  // Ask again each time the section comes on screen; nothing runs while hidden.
  let shown = false;
  new IntersectionObserver((entries) => {
    const visible = entries[entries.length - 1].isIntersecting;
    if (visible && !shown) void refresh();
    shown = visible;
  }).observe(section);

  return section;
}
