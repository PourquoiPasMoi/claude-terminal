import type { Backend, CommandInfo, ContextInfo, DirEntry, PlanUsage } from "./backend";
import { GitView } from "./git";
import { PlanView } from "./plan";
import { QuestionsView } from "./questions";
import { nativePath } from "./platform";
import { VisionView } from "./vision";
import { inUse } from "./launch";
import { type MenuEntry, showMenu } from "./menu";
import type { Change, FileEntry, PaneModel } from "./model";
import type { Theme } from "./theme";
import { chevron } from "./icons";
import { isChat } from "./chats";

const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** A folder's listing: entries, still loading, or the error message. */
type Listing = DirEntry[] | "loading" | { error: string };

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const pad = (n: number) => String(n).padStart(2, "0");

function tokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function money(n: number): string {
  return n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`;
}

/** "in 2h 10m", or a weekday and time when it is further away. */
function resetText(iso: string): string {
  const at = new Date(iso);
  const ms = at.getTime() - Date.now();
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return "now";
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `in ${mins}m`;
  if (mins < 24 * 60) return `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return at.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}

type Tab = "files" | "plan" | "questions" | "git" | "log" | "ctx" | "vision";
const TABS: Tab[] = ["files", "plan", "questions", "git", "log", "ctx", "vision"];

/** What the operator panel can ask the rest of the app to do. */
export interface HudActions {
  openFile(file: FileEntry): void;
  /** Type text into the focused terminal's prompt. */
  insert(text: string): void;
  /** Send a message to the conversation on screen. False when none is running. */
  send(text: string): boolean;
  /** Start a new conversation in a folder. */
  newSession(dir: string): void;
  showDiff(title: string, path: string, text: string, meta: string): void;
  /** Open the dashboard for a project folder. */
  dashboard(cwd: string): void;
  /** Show an image full size. */
  openImage(src: string, title: string): void;
}

/** Context-window sizes the gauge can be measured against. 0 = from the model. */
const LIMITS = [0, 200_000, 1_000_000];

/**
 * The operator panel. It shows one terminal's model at a time (the focused
 * one) and redraws only the part that changed.
 */
export class Hud {
  private model: PaneModel | null = null;
  private shown = 0;
  private typed = "";
  private frame = 0;
  private tab: Tab = "files";
  private git: GitView;
  /** Some terminal has Claude working: plan limits refresh faster. */
  private working = false;
  private limitChoice = 0;

  // Project file tree for the FILES tab: listings by folder key, folders
  // expanded by key, and the project folder the listings belong to.
  private dirs = new Map<string, Listing>();
  private openDirs = new Set<string>();
  private treeRoot = "";
  private reloadTimer = 0;

  private statusText = el("status-text");
  private detailEl = el("detail");
  private linkEl = el("hud-link");
  private uptimeEl = el("stat-uptime");
  private promptsEl = el("stat-prompts");
  private toolsEl = el("stat-tools");
  private listEl = el("hud-list");
  private tabLog = el("tab-log");
  private tabFiles = el("tab-files");
  private ctxFill = el("ctx-fill");
  private ctxText = el("ctx-text");
  private ctxRow = el("ctx");
  private ctxBili = el("ctx-bili");
  private ctxBiliRow = el("ctx-bili-row");
  private costSession = el("cost-session");
  private costProject = el("cost-project");
  private tabCtx = el("tab-ctx");
  private tabGit = el("tab-git");
  private tabVision = el("tab-vision");
  private tabPlan = el("tab-plan");
  private planView: PlanView;
  private tabQuestions = el("tab-questions");
  private questions: QuestionsView;
  private vision: VisionView;
  private limitsEl = el("limits");
  private powerModel = el("power-model");
  private powerEffort = el("power-effort");

  /** Plan limits, refreshed every few minutes and after each reply. */
  private plan: PlanUsage | { error: string } | null = null;
  private planAt = 0;
  private planBusy = false;
  /** What is loaded into context for the project on screen. */
  private ctxInfo: { cwd: string; info: ContextInfo; skills: CommandInfo[] } | null = null;
  private ctxBusy = "";
  /** The tab a chat hid, to go back to in a project. */
  private parked: Tab | null = null;

  private onOpenFile: (file: FileEntry) => void;

