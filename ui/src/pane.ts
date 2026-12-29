import type { SceneAgent } from "./particlescene";
import type { SubAgent } from "./agentview";
import type { AgentRun, Backend, DroppedPath, HookEvent, ChatProjectMade } from "./backend";
import { ChatView } from "./chat";
import { mod } from "./platform";
import { folderName, isChat } from "./chats";
import { closeEffort, effortName, openEffort } from "./effortslider";
import { EFFORTS, launchArgs, launchEffort, launchFocus, launchModel, MODELS, modelLabel, skipPermissions } from "./launch";
import { mascot } from "./mascot";
import { closeMenu, menuOpenFrom, showMenuBelow } from "./menu";
import { type FileEntry, type LogEntry, PaneModel } from "./model";
import { createTerminal, type Shortcut, type TermView } from "./term";
import type { Theme } from "./theme";
import { WorkPanel } from "./work";
import { ProjectMap } from "./map";
import { enterMapFull, exitMapFull, isMapFull } from "./mapfull";
import { clipImage, mayHoldImage } from "./clipimage";
import { sideScroll } from "./sidescroll";
import { PlanView } from "./plan";
import { type RepoMode, RepoView } from "./repo";
import { glyph, glyphHTML } from "./icons";
import { openTrace } from "./agenttrace";
import { filesToItems, sizeLabel } from "./filedrop";
import { fileIcon } from "./complete";
import { atRef, commandOf, isInside, resolveRef, route } from "./refs";
import { ShellView } from "./shell";
import { WebPage } from "./webpage";
import "./shellweb.css";

export interface PaneHost {
  backend: Backend;
  theme: Theme;
  focus(pane: Pane): void;
  shortcut(pane: Pane, which: Shortcut): void;
  /** Shortcuts that are not about one terminal (text size, prompts). */
  appShortcut(which: Shortcut): void;
  keystroke(pane: Pane): void;
  cwdChanged(pane: Pane): void;
  /** Show a file in the viewer. */
  openFile(pane: Pane, path: string): void;
  /** Turn the chat in this pane into a project. */
  makeProject(pane: Pane): void;
  /** Show what an agent of this conversation is doing, read only. */
  openAgent(pane: Pane, transcript: string, agent: SubAgent): void;
  /** Characters of a reply as they appear in the pane's chat. */
  replyTyped(pane: Pane, text: string): void;
  /** Show a pasted image full size. */
  openImage(src: string, title: string, path: string): void;
  /** Show text that is not a file here (a file as it is on GitHub). */
  showText(title: string, path: string, text: string, meta: string): void;
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp)$/i;

function loadPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function savePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted */
  }
}

// Header buttons: a small drawing plus a word, so they explain themselves.
// The words hide when the terminal is narrow.
/** Chat view for new terminals: on unless turned off in Settings. */
export function chatDefault(): boolean {
  return loadPref("chatView", "1") === "1";
}

const headIcon = (name: string, word: string) => `${glyphHTML(name, 14)}<span>${word}</span>`;
const ICONS = {
  remote: headIcon("remote", "REMOTE"),
  chat: headIcon("chat", "CHAT"),
  terminal: headIcon("terminal", "TERMINAL"),
  work: headIcon("work", "WORK"),
  right: headIcon("splitRight", "SPLIT RIGHT"),
  down: headIcon("splitDown", "SPLIT DOWN"),
  close: headIcon("close", "CLOSE"),
  map: headIcon("map", "MAP"),
  local: headIcon("local", "LOCAL"),
  github: headIcon("github", "GITHUB"),
  plan: headIcon("plan", "PLAN"),
  shell: headIcon("keyboard", "SHELL"),
  web: headIcon("globe", "WEB"),
};

// Escape sequences and control characters, removed before counting text.
const NOISE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b.|[\x00-\x1f\x7f\s]/g;

/** One attachment in the tray. `url` is the preview (null for a file, or while an image loads). */
interface Attachment {
  path: string;
  url: string | null;
  /** The preview is a blob URL of ours, to revoke when it goes. */
  own: boolean;
  image: boolean;
  dir: boolean;
  el: HTMLElement;
  label: HTMLElement;
}

