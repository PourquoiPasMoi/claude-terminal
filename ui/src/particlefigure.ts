/**
 * The particle figure as the Operator: where it stands in the panel (and on
 * the floating one), and which of its states shows what Claude is doing.
 * Nothing is made until it is the chosen figure.
 */
import "./particle.css";
import { openRunner } from "./game";
import {
  HALO_STYLES,
  mountParticleAgent,
  PARTICLE_AGENT_STATES,
  type ParticleAgent,
  type ParticleAgentState,
} from "./particle";
import { FigureScene, type SceneAgent } from "./particlescene";
import { PuppetLayer } from "./particlepuppets";
import type { AgentRun, HookEvent } from "./backend";
import type { Pane } from "./pane";
import { pref } from "./prefs";
import { skin } from "./skin";
import type { Theme } from "./theme";

export type Figure = "particle" | "claude" | "orb";

/** White light leaning toward an accent colour. */
export function softTint(accent: string, share = 0.35): string {
  const n = parseInt(accent.slice(1), 16);
  const lean = (channel: number) => Math.round(255 - (255 - channel) * share);
  return `#${[n >> 16, n >> 8, n].map((c) => lean(c & 255).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The figure chosen in Settings > Appearance. Never chosen: the particle
 * figure in Studio and Noir, the pixel Claude in Classic.
 */
export function figureChoice(): Figure {
  const chosen = pref("operator");
  if (chosen === "particle" || chosen === "claude" || chosen === "orb") return chosen;
  return skin() === "classic" ? "claude" : "particle";
}

export interface ParticleFigureHost {
  /** The panel's figure canvas: its box is where this figure stands. */
  canvas: HTMLCanvasElement;
  /** The terminal the panel shows. */
  pane(): Pane | null | undefined;
  /** The window is minimised or in the tray. */
  hidden(): boolean;
  /** Sync with other computers: running now, and a mark that changes when files moved. */
  sync(): { busy: boolean; moved: string };
  /** Colour of the light, "#rrggbb". */
  tint(): string;
  /** Colour for an agent that failed, "#rrggbb". */
  alert(): string;
  /** Colours for the runner, found by seven quick clicks. */
  runnerTheme: Theme;
}

/** What the hooks told about one terminal that its activity does not say. */
interface Seen {
  errorUntil: number;
  /** The tool call in hand is looking over changes. */
  reviewing: boolean;
  /** This turn is a review, or is planning. */
  reviewTurn: boolean;
  planning: boolean;
  /** Helper agents left running in the background, by tool call id. */
  agents: Set<string>;
}

/** Without a hand on the computer for this long, it dozes off. */
const SLEEP_AFTER = 4 * 60_000;
const ERROR_FOR = 2400;
/** A key press counts as typing this long. */
const TYPING_FOR = 3500;
/** A click into an empty composer is listened to this long. */
const ATTENTIVE_FOR = 6000;
const MOVED_FOR = 3000;
const COMPOSER = ".ch-input textarea, textarea.sp-input";
const DIFF = /\bgit\b[^|;&]*\s(diff|show)\b|\bgh\s+pr\s+(diff|view)\b/;
const AGENT_TOOLS = ["Agent", "Task"];
/** How often the conversation's agents are asked after. */
const AGENTS_EVERY = 300;
/** What the lab's pretend agents and reply are made of. */
const PRETEND = [
  ["Find the login bug", "Explore · haiku", "Grep expires in src"],
  ["Write the tests", "general-purpose · sonnet", "Edit session.test.ts"],
  ["Review the diff", "Codex · review", "git diff main"],
  ["Read the docs", "Explore · haiku", "Read docs/auth.md"],
  ["Draw the icons", "Codex · image", "making a picture"],
  ["Check the build", "general-purpose · opus", "npm run build"],
  ["Trace the slow query", "Explore · sonnet", "Grep SELECT"],
  ["Update the changelog", "general-purpose · haiku", "Edit CHANGELOG.md"],
];
const REPLY = "I fixed the Session check: tokens now expire after 30 minutes (not 30 seconds).\nRun `npm test` again! All 214 pass… see src/session.ts:42 🎉\n";

/** The states are forced by hand from a strip under the figure: demo, or ?lab. */
const labWanted = (): boolean => {
  const asked = new URLSearchParams(location.search).get("lab");
  if (asked !== null) return asked !== "0";
  return !("__TAURI_INTERNALS__" in window) || pref("figureLab") === "1";
};

export class ParticleFigure {
  private readonly box = document.createElement("div");
  private readonly still = window.matchMedia("(prefers-reduced-motion: reduce)");
  private figure: ParticleAgent | null = null;
  /** WebGL could not start: the pixel Claude is shown instead. */
  private broken = false;
  private readonly seen = new WeakMap<Pane, Seen>();
  /** Connected agents working now: run id -> the terminal that asked. */
  private readonly runs = new Map<string, number>();
  private typedAt = -1e9;
  private composerAt = -1e9;
  private activeAt = performance.now();
  private movedAt = -1e9;
  private moved: string | null = null;
  private planAt = 0;
  private planOn = false;
  private placed = "";
  private lab: HTMLElement | null = null;
  private labNote: HTMLElement | null = null;
  private forced: ParticleAgentState | null = null;
  private halo = 0;
  private noted = 0;
  /** The bar, strings, puppets and keys under the figure. */
  private readonly scene = new FigureScene();
  private readonly puppets = new PuppetLayer();
  private agentsOf: Pane | null = null;
  private askedAgents = 0;
  /** The lab's pretend agents and reply, in place of the real ones. */
  private pretend: SceneAgent[] | null = null;
  private saying: { from: number; said: number } | null = null;
  /** Who was at work and whether keys were out; a change is drawn at once. */
  private drawn = "";

  constructor(private host: ParticleFigureHost) {
    this.box.className = "op-particle";
    const active = () => (this.activeAt = performance.now());
    for (const type of ["pointermove", "pointerdown", "keydown", "wheel"]) {
      window.addEventListener(type, active, { capture: true, passive: true });
    }
    document.addEventListener("input", (event) => {
      if (event.target instanceof Element && event.target.matches(COMPOSER)) this.keystroke();
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target instanceof Element && event.target.closest(COMPOSER)) this.composerAt = performance.now();
      },
      true,
    );
    this.listenForClicks();
  }

  /** A key press for Claude, in a terminal or a composer. */
  keystroke(): void {
    this.typedAt = this.activeAt = performance.now();
    this.figure?.ripple(1);
  }

  /** Every hook event of every terminal; `shown`: it is the panel's terminal. */
  hook(pane: Pane, event: HookEvent, shown: boolean): void {
    const seen = this.about(pane);
    const tool = event.tool ?? "";
    switch (event.event) {
      case "UserPromptSubmit":
        seen.reviewing = seen.reviewTurn = false;
        if (shown) this.figure?.ripple(1.5);
        break;
      case "PreToolUse":
        seen.reviewing = (tool === "Bash" || tool === "PowerShell") && DIFF.test(event.detail ?? "");
        if (tool === "Skill" && /review/i.test(event.detail ?? "")) seen.reviewTurn = true;
        if (tool === "EnterPlanMode" || tool === "ExitPlanMode") seen.planning = true;
        break;
      case "PostToolUse":
        if (tool === "ExitPlanMode") seen.planning = false;
        if (event.background && event.id && AGENT_TOOLS.includes(tool)) seen.agents.add(event.id);
        break;
      case "PostToolUseFailure":
        seen.errorUntil = performance.now() + ERROR_FOR;
        break;
      case "PermissionRequest":
        if (shown) this.figure?.ripple(2);
        break;
      case "Stop":
        seen.reviewing = seen.reviewTurn = false;
        if (shown) this.figure?.ripple(2.8);
        break;
    }
    this.activeAt = performance.now();
  }

  /** Characters of a reply as they appear in a terminal's chat. */
  typed(pane: Pane, text: string): void {
    if (!this.figure || pane !== this.host.pane() || this.saying) return;
    this.scene.type(text);
  }

  /** A connected agent (Codex and others) started, finished or is waiting. */
  runChanged(run: AgentRun): void {
    if (run.status === "running") this.runs.set(run.id, run.pane);
    else this.runs.delete(run.id);
  }

  /**
   * Called on every frame of the app's own loop. False when another figure is
   * to be drawn.
   */
  tick(): boolean {
    if (figureChoice() !== "particle" || this.broken) {
      this.drop();
      return false;
    }
    if (!this.figure && !this.make()) return false;
    const figure = this.figure!;
    const now = performance.now();
    this.follow();
    // A closed panel leaves the figure's canvas without a box.
    figure.setPaused(this.host.hidden() || !this.host.canvas.getClientRects().length);
    figure.setTint(this.host.tint());
    this.stage(now);
    const sync = this.host.sync();
    if (this.moved !== null && sync.moved !== this.moved) this.movedAt = now;
    this.moved = sync.moved;
    const state = this.forced ?? this.state(now, sync.busy || now - this.movedAt < MOVED_FOR);
    figure.setState(state);
    // With the loop held, or with reduced motion none at all, a change in who
    // is at work or whether a reply is coming is drawn when it happens.
    const drawn = `${this.scene.isTyping(now)} ${this.agentsSig}`;
    if (drawn !== this.drawn) {
      this.drawn = drawn;
      figure.refresh();
    }
    this.puppets.place(this.box, this.host.canvas, this.scene.markers, this.scene.more);
    this.note(now, state);
    return true;
  }

  private about(pane: Pane): Seen {
    let seen = this.seen.get(pane);
    if (!seen) {
      seen = { errorUntil: 0, reviewing: false, reviewTurn: false, planning: false, agents: new Set() };
      this.seen.set(pane, seen);
    }
    return seen;
  }

  private agentsSig = "";

  /** Tell the scene who is at work, and play the lab's pretend reply. */
  private stage(now: number): void {
    const scene = this.scene;
    scene.still = this.still.matches;
    const alert = parseInt(this.host.alert().slice(1), 16);
    if (!Number.isNaN(alert)) scene.alert = [((alert >> 16) & 255) / 255, ((alert >> 8) & 255) / 255, (alert & 255) / 255];

    if (this.saying) {
      // Seventy characters a second, as the chat types a reply.
      const due = Math.floor(((now - this.saying.from) / 1000) * 70);
      let text = "";
      for (; this.saying.said < due; this.saying.said++) text += [...REPLY][this.saying.said % [...REPLY].length];
      scene.type(text);
    }

    const pane = this.host.pane() ?? null;
    if (pane !== this.agentsOf) {
      this.agentsOf = pane;
      this.askedAgents = 0;
      scene.forget();
    }
    if (now - this.askedAgents < AGENTS_EVERY) return;
    this.askedAgents = now;
    // Now and then one of the pretend agents calls a tool.
    if (this.pretend) this.pretend = this.pretend.map((a) => (a.status === "running" && Math.random() < 0.12 ? { ...a, toolUses: a.toolUses + 1 } : a));
    const agents = this.pretend ?? pane?.agents() ?? [];
    scene.setAgents(agents);
    this.agentsSig = agents.map((a) => `${a.key}:${a.status}`).join();
  }

  private state(now: number, syncing: boolean): ParticleAgentState {
    const pane = this.host.pane();
    const model = pane?.model;
    const activity = model?.activity ?? "offline";
    const seen = pane ? this.about(pane) : null;
    if (seen && now < seen.errorUntil) return "error";
    // It needs an answer: it stands there, facing you.
    if (activity === "waiting") return "idle";
    // The reply is being written: the keys light under it.
    if (this.scene.isTyping(now)) return "speaking";
    const runs = !!pane && [...this.runs.values()].includes(pane.id);
    if (pane && model && model.working) {
      this.activeAt = now;
      if (activity === "agent" || (activity === "tool" && runs)) return "streaming";
      if (activity === "web") return "research";
      if (seen!.reviewing || seen!.reviewTurn || seen!.planning || this.planMode(pane, now)) return "review";
      if (activity === "read" || activity === "search") return "reading";
      if (activity === "writing") return "speaking";
      if (activity === "thinking") return runs ? "streaming" : "thinking";
      return "analyse"; // run, edit and any other tool
    }
    if (activity === "typing" || now - this.typedAt < TYPING_FOR || this.composing(now)) return "listening";
    if (activity === "offline") return "asleep";
    // Helpers still out while Claude itself is free.
    if (runs || [...seen!.agents].some((id) => model!.background.has(id) && !model!.background.get(id)!.ended)) return "streaming";
    if (syncing) return "streaming";
    return now - this.activeAt > SLEEP_AFTER ? "asleep" : "idle";
  }

  /** The composer has focus with text in it, or was just clicked into. */
  private composing(now: number): boolean {
    const at = document.activeElement;
    if (!(at instanceof HTMLTextAreaElement) || !at.matches(COMPOSER) || !document.hasFocus()) return false;
    return at.value.trim() !== "" || now - this.composerAt < ATTENTIVE_FOR;
  }

  /** Plan mode is only said on Claude's screen; looked at twice a second. */
  private planMode(pane: Pane, now: number): boolean {
    if (now - this.planAt > 500) {
      this.planAt = now;
      this.planOn = pane.planMode;
    }
    return this.planOn;
  }

  private make(): boolean {
    const { canvas } = this.host;
    canvas.after(this.box);
    this.figure = mountParticleAgent(this.box, { state: "asleep", haloStyle: this.halo, tint: this.host.tint(), scene: this.scene });
    if (!this.figure) {
      this.broken = true;
      this.box.remove();
      return false;
    }
    document.body.classList.add("figure-particle");
    this.placed = "";
    if (labWanted()) this.openLab();
    return true;
  }

  private drop(): void {
    if (!this.figure) return;
    this.figure.dispose();
    this.figure = null;
    this.box.remove();
    this.puppets.remove();
    this.scene.forget();
    this.pretend = this.saying = null;
    this.lab?.remove();
    this.lab = this.labNote = null;
    this.forced = null;
    document.body.classList.remove("figure-particle");
  }

  /** Lie over the figure canvas, wherever the panel or the floating operator puts it. */
  private follow(): void {
    const { canvas } = this.host;
    if (canvas.nextElementSibling !== this.box) canvas.after(this.box);
    const at = [canvas.offsetLeft, canvas.offsetTop, canvas.offsetWidth, canvas.offsetHeight];
    const key = at.join();
    if (key === this.placed) return;
    this.placed = key;
    const [left, top, width, height] = at;
    Object.assign(this.box.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  }

  /** A click knocks the particles; seven quick ones open the runner. */
  private listenForClicks(): void {
    let press: { x: number; y: number; at: number } | null = null;
    let clickedAt = 0;
    let streak = 0;
    // On the window: the floating figure sits in a button that captures the pointer.
    const onFigure = (target: EventTarget | null) =>
      target === this.host.canvas || (target instanceof Element && target.id === "op-mascot");
    window.addEventListener(
      "pointerdown",
      (e) => {
        press = this.figure && e.button === 0 && onFigure(e.target) ? { x: e.clientX, y: e.clientY, at: performance.now() } : null;
      },
      true,
    );
    window.addEventListener(
      "pointerup",
      (e) => {
        const from = press;
        press = null;
        const now = performance.now();
        if (!from || now - from.at > 450 || Math.hypot(e.clientX - from.x, e.clientY - from.y) > 5) return;
        streak = now - clickedAt < 400 ? streak + 1 : 1;
        clickedAt = now;
        if (streak === 7) {
          streak = 0;
          openRunner(this.host.canvas, this.host.runnerTheme);
          return;
        }
        this.figure?.pulse();
      },
      true,
    );
  }

  // ---- the figure lab -------------------------------------------------------

  private openLab(): void {
    const lab = document.createElement("div");
    lab.className = "figure-lab";
    const button = (label: string, title: string, run: (b: HTMLButtonElement) => void, state?: string) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.title = title;
      if (state !== undefined) b.dataset.state = state;
      b.addEventListener("click", () => run(b));
      lab.append(b);
      return b;
    };
    const force = (state: ParticleAgentState | null) => {
      this.forced = state;
      for (const b of lab.querySelectorAll<HTMLButtonElement>("[data-state]"))
        b.setAttribute("aria-pressed", String(b.dataset.state === (state ?? "")));
    };
    button("Auto", "Follow what Claude is doing", () => force(null), "");
    for (const s of PARTICLE_AGENT_STATES) button(s.label, s.note, () => force(s.id), s.id);
    button("Halo", "One ring above the head; press again for the next style", (b) => {
      if (this.forced === "halo") this.halo = (this.halo + 1) % HALO_STYLES.length;
      this.figure?.setHaloStyle(this.halo);
      b.textContent = `Halo: ${HALO_STYLES[this.halo]}`;
      force("halo");
    }, "halo");
    button("Ripple", "A ring of light from the face", () => this.figure?.ripple(2.8));
    button("Pulse", "Knock the particles off", () => this.figure?.pulse());
    const agents = (count: number) => {
      this.pretend = PRETEND.slice(0, count).map(([name, kind, doing], i) => ({
        key: `pretend-${i}`,
        name,
        kind,
        doing,
        status: count > 2 && i === count - 1 ? "waiting" : "running",
        toolUses: 0,
        open: () => {
          if (this.labNote) this.labNote.textContent = `open: ${name}`;
          this.noted = performance.now() + 2000;
        },
      }));
      this.askedAgents = 0;
    };
    const end = (status: "completed" | "failed") => {
      const at = this.pretend?.findIndex((a) => a.status === "running") ?? -1;
      if (at >= 0) this.pretend = this.pretend!.map((a, i) => (i === at ? { ...a, status } : a));
      this.askedAgents = 0;
    };
    for (const count of [1, 3, 6, 8]) button(`${count} agent${count > 1 ? "s" : ""}`, "Pretend helpers at work", () => agents(count));
    button("Finish one", "A pretend helper reports back", () => end("completed"));
    button("Fail one", "A pretend helper fails", () => end("failed"));
    button("Reply", "A pretend reply, typed out", () => {
      this.saying = { from: performance.now(), said: 0 };
    });
    button("Stop", "Put the pretend ones away", () => {
      this.pretend = this.saying = null;
      this.askedAgents = 0;
    });
    const note = document.createElement("span");
    note.className = "figure-lab-note";
    lab.append(note);
    this.lab = lab;
    this.labNote = note;
    document.getElementById("power")?.before(lab);
    force(null);
  }

  /** The lab's readout: the state in force and what a frame costs. */
  private note(now: number, state: ParticleAgentState): void {
    if (!this.labNote || now - this.noted < 500) return;
    this.noted = now;
    const s = this.figure!.stats();
    this.labNote.textContent = `${state} · ${s.running ? "running" : "held"} · ${s.ms.toFixed(2)} ms · ${s.grains} grains`;
  }
}
