import type { Backend, HookEvent } from "./backend";
import { ChatView } from "./chat";
import { mod } from "./platform";
import { EFFORTS, launchArgs, launchEffort, launchFocus, launchModel, MODELS, modelLabel, skipPermissions } from "./launch";
import { mascot } from "./mascot";
import { OrbView, type OrbState } from "./orb";
import { watchPrefs } from "./prefs";
import { caption, orbView, setOrb, toggleOrb, voice, voiceName } from "./voice";

/** What a pane shows: the chat, the real terminal, or the speaking orb. */
type ViewMode = "chat" | "terminal" | "voice";
import { closeMenu, menuOpenFrom, showMenuBelow } from "./menu";
import { type FileEntry, type LogEntry, PaneModel } from "./model";
import { createTerminal, type Shortcut, type TermView } from "./term";
import type { Theme } from "./theme";
import { WorkPanel } from "./work";
import { listener } from "./listen";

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
  /** Show a pasted image full size. */
  openImage(src: string, title: string, path: string): void;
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

const ICONS = {
  remote:
    '<svg viewBox="0 0 14 12"><path d="M4.5 0.5h5v11h-5z"/><path class="fill" d="M6 9.5h2v1H6z"/><path d="M11 3.5a3 3 0 0 1 0 5M12.6 2a5 5 0 0 1 0 8"/></svg><span>REMOTE</span>',
  chat: '<svg viewBox="0 0 14 12"><path d="M1.5 1.5h11v7h-6l-3 2.5v-2.5h-2z"/></svg><span>CHAT</span>',
  terminal: '<svg viewBox="0 0 14 12"><path d="M1.5 1.5h11v9h-11z"/><path d="M3.5 4.5l2 1.5-2 1.5M7 8h3"/></svg><span>TERMINAL</span>',
  voice: '<svg viewBox="0 0 14 12"><path d="M2 5v2M4.5 3v6M7 1.5v9M9.5 3v6M12 5v2"/></svg><span>VOICE</span>',
  work: '<svg viewBox="0 0 14 12"><path d="M1.5 1.5h11v9h-11zM1.5 7h11"/><path class="fill" d="M2.5 8h9v1.5h-9z"/></svg><span>WORK</span>',
  right:
    '<svg viewBox="0 0 14 12"><path d="M1.5 1.5h11v9h-11zM7 1.5v9"/><path class="fill" d="M8 2.5h3.5v7H8z"/></svg><span>SPLIT RIGHT</span>',
  down: '<svg viewBox="0 0 14 12"><path d="M1.5 1.5h11v9h-11zM1.5 6h11"/><path class="fill" d="M2.5 7h9v2.5h-9z"/></svg><span>SPLIT DOWN</span>',
  close: '<svg viewBox="0 0 14 12"><path d="M4 2.5l6 7M10 2.5l-6 7"/></svg><span>CLOSE</span>',
};