/** The last part of a path, on Windows or macOS. */
function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function quote(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

/** One terminal: its own Claude process, folder, and activity state. */
/** What a question in Claude's terminal looks like (trust this folder?, a menu, yes/no). */
const QUESTION = /Enter to confirm|Esc to cancel|Do you trust|\(y\/n\)|❯ 1\.|Yes, I accept|Yes, proceed/i;

/** Claude's prompt box is up (its footer hints). */
const READY = /for shortcuts|shift\+tab to cycle|bypass permissions|accept edits on|plan mode on|Try "/i;

export class Pane {
  readonly el: HTMLElement;
  readonly model: PaneModel;
  cwd: string;

  private view: TermView;
  private work: WorkPanel;
  private termBox: HTMLElement;
  private workRatio = 0.36;
  private tray: HTMLElement;
  private trayLabel!: HTMLElement;
  private trayToggle!: HTMLButtonElement;
  private trayList: HTMLElement;
  /** What is attached to the next prompt, in the tray: images (with a preview) and other files. */
  private images: Attachment[] = [];
  private cwdLabel: HTMLElement;
  /** Studio: what this conversation cost, next to the project's name. */
  private costChip!: HTMLButtonElement;
  /** Studio: how full the context window is, a ring in the composer. */
  private ctxChip!: HTMLButtonElement;
  /** Ticks of the chat timer while the chat view is hidden. */
  private quietPolls = 0;
  /** Claude is being started: the terminal's answers to its questions wait in `pendingInput`. */
  private spawning = false;
  private pendingInput = "";
  /** Claude Code said its session started (after any trust question): it can take a prompt. */
  private sessionStarted = false;
  /** When this Claude was started, and whether a blank screen was already nudged. */
  private startedAt = 0;
  private blankNudged = false;
  /** The terminal was shown by itself for a question; back to chat once it is answered. */
  private autoTerminal = false;
  private answeredTicks = 0;
  private pickButton: HTMLButtonElement;
  /** Model and effort for this terminal ("" = Claude's default). */
  private pick = { model: launchModel(), effort: launchEffort() };
  private sessionId = 0;
  private generation = 0;
  private running = false;
  private disposed = false;
  private decoder = new TextDecoder();
  private lastUsage = 0;
  private usageTimer = 0;
  private chat: ChatView;
  /** CHAT and TERMINAL in the header: the view in use is lit. */
  private chatButton!: HTMLButtonElement;
  private termButton!: HTMLButtonElement;
  private mapButton!: HTMLButtonElement;
  /** The project map, made the first time MAP is pressed. */
  private map: ProjectMap | null = null;
  private planButton!: HTMLButtonElement;
  /** This project's plans at full height, made the first time PLAN is pressed. */
  private plan: { view: PlanView; el: HTMLOListElement } | null = null;
  private localButton!: HTMLButtonElement;
  private githubButton!: HTMLButtonElement;
  private repo: RepoView | null = null;
  private shellButton!: HTMLButtonElement;
  private webButton!: HTMLButtonElement;
  /** A command line of the user's own, made the first time SHELL is pressed. */
  private shell: ShellView | null = null;
  /** A web page next to the work, made the first time WEB is pressed. */
  private web: WebPage | null = null;
  private body!: HTMLElement;
  private chatTimer = 0;
  private remoteButton!: HTMLButtonElement;
  private dangerBadge!: HTMLElement;
  /** Restart as soon as Claude finishes (a launch setting changed mid-work). */
  relaunchWhenIdle = false;
  /** Remote Control is on: the session can be followed and answered from the Claude app on a phone. */
  private remote = loadPref("remoteDefault", "0") === "1";

  /** Session id to reopen on the next start (`claude --resume`). */
  private resume: string | null;
  /** Id of the conversation last resumed here, until hooks report the real one. */
  private resumed: string | null = null;
  /** File of the conversation being reopened, shown until Claude reports its own. */
  private history: string | null = null;
  /** A first message is waiting for Claude to start. */
  private queued = false;
  private restarting = false;
  private stopButton!: HTMLButtonElement;
  /** Runs of connected agents in this session that have not ended. */
  private runs = new Set<string>();

  constructor(
    private host: PaneHost,
    cwd: string,
    resume: string | null = null,
  ) {
    this.cwd = cwd;
    this.resume = resume;
    this.model = new PaneModel(host.theme);
    this.model.setCwd(cwd);

    this.el = document.createElement("section");
    this.el.className = "pane";

    const head = document.createElement("header");
    head.className = "pane-head";
    const dot = document.createElement("span");
    dot.className = "dot";
    const cwdButton = document.createElement("button");
    cwdButton.type = "button";
    cwdButton.className = "pane-cwd";
    this.cwdLabel = document.createElement("span");
    cwdButton.append(this.cwdLabel);
    cwdButton.addEventListener("click", () => void this.chooseFolder());
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    this.costChip = document.createElement("button");
    this.costChip.type = "button";
    this.costChip.className = "pane-cost";
    this.costChip.hidden = true;
    this.costChip.addEventListener("click", () => document.getElementById("cost")?.click());
    this.ctxChip = document.createElement("button");
    this.ctxChip.type = "button";
    this.ctxChip.className = "pane-ctx";
    this.ctxChip.hidden = true;
    this.ctxChip.innerHTML =
      '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="7.5" pathLength="100"/><circle class="fill" cx="10" cy="10" r="7.5" pathLength="100"/></svg><span></span>';
    this.ctxChip.addEventListener("click", () => document.getElementById("tab-ctx")?.click());
    head.append(mascot("pane-mascot"), dot, cwdButton, this.costChip, this.ctxChip, spacer);

    // Shown while this terminal runs with every permission check skipped.
    this.dangerBadge = document.createElement("span");
    this.dangerBadge.className = "pane-danger";
    this.dangerBadge.textContent = "NO PERMISSION CHECKS";
    this.dangerBadge.title = "Started with --dangerously-skip-permissions: Claude changes files and runs commands without asking.\nTurn it off in Settings > General.";
    this.dangerBadge.hidden = true;
    head.append(this.dangerBadge);

    this.pickButton = document.createElement("button");
    this.pickButton.type = "button";
    this.pickButton.className = "pane-pick";
    this.pickButton.setAttribute("aria-haspopup", "menu");
    this.pickButton.addEventListener("click", (event) => this.openPicker(event));
    head.append(this.pickButton);
    this.model.pick = { ...this.pick };
    this.drawPick();

    const button = (icon: string, label: string, action: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pane-btn";
      b.title = label;
      b.setAttribute("aria-label", label);
      b.innerHTML = icon;
      b.addEventListener("click", action);
      head.append(b);
      return b;
    };
    this.chatButton = button(ICONS.chat, "Chat view (Ctrl+Shift+T switches)", () => this.setChat(true));
    this.termButton = button(ICONS.terminal, "The real terminal (Ctrl+Shift+T switches)", () => this.setChat(false));
    this.mapButton = button(ICONS.map, "Project map: how the files connect", () => this.showMap());
    this.planButton = button(ICONS.plan, "This project's plans: what is done and what is left", () => this.showPlan());
    this.chatButton.classList.add("pane-mode-btn");
    this.termButton.classList.add("pane-mode-btn");
    this.mapButton.classList.add("pane-mode-btn", "pane-project-only");
    this.planButton.classList.add("pane-mode-btn", "pane-project-only");
    this.localButton = button(ICONS.local, "Local: this project's repository on your drive", () => this.showRepo("local"));
    this.githubButton = button(ICONS.github, "GitHub: the real repository online, as GitHub shows it", () => this.showRepo("github"));
    this.localButton.classList.add("pane-mode-btn", "pane-project-only");
    this.githubButton.classList.add("pane-mode-btn", "pane-project-only");
    this.shellButton = button(ICONS.shell, "Shell: a command line of your own in this folder", () => this.showShell());
    this.webButton = button(ICONS.web, "Web: open a web page here", () => this.showWeb());
    this.shellButton.classList.add("pane-mode-btn");
    this.webButton.classList.add("pane-mode-btn");
    this.remoteButton = button(ICONS.remote, "Remote Control", () => this.toggleRemote());
    this.remoteButton.classList.add("pane-remote-btn");
    this.drawRemote();
    const workButton = button(ICONS.work, "Show or hide the work panel (Ctrl+Shift+J)", () => this.toggleWork());
    workButton.classList.add("pane-work-btn");
    button(ICONS.right, "Split right (Ctrl+Shift+D)", () => this.host.shortcut(this, "split-right")).classList.add("pane-split-right");
    button(ICONS.down, "Split down (Ctrl+Shift+E)", () => this.host.shortcut(this, "split-down")).classList.add("pane-split-down");
    button(headIcon("history", "TRACE"), "Trace: the last turn on a timeline", () =>
      openTrace(this.shownTranscript, folderName(this.cwd) || "Claude Terminal"),
    ).classList.add("pane-trace-btn");
    button(headIcon("folder", "PROJECT"), "Make this chat a project", () => this.host.makeProject(this)).classList.add("pane-project-btn");
    // Kept out of sight: the header's "more" menu presses it.
    this.stopButton = button(ICONS.close, "Stop task", () => this.stopTask());
    this.stopButton.classList.add("pane-stop-btn");
    this.stopButton.disabled = true;
    button(ICONS.close, "Close terminal (Ctrl+Shift+W)", () => this.host.shortcut(this, "close")).classList.add("pane-close-btn");

    const body = document.createElement("div");
    body.className = "pane-body";
    this.body = body;
    const termBox = document.createElement("div");
    termBox.className = "term-box";
    this.termBox = termBox;
    const termHost = document.createElement("div");
    termHost.className = "term";
    termBox.append(termHost);

    // Images pasted or dropped since the last prompt, as thumbnails.
    this.tray = document.createElement("div");
    this.tray.className = "attach";
    this.tray.hidden = true;
    const trayLabel = document.createElement("span");
    trayLabel.className = "attach-label";
    trayLabel.textContent = "ATTACHED";
    this.trayList = document.createElement("div");
    this.trayList.className = "attach-list";
    const trayClear = document.createElement("button");
    trayClear.type = "button";
    trayClear.className = "attach-clear";
    trayClear.textContent = "HIDE";
    trayClear.title = "Hide these previews (they stay attached)";
    trayClear.addEventListener("click", () => this.foldTray(!this.tray.classList.contains("folded")));
    this.trayLabel = trayLabel;
    this.trayToggle = trayClear;
    this.tray.append(trayLabel, this.trayList, trayClear);
    sideScroll(this.trayList, this.tray);

    const divider = document.createElement("div");
    divider.className = "work-divider";
    this.work = new WorkPanel(
      {
        openFile: (path) => this.host.openFile(this, path),
        relative: (path) => this.model.relative(path),
      },
      () => this.toggleWork(false),
    );
    this.chat = new ChatView({
      send: (text) => this.say(text),
      compose: {
        backend: this.host.backend,
        cwd: () => this.cwd,
        touched: () => [...this.model.files.values()].reverse().map((f) => f.path),
        chooseFiles: () => this.chooseFiles(),
      },
      reference: (path) => {
        const dir = !!this.images.find((a) => a.path === path)?.dir;
        return IMAGE_FILE.test(path) && !dir ? quote(path) : atRef(path, this.cwd, dir);
      },
      openRef: (path) => {
        const full = resolveRef(path, this.cwd);
        if (path.endsWith("/")) void this.host.backend.openPath(full).catch(() => {});
        else this.host.openFile(this, full);
      },
      typed: (text) => this.host.replyTyped(this, text),
      keys: (data) => {
        if (this.running) this.host.backend.write(this.sessionId, data);
      },
      showTerminal: () => this.setChat(false),
      openFile: (path) => this.host.openFile(this, path),
      openPath: (path: string) => this.host.backend.openPath(path),
      openUrl: (url: string) => void this.host.backend.openUrl(url),
      revealPath: (path: string) => this.host.backend.revealFile(path),
      relative: (path) => this.model.relative(path),
      pasteImage: (file) => this.saveImage(file),
      readChat: (path, offset) => this.host.backend.chatSince(path, offset),
      readOlder: (path, before) => this.host.backend.chatBefore(path, before),
      glyphs: () => this.host.theme.rain.glyphs,
      shortcut: (event) => this.chatShortcut(event),
      taskDone: (id, status, label, live) => this.model.endBackground(id, status, label, live),
      imageData: (path) =>
        this.host.backend
          .readFile(path)
          .then((view) => (view.kind === "image" ? view.data : null))
          .catch(() => null),
      agents: {
        subAgents: (transcript) => this.host.backend.subAgents(transcript),
        runs: (sessionId) => this.host.backend.agentRuns(sessionId),
        stop: (id) => this.host.backend.agentStop(id),
        peek: async (agent, offset) => {
          if (!agent.provider) return this.host.backend.chatSince(agent.transcript, offset, true);
          return this.host.backend.agentRunSince(agent.id, offset);
        },
        open: (transcript, agent) => this.host.openAgent(this, transcript, agent),
      },
    });
    body.append(termBox, this.chat.el, this.tray, divider, this.work.el);
    this.el.append(head, body);
    this.applyWorkRatio(Number(loadPref("workRatio", "0.36")) || 0.36);
    this.makeWorkResizable(body, divider);

    // Focus follows the mouse press, before the terminal handles it.
    this.el.addEventListener("pointerdown", () => this.host.focus(this), true);

    this.view = createTerminal(termHost, host.theme, {
      send: (data) => {
        if (this.running) {
          this.host.backend.write(this.sessionId, data);
          this.model.keystroke();
          this.host.keystroke(this);
        } else if (this.spawning) {
          // Windows asks the terminal where its cursor is while Claude is
          // still starting (before the session id is known) and waits for
          // the answer: keep it and pass it on as soon as the session is up.
          // Dropping it left Claude stuck on a blank terminal.
          this.pendingInput += data;
        } else if (data === "\r") {
          void this.start();
        }
      },
      resize: (cols, rows) => {
        if (this.running) this.host.backend.resize(this.sessionId, cols, rows);
      },
      shortcut: (which) =>
        which === "work"
          ? this.toggleWork()
          : which === "chat"
            ? this.setChat(true)
            : which === "remote"
              ? this.toggleRemote()
              : this.host.shortcut(this, which),
      image: (file) => void this.pasteImage(file),
    });
    this.view.term.textarea?.addEventListener("focus", () => this.host.focus(this));

    // Needs the terminal to exist: showing or hiding the panel refits it.
    this.toggleWork(loadPref("workPanel", "1") === "1", false);

    this.showCwd();
    this.setChat(chatDefault(), false);
    // The chat view follows the conversation file and the terminal's state.
    this.chatTimer = window.setInterval(() => {
      this.watchRemote();
      // A shown terminal still blank a few seconds after Claude started: ask it to draw again.
      if (!this.el.classList.contains("chat-on") && this.running && !this.blankNudged && Date.now() - this.startedAt > 4000) {
        if (!this.view.screenText(40).trim()) this.redraw();
        this.blankNudged = true;
      }
      // A question only the terminal can answer (trust this folder?, a
      // picker, a yes/no): show the terminal for it, then go back to chat.
      const chatOn = this.el.classList.contains("chat-on");
      if (chatOn || this.autoTerminal) {
        const screen = this.running && !this.model.working ? this.view.screenText(14) : "";
        const asking = QUESTION.test(screen);
        if (asking && chatOn) {
          this.setChat(false, this.el.classList.contains("active"));
          this.autoTerminal = true;
          return;
        }
        if (!asking && this.autoTerminal && !chatOn) {
          if (++this.answeredTicks >= 2) this.setChat(true, this.el.classList.contains("active"));
          return;
        }
        this.answeredTicks = 0;
      }
      if (!this.el.classList.contains("chat-on")) {
        // Background tasks end with a notification in the conversation:
        // keep reading it (less often) so the operator panel hears about it.
        if (this.model.background.size && ++this.quietPolls % 4 === 0) {
          this.chat.setTranscript(this.shownTranscript);
          void this.chat.poll();
        }
        return;
      }
      this.chat.setTranscript(this.shownTranscript);
      void this.chat.poll();
      this.chat.update(this.model);
      this.chat.terminalAsks(false);
    }, 600);
  }

  /** Show the chat view (Claude's terminal keeps running hidden behind it) or the terminal. */
  /** The helper agents and runs of this conversation. */
  agents(): SceneAgent[] {
    return this.chat.stagedAgents();
  }

  setChat(on: boolean, focus = true): void {
    if (isMapFull(this.el)) this.leaveMapFull();
    this.autoTerminal = false;
    this.answeredTicks = 0;
    this.leaveOwnViews();
    this.el.classList.remove("map-on", "plan-on", "repo-on");
    this.repo?.hide();
    this.pressRepo(null);
    this.mapButton.setAttribute("aria-pressed", "false");
    this.planButton.setAttribute("aria-pressed", "false");
    this.el.classList.toggle("chat-on", on);
    this.chatButton.setAttribute("aria-pressed", String(on));
    this.termButton.setAttribute("aria-pressed", String(!on));
    if (on) {
      this.chat.setTranscript(this.shownTranscript);
      this.chat.update(this.model);
      void this.chat.poll();
    }
    this.fit();
    if (focus) {
      this.focus();
      // Once the terminal has its size again, make sure keys (arrows, Enter) reach it.
      requestAnimationFrame(() => {
        this.fit();
        if (!this.el.classList.contains("chat-on")) {
          this.view.term.focus();
          this.redraw();
        }
      });
    }
  }

  /** Show the project map of this terminal's folder (Claude keeps running behind it). */
  showMap(): void {
    if (isChat(this.cwd)) return;
    if (!this.map) {
      this.map = new ProjectMap({
        backend: this.host.backend,
        // The file viewer opens inside the normal layout: leave full screen first.
        openFile: (path) => this.leaveMapFull(() => this.host.openFile(this, path)),
        prompt: (text) =>
          this.leaveMapFull(() => {
            this.setChat(true);
            this.chat.insertText(text);
          }),
        toggleFull: () => {
          if (isMapFull(this.el)) this.leaveMapFull();
          else void enterMapFull(this.el, () => this.map?.setFull(true));
        },
      });
      this.body.insertBefore(this.map.el, this.tray);
    }
    this.autoTerminal = false;
    this.leaveOwnViews();
    this.el.classList.remove("plan-on", "repo-on");
    this.repo?.hide();
    this.pressRepo(null);
    this.el.classList.add("map-on");
    this.chatButton.setAttribute("aria-pressed", "false");
    this.termButton.setAttribute("aria-pressed", "false");
    this.planButton.setAttribute("aria-pressed", "false");
    this.mapButton.setAttribute("aria-pressed", "true");
    void this.map.open(this.cwd);
    requestAnimationFrame(() => this.map?.focus());
  }

  /** Show this project's plans at full height (Claude keeps running behind them). */
  showPlan(): void {
    if (isChat(this.cwd)) return;
    if (isMapFull(this.el)) this.leaveMapFull();
    if (!this.plan) {
      const list = document.createElement("ol");
      list.className = "plan plan-page";
      list.tabIndex = -1;
      const view = new PlanView({
        backend: this.host.backend,
        insert: (text) => {
          this.setChat(true);
          this.chat.insertText(text);
        },
        redraw: () => this.drawPlan(),
      });
      this.plan = { view, el: list };
      this.body.insertBefore(list, this.tray);
      this.host.backend.onPlanChanged((root) => {
        if (!this.disposed) this.plan?.view.changed(root);
      });
    }
    this.autoTerminal = false;
    this.leaveOwnViews();
    this.el.classList.remove("map-on", "repo-on");
    this.repo?.hide();
    this.pressRepo(null);
    this.el.classList.add("plan-on");
    this.chatButton.setAttribute("aria-pressed", "false");
    this.termButton.setAttribute("aria-pressed", "false");
    this.mapButton.setAttribute("aria-pressed", "false");
    this.planButton.setAttribute("aria-pressed", "true");
    this.plan.view.refresh(this.cwd);
    this.drawPlan();
  }

  /** The LOCAL or GITHUB view of this project's repository. */
  showRepo(mode: RepoMode): void {
    if (isChat(this.cwd)) return;
    if (isMapFull(this.el)) this.leaveMapFull();
    if (!this.repo) {
      this.repo = new RepoView({
        backend: this.host.backend,
        openFile: (path) => this.host.openFile(this, path),
        showText: (title, path, text, meta) => this.host.showText(title, path, text, meta),
      });
      this.body.insertBefore(this.repo.el, this.tray);
    }
    this.autoTerminal = false;
    this.leaveOwnViews();
    this.el.classList.remove("map-on", "plan-on");
    this.el.classList.add("repo-on");
    this.chatButton.setAttribute("aria-pressed", "false");
    this.termButton.setAttribute("aria-pressed", "false");
    this.mapButton.setAttribute("aria-pressed", "false");
    this.planButton.setAttribute("aria-pressed", "false");
    this.pressRepo(mode);
    this.repo.open(this.cwd, mode);
  }

  /** SHELL and WEB give the pane back to another view. */
  private leaveOwnViews(): void {
    this.el.classList.remove("shell-on", "web-on");
    this.web?.setOn(false);
    this.shellButton.setAttribute("aria-pressed", "false");
    this.webButton.setAttribute("aria-pressed", "false");
  }

  /** The other views step aside for SHELL or WEB (Claude keeps running behind them). */
  private enterOwnView(which: "shell-on" | "web-on"): void {
    if (isMapFull(this.el)) this.leaveMapFull();
    this.autoTerminal = false;
    this.leaveOwnViews();
    this.el.classList.remove("map-on", "plan-on", "repo-on");
    this.repo?.hide();
    this.pressRepo(null);
    for (const b of [this.chatButton, this.termButton, this.mapButton, this.planButton]) b.setAttribute("aria-pressed", "false");
    this.el.classList.add(which);
  }

  /** A command line of your own in this pane's folder. */
  showShell(): void {
    if (!this.shell) {
      this.shell = new ShellView({ backend: this.host.backend, theme: () => this.host.theme, cwd: () => this.cwd });
      this.body.insertBefore(this.shell.el, this.tray);
    }
    this.enterOwnView("shell-on");
    this.shellButton.setAttribute("aria-pressed", "true");
    this.shell.show();
  }

  /** A web page in this pane; `url` opens that address. */
  showWeb(url?: string): void {
    if (!this.web) {
      this.web = new WebPage({ backend: this.host.backend, cwd: () => this.cwd });
      this.body.insertBefore(this.web.el, this.tray);
    }
    this.enterOwnView("web-on");
    this.webButton.setAttribute("aria-pressed", "true");
    this.web.setOn(true);
    if (url) this.web.go(url);
    else this.web.focus();
  }

  private pressRepo(mode: RepoMode | null): void {
    this.localButton?.setAttribute("aria-pressed", String(mode === "local"));
    this.githubButton?.setAttribute("aria-pressed", String(mode === "github"));
  }

  private drawPlan(): void {
    const plan = this.plan;
    if (!plan || !this.el.classList.contains("plan-on")) return;
    const scroll = plan.el.scrollTop;
    const focus = plan.view.focused();
    plan.el.replaceChildren(...plan.view.render(this.cwd));
    plan.el.scrollTop = scroll;
    plan.view.restoreFocus(focus.which, focus.start, focus.end);
  }

  /** Leave the map's full screen (if on), then run `then`. */
  private leaveMapFull(then?: () => void): void {
    if (!isMapFull(this.el)) {
      then?.();
      return;
    }
    void exitMapFull(() => this.map?.setFull(false)).then(() => then?.());
  }

  /** Shortcuts pressed in the chat's prompt box. */
  private chatShortcut(event: KeyboardEvent): boolean {
    if (!mod(event) || event.altKey || !event.shiftKey) return false;
    const map: Record<string, () => void> = {
      KeyT: () => this.setChat(false),
      KeyD: () => this.host.shortcut(this, "split-right"),
      KeyE: () => this.host.shortcut(this, "split-down"),
      KeyW: () => this.host.shortcut(this, "close"),
      KeyJ: () => this.toggleWork(),
      KeyK: () => this.host.appShortcut("prompts"),
      KeyF: () => this.host.appShortcut("search"),
    };
    const run = map[event.code];
    if (!run) return false;
    run();
    return true;
  }

  /**
   * Send a prompt typed in the chat view. Slash commands are typed as they
   * are; other text is pasted (so several lines stay one prompt), then Enter.
   */
  private say(text: string): boolean {
    if (!this.running) return false;
    const command = commandOf(text);
    if (command) {
      const where = route(command);
      if (where === "model") {
        this.pickButton.click();
        return true;
      }
      if (where === "effort") {
        this.openEffortPanel();
        return true;
      }
      if (where === "type") {
        this.host.backend.write(this.sessionId, text.trim());
        this.setChat(false);
        return true;
      }
      // Its screen is in the terminal: show it once the command is in.
      if (where === "terminal") window.setTimeout(() => this.setChat(false), 250);
      // A bare command is typed; one with arguments is pasted, so that "@" in them opens no list.
      if (!command.args) return this.command(text.trim());
    }
    const id = this.sessionId;
    this.host.backend.write(id, `\x1b[200~${text}\x1b[201~`);
    window.setTimeout(() => {
      if (this.running && this.sessionId === id) this.host.backend.write(id, "\r");
    }, 150);
    this.model.keystroke();
    return true;
  }

  get id(): number {
    return this.sessionId;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Claude's screen says it is in plan mode. */
  get planMode(): boolean {
    return this.running && /plan mode on/i.test(this.view.screenText(6));
  }

  /** Id of the Claude conversation running here, when known. */
  /** A connected agent's run started, moved on or ended. */
  runChanged(run: AgentRun): void {
    if (run.pane === this.sessionId && (run.status === "waiting" || run.status === "running")) this.runs.add(run.id);
    else this.runs.delete(run.id);
    this.chat.runChanged(run);
  }

  get conversation(): string | null {
    const t = this.model.transcript;
    if (t) return t.replace(/\\/g, "/").split("/").pop()!.replace(/\.jsonl$/, "");
    // While it is still starting, the one being reopened.
    return this.resumed ?? this.resume;
  }

  /**
   * Nothing would be lost by putting another conversation here: Claude is not
   * working or asking, nothing runs behind it, nothing typed or attached waits
   * to be sent, and it is not being followed from a phone by choice. (The
   * conversation itself stays saved.)
   */
  get idle(): boolean {
    // Not running: there is nothing to lose.
    if (!this.running && !this.queued) return true;
    return (
      !this.model.busy &&
      !this.queued &&
      !this.runs.size &&
      !this.images.length &&
      !this.chat.draft &&
      !this.model.tasks().some((task) => !task.ended) &&
      !(this.remote && loadPref("remoteDefault", "0") !== "1")
    );
  }

  /** Closing it or leaving it must not end it. */
  get keeps(): boolean {
    return !this.idle;
  }

  /** Claude, or something it started, is still at work in this conversation. */
  get unfinished(): boolean {
    if (this.queued || this.spawning || this.restarting) return true;
    return this.running && (this.model.busy || this.runs.size > 0 || this.model.tasks().some((task) => !task.ended));
  }

  /**
   * This chat becomes a project: Claude is stopped, `move` takes the
   * conversation to the project folder, and it carries on there, with what
   * was on screen still on screen.
   */
  async becomeProject(move: (positions: number[]) => Promise<ChatProjectMade>): Promise<ChatProjectMade> {
    const id = this.conversation;
    this.history = this.shownTranscript;
    this.restarting = true;
    let moved: { path: string; positions: number[] } | undefined;
    try {
      await this.stop();
      const made = await move(await this.chat.hold());
      moved = { path: made.transcript, positions: made.offsets };
      this.cwd = made.cwd;
      this.history = made.transcript;
      this.model.transcript = made.transcript;
      this.model.setCwd(made.cwd);
      this.showCwd();
      this.host.cwdChanged(this);
      return made;
    } finally {
      this.chat.release(moved);
      this.restarting = false;
      // Where the move failed, it carries on where it was.
      if (id && !this.disposed) {
        this.resume = id;
        void this.start();
      }
    }
  }

  /** Claude is being started here. */
  get starting(): boolean {
    return this.spawning || this.restarting;
  }

  /** Interrupt the turn Claude is on, as Esc does. */
  stopTask(): void {
    if (this.running && this.model.busy) this.host.backend.write(this.sessionId, "\x1b");
  }

  /** Back on screen after running out of sight. */
  returned(): void {
    requestAnimationFrame(() => {
      this.fit();
      this.redraw();
      this.chat.bottom();
      this.focus();
    });
  }

  /** Put the conversation being reopened on screen while Claude starts. */
  expect(transcript: string): void {
    this.history = transcript;
    if (this.el.classList.contains("chat-on")) this.chat.setTranscript(this.shownTranscript);
  }

  private get shownTranscript(): string | null {
    return this.model.transcript ?? this.history;
  }

  focus(): void {
    if (this.el.classList.contains("shell-on")) this.shell?.focus();
    else if (this.el.classList.contains("web-on")) this.web?.focus();
    else if (this.el.classList.contains("map-on")) this.map?.focus();
    else if (this.el.classList.contains("plan-on")) this.plan?.el.focus();
    else if (this.el.classList.contains("repo-on")) this.repo?.el.focus();
    else if (this.el.classList.contains("chat-on")) this.chat.focus();
    else this.view.term.focus();
  }

  fit(): void {
    // Out of sight it has no size to fit to.
    if (this.el.isConnected) this.view.fit();
  }

  /**
   * Make Claude draw its screen again: a one-column resize and back, which
   * it answers by redrawing. For a terminal that was shown before it had
   * its size, and stayed blank.
   */
  redraw(): void {
    if (!this.running) return;
    const { cols, rows } = this.view.term;
    const id = this.sessionId;
    this.host.backend.resize(id, Math.max(2, cols - 1), rows);
    window.setTimeout(() => {
      if (this.running && this.sessionId === id) this.host.backend.resize(id, this.view.term.cols, this.view.term.rows);
    }, 120);
  }

  /** The theme or font changed. */
  restyle(): void {
    this.view.restyle(this.host.theme);
    this.shell?.restyle();
  }

  /** Send a message to Claude as if it was typed in the chat. False when no session runs. */
  reply(text: string): boolean {
    return this.say(text);
  }

  /** Type text into Claude's prompt without sending it. */
  insert(text: string): boolean {
    if (!this.running) return false;
    this.view.term.paste(text);
    this.focus();
    return true;
  }

  setActive(active: boolean): void {
    this.el.classList.toggle("active", active);
  }

  /** Mirror the model's activity on the header dot. */
  showActivity(): void {
    this.el.dataset.activity = this.model.activity;
    this.el.classList.toggle("working", this.model.working);
    this.stopButton.disabled = !this.model.busy;
  }

  /** Show or hide the work panel under this terminal. */
  toggleWork(on = !this.el.classList.contains("work-on"), remember = true): void {
    this.el.classList.toggle("work-on", on);
    this.el.querySelector(".pane-work-btn")?.setAttribute("aria-pressed", String(on));
    if (remember) savePref("workPanel", on ? "1" : "0");
    this.fit();
  }

  private applyWorkRatio(ratio: number): void {
    const r = Math.min(0.8, Math.max(0.12, ratio));
    this.workRatio = r;
    this.termBox.style.flex = `${1 - r} 1 0`;
    this.work.el.style.flex = `${r} 1 0`;
  }

  private makeWorkResizable(body: HTMLElement, divider: HTMLElement): void {
    divider.addEventListener("pointerdown", (down) => {
      down.preventDefault();
      divider.setPointerCapture(down.pointerId);
      document.body.classList.add("dragging-work");
      let ratio = this.workRatio;
      const move = (event: PointerEvent) => {
        const box = body.getBoundingClientRect();
        ratio = (box.bottom - event.clientY) / box.height;
        this.applyWorkRatio(ratio);
      };
      const up = () => {
        document.body.classList.remove("dragging-work");
        savePref("workRatio", String(Math.min(0.8, Math.max(0.12, ratio))));
        divider.removeEventListener("pointermove", move);
        divider.removeEventListener("pointerup", up);
        divider.removeEventListener("pointercancel", up);
      };
      divider.addEventListener("pointermove", move);
      divider.addEventListener("pointerup", up);
      divider.addEventListener("pointercancel", up);
    });
  }

  // ---- Remote Control (follow and answer this session from a phone) ----

  /** The name the session gets in the Claude app: the project folder. */
  private remoteName(): string {
    return folderName(this.cwd) || "Claude Terminal";
  }

  private drawRemote(): void {
    this.remoteButton.setAttribute("aria-pressed", String(this.remote));
    this.remoteButton.classList.toggle("on", this.remote);
    this.remoteButton.title = this.remote
      ? "Remote Control is on: follow and answer this session from the Claude app on your phone.\nClick for the link, the QR code or to disconnect."
      : "Remote Control is off. Click to follow and answer this session from the Claude app on your phone.";
  }

  /**
   * Turn Remote Control on, or, when it is on, show its panel (session
   * link, QR code to scan with the phone, and Disconnect) in the terminal.
   */
  toggleRemote(): void {
    if (!this.running) {
      // Not started yet: it starts with Remote Control on or off.
      this.remote = !this.remote;
      this.drawRemote();
      return;
    }
    if (!this.remote) {
      this.remote = true;
      this.drawRemote();
      this.command(`/remote-control ${this.remoteName()}`);
    } else {
      // Claude shows the link, a QR code and Disconnect: that needs the terminal.
      this.command("/remote-control");
      this.setChat(false);
    }
  }

  /** Follow what Claude's own indicator says (on, or turned off from its panel). */
  private watchRemote(): void {
    if (!this.running) return;
    const screen = this.view.screenText(6);
    let now = this.remote;
    if (/\/rc active|Remote Control (active|connected|on)\b/i.test(screen)) now = true;
    else if (/Remote Control (disconnected|off|not started|unavailable|failed)/i.test(screen)) now = false;
    if (now !== this.remote) {
      this.remote = now;
      this.drawRemote();
    }
  }

  /** Waiting under the start page: no Claude runs until something is chosen there. */
  blank = false;

  /** Start the conversation this terminal was waiting for. */
  begin(cwd: string, resume: string | null = null): void {
    const moved = cwd !== this.cwd;
    this.cwd = cwd;
    this.resume = resume;
    if (moved) {
      this.model.setCwd(cwd);
      this.showCwd();
      if (this.el.classList.contains("map-on")) void this.map?.open(cwd);
      this.shell?.folderChanged();
      if (this.el.classList.contains("plan-on")) this.showPlan();
    }
    void this.start();
    this.host.cwdChanged(this);
  }

  /** Send a prompt as soon as Claude has started (a few seconds after launch). */
  sendWhenReady(text: string): void {
    const began = Date.now();
    let readyTicks = 0;
    this.queued = true;
    const tick = () => {
      // Only once Claude is up and waiting for a prompt, never while it
      // asks something first (trust this folder?): the text and its Enter
      // would answer that question instead. Two ready checks in a row.
      const screen = this.running ? this.view.screenText(20) : "";
      const ready = this.running && Date.now() - began > 1500 && !QUESTION.test(screen) && (this.sessionStarted || READY.test(screen));
      readyTicks = ready ? readyTicks + 1 : 0;
      if (readyTicks >= 2) {
        this.queued = false;
        this.say(text);
        return;
      }
      if (Date.now() - began < 10 * 60_000) window.setTimeout(tick, 500);
      else this.queued = false;
    };
    window.setTimeout(tick, 500);
  }

  /** Type a slash command (or any line) into Claude's prompt and send it. */
  command(text: string): boolean {
    if (!this.running) return false;
    const id = this.sessionId;
    this.host.backend.write(id, text);
    // A separate Enter, so the "/" menu has seen the whole command first.
    window.setTimeout(() => {
      if (this.running && this.sessionId === id) this.host.backend.write(id, "\r");
    }, 150);
    this.focus();
    return true;
  }

  /** The cost and context readouts of this conversation (shown by the Studio design). */
  private drawUsage(): void {
    const usage = this.model.usage;
    const money = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
    const short = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
    const spent = usage && usage.contextTokens ? usage.session.cost : null;
    this.costChip.hidden = spent === null;
    if (usage && spent !== null) {
      this.costChip.textContent = money(spent);
      this.costChip.title = `This conversation: ${money(spent)}. The whole project: ${money(usage.project.cost)}. Click for the dashboard.`;
    }
    const limit = Number(localStorage.getItem("ctxLimit")) || usage?.contextLimit || 0;
    const used = usage?.contextTokens ?? 0;
    this.ctxChip.hidden = !used || !limit;
    if (used && limit) {
      const share = Math.min(1, used / limit);
      const pct = Math.round(share * 100);
      this.ctxChip.querySelector<SVGCircleElement>(".fill")!.style.strokeDasharray = `${pct} 100`;
      this.ctxChip.querySelector("span")!.textContent = `${pct}%`;
      this.ctxChip.classList.toggle("high", share > 0.8);
      this.ctxChip.title = `Context: ${short(used)} of ${short(limit)} tokens used (${pct}%). Click to see what fills it.`;
    }
  }

  // ---- model and effort picker ------------------------------------------

  private drawPick(): void {
    // The model Claude actually answered with, when no choice was made here.
    const used = this.model.usage?.model;
    const model = this.pick.model
      ? (MODELS.find(([id]) => id === this.pick.model)?.[1] ?? modelLabel(this.pick.model))
      : used
        ? modelLabel(used)
        : "DEFAULT";
    const effort = EFFORTS.find(([id]) => id === this.pick.effort)?.[1] ?? "AUTO";
    const m = document.createElement("span");
    m.textContent = model;
    const sep = document.createElement("i");
    sep.textContent = "/";
    const e = document.createElement("span");
    e.textContent = effort;
    e.className = "pick-effort";
    this.pickButton.replaceChildren(m, sep, e);
    this.pickButton.title =
      `Model: ${model}
Thinking effort: ${effort}
` +
      (this.running ? "Click to change it for this conversation" : "Click to choose what this terminal starts with");
  }

  /** How hard Claude thinks, on its slider. */
  private openEffortPanel(): void {
    const usual = launchEffort();
    openEffort(this.pickButton, {
      value: this.pick.effort,
      recommended: usual,
      caption: usual ? "Your default" : "Recommended",
      note: `Higher effort lets Claude think longer before answering, so replies take more time and usage. Auto leaves it to Claude Code. Changes ${this.running ? "this conversation" : "what this terminal starts with"}.`,
      onCommit: (id) => this.choose("effort", id),
    });
  }

  private openPicker(event: Event): void {
    const b = this.pickButton;
    // The effort word opens its slider; the rest of the control, the list.
    if ((event.target as Element).closest(".pick-effort")) {
      closeMenu();
      this.openEffortPanel();
      return;
    }
    closeEffort();
    if (menuOpenFrom(b)) {
      closeMenu();
      return;
    }
    b.setAttribute("aria-expanded", "true");
    showMenuBelow(b, [
      { heading: "MODEL" },
      ...MODELS.map(([id, label]) => ({
        label: id ? label : "DEFAULT",
        hint: id ? "" : "Claude's choice",
        checked: this.pick.model === id,
        action: () => this.choose("model", id),
      })),
      "-",
      { label: "Thinking effort…", hint: effortName(this.pick.effort), action: () => this.openEffortPanel() },
    ]);
    // The menu removes itself; drop the pressed look once it is gone.
    const watch = window.setInterval(() => {
      if (!menuOpenFrom(b)) {
        b.removeAttribute("aria-expanded");
        window.clearInterval(watch);
      }
    }, 150);
  }

  /** The model and effort to start with, chosen before there is a session. */
  prefer(pick: { model: string; effort: string }): void {
    this.pick = { ...pick };
    this.model.pick = { ...pick };
    this.drawPick();
  }

  /** Switch the running conversation now; either way it is kept for restarts. */
  private choose(what: "model" | "effort", id: string): void {
    this.pick = { ...this.pick, [what]: id };
    this.model.pick = { ...this.pick };
    this.model.onChange("usage");
    this.drawPick();
    if (!this.running) {
      this.focus();
      return;
    }
    if (what === "model") {
      // "/model default" goes back to the account's default model.
      this.command(`/model ${id || "default"}`);
    } else {
      this.command(`/effort ${id || "auto"}`);
    }
  }

  private showCwd(): void {
    // Only the folder's name: the full path is in the tooltip.
    const chat = isChat(this.cwd);
    this.cwdLabel.textContent = folderName(this.cwd);
    this.cwdLabel.parentElement!.title = chat
      ? "A chat outside any project. Click to open a project folder here"
      : `${this.cwd}\nClick to change the project folder`;
    // A chat has no project to map, plan or browse.
    this.el.classList.toggle("is-chat", chat);
    if (chat) this.el.classList.remove("map-on", "plan-on", "repo-on");
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    this.blank = false;
    const mine = ++this.generation;
    const { backend } = this.host;
    const term = this.view.term;
    term.reset();
    const resume = this.resume;
    this.spawning = true;
    this.pendingInput = "";
    try {
      const id = await backend.spawn({
        cols: term.cols,
        rows: term.rows,
        cwd: this.cwd,
        args: [
          ...launchArgs(this.pick),
          ...(resume ? ["--resume", resume] : []),
          // A new conversation can start with Remote Control on.
          ...(this.remote && !resume ? ["--remote-control", this.remoteName()] : []),
        ],
        focus: launchFocus(),
        onData: (bytes) => {
          if (mine !== this.generation) return;
          term.write(bytes);
          this.model.heardAt = Date.now();
          const a = this.model.activity;
          if (a === "thinking" || a === "writing") {
            const text = this.decoder.decode(bytes, { stream: true });
            this.model.output(text.replace(NOISE, "").length);
          }
        },
        onExit: (code) => {
          if (mine !== this.generation) return;
          this.running = false;
          this.dangerBadge.hidden = true;
          this.model.offline();
          term.write(`\r\n\x1b[2m[ session ended (${code}) - press Enter to reconnect ]\x1b[0m\r\n`);
        },
      });
      if (mine !== this.generation || this.disposed) {
        void backend.kill(id);
        return;
      }
      this.sessionId = id;
      this.sessionStarted = false;
      this.spawning = false;
      if (this.pendingInput) {
        backend.write(id, this.pendingInput);
        this.pendingInput = "";
      }
      this.startedAt = Date.now();
      this.blankNudged = false;
      this.running = true;
      this.resume = null;
      this.resumed = resume;
      this.model.online();
      this.dangerBadge.hidden = !skipPermissions();
      if (resume) await this.restoreHistory(resume);
      // A reopened conversation gets Remote Control once it is up.
      if (resume && this.remote) {
        window.setTimeout(() => {
          if (this.running && this.sessionId === id) this.command(`/remote-control ${this.remoteName()}`);
        }, 3500);
      }
      void this.refreshUsage(true);
      window.clearInterval(this.usageTimer);
      this.usageTimer = window.setInterval(() => void this.refreshUsage(false), 30_000);
    } catch (err) {
      this.running = false;
      this.spawning = false;
      this.pendingInput = "";
      this.model.offline();
      term.write(`\x1b[31m${String(err)}\x1b[0m\r\n\r\n\x1b[2m[ press Enter to try again ]\x1b[0m\r\n`);
    }
  }

  /**
   * Restart Claude with the current launch settings, carrying on the same
   * conversation.
   */
  async relaunch(): Promise<void> {
    this.relaunchWhenIdle = false;
    const id = this.conversation;
    this.history = this.shownTranscript;
    this.restarting = true;
    await this.stop();
    this.restarting = false;
    if (id) this.resume = id;
    await this.start();
  }

  private async stop(): Promise<void> {
    window.clearInterval(this.usageTimer);
    if (!this.running) return;
    this.running = false;
    this.generation++;
    await this.host.backend.kill(this.sessionId).catch(() => {});
    this.model.offline();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    window.clearInterval(this.chatTimer);
    await this.stop();
    this.clearImages();
    this.web?.dispose();
    await this.shell?.dispose();
    this.view.dispose();
    this.el.remove();
  }

  handleHook(event: HookEvent): void {
    if (event.event === "SessionStart") this.sessionStarted = true;
    const before = this.model.transcript;
    this.model.handle(event);
    const transcript = this.model.transcript;
    if (transcript && transcript !== before) this.seedTime(transcript);
    this.chat.hook(event);
    this.work.handle(event);
    this.map?.activity(event);
    // The prompt went out with its images: the previews are done.
    if (event.event === "UserPromptSubmit") this.clearImages();
    if (event.event === "Stop" || event.event === "PostToolUse") {
      void this.refreshUsage(event.event === "Stop");
    }
  }

  /** Start the timer from the time worked recorded in the conversation's log. */
  private seedTime(transcript: string): void {
    void this.host.backend
      .sessionTime(transcript)
      .then((ms) => this.model.seedLive(transcript, ms))
      .catch(() => {});
  }

  /** Bring back the counters, log and files of a reopened conversation. */
  private async restoreHistory(id: string): Promise<void> {
    const { backend, theme } = this.host;
    const mine = this.generation;
    try {
      const session = (await backend.listSessions(this.cwd)).find((s) => s.id === id);
      if (!session) return;
      const { turns } = await backend.readSession(session.path);
      // Something else runs here by now.
      if (mine !== this.generation) return;
      const time = (iso: string) => {
        const d = new Date(iso);
        return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour12: false });
      };
      const log: LogEntry[] = [];
      const files = new Map<string, FileEntry>();
      let prompts = 0;
      let tools = 0;
      for (const turn of turns) {
        if (turn.role === "user") {
          prompts++;
          log.unshift({ time: time(turn.time), label: "PROMPT", detail: "received" });
        } else if (turn.role === "tool") {
          tools++;
          // "Edit  C:\path\file.ts": the tool, two spaces, then what it worked on.
          const at = turn.text.indexOf("  ");
          const tool = at < 0 ? turn.text : turn.text.slice(0, at);
          const detail = at < 0 ? "" : turn.text.slice(at + 2);
          const word = theme.tools[tool]?.word ?? `${theme.tools["*"].word} ${tool.toUpperCase()}`;
          log.unshift({ time: time(turn.time), label: word, detail: this.model.relative(detail) });
          if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool) && detail) {
            const key = detail.replace(/\\/g, "/");
            const seen = files.get(key);
            files.delete(key);
            files.set(key, {
              path: detail,
              rel: this.model.relative(detail),
              fresh: seen ? seen.fresh : tool === "Write",
              edits: (seen?.edits ?? 0) + 1,
              time: time(turn.time),
            });
          }
        }
      }
      this.model.restore(session.path, { prompts, tools, log: log.slice(0, 60), files: [...files.values()] });
      this.seedTime(session.path);
    } catch (err) {
      console.error("restore history", err);
    }
  }

  /** Re-read context and cost figures (at most every 4 s unless forced). */
  private async refreshUsage(force: boolean): Promise<void> {
    const now = performance.now();
    if (!force && now - this.lastUsage < 4000) return;
    this.lastUsage = now;
    try {
      this.model.usage = await this.host.backend.usage(this.cwd, this.model.transcript);
      this.model.bili = await this.host.backend.bili(this.model.transcript).catch(() => null);
      this.model.onChange("usage");
      this.drawPick();
      this.drawUsage();
    } catch (err) {
      console.error("usage", err);
    }
  }

  private async chooseFolder(): Promise<void> {
    const picked = await this.host.backend.pickFolder(localStorage.getItem("projectsRoot") || (isChat(this.cwd) ? "" : this.cwd));
    if (!picked || picked === this.cwd) return;
    this.cwd = picked;
    this.resumed = null;
    this.history = null;
    this.model.setCwd(picked);
    this.showCwd();
    if (this.el.classList.contains("map-on")) void this.map?.open(picked);
    this.shell?.folderChanged();
    if (this.el.classList.contains("plan-on")) this.showPlan();
    this.host.cwdChanged(this);
    await this.stop();
    void this.start();
  }

  /** Dropped files: attached to the next chat message, or typed into the terminal as paths. */
  pasteFiles(items: DroppedPath[]): void {
    const chatOn = this.el.classList.contains("chat-on");
    if (this.blank || (!chatOn && !this.running)) return;
    const fresh = items.filter((item) => !this.images.some((a) => a.path === item.path));
    if (!fresh.length) return;
    if (chatOn) {
      this.chat.attach(fresh.map((item) => item.path));
    } else {
      this.view.term.paste(fresh.map((item) => quote(item.path)).join(" "));
      this.focus();
    }
    for (const item of fresh) {
      if (item.dir || !IMAGE_FILE.test(item.path)) {
        // In the terminal a file is just its path in the prompt; in the chat it gets a chip.
        if (chatOn) this.addAttachment(item.path, null, false, false, item);
        continue;
      }
      const entry = this.addAttachment(item.path, null, false, true);
      this.host.backend
        .readFile(item.path)
        .then((view) => {
          if (view.kind === "image") this.showPreview(entry, view.data);
        })
        .catch(() => {});
    }
  }

  /** Files picked in a dialog, attached as dropped ones are. */
  private chooseFiles(): void {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.addEventListener("change", () => {
      void filesToItems(this.host.backend, [...(input.files ?? [])]).then((items) => this.pasteFiles(items));
    });
    input.click();
  }

  /** A paste that landed outside any text box (the conversation, a button): attach its image here. */
  pasteAnywhere(event: ClipboardEvent): void {
    if (this.el.classList.contains("chat-on")) {
      void this.chat.paste(event);
      return;
    }
    if (!mayHoldImage(event)) return;
    event.preventDefault();
    void clipImage(event).then((image) => image && this.pasteImage(image));
  }

  /** An image chosen with a file picker: attached like a pasted one (chat) or typed as a path (terminal). */
  async attachImageFile(file: File): Promise<void> {
    if (!file.type.startsWith("image/")) {
      this.pasteFiles(await filesToItems(this.host.backend, [file]));
      return;
    }
    if (!this.el.classList.contains("chat-on")) {
      await this.pasteImage(file);
      return;
    }
    const path = await this.saveImage(file);
    if (path) this.chat.attach([path]);
  }

  private async pasteImage(file: File): Promise<void> {
    const path = await this.saveImage(file);
    if (path) this.view.term.paste(quote(path));
  }

  /** Store a pasted image in a temp file, show its thumbnail, return its path. */
  private async saveImage(file: File): Promise<string | null> {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const extension = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace("+xml", "");
      const path = await this.host.backend.saveImage(bytes, extension);
      const item = this.addAttachment(path, null, true, true);
      this.showPreview(item, URL.createObjectURL(file));
      return path;
    } catch (err) {
      console.error("paste image", err);
      return null;
    }
  }

  /** Add an image or a file to the tray under the prompt, with a button to take it off again. */
  private addAttachment(path: string, url: string | null, own: boolean, image: boolean, info?: DroppedPath): Attachment {
    const item = document.createElement("div");
    item.className = "attach-item";
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = image ? "attach-thumb" : "attach-thumb attach-file";
    const label = document.createElement("span");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attach-remove";
    remove.append(glyph("close", 10));
    // In the terminal the path is already typed into Claude's prompt: only the preview can go.
    remove.title = this.el.classList.contains("chat-on") ? "Remove" : "Remove the preview (delete the path from the prompt yourself)";
    remove.setAttribute("aria-label", `Remove ${fileName(path)}`);
    item.append(thumb, remove);
    const entry: Attachment = { path, url, own, image, dir: !!info?.dir, el: item, label };
    if (image) {
      thumb.append(document.createElement("img"), label);
      thumb.addEventListener("click", () => {
        if (entry.url) this.host.openImage(entry.url, this.attachmentTitle(entry), path);
      });
    } else {
      const outside = !!this.cwd && !isInside(path, this.cwd);
      label.textContent = fileName(path);
      thumb.title = `${path}\nClick to show it in the folder`;
      thumb.classList.add("attach-doc");
      thumb.append(glyph(fileIcon(fileName(path), entry.dir), 16), label);
      const note = [info?.dir ? "Folder" : info ? sizeLabel(info.size) : "", outside ? "outside project" : ""].filter(Boolean).join(" · ");
      if (note) thumb.append(Object.assign(document.createElement("small"), { textContent: note }));
      if (outside) thumb.title += "\nOutside this project: Claude may ask you before reading it.";
      thumb.addEventListener("click", () => void this.host.backend.revealFile(path).catch(() => {}));
    }
    remove.addEventListener("click", () => this.removeAttachment(entry));
    this.images.push(entry);
    this.trayList.append(item);
    this.tray.hidden = false;
    this.labelAttachments();
    // A new attachment brings the earlier ones back into view with it.
    this.foldTray(false);
    return entry;
  }

  /** Show an image attachment's preview once it is read. */
  private showPreview(entry: Attachment, url: string): void {
    if (!this.images.includes(entry)) {
      if (entry.own) URL.revokeObjectURL(url);
      return;
    }
    entry.url = url;
    const img = entry.el.querySelector("img");
    if (img) img.src = url;
  }

  private attachmentTitle(entry: Attachment): string {
    return `Image ${this.images.filter((a) => a.image).indexOf(entry) + 1}`;
  }

  /** Number the images (IMG 1, IMG 2...) in the order they are in the tray. */
  private labelAttachments(): void {
    for (const entry of this.images) {
      if (!entry.image) continue;
      const title = this.attachmentTitle(entry);
      entry.label.textContent = title.replace("Image", "IMG");
      entry.el.querySelector("img")?.setAttribute("alt", title);
      (entry.el.firstElementChild as HTMLElement).title = `${title}\n${entry.path}\nClick to view`;
    }
  }

  /** Take one attachment off the next prompt (added by mistake). */
  private removeAttachment(entry: Attachment): void {
    this.images = this.images.filter((a) => a !== entry);
    entry.el.remove();
    this.chat.detach(entry.path);
    const url = entry.url;
    if (entry.own && url) window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (!this.images.length) {
      this.tray.hidden = true;
      this.tray.classList.remove("folded");
      this.fit();
      if (this.el.classList.contains("chat-on")) this.chat.focus();
      return;
    }
    this.labelAttachments();
    this.foldTray(this.tray.classList.contains("folded"));
  }

  /** Fold the previews down to one line, or show them again: the images stay attached either way. */
  private foldTray(folded: boolean): void {
    this.tray.classList.toggle("folded", folded);
    const n = this.images.length;
    const kind = this.images.every((a) => a.image) ? "IMAGE" : "FILE";
    this.trayLabel.textContent = folded ? `${n} ${kind}${n === 1 ? "" : "S"} ATTACHED` : "ATTACHED";
    this.trayToggle.textContent = folded ? "SHOW" : "HIDE";
    this.trayToggle.title = folded ? "Show the previews again" : "Hide these previews (they stay attached)";
    this.fit();
  }

  private clearImages(): void {
    if (!this.images.length) return;
    // Pasted images use blob URLs; the viewer may still show one, so wait a moment.
    const urls = this.images.flatMap((i) => (i.own && i.url ? [i.url] : []));
    window.setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 60_000);
    this.images = [];
    this.trayList.replaceChildren();
    this.tray.hidden = true;
    this.tray.classList.remove("folded");
    this.fit();
  }
}