  constructor(
    private theme: Theme,
    private backend: Backend,
    private actions: HudActions,
  ) {
    this.onOpenFile = (file) => actions.openFile(file);
    this.git = new GitView({
      backend,
      showDiff: (title, path, text, meta) => actions.showDiff(title, path, text, meta),
      openFile: (path, rel) => actions.openFile({ path, rel, fresh: false, edits: 0, time: "" }),
      redraw: () => {
        if (this.tab === "git") this.renderList();
      },
    });
    this.planView = new PlanView({
      backend,
      insert: (text) => actions.insert(text),
      redraw: () => {
        if (this.tab === "plan") this.renderList();
        this.markPlanCount();
      },
    });
    backend.onPlanChanged((root, by) => {
      // Claude changed this project's plans while another tab is shown: mark the tab.
      if (this.planView.changed(root) && by === "claude" && this.tab !== "plan") this.tabPlan.classList.add("new");
    });
    this.tabPlan.addEventListener("click", () => this.setTab("plan"));
    this.questions = new QuestionsView({
      backend,
      send: (text) => actions.send(text),
      redraw: () => {
        if (this.tab === "questions") this.renderList();
        this.markQuestionCount();
      },
    });
    backend.onQuestionsChanged((root, by, added) => {
      // Claude asked something while another tab is shown: mark the tab.
      if (this.questions.changed(root) && by === "claude" && added > 0 && this.tab !== "questions") this.tabQuestions.classList.add("new");
    });
    this.tabQuestions.addEventListener("click", () => this.setTab("questions"));
    this.tabLog.addEventListener("click", () => this.setTab("log"));
    this.tabFiles.addEventListener("click", () => this.setTab("files"));
    this.tabGit.addEventListener("click", () => this.setTab("git"));
    this.tabCtx.addEventListener("click", () => this.setTab("ctx"));
    this.tabVision.addEventListener("click", () => this.setTab("vision"));
    this.vision = new VisionView({
      backend,
      open: (src, title) => actions.openImage(src, title),
      redraw: () => {
        if (this.tab === "vision") this.renderList();
      },
      arrived: () => this.tabVision.classList.add("new"),
    });
    // Look for new images every couple of seconds.
    window.setInterval(() => {
      this.vision.setTranscript(this.model?.transcript ?? null);
      void this.vision.poll(this.tab === "vision");
    }, 2000);
    try {
      const saved = localStorage.getItem("hudTab") as Tab | null;
      if (saved && TABS.includes(saved)) this.tab = saved;
    } catch {
      /* default */
    }
    this.markTabs();
    // Plan limits: soon after start, then every 20 s while Claude works and
    // every minute otherwise (see tick), and after every reply.
    window.setTimeout(() => void this.loadPlan(true), 1500);

    const cost = el("cost");
    const openDash = () => {
      if (this.model?.cwd) actions.dashboard(this.model.cwd);
    };
    cost.addEventListener("click", openDash);
    cost.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openDash();
      }
    });

    try {
      this.limitChoice = Number(localStorage.getItem("ctxLimit")) || 0;
    } catch {
      /* default */
    }
    this.ctxRow.addEventListener("click", () => {
      this.limitChoice = LIMITS[(LIMITS.indexOf(this.limitChoice) + 1) % LIMITS.length];
      try {
        localStorage.setItem("ctxLimit", String(this.limitChoice));
      } catch {
        /* not persisted */
      }
      this.render("usage");
    });
  }

  /** A chat has no project: no plans or repository to show. */
  private fitTabs(chat: boolean): void {
    this.tabPlan.parentElement!.classList.toggle("for-chat", chat);
    if (chat && (this.tab === "plan" || this.tab === "git")) {
      this.parked = this.tab;
      this.tab = "files";
    } else if (!chat && this.parked) {
      if (this.tab === "files") this.tab = this.parked;
      this.parked = null;
    } else return;
    this.markTabs();
    this.renderList();
  }

  /** Show a different terminal's state. */
  bind(model: PaneModel): void {
    this.model = model;
    this.fitTabs(isChat(model.cwd));
    for (const part of ["activity", "status", "stats", "log", "files", "usage"] as Change[]) {
      this.render(part);
    }
    // Load this project's plans (for the tab's count, and the tab itself).
    this.planView.refresh(model.cwd);
    this.questions.refresh(model.cwd);
  }

  /** A model changed; redraw if it is the one on screen. */
  changed(model: PaneModel, what: Change): void {
    if (model === this.model) this.render(what);
  }

  /** Claude started or stopped working in some terminal. */
  setWorking(working: boolean): void {
    this.working = working;
  }

  /** A reply or tool call finished: limits and git status may have moved. */
  pulse(): void {
    void this.loadPlan(false, 50_000);
    if (this.tab === "git" && this.model) this.git.refresh(this.model.cwd, 600);
  }

  private markTabs(): void {
    this.tabLog.setAttribute("aria-selected", String(this.tab === "log"));
    this.tabFiles.setAttribute("aria-selected", String(this.tab === "files"));
    this.tabGit.setAttribute("aria-selected", String(this.tab === "git"));
    this.tabCtx.setAttribute("aria-selected", String(this.tab === "ctx"));
    this.tabVision.setAttribute("aria-selected", String(this.tab === "vision"));
    this.tabPlan.setAttribute("aria-selected", String(this.tab === "plan"));
    if (this.tab === "vision") this.tabVision.classList.remove("new");
    if (this.tab === "plan") this.tabPlan.classList.remove("new");
    this.tabQuestions.setAttribute("aria-selected", String(this.tab === "questions"));
    if (this.tab === "questions") this.tabQuestions.classList.remove("new");
  }

  /** The PLAN tab shows how many steps are still open. */
  private markPlanCount(): void {
    const open = this.planView.open;
    this.tabPlan.textContent = "PLAN";
    if (open) {
      const count = document.createElement("i");
      count.className = "tab-count";
      count.textContent = String(open);
      this.tabPlan.append(count);
    }
    this.tabPlan.title = open ? `This project's plans: ${open} step${open === 1 ? "" : "s"} left` : "This project's plans: what is done and what is left";
  }

  /** The QUESTIONS tab shows how many are waiting for an answer. */
  private markQuestionCount(): void {
    const open = this.questions.open;
    this.tabQuestions.textContent = "QUESTIONS";
    if (open) {
      const count = document.createElement("i");
      count.className = "tab-count";
      count.textContent = String(open);
      this.tabQuestions.append(count);
    }
    this.tabQuestions.title = open ? `Claude has ${open} question${open === 1 ? "" : "s"} for you` : "Questions Claude has for you: answer them one by one";
  }

  private setTab(tab: Tab): void {
    this.tab = tab;
    try {
      localStorage.setItem("hudTab", tab);
    } catch {
      /* not kept */
    }
    this.markTabs();
    if (tab === "ctx") void this.loadContext(true);
    if (tab === "git" && this.model) this.git.refresh(this.model.cwd);
    if (tab === "vision") {
      this.vision.setTranscript(this.model?.transcript ?? null);
      void this.vision.poll(true);
    }
    this.renderList();
    if (tab === "files") this.reloadTree(0);
    if (tab === "plan" && this.model) this.planView.refresh(this.model.cwd);
    if (tab === "questions" && this.model) this.questions.refresh(this.model.cwd);
  }

  private render(what: Change): void {
    const model = this.model;
    if (!model) return;
    switch (what) {
      case "activity": {
        document.body.dataset.activity = model.activity;
        const on = model.activity !== "offline";
        this.linkEl.textContent = on ? (this.backend.demo ? "DEMO" : "LINKED") : "NO LINK";
        this.linkEl.classList.toggle("on", on);
        break;
      }
      case "status":
        if (model.status !== this.typed) {
          this.typed = model.status;
          this.shown = 0;
          this.statusText.textContent = "";
        }
        this.detailEl.textContent = model.detail;
        this.detailEl.title = model.detail;
        break;
      case "stats":
        this.promptsEl.textContent = String(model.prompts);
        this.toolsEl.textContent = String(model.tools);
        break;
      case "log":
        if (this.tab === "log") this.renderList();
        break;
      case "files":
        // Claude created or edited something: the folder listings may be stale.
        if (model.files.size) this.reloadTree(400);
        if (this.tab === "files") this.renderList();
        if (this.tab === "git") this.git.refresh(model.cwd, 800);
        break;
      case "usage":
        this.renderUsage();
        break;
    }
  }

  private renderUsage(): void {
    this.renderPower();
    if (this.tab === "ctx") this.renderList();
    // A reply just landed: limits moved too (at most once a minute).
    void this.loadPlan(false);
    const usage = this.model?.usage;
    if (!usage) {
      this.ctxFill.style.width = "0%";
      this.ctxText.textContent = "--";
      this.ctxBiliRow.hidden = true;
      this.costSession.textContent = "--";
      this.costProject.textContent = "--";
      return;
    }
    const limit = this.limitChoice || usage.contextLimit || 0;
    if (usage.contextTokens && limit) {
      const share = Math.min(1, usage.contextTokens / limit);
      this.ctxFill.style.width = `${(share * 100).toFixed(1)}%`;
      this.ctxFill.classList.toggle("high", share > 0.8);
      this.ctxText.textContent = `${Math.round(share * 100)}%  ${tokens(usage.contextTokens)} / ${tokens(limit)}`;
    } else {
      this.ctxFill.style.width = "0%";
      this.ctxText.textContent = "after first reply";
    }
    this.renderBili(usage.contextTokens);
    this.ctxRow.title =
      `Context used by this conversation, measured against ` +
      `${this.limitChoice ? "a fixed" : "the model's"} window of ${tokens(limit || 0)} tokens.\n` +
      `Click to switch between the model's window, 200k and 1M.` +
      this.biliNote();

    this.costSession.textContent = usage.contextTokens ? money(usage.session.cost) : "--";
    this.costProject.textContent = money(usage.project.cost);
    const note = usage.project.unpriced
      ? `\n${usage.project.unpriced} replies came from models with no known price and are not included.`
      : "";
    el("cost").title =
      `Estimate at public API prices, from the token counts Claude Code records.\n` +
      `On a subscription plan this is not what you are billed.\n` +
      `Project: ${usage.sessions} sessions, ${tokens(usage.project.output)} output tokens, ` +
      `${tokens(usage.project.cacheRead)} read from cache.${note}`;
  }

  /** Second line under the bar, only when bili is in use: tokens held (live + folded) / bili's capacity. */
  private renderBili(live: number): void {
    const bili = this.model?.bili;
    this.ctxBiliRow.hidden = !bili;
    if (!bili) return;
    this.ctxBili.textContent = `${tokens(live + bili.folded)} / ${tokens(bili.capacity)}`;
  }

  private biliNote(): string {
    const bili = this.model?.bili;
    const used = this.model?.usage?.contextTokens ?? 0;
    if (!bili) return "";
    const held = bili.folded
      ? `\nbili has folded ${tokens(bili.folded)} tokens in ${bili.blocks} blocks out of the live context; ` +
        `with the live ${tokens(used)} the conversation holds ${tokens(used + bili.folded)}.`
      : `\nbili is keeping this conversation; nothing folded yet.`;
    const window = bili.window ? ` bili compresses against a window of ${tokens(bili.window)}.` : "";
    return (
      held +
      window +
      `\nThe BILI line is the tokens held (live + folded) against ${tokens(bili.capacity)}, bili's nominal ` +
      `capacity. That figure is not reported by bili.`
    );
  }

  private renderList(): void {
    const model = this.model;
    if (!model) return;
    const items: HTMLElement[] = [];

    if (this.tab === "plan") {
      items.push(...this.planView.render(model.cwd));
    } else if (this.tab === "questions") {
      items.push(...this.questions.render(model.cwd));
    } else if (this.tab === "ctx") {
      items.push(...this.renderContext(model));
    } else if (this.tab === "git") {
      items.push(...this.git.render(model.cwd));
    } else if (this.tab === "vision") {
      this.vision.setTranscript(model.transcript);
      items.push(...this.vision.render());
    } else if (this.tab === "log") {
      for (const entry of model.log) {
        const item = document.createElement("li");
        const time = document.createElement("time");
        time.textContent = entry.time;
        const name = document.createElement("b");
        name.textContent = entry.label;
        const what = document.createElement("span");
        what.textContent = entry.detail;
        what.title = entry.detail;
        item.append(time, name, what);
        items.push(item);
      }
    } else {
      // The project folder as a tree.
      items.push(...this.renderTree(model));
    }
    const scroll = this.listEl.scrollTop;
    const box = this.git.messageBox;
    const typing = document.activeElement === box;
    const [start, end] = [box.selectionStart, box.selectionEnd];
    const planFocus = this.planView.focused();
    const askFocus = this.questions.focused();
    this.listEl.className = this.tab;
    this.listEl.replaceChildren(...items);
    this.listEl.scrollTop = scroll;
    this.git.restoreFocus(typing, start, end);
    this.planView.restoreFocus(planFocus.which, planFocus.start, planFocus.end);
    this.questions.restoreFocus(askFocus.which, askFocus.start, askFocus.end);
  }

  private heading(text: string, refresh = false): HTMLElement {
    const item = document.createElement("li");
    item.className = "heading";
    const label = document.createElement("span");
    label.textContent = text;
    item.append(label);
    if (refresh) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "REFRESH";
      button.title = "Read the folder again";
      button.addEventListener("click", () => this.reloadTree(0));
      item.append(button);
    }
    return item;
  }

  // ---- model and effort in use ---------------------------------------------

  private renderPower(): void {
    const model = this.model;
    if (!model) return;
    const used = model.usage ? { model: model.usage.model, effort: model.usage.effort } : null;
    const now = inUse(model.pick, used);
    this.powerModel.textContent = now.model + (now.autoModel ? "  AUTO" : "");
    this.powerEffort.textContent = now.effort + (now.autoEffort && now.effort !== "AUTO" ? "  AUTO" : "");
    this.powerModel.title = now.autoModel ? "Picked by Claude Code (model set to Default)" : "Picked by you";
    this.powerEffort.title = now.autoEffort ? "Picked by Claude Code (effort set to Auto)" : "Picked by you";
  }

  // ---- plan limits ------------------------------------------------------------

  private async loadPlan(force: boolean, minAge = 60_000): Promise<void> {
    if (this.planBusy || (!force && Date.now() - this.planAt < minAge)) return;
    this.planBusy = true;
    this.planAt = Date.now();
    try {
      this.plan = await this.backend.planUsage();
    } catch (err) {
      // Keep showing figures we already have; only an empty panel gets the error.
      if (!this.plan || "error" in this.plan) this.plan = { error: String(err) };
    } finally {
      this.planBusy = false;
    }
    this.renderLimits();
  }

  private renderLimits(): void {
    const plan = this.plan;
    if (!plan) return;
    if ("error" in plan) {
      const note = document.createElement("p");
      note.className = "limits-note";
      note.textContent = plan.error;
      this.limitsEl.replaceChildren(note);
      return;
    }
    const head = document.createElement("div");
    head.className = "limits-head";
    const title = document.createElement("span");
    title.textContent = `PLAN LIMITS${plan.plan ? ` · ${plan.plan.toUpperCase()}` : ""}`;
    const age = document.createElement("small");
    age.className = "limits-age";
    head.append(title, age);
    this.planShown = plan.fetchedAt || Date.now();
    this.planStale = plan.stale;
    // Rows are kept and updated in place, so the bars slide to new values.
    const old = new Map<string, HTMLElement>();
    for (const row of this.limitsEl.querySelectorAll<HTMLElement>(".limit")) old.set(row.dataset.label ?? "", row);
    const rows = plan.limits.map((limit) => {
      let row = old.get(limit.label);
      if (!row) {
        row = document.createElement("div");
        row.dataset.label = limit.label;
        const top = document.createElement("div");
        top.className = "row";
        top.append(document.createElement("span"), document.createElement("b"));
        const bar = document.createElement("span");
        bar.className = "bar";
        const fill = document.createElement("span");
        fill.style.width = "0%";
        bar.append(fill);
        row.append(top, bar, document.createElement("small"));
      }
      row.className = `limit${limit.warn || limit.used >= 80 ? " warn" : ""}`;
      const [name, value] = row.querySelectorAll(".row > *");
      name.textContent = limit.label;
      const before = value.textContent;
      value.textContent = `${Math.round(limit.used)}%`;
      if (before && before !== value.textContent) {
        value.classList.remove("bump");
        void (value as HTMLElement).offsetWidth;
        value.classList.add("bump");
      }
      const fill = row.querySelector(".bar > span") as HTMLElement;
      requestAnimationFrame(() => (fill.style.width = `${Math.min(100, limit.used)}%`));
      row.querySelector("small")!.textContent = limit.resetsAt ? `resets ${resetText(limit.resetsAt)}` : "";
      return row;
    });
    this.limitsEl.replaceChildren(head, ...rows);
    // The floating Claude shows a warning ring when a limit is nearly used up.
    document.body.classList.toggle("limits-high", plan.limits.some((l) => l.warn || l.used >= 80));
    this.limitsEl.title = plan.note
      ? plan.note
      : "Read from Anthropic about once a minute while Claude works, every two minutes otherwise.";
  }

  private planShown = 0;
  private planStale = false;

  // ---- context contents --------------------------------------------------------

  private async loadContext(force: boolean): Promise<void> {
    const cwd = this.model?.cwd;
    if (!cwd || this.ctxBusy === cwd) return;
    if (!force && this.ctxInfo?.cwd === cwd) return;
    this.ctxBusy = cwd;
    try {
      const [info, commands] = await Promise.all([this.backend.contextInfo(cwd), this.backend.listCommands(cwd)]);
      this.ctxInfo = { cwd, info, skills: commands };
    } catch (err) {
      console.error("context info", err);
    } finally {
      this.ctxBusy = "";
    }
    if (this.tab === "ctx") this.renderList();
  }

  private renderContext(model: PaneModel): HTMLElement[] {
    const items: HTMLElement[] = [];
    const usage = model.usage;
    const limit = this.limitChoice || usage?.contextLimit || 0;
    const used = usage?.contextTokens ?? 0;
    const info = this.ctxInfo?.cwd === model.cwd ? this.ctxInfo : null;
    if (!info) void this.loadContext(false);

    // Rough sizes: about 4 characters per token.
    const memory = info ? Math.round(info.info.memory.reduce((n, f) => n + f.bytes, 0) / 4) : 0;
    const skills = info
      ? Math.round(info.skills.reduce((n, c) => n + c.name.length + c.description.length + 12, 0) / 4)
      : 0;
    const rest = Math.max(0, used - memory - skills);
    const free = Math.max(0, limit - used);

    items.push(this.heading(limit && used ? `CONTEXT  ${Math.round((used / limit) * 100)}%` : "CONTEXT"));
    const bar = document.createElement("li");
    bar.className = "ctx-stack";
    const parts: [string, number][] = [
      ["conv", rest],
      ["mem", memory],
      ["skill", skills],
    ];
    for (const [cls, n] of parts) {
      const seg = document.createElement("span");
      seg.className = cls;
      seg.style.width = limit ? `${(n / limit) * 100}%` : "0";
      // A part too small to see still gets a sliver.
      if (limit && n) seg.style.minWidth = "2px";
      bar.append(seg);
    }
    items.push(bar);

    const row = (cls: string, label: string, value: string, hint = "") => {
      const li = document.createElement("li");
      li.className = "ctx-row";
      const dot = document.createElement("i");
      dot.className = cls;
      const name = document.createElement("span");
      name.textContent = label;
      const v = document.createElement("b");
      v.textContent = value;
      li.append(dot, name, v);
      if (hint) li.title = hint;
      items.push(li);
    };
    const share = (n: number) => (limit ? `${tokens(n)}  ${((n / limit) * 100).toFixed(1)}%` : tokens(n));
    if (!used) {
      items.push(this.treeNote("Sizes show after Claude's first reply.", 0));
    } else {
      row("conv", "Conversation + system", share(rest), "Messages, tool results, Claude's system prompt and tools");
      row("mem", "Memory files", `≈ ${share(memory)}`, "CLAUDE.md files, estimated from their size");
      row("skill", "Skills", `≈ ${share(skills)}`, "Names and descriptions of skills and commands Claude can see");
      row("free", "Free space", share(free));
    }

    if (info) {
      items.push(this.heading(`MEMORY FILES  ${info.info.memory.length}`));
      if (!info.info.memory.length) items.push(this.treeNote("No CLAUDE.md files.", 0));
      for (const file of info.info.memory) {
        const li = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "file";
        button.title = `${file.path}\nClick to view`;
        const name = document.createElement("b");
        name.textContent = file.path.replace(/\\/g, "/").split("/").slice(-2).join("/");
        const size = document.createElement("span");
        size.textContent = `≈ ${tokens(Math.round(file.bytes / 4))} tokens`;
        button.append(name, size);
        button.addEventListener("click", () =>
          this.onOpenFile({ path: file.path, rel: file.path, fresh: false, edits: 0, time: "" }),
        );
        li.append(button);
        items.push(li);
      }

      items.push(this.heading(`SKILLS AND COMMANDS  ${info.skills.length}`));
      if (!info.skills.length) items.push(this.treeNote("None installed.", 0));
      for (const skill of info.skills) {
        const li = document.createElement("li");
        li.className = "ctx-item";
        const name = document.createElement("b");
        name.textContent = `/${skill.name}`;
        const tag = document.createElement("span");
        tag.textContent = `${skill.kind} · ${skill.scope}`;
        li.append(name, tag);
        li.title = skill.description;
        items.push(li);
      }

      items.push(this.heading(`MCP SERVERS  ${info.info.mcp.length}`));
      if (!info.info.mcp.length) items.push(this.treeNote("None set up for this project.", 0));
      for (const server of info.info.mcp) {
        const li = document.createElement("li");
        li.className = "ctx-item";
        const name = document.createElement("b");
        name.textContent = server.name;
        const tag = document.createElement("span");
        tag.textContent = server.scope;
        li.append(name, tag);
        items.push(li);
      }
      items.push(this.treeNote("Plugin servers and Claude's own tools are not listed here. Run /context in the terminal for the exact breakdown.", 0));
    }
    return items;
  }

  // ---- project file tree --------------------------------------------------

  private renderTree(model: PaneModel): HTMLElement[] {
    const root = model.cwd;
    if (!root) return [];
    if (keyOf(root) !== this.treeRoot) {
      this.treeRoot = keyOf(root);
      this.dirs.clear();
      void this.backend.editorFolder(root).catch((err) => console.error(err));
    }
    if (!this.dirs.has(this.treeRoot)) this.load(root);

    const name = root.split("/").pop() || root;
    const items = [this.heading(isChat(root) ? "CHAT FOLDER" : `PROJECT  ${name}`, true)];
    items[0].title = root;
    items[0].addEventListener("contextmenu", (event) => showMenu(event, this.nodeMenu(root, true, root)));

    // Touched files are tagged in the tree too.
    const touched = new Map<string, FileEntry>();
    for (const file of model.files.values()) touched.set(keyOf(file.path), file);

    const walk = (path: string, depth: number) => {
      const listing = this.dirs.get(keyOf(path));
      if (!listing || listing === "loading") {
        items.push(this.treeNote("loading", depth));
        return;
      }
      if (!Array.isArray(listing)) {
        items.push(this.treeNote(listing.error, depth));
        return;
      }
      if (!listing.length && depth === 0) items.push(this.treeNote("This folder is empty.", depth));
      for (const entry of listing) {
        const key = keyOf(entry.path);
        const open = entry.dir && this.openDirs.has(key);
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = `node${entry.dir ? " dir" : ""}`;
        button.style.paddingLeft = `${10 + depth * 12}px`;
        const mark = document.createElement("i");
        const label = document.createElement("b");
        label.textContent = entry.name;
        button.append(mark, label);
        if (entry.dir) {
          mark.append(chevron(open, 11));
          button.title = entry.path;
          button.addEventListener("click", () => this.toggleDir(entry.path));
        } else {
          const file = touched.get(key);
          button.title = `${entry.path}\nClick to view`;
          button.addEventListener("click", () =>
            this.onOpenFile(
              file ?? {
                path: entry.path,
                rel: entry.path.replace(/\\/g, "/").slice(root.length + 1),
                fresh: false,
                edits: 0,
                time: "",
              },
            ),
          );
        }
        button.addEventListener("contextmenu", (event) => showMenu(event, this.nodeMenu(entry.path, entry.dir, root)));
        item.append(button);
        items.push(item);
        if (open) walk(entry.path, depth + 1);
      }
    };
    walk(root, 0);
    return items;
  }

  /** Right-click menu for a file or folder in the tree. */
  private nodeMenu(path: string, dir: boolean, root: string): MenuEntry[] {
    const full = nativePath(path);
    const slashed = path.replace(/\\/g, "/");
    const rel = slashed.toLowerCase().startsWith(root.toLowerCase() + "/") ? slashed.slice(root.length + 1) : slashed;
    const name = slashed.split("/").pop() || slashed;
    const copy = (text: string) => void navigator.clipboard.writeText(text).catch(() => {});
    const quoted = /\s/.test(rel) ? `"${rel}"` : rel;
    const isRoot = slashed.toLowerCase() === root.toLowerCase();
    return [
      {
        label: "Attach as context",
        hint: "@",
        title: "Type @path into the prompt of the focused terminal",
        action: () => this.actions.insert(`@${isRoot ? "." : quoted} `),
      },
      ...(dir ? [{ label: "New session in this folder", action: () => this.actions.newSession(full) }] : []),
      "-",
      { heading: "COPY" },
      { label: "Absolute path", action: () => copy(full) },
      { label: "Relative path", disabled: isRoot, action: () => copy(rel) },
      { label: dir ? "Folder name" : "File name", action: () => copy(name) },
      "-",
      ...(dir
        ? []
        : [
            { label: "Preview", action: () => this.onOpenFile({ path: full, rel, fresh: false, edits: 0, time: "" }) },
            { label: "Open with default app", action: () => void this.backend.openPath(full).catch(() => {}) },
          ]),
      { label: "Show in Explorer", action: () => void this.backend.revealFile(full).catch(() => {}) },
      { label: "Open in terminal", action: () => void this.backend.openTerminal(full).catch(() => {}) },
      ...(isRoot ? ["-" as const, { label: "Refresh", action: () => this.reloadTree(0) }] : []),
    ];
  }

  private treeNote(text: string, depth: number): HTMLElement {
    const item = document.createElement("li");
    item.className = "empty";
    item.style.paddingLeft = `${10 + depth * 12}px`;
    item.textContent = text;
    return item;
  }

  private toggleDir(path: string): void {
    const key = keyOf(path);
    if (this.openDirs.has(key)) {
      this.openDirs.delete(key);
    } else {
      this.openDirs.add(key);
      if (!Array.isArray(this.dirs.get(key))) this.load(path);
    }
    this.renderList();
  }

  /** Read one folder. `quiet` keeps the old listing on screen meanwhile. */
  private load(path: string, quiet = false): void {
    const key = keyOf(path);
    if (!quiet || !this.dirs.has(key)) this.dirs.set(key, "loading");
    const root = this.treeRoot;
    this.backend
      .listDir(path)
      .then(
        (entries) => entries,
        (err) => ({ error: String(err) }),
      )
      .then((listing) => {
        if (root !== this.treeRoot) return; // another project is on screen now
        this.dirs.set(key, listing);
        if (this.tab === "files") this.renderList();
      });
  }

  /** Re-read the project folder and every open subfolder. */
  private reloadTree(delay: number): void {
    window.clearTimeout(this.reloadTimer);
    this.reloadTimer = window.setTimeout(() => {
      const root = this.model?.cwd;
      if (!root || keyOf(root) !== this.treeRoot) return;
      // Forget closed folders; re-read the visible ones.
      for (const key of [...this.dirs.keys()]) {
        if (key !== this.treeRoot && !this.openDirs.has(key)) this.dirs.delete(key);
      }
      for (const key of [...this.dirs.keys()]) {
        const path = key === this.treeRoot ? root : this.pathOf(key);
        if (path) this.load(path, true);
      }
    }, delay);
  }

  /** The original-case path of a folder key, from its parent's listing. */
  private pathOf(key: string): string | null {
    for (const listing of this.dirs.values()) {
      if (!Array.isArray(listing)) continue;
      const hit = listing.find((e) => e.dir && keyOf(e.path) === key);
      if (hit) return hit.path;
    }
    return null;
  }

  /** Called on every animation frame. */
  tick(_now: number): void {
    const model = this.model;
    if (!model) return;
    this.frame++;

    if (this.shown < this.typed.length) {
      this.shown = Math.min(this.typed.length, this.shown + 2);
      this.statusText.textContent = this.typed.slice(0, this.shown);
    }

    // While thinking with nothing specific to show, stream glyphs instead.
    if (model.activity === "thinking" && !model.detail && this.frame % 3 === 0) {
      const glyphs = this.theme.rain.glyphs;
      let stream = "";
      for (let i = 0; i < 22; i++) stream += glyphs[(Math.random() * glyphs.length) | 0];
      this.detailEl.textContent = stream;
    }

    // Plan limits: more often while something is being used. The app side
    // caches and backs off, so Anthropic is never asked too often.
    if (this.frame % 30 === 0) {
      void this.loadPlan(false, this.working ? 60_000 : 120_000);
      const age = this.limitsEl.querySelector(".limits-age");
      if (age && this.planShown) {
        const s = Math.round((Date.now() - this.planShown) / 1000);
        age.textContent =
          (this.planStale ? "WAITING · " : "") + (s < 15 ? "LIVE" : s < 60 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`);
        age.classList.toggle("live", s < 15 && !this.planStale);
        age.classList.toggle("stale", this.planStale);
      }
    }

    const total = model.startedAt ? Math.floor(model.liveMs / 1000) : 0;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const uptime = h ? `${h}:${pad(m)}:${pad(total % 60)}` : `${pad(m)}:${pad(total % 60)}`;
    if (uptime !== this.uptimeEl.textContent) this.uptimeEl.textContent = uptime;
    this.uptimeEl.classList.toggle("paused", !model.counting);
  }
}