// Escape sequences and control characters, removed before counting text.
const NOISE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b.|[\x00-\x1f\x7f\s]/g;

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
  private trayList: HTMLElement;
  private images: { url: string; path: string; own: boolean }[] = [];
  private cwdLabel: HTMLElement;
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
  private modeButtons = {} as Record<ViewMode, HTMLButtonElement>;
  private chatTimer = 0;
  /** The orb that stands in for the chat's list when the orb view is on. */
  private orb: OrbView;
  /** Claude's latest reply text, spoken once it stops working. */
  /** Reply text Claude wrote that has not been read aloud yet. */
  private unspoken: string[] = [];
  /** Voice view: when this turn's work started, when Lou last said something, when she last asked for an answer. */
  private workSince = 0;
  private heardAt = 0;
  private askedAt = 0;
  private lastLog: LogEntry | undefined;
  private typingNow = false;
  /** This pane is the one listening to the microphone. */
  private talking = false;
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
    head.append(mascot("pane-mascot"), dot, cwdButton, spacer);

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
    this.pickButton.addEventListener("click", () => this.openPicker());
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
    const modes: [ViewMode, string][] = [
      ["chat", "Chat view: Claude's replies typed out (Ctrl+Shift+T switches with the terminal)"],
      ["terminal", "The real terminal (Ctrl+Shift+T)"],
      ["voice", "Voice view: the orb reads Claude's replies aloud (Ctrl+Shift+O)"],
    ];
    for (const [mode, label] of modes) {
      const b = button(ICONS[mode], label, () => this.setMode(mode));
      b.classList.add("pane-mode-btn", `pane-mode-${mode}`);
      this.modeButtons[mode] = b;
    }
    this.remoteButton = button(ICONS.remote, "Remote Control", () => this.toggleRemote());
    this.remoteButton.classList.add("pane-remote-btn");
    this.drawRemote();
    const workButton = button(ICONS.work, "Show or hide the work panel (Ctrl+Shift+J)", () => this.toggleWork());
    workButton.classList.add("pane-work-btn");
    button(ICONS.right, "Split right (Ctrl+Shift+D)", () => this.host.shortcut(this, "split-right"));
    button(ICONS.down, "Split down (Ctrl+Shift+E)", () => this.host.shortcut(this, "split-down"));
    button(ICONS.close, "Close terminal (Ctrl+Shift+W)", () => this.host.shortcut(this, "close"));

    const body = document.createElement("div");
    body.className = "pane-body";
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
    trayClear.title = "Hide these previews (the images stay in your prompt)";
    trayClear.addEventListener("click", () => this.clearImages());
    this.tray.append(trayLabel, this.trayList, trayClear);

    const divider = document.createElement("div");
    divider.className = "work-divider";
    this.work = new WorkPanel(
      {
        openFile: (path) => this.host.openFile(this, path),
        relative: (path) => this.model.relative(path),
      },
      () => this.toggleWork(false),
    );
    // The orb moves with Lou's voice, and with yours while you talk to it.
    const hearing = () => this.talking && listener()?.state === "listening";
    this.orb = new OrbView(
      {
        level: () => (voice()?.speaking() ? voice()!.level() : hearing() ? listener()!.level() : 0),
        speaking: () => (voice()?.speaking() ?? false) || hearing(),
      },
      voiceName(),
    );
    this.orb.onTap = () => void this.talk();
    this.orb.onTalk = () => void this.talk();
    listener()?.onState((state) => {
      if (this.talking) this.orb.setTalk(state);
    });
    // Esc while listening: forget the recording.
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.talking && listener()?.state === "listening") {
          event.preventDefault();
          event.stopPropagation();
          listener()?.cancel();
        }
      },
      true,
    );
    this.chat = new ChatView({
      reply: (text, recent) => {
        if (!recent) return;
        this.unspoken.push(text);
        this.orb.setCaption(caption(text));
      },
      typing: (on) => (this.typingNow = on),
      send: (text) => this.say(text),
      keys: (data) => {
        if (this.running) this.host.backend.write(this.sessionId, data);
      },
      showTerminal: () => this.setChat(false),
      openFile: (path) => this.host.openFile(this, path),
      relative: (path) => this.model.relative(path),
      pasteImage: (file) => this.saveImage(file),
      readChat: (path, offset) => this.host.backend.chatSince(path, offset),
      glyphs: () => this.host.theme.rain.glyphs,
      shortcut: (event) => this.chatShortcut(event),
      taskDone: (id, status, label, live) => this.model.endBackground(id, status, label, live),
      imageData: (path) =>
        this.host.backend
          .readFile(path)
          .then((view) => (view.kind === "image" ? view.data : null))
          .catch(() => null),
    });
    this.chat.addStage(this.orb.el);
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
            : which === "orb"
              ? this.switchOrb()
              : which === "talk"
                ? this.talkFromAnywhere()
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
          this.chat.setTranscript(this.model.transcript);
          void this.chat.poll();
        }
        return;
      }
      this.chat.setTranscript(this.model.transcript);
      void this.chat.poll();
      this.chat.update(this.model);
      this.chat.terminalAsks(false);
      this.voiceTick();
    }, 600);
    watchPrefs((key) => {
      if (!this.disposed && (key === "voiceView" || key === "voiceName")) this.applyOrb();
    });
  }

  /** Ctrl+Shift+O: the orb in place of the chat's list, and back. */
  private switchOrb(): void {
    toggleOrb();
    if (orbView()) this.setChat(true);
  }

  /** The CHAT / TERMINAL / VOICE switch in the pane's header. */
  setMode(mode: ViewMode): void {
    if (mode !== "terminal") setOrb(mode === "voice");
    this.setChat(mode !== "terminal");
  }

  private get mode(): ViewMode {
    if (!this.el.classList.contains("chat-on")) return "terminal";
    return orbView() ? "voice" : "chat";
  }

  private drawMode(): void {
    const now = this.mode;
    for (const [mode, b] of Object.entries(this.modeButtons)) b.setAttribute("aria-pressed", String(mode === now));
  }

  private applyOrb(): void {
    const on = this.el.classList.contains("chat-on") && orbView();
    this.el.classList.toggle("orb-on", on);
    this.drawMode();
    if (on) {
      this.orb.setName(voiceName());
      this.orb.start();
      if (!this.host.backend.demo) void this.host.backend.voiceWarm(voiceName()).catch(() => {});
    } else {
      this.orb.stop();
    }
  }

  /** What the orb shows, and speaking the reply once Claude has finished. */
  private voiceTick(): void {
    const a = this.model.activity;
    const state: OrbState =
      a === "offline"
        ? "offline"
        : a === "waiting"
          ? "waiting"
          : this.model.working
            ? a === "writing"
              ? "writing"
              : a === "thinking"
                ? "thinking"
                : "tool"
            : this.typingNow || this.talking
              ? "listening"
              : "idle";
    this.orb.setState(state);
    const top = this.model.log[0];
    if (top !== this.lastLog) {
      this.lastLog = top;
      if (top?.label === "FAILED") this.orb.glitch();
    }
    this.voiceUpdates();
  }

  /**
   * Out loud: every bit of text Claude writes is read as it arrives (its
   * updates along the way, then the answer). In the voice view, when Claude
   * works for a while without writing anything, Lou says what it is doing,
   * and she says when it needs an answer on the screen. You may not be
   * looking at the screen at all.
   */
  private voiceUpdates(): void {
    const v = voice();
    if (!v) return;
    const now = Date.now();
    for (const text of this.unspoken.splice(0)) {
      v.say(text);
      this.heardAt = now;
    }
    if (!orbView()) return;
    if (v.busy()) this.heardAt = now;

    if (this.model.activity === "waiting") {
      if (now - this.askedAt > 120_000) {
        v.say("Claude needs your answer on the screen before it can go on.");
        this.askedAt = this.heardAt = now;
      }
      return;
    }
    this.askedAt = 0;
    if (!this.model.working) {
      this.workSince = 0;
      return;
    }
    if (!this.workSince) this.workSince = now;
    // The first word after 25 quiet seconds, then one every 50.
    const quiet = now - Math.max(this.heardAt, this.workSince);
    const firstYet = this.heardAt > this.workSince;
    if (quiet < (firstYet ? 50_000 : 25_000)) return;
    v.say(this.statusLine(now));
    this.heardAt = now;
  }

  /** "Still working, 3 minutes in. Editing pane.ts." */
  private statusLine(now: number): string {
    const minutes = Math.floor((now - this.workSince) / 60_000);
    const time = minutes >= 1 ? `, ${minutes} minute${minutes === 1 ? "" : "s"} in` : "";
    const name = (this.model.log[0]?.detail ?? "").split(/[\\/]/).pop()?.trim().slice(0, 40) ?? "";
    const on = name && !/\s/.test(name) ? ` ${name}` : " a file";
    const doing: Record<string, string> = {
      read: `Reading${on}.`,
      edit: `Editing${on}.`,
      run: "Running a command.",
      search: "Searching the code.",
      web: "Looking something up online.",
      agent: "A helper agent is working on part of it.",
      tool: "Using a tool.",
      writing: "Writing the answer.",
    };
    const extra = this.model.background.size ? " A background task is running too." : "";
    return `Still working${time}. ${doing[this.model.activity] ?? "Thinking it through."}${extra}`;
  }

  /** Show the chat view (Claude's terminal keeps running hidden behind it) or the terminal. */
  setChat(on: boolean, focus = true): void {
    this.autoTerminal = false;
    this.answeredTicks = 0;
    this.el.classList.toggle("chat-on", on);
    if (on) {
      this.chat.setTranscript(this.model.transcript);
      this.chat.update(this.model);
      void this.chat.poll();
    }
    this.applyOrb();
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

  /** Ctrl+Shift+M: go to the voice view and talk. */
  private talkFromAnywhere(): void {
    if (this.mode !== "voice") this.setMode("voice");
    void this.talk();
  }

  /**
   * TALK (or a tap on the orb): listen, write down what was said and send it
   * as the prompt. While Lou is speaking, she stops and it listens. While
   * listening, it sends now.
   */
  private async talk(): Promise<void> {
    const mic = listener();
    if (!mic || mic.state === "writing") return;
    voice()?.stop();
    if (mic.state === "listening") {
      if (this.talking) void mic.record();
      return;
    }
    if (!this.running) {
      this.flashTalk("START CLAUDE FIRST");
      return;
    }
    this.talking = true;
    this.orb.setTalk("listening");
    // Have the transcription model ready by the time you stop talking.
    void this.host.backend.voiceWarm(voiceName()).catch(() => {});
    try {
      const text = await mic.record();
      if (text && !this.disposed) {
        this.orb.setCaption(`You: ${text}`);
        if (!this.say(text)) this.flashTalk("CLAUDE IS NOT RUNNING");
      }
    } catch (err) {
      this.flashTalk(micProblem(err));
    } finally {
      this.talking = false;
      if (!this.flashing) this.orb.setTalk("off");
    }
  }

  private flashing = 0;
  /** A short note on the TALK button, then back to normal. */
  private flashTalk(note: string): void {
    this.orb.setTalk("off", note);
    window.clearTimeout(this.flashing);
    this.flashing = window.setTimeout(() => {
      this.flashing = 0;
      this.orb.setTalk(this.talking ? (listener()?.state ?? "off") : "off");
    }, 5000);
  }

  /** Shortcuts pressed in the chat's prompt box. */
  private chatShortcut(event: KeyboardEvent): boolean {
    if (!mod(event) || event.altKey || !event.shiftKey) return false;
    const map: Record<string, () => void> = {
      KeyT: () => this.setChat(false),
      KeyO: () => this.switchOrb(),
      KeyM: () => this.talkFromAnywhere(),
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
    // Talking over Claude: it stops speaking and forgets the reply it was about to say.
    voice()?.stop();
    this.unspoken = [];
    if (/^\/\S+( [^\n]*)?$/.test(text)) return this.command(text);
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

  /** Id of the Claude conversation running here, when known. */
  get conversation(): string | null {
    const t = this.model.transcript;
    if (t) return t.replace(/\\/g, "/").split("/").pop()!.replace(/\.jsonl$/, "");
    return this.resumed;
  }

  focus(): void {
    if (this.el.classList.contains("chat-on")) this.chat.focus();
    else this.view.term.focus();
  }

  fit(): void {
    this.view.fit();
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
    return this.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Claude Terminal";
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

  /** Send a prompt as soon as Claude has started (a few seconds after launch). */
  sendWhenReady(text: string): void {
    const began = Date.now();
    let readyTicks = 0;
    const tick = () => {
      // Only once Claude is up and waiting for a prompt, never while it
      // asks something first (trust this folder?): the text and its Enter
      // would answer that question instead. Two ready checks in a row.
      const screen = this.running ? this.view.screenText(20) : "";
      const ready = this.running && Date.now() - began > 1500 && !QUESTION.test(screen) && (this.sessionStarted || READY.test(screen));
      readyTicks = ready ? readyTicks + 1 : 0;
      if (readyTicks >= 2) {
        this.say(text);
        return;
      }
      if (Date.now() - began < 10 * 60_000) window.setTimeout(tick, 500);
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
    this.pickButton.replaceChildren(m, sep, e);
    this.pickButton.title =
      `Model: ${model}
Thinking effort: ${effort}
` +
      (this.running ? "Click to change it for this conversation" : "Click to choose what this terminal starts with");
  }

  private openPicker(): void {
    const b = this.pickButton;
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
      { heading: "THINKING EFFORT" },
      ...EFFORTS.map(([id, label, text]) => ({
        label,
        title: text,
        checked: this.pick.effort === id,
        action: () => this.choose("effort", id),
      })),
    ]);
    // The menu removes itself; drop the pressed look once it is gone.
    const watch = window.setInterval(() => {
      if (!menuOpenFrom(b)) {
        b.removeAttribute("aria-expanded");
        window.clearInterval(watch);
      }
    }, 150);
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
    this.cwdLabel.textContent = this.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || this.cwd;
    this.cwdLabel.parentElement!.title = `${this.cwd}\nClick to change the project folder`;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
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
    await this.stop();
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
    this.orb.stop();
    await this.stop();
    this.clearImages();
    this.view.dispose();
    this.el.remove();
  }

  handleHook(event: HookEvent): void {
    if (event.event === "SessionStart") this.sessionStarted = true;
    this.model.handle(event);
    this.chat.hook(event);
    this.work.handle(event);
    // The prompt went out with its images: the previews are done.
    if (event.event === "UserPromptSubmit") this.clearImages();
    if (event.event === "Stop" || event.event === "PostToolUse") {
      void this.refreshUsage(event.event === "Stop");
    }
  }

  /** Bring back the counters, log and files of a reopened conversation. */
  private async restoreHistory(id: string): Promise<void> {
    const { backend, theme } = this.host;
    try {
      const session = (await backend.listSessions(this.cwd)).find((s) => s.id === id);
      if (!session) return;
      const { turns } = await backend.readSession(session.path);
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
      this.model.onChange("usage");
      this.drawPick();
    } catch (err) {
      console.error("usage", err);
    }
  }

  private async chooseFolder(): Promise<void> {
    const picked = await this.host.backend.pickFolder(localStorage.getItem("projectsRoot") || this.cwd);
    if (!picked || picked === this.cwd) return;
    this.cwd = picked;
    this.resumed = null;
    this.model.setCwd(picked);
    this.showCwd();
    this.host.cwdChanged(this);
    await this.stop();
    void this.start();
  }

  /** Type file paths into the prompt (used for dropped files). */
  pasteFiles(paths: string[]): void {
    if (!this.running || !paths.length) return;
    if (this.el.classList.contains("chat-on")) {
      // Images become attachments; other files are typed in as paths.
      const images = paths.filter((p) => IMAGE_FILE.test(p));
      const others = paths.filter((p) => !IMAGE_FILE.test(p));
      if (images.length) this.chat.attach(images);
      if (others.length) this.chat.insertText(others.map(quote).join(" ") + " ");
    } else {
      this.view.term.paste(paths.map(quote).join(" "));
      this.focus();
    }
    for (const path of paths.filter((p) => IMAGE_FILE.test(p))) {
      this.host.backend
        .readFile(path)
        .then((view) => {
          if (view.kind === "image") this.addImage(view.data, path, false);
        })
        .catch(() => {});
    }
  }

  private async pasteImage(file: File): Promise<void> {
    const path = await this.saveImage(file);
    if (path) this.view.term.paste(quote(path));
  }

  /** Store a pasted image in a temp file, show its thumbnail, return its path. */
  private async saveImage(file: File): Promise<string | null> {
    if (!this.running) return null;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const extension = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace("+xml", "");
      const path = await this.host.backend.saveImage(bytes, extension);
      this.addImage(URL.createObjectURL(file), path, true);
      return path;
    } catch (err) {
      console.error("paste image", err);
      return null;
    }
  }

  /** Add a thumbnail to the tray under the terminal. */
  private addImage(url: string, path: string, own: boolean): void {
    const index = this.images.length + 1;
    this.images.push({ url, path, own });
    const title = `Image ${index}`;
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "attach-thumb";
    thumb.title = `${title}\n${path}\nClick to view`;
    const img = document.createElement("img");
    img.src = url;
    img.alt = title;
    const label = document.createElement("span");
    label.textContent = `IMG ${index}`;
    thumb.append(img, label);
    thumb.addEventListener("click", () => this.host.openImage(url, title, path));
    this.trayList.append(thumb);
    const wasHidden = this.tray.hidden;
    this.tray.hidden = false;
    if (wasHidden) this.fit();
  }

  private clearImages(): void {
    if (!this.images.length) return;
    // Pasted images use blob URLs; the viewer may still show one, so wait a moment.
    const urls = this.images.filter((i) => i.own).map((i) => i.url);
    window.setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 60_000);
    this.images = [];
    this.trayList.replaceChildren();
    this.tray.hidden = true;
    this.fit();
  }
}

/** What went wrong with the microphone, short enough for the TALK button. */
function micProblem(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "MICROPHONE BLOCKED";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "NO MICROPHONE FOUND";
  if (name === "NotReadableError") return "MICROPHONE IN USE";
  return /not running/i.test(String(err)) ? "VOICEBOX IS NOT RUNNING" : "COULD NOT HEAR THAT";
}
