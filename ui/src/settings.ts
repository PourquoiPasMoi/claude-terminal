import type { Backend, CommandInfo, Peer, ToolItem, ToolReport, UpdateInfo } from "./backend";
import { GROUPS, MODEL_SWITCHES, type BuiltIn } from "./commands";
import { EFFORTS, launchEffort, launchFocus, launchLatest, launchMode, launchModel, MODELS, MODES, setLaunch } from "./launch";
import { loadSnippets, saveSnippets, type Snippet } from "./palette";
import { FONT_MAX, FONT_MIN, FONTS, fontFamily, fontSize, notifyDone, notifyNeeds, notifySound, pref, setPref, watchPrefs, zoom } from "./prefs";
import { clack, PROFILES, sampleReply, soundProfile, ui } from "./sound";
import { internetOn, learnOn, type Network } from "./network";
import { isWindows, mod } from "./platform";
import { themes } from "./themes";
import { figureChoice } from "./particlefigure";
import { skin, type Skin } from "./skin";
import { confirmBox } from "./confirm";
import { effortName, openEffort } from "./effortslider";
import { chevron, glyph } from "./icons";
import { agentsSection, type AgentsHost } from "./agentsettings";

export interface SettingsHost {
  /** Type a command into the focused terminal. False if it isn't running. */
  run(command: string): boolean;
  /** Project folder of the focused terminal. */
  cwd(): string;
  /** Font size of the current theme. */
  baseFontSize(): number;
  /** Show learning on the Brain page: its model, and the past conversations. */
  openLearning(): void;
}

function chip(label: string, title: string, pressed: boolean, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "chip";
  b.textContent = label;
  b.title = title;
  b.setAttribute("aria-pressed", String(pressed));
  b.addEventListener("click", onClick);
  return b;
}

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** The icon of each tab of the settings page. */
const TAB_ICONS: Record<string, string> = {
  general: "settings",
  look: "palette",
  sound: "sound",
  notify: "bell",
  network: "computer",
  agents: "bot",
  commands: "terminal",
  prompts: "bookmark",
  keys: "keyboard",
  updates: "download",
};

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted */
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The settings page: app version and updates. It opens over the terminals,
 * like the file viewer. Updates come from GitHub Releases and install in
 * place, so there is no need to uninstall first.
 */
export class Settings {
  private root = el("settings");
  private openButton = el("btn-settings");
  private versionEl = el("set-version");
  private statusEl = el("set-update-status");
  private notesEl = el("set-update-notes");
  private checkButton = el<HTMLButtonElement>("set-check");
  private installButton = el<HTMLButtonElement>("set-install");
  private bar = el("set-progress");
  private fill = el("set-progress-fill");
  private autoBox = el<HTMLInputElement>("set-auto");

  private cmdStatus = el("set-cmd-status");
  private customEl = el("set-custom");

  private update: UpdateInfo | null = null;
  private newest: string | null = null;
  private busy = false;
  /** When GitHub was last asked, so an old answer is not shown as current. */
  private checkedAt = 0;

  constructor(
    private backend: Backend,
    private onClose: () => void,
    private host: SettingsHost,
  ) {
    this.renderLaunch();
    const latest = el<HTMLInputElement>("set-latest");
    latest.checked = launchLatest();
    latest.addEventListener("change", () => setLaunch("launchLatest", latest.checked ? "1" : "0"));
    const focus = el<HTMLInputElement>("set-focus");
    focus.checked = launchFocus();
    focus.addEventListener("change", () => setLaunch("launchFocus", focus.checked ? "1" : "0"));
    this.renderCommands();
    this.renderLook();
    el("set-main").append(agentsSection(this.agentsHost()));
    this.setupNav();
    watchPrefs((key) => {
      if (key === "theme" || key === "fontSize" || key === "fontFamily" || key === "operator" || key === "rainOpacity") this.renderLook();
    });
    const check = (id: string, key: string, on: () => boolean) => {
      const box = el<HTMLInputElement>(id);
      box.checked = on();
      box.addEventListener("change", () => setPref(key, box.checked ? "1" : "0"));
    };
    check("set-dash-start", "dashStart", () => pref("dashStart") !== "0");
    // The PLAN tab: tell the app's MCP server how Claude should use it.
    check("set-plan", "planOn", () => pref("planOn") !== "0");
    check("set-plan-ask", "planAsk", () => pref("planAsk") !== "0");
    const planBox = el<HTMLInputElement>("set-plan");
    const planAsk = el<HTMLInputElement>("set-plan-ask");
    const applyPlan = () => {
      planAsk.disabled = !planBox.checked;
      backend.planConfigure(planBox.checked, planAsk.checked).catch(() => {});
    };
    planBox.addEventListener("change", applyPlan);
    planAsk.addEventListener("change", applyPlan);
    applyPlan();
    check("set-close-tray", "closeToTray", () => pref("closeToTray") !== "0");
    this.setupStorage();
    check("set-remote", "remoteDefault", () => pref("remoteDefault") === "1");
    check("set-skip-perms", "skipPermissions", () => pref("skipPermissions") === "1");
    el("set-skip-perms").addEventListener("change", () => void this.checkSkipBlock());
    el("set-skip-fix").addEventListener("click", () => void this.fixSkipBlock());
    check("set-details", "chatDetails", () => pref("chatDetails") === "1");
    // Start with Windows lives in the registry, not in the app's settings.
    const auto = el<HTMLInputElement>("set-autostart");
    const autoMin = el<HTMLInputElement>("set-autostart-min");
    const autoStatus = el("set-autostart-status");
    void backend.autostartGet().then(([on, min]) => {
      auto.checked = on;
      autoMin.checked = min;
      autoMin.disabled = !on;
    });
    const applyAuto = () => {
      autoMin.disabled = !auto.checked;
      autoStatus.textContent = "";
      backend.autostartSet(auto.checked, autoMin.checked).catch((err) => (autoStatus.textContent = String(err)));
    };
    auto.addEventListener("change", applyAuto);
    autoMin.addEventListener("change", applyAuto);
    check("set-chat", "chatView", () => pref("chatView") !== "0");
    check("set-fx", "chatFx", () => pref("chatFx") !== "0");
    // Sounds: your typing, Claude's typing and the interface, each with its
    // own switch and volume; one sound profile for all of them.
    check("set-sound", "typeSound", () => pref("typeSound") !== "0");
    check("set-reply-sound", "replySound", () => pref("replySound") !== "0");
    check("set-ui-sound", "uiSound", () => pref("uiSound") !== "0");
    check("set-hover-sound", "hoverSound", () => pref("hoverSound") !== "0");
    el("set-sound").addEventListener("change", () => clack("key"));
    el("set-reply-sound").addEventListener("change", () => sampleReply());
    el("set-ui-sound").addEventListener("change", () => ui("select"));
    const slider = (id: string, key: string, fallback: number, sample: () => void) => {
      const range = el<HTMLInputElement>(id);
      const label = range.nextElementSibling as HTMLElement;
      const draw = () => {
        const v = Math.round(Number(pref(key, String(fallback))) * 100);
        range.value = String(v);
        label.textContent = `${v}%`;
        range.style.setProperty("--fill", `${v}%`);
      };
      range.addEventListener("input", () => {
        setPref(key, String(Number(range.value) / 100));
        label.textContent = `${range.value}%`;
        range.style.setProperty("--fill", `${range.value}%`);
      });
      range.addEventListener("change", sample);
      draw();
    };
    slider("set-vol-type", "typeVolume", 0.5, () => clack("enter", true));
    slider("set-vol-reply", "replyVolume", 0.3, () => sampleReply(true));
    slider("set-vol-ui", "uiVolume", 0.5, () => ui("open", true));
    // Sound profiles: picking one plays a short sample of it.
    const drawProfiles = () => {
      const now = soundProfile();
      el("set-profile").replaceChildren(
        ...PROFILES.map(([id, label, text]) =>
          chip(label, text, id === now, () => {
            setPref("typeProfile", id);
            drawProfiles();
            ["key", "key", "space", "key", "enter"].forEach((k, i) =>
              window.setTimeout(() => clack(k as "key" | "space" | "enter", true), i * 110),
            );
          }),
        ),
      );
    };
    drawProfiles();
    check("set-notify-needs", "notifyNeeds", notifyNeeds);
    check("set-notify-done", "notifyDone", notifyDone);
    check("set-notify-sound", "notifySound", notifySound);
    const test = el<HTMLButtonElement>("set-notify-test");
    test.addEventListener("click", () => {
      test.textContent = "SENT";
      void backend
        .attention("Claude Terminal", "This is what a notification looks like.", true, notifySound())
        .catch((err) => (test.textContent = `FAILED: ${String(err).slice(0, 60)}`))
        .finally(() => window.setTimeout(() => (test.textContent = "SEND A TEST"), 3000));
    });
    this.renderSnippets();
    el("set-snippet-add").addEventListener("click", () => {
      const list = loadSnippets();
      list.push({ name: "", text: "" });
      saveSnippets(list);
      this.renderSnippets(list.length - 1);
    });
    this.openButton.addEventListener("click", () => (this.isOpen ? this.close() : this.open()));
    el("settings-close").addEventListener("click", () => this.close());
    // Clicking the dimmed area around the panel closes it.
    this.root.addEventListener("pointerdown", (event) => {
      if (event.target === this.root) this.close();
    });
    this.checkButton.addEventListener("click", () => void this.check(true));
    this.installButton.addEventListener("click", () => void this.install());
    el("set-releases").addEventListener("click", () => void backend.openReleases().catch(() => {}));
    // Coming back to the app after a while also looks for an update.
    window.addEventListener("focus", () => {
      if (!backend.demo && Date.now() - this.checkedAt > 10 * 60_000) this.autoCheck();
    });

    this.autoBox.checked = load("autoUpdate") !== "0";
    this.autoBox.addEventListener("change", () => save("autoUpdate", this.autoBox.checked ? "1" : "0"));

    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.isOpen && !document.querySelector(".confirm-shade")) {
          event.preventDefault();
          event.stopPropagation();
          this.close();
        }
      },
      true,
    );

    void backend.appVersion().then((v) => (this.versionEl.textContent = v === "demo" ? "demo" : `v${v}`));

    // Look for an update a few seconds after start, then every 15 minutes.
    if (!backend.demo) {
      window.setTimeout(() => this.autoCheck(), 5000);
      window.setInterval(() => this.autoCheck(), 15 * 60 * 1000);
    }
  }

  /** What Settings > Agents needs from the backend. */
  private agentsHost(): AgentsHost {
    const backend = this.backend;
    return {
      status: () => backend.agentsStatus(),
      installPlan: (id) => backend.agentInstallPlan(id),
      install: (id, onLine) => backend.agentInstall(id, onLine),
      login: (id) => backend.agentLogin(id),
      loginCancel: (id) => backend.agentLoginCancel(id),
      logout: (id) => backend.agentLogout(id),
      connect: (id, on) => backend.agentConnect(id, on),
      usage: (id) => backend.agentUsage(id),
      // Classic writes its questions in capitals; the other designs as typed.
      confirm: (title, text, action) => {
        const caps = skin() === "classic";
        return confirmBox({
          title: caps ? title.toUpperCase() : title,
          text,
          action: caps ? action.toUpperCase() : action,
          cancel: caps ? "CANCEL" : "Cancel",
        });
      },
    };
  }

  /** Optional open/close animation (morph.ts). `close` must call `done` once. */
  animator: { open(): void; close(done: () => void): void; stop(): void; tab?(): void } | null = null;
  private closing = false;

  get isOpen(): boolean {
    return !this.root.hidden && !this.closing;
  }

  open(): void {
    if (this.closing) {
      this.closing = false;
      this.animator?.stop();
    }
    const was = this.root.hidden;
    this.root.hidden = false;
    if (was) this.animator?.open();
    this.openButton.setAttribute("aria-pressed", "true");
    this.cmdStatus.textContent = "";
    void this.loadCustom();
    window.setTimeout(() => this.search.focus({ preventScroll: true }), 30);
    // Always ask again when the page opens: an old answer must never be shown as current.
    if (!this.busy) void this.check(false);
    void this.checkSkipBlock();
  }

  /** With permission checks skipped, warn when Claude Code's own settings still make it ask. */
  private async checkSkipBlock(): Promise<void> {
    const blocked = pref("skipPermissions") === "1" && (await this.backend.outsideReadsBlocked().catch(() => false));
    el("set-skip-warn").hidden = !blocked;
  }

  private async fixSkipBlock(): Promise<void> {
    const status = el("set-skip-warn-status");
    try {
      await this.backend.allowOutsideReads();
      status.textContent = "";
      await this.checkSkipBlock();
    } catch (err) {
      status.textContent = `Could not change the settings: ${String(err)}`;
    }
  }

  // ---- network sync ---------------------------------------------------------

  /** Wire the NETWORK tab to the network sync. */
  attachNetwork(net: Network): void {
    const on = el<HTMLInputElement>("set-net");
    const name = el<HTMLInputElement>("set-net-name");
    const internet = el<HTMLInputElement>("set-net-internet");
    on.checked = pref("netSync") === "1";
    on.addEventListener("change", () => setPref("netSync", on.checked ? "1" : "0"));
    const manual = el<HTMLInputElement>("set-net-manual");
    manual.checked = pref("netSyncMode") === "manual";
    manual.addEventListener("change", () => setPref("netSyncMode", manual.checked ? "manual" : "auto"));
    internet.checked = internetOn();
    internet.addEventListener("change", () => setPref("netInternet", internet.checked ? "1" : "0"));
    void this.backend.hostname().then((h) => {
      name.placeholder = h;
      name.value = pref("netName");
    });
    name.addEventListener("change", () => setPref("netName", name.value.trim()));
    el("set-net-sync").addEventListener("click", () => void net.pull());
    el("set-net-invite").addEventListener("click", () => void net.flows.invite());
    el("set-net-join").addEventListener("click", () => net.flows.join());
    el("set-net-firewall").addEventListener("click", () => void this.backend.netsyncAllowFirewall());
    el("set-net-firewall").hidden = !isWindows;
    const draw = () => {
      el("set-net-status").textContent = net.isRunning
        ? internetOn()
          ? "On. Your connected computers are reached on this network and over the internet."
          : "On. Your connected computers are reached while they are on this network."
        : on.checked
          ? `Could not start. ${net.startError || "Another program may be using the network port."}`
          : "Off.";
      for (const id of ["set-net-invite", "set-net-join", "set-net-sync"]) el<HTMLButtonElement>(id).disabled = !net.isRunning;
      el<HTMLButtonElement>("set-net-invite").disabled = !net.isRunning || !internetOn();
      el<HTMLButtonElement>("set-net-join").disabled = !net.isRunning || !internetOn();
      const known = net.peers.filter((p) => p.known);
      const near = net.peers.filter((p) => !p.known);
      const peers = el("set-net-peers");
      peers.replaceChildren(...known.map((p) => this.peerRow(net, p)));
      if (!known.length) {
        const p = document.createElement("p");
        p.className = "set-hint";
        p.textContent = !net.isRunning
          ? "Turn it on to see and connect your computers."
          : near.length
            ? "None yet. Press CONNECT on a computer below, or use an invite code for one that is somewhere else."
            : "None yet. Open Claude Terminal on your other computer and turn this on there too: on the same network it shows up here by itself. For a computer somewhere else, press INVITE A COMPUTER.";
        peers.append(p);
      }
      el("set-net-near-head").hidden = !near.length;
      el("set-net-near").replaceChildren(...near.map((p) => this.peerRow(net, p)));
      this.drawSynced(net);
      const last = net.lastReport;
      el("set-net-report").textContent = last
        ? `Last sync ${new Date(last.at).toLocaleTimeString()}: ${last.report.files} conversation file(s) updated with ${last.report.computers} computer(s)` +
          (last.report.errors.length ? `. Problem: ${last.report.errors[0]}` : ".")
        : "";
    };
    const tools = el<HTMLInputElement>("set-net-tools");
    tools.checked = pref("netTools") === "1";
    tools.addEventListener("change", () => setPref("netTools", tools.checked ? "1" : "0"));
    el("set-net-tools-check").addEventListener("click", () => void net.syncTools(true));

    // One Claude on all the computers: shared memory and the cross-computer tools.
    const brain = el<HTMLInputElement>("set-brain");
    brain.checked = pref("netBrain") === "1";
    brain.addEventListener("change", () => setPref("netBrain", brain.checked ? "1" : "0"));
    const learn = el<HTMLInputElement>("set-learn");
    learn.checked = learnOn();
    learn.addEventListener("change", () => setPref("netLearn", learn.checked ? "1" : "0"));
    const past = el<HTMLButtonElement>("set-learn-past");
    past.addEventListener("click", () => {
      this.close();
      this.host.openLearning();
    });
    const drawLearn = () => {
      const last = net.learned;
      learn.checked = learnOn();
      el("set-learn-status").textContent = !learnOn()
        ? ""
        : pref("netBrain") !== "1"
          ? "Learning needs the shared memory: turn it on above."
          : last
            ? `Last review ${new Date(last.at).toLocaleTimeString()}, ${last.project}: ${last.failed ? `it did not work (${last.said})` : last.said}${last.waiting ? ` ${last.waiting} more waiting.` : ""}`
            : net.past?.on
              ? "Going through your earlier conversations, oldest first."
              : "Learning is on. A conversation is reviewed about ten minutes after it goes quiet.";
    };
    el("set-brain-pick").addEventListener("click", async () => {
      const picked = await this.backend.pickFolder(net.brain?.dir ?? "");
      if (picked) setPref("netBrainDir", picked);
    });
    el("set-brain-open").addEventListener("click", () => {
      if (net.brain?.dir) void this.backend.openPath(net.brain.dir).catch(() => {});
    });
    el("set-brain-reset").addEventListener("click", () => setPref("netBrainDir", ""));
    const drawBrain = () => {
      const info = net.brain;
      el("set-brain-dir").textContent = info
        ? `${info.dir}${pref("netBrainDir") ? "" : " (default)"} · ${info.notes} note${info.notes === 1 ? "" : "s"}`
        : "--";
      const synced = net.brainSynced;
      el("set-brain-status").textContent = !brain.checked
        ? "Off."
        : net.brainError
          ? `Problem: ${net.brainError}`
          : synced
            ? `On. Memory last synced ${new Date(synced.at).toLocaleTimeString()}` +
              (synced.pulled || synced.pushed ? `: ${synced.pulled} note(s) received, ${synced.pushed} sent.` : ", nothing new.")
            : net.isRunning
              ? "On. The memory syncs every 30 seconds with the computers that have it on too."
              : "On for this computer. Turn on \"Connect my computers\" to reach the others.";
    };
    let toolsShown = "";
    net.onChange = () => {
      drawLearn();
      draw();
      drawBrain();
      const sig = JSON.stringify([net.isRunning, [...net.tools], [...net.toolErrors], [...net.installing], net.peers.map((p) => p.id + p.paired)]);
      if (sig !== toolsShown) {
        toolsShown = sig;
        this.drawTools(net);
      }
    };
    net.onChange();
  }

  /** The CLAUDE'S TOOLS list: per computer, what differs from this one. */
  /** The projects whose files are kept in sync, each with how it stands. */
  private drawSynced(net: Network): void {
    const list = el("set-net-synced");
    if (!net.synced.length) {
      const p = document.createElement("p");
      p.className = "set-hint";
      p.textContent = "None yet.";
      list.replaceChildren(p);
      return;
    }
    list.replaceChildren(
      ...net.synced.map((project) => {
        const mark = net.fileSync(project.path);
        const row = document.createElement("div");
        row.className = `set-row net-row ${mark?.state === "ok" ? "on" : mark?.state === "alert" || mark?.state === "me" || mark?.state === "them" ? "old" : "away"}`;
        const text = document.createElement("div");
        text.className = "set-text";
        const b = document.createElement("b");
        b.textContent = project.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? project.path;
        const sub = document.createElement("p");
        sub.textContent = (mark?.tip ?? "").split("\n").join(" ") || project.path;
        text.append(b, sub);
        const state = document.createElement("span");
        state.className = "net-state";
        state.textContent = mark?.label ?? "WAITING";
        row.append(text, state);
        const button = (label: string, title: string, click: () => void) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "set-btn";
          btn.textContent = label;
          btn.title = title;
          btn.addEventListener("click", click);
          row.append(btn);
        };
        const running = net.syncProgress(project.path) !== null;
        button(running ? "SYNCING…" : "SYNC", "Sync this project now with every reachable computer: its files and its conversations", () => net.syncNow(project.path));
        if (running) (row.lastChild as HTMLButtonElement).disabled = true;
        if (project.status.conflicts.length) button("DISMISS", "I have read about the files changed on both computers: stop showing them (both versions stay in the backups)", () => net.dismissConflicts(project.key));
        if (project.status.held) button("APPLY", "Delete on the other computer what was deleted on one", () => net.applyDeletions(project.key));
        button("BACKUPS", "Open the folder with the files sync replaced or deleted", () => net.openBackups(project.path));
        button("STOP", "Stop keeping this project's files in sync (nothing is deleted)", () => net.setFileSync(project.path, false));
        return row;
      }),
    );
  }

  /** One computer in the NETWORK tab: who it is, how it is reached, and what can be done. */
  private peerRow(net: Network, p: Peer): HTMLElement {
    const row = document.createElement("div");
    const kind = p.paired ? "on" : p.known ? "away" : p.outdated ? "old" : "near";
    row.className = `set-row net-row ${kind}`;
    const text = document.createElement("div");
    text.className = "set-text";
    const b = document.createElement("b");
    b.textContent = p.name || "Computer";
    const sub = document.createElement("p");
    const ROUTE = { lan: "on this network", direct: "over the internet, directly", relay: "over the internet, through a relay (slower)", "": "" };
    const where = p.paired ? ROUTE[p.route] : p.known ? "not reachable right now" : p.outdated ? "needs the newest Claude Terminal to connect" : "not connected to this computer";
    sub.textContent = [p.os, p.version && `Claude Terminal ${p.version}`, where].filter(Boolean).join(" · ");
    text.append(b, sub);
    const state = document.createElement("span");
    state.className = "net-state";
    state.textContent = p.paired ? "CONNECTED" : p.known ? "AWAY" : p.outdated ? "UPDATE IT" : "NEARBY";
    row.append(text, state);
    const button = (label: string, title: string, click: () => void) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "set-btn";
      btn.textContent = label;
      btn.title = title;
      btn.addEventListener("click", click);
      row.append(btn);
    };
    if (p.known) button("DISCONNECT", "Stop syncing with this computer and no longer let it reach this one", () => net.forget(p));
    else if (!p.outdated) button("CONNECT", "Both computers show a code; confirm it on both", () => net.flows.connect(p));
    return row;
  }

  private drawTools(net: Network): void {
    const list = el("set-net-tools-list");
    const hint = (text: string) => {
      const p = document.createElement("p");
      p.className = "set-hint";
      p.textContent = text;
      return p;
    };
    const paired = net.peers.filter((p) => p.paired);
    if (!net.isRunning || !paired.length) {
      list.replaceChildren(hint(net.isRunning ? "No connected computer is reachable right now." : "Turn on \"Connect my computers\" first."));
      return;
    }
    const button = (label: string, title: string, click: () => void) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "set-btn";
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", () => {
        // Install buttons wait for the result; ASK CLAUDE can be pressed again.
        if (label !== "ASK CLAUDE") b.disabled = true;
        click();
      });
      return b;
    };
    const STATE: Record<ToolItem["state"], string> = {
      here: "HERE",
      synced: "INSTALLED BY SYNC",
      removed: "REMOVED HERE",
      ready: "TO INSTALL",
      needs: "NEEDS A HAND",
      failed: "FAILED",
    };
    const KIND: Record<ToolItem["kind"], string> = { mcp: "MCP", skill: "SKILL", plugin: "PLUGIN" };
    const row = (report: ToolReport, peerId: string, item: ToolItem) => {
      const r = document.createElement("div");
      r.className = `set-row net-row tool-row ${item.state}`;
      const text = document.createElement("div");
      text.className = "set-text";
      const b = document.createElement("b");
      const tag = document.createElement("i");
      tag.className = "tool-kind";
      tag.textContent = KIND[item.kind];
      b.append(tag, item.name);
      text.append(b);
      if (item.note) {
        const p = document.createElement("p");
        p.textContent = item.note;
        text.append(p);
      }
      const state = document.createElement("span");
      state.className = "net-state";
      state.textContent = net.installing.has(item.key) ? "INSTALLING…" : STATE[item.state];
      r.append(text, state);
      if (net.installing.has(item.key)) return r;
      if (item.state === "ready") r.append(button("INSTALL", "Install it here now", () => void net.installTools(peerId, [item])));
      if (item.state === "failed") r.append(button("TRY AGAIN", "Install it again", () => void net.installTools(peerId, [item])));
      if (item.state === "removed") r.append(button("INSTALL AGAIN", "You removed it here; put it back", () => void net.installTools(peerId, [item])));
      if (item.state === "needs" || item.state === "failed") {
        r.append(
          button("ASK CLAUDE", "Start Claude to find how to install it on this computer", () => {
            this.close();
            net.askClaude(report, item);
          }),
        );
      }
      return r;
    };
    const blocks: HTMLElement[] = [];
    for (const peer of paired) {
      const head = document.createElement("p");
      head.className = "set-hint tool-head";
      const report = net.tools.get(peer.id);
      const error = net.toolErrors.get(peer.id);
      if (!report) {
        head.textContent = `${peer.name}: ${error ?? (pref("netTools") === "1" ? "checking…" : "press CHECK NOW to compare.")}`;
        blocks.push(head);
        continue;
      }
      const count = (s: ToolItem["state"]) => report.items.filter((i) => i.state === s).length;
      head.textContent =
        `From ${report.computer} (${report.os}): ${count("here") + count("synced")} of ${report.items.length} here` +
        (count("synced") ? `, ${count("synced")} of them installed by sync` : "") +
        (count("ready") ? `, ${count("ready")} to install` : "") +
        (count("needs") + count("failed") ? `, ${count("needs") + count("failed")} need a hand` : "") +
        "." +
        (error ? ` Problem: ${error}` : "");
      blocks.push(head);
      const ready = report.items.filter((i) => i.state === "ready" && !net.installing.has(i.key));
      if (ready.length > 1) {
        const all = button(`INSTALL ALL ${ready.length}`, "Install everything that can be installed here", () => void net.installTools(peer.id, ready));
        all.classList.add("tool-all");
        blocks.push(all);
      }
      const order: ToolItem["state"][] = ["ready", "failed", "needs", "removed", "synced"];
      const shown = report.items.filter((i) => i.state !== "here").sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
      blocks.push(...shown.map((i) => row(report, peer.id, i)));
    }
    list.replaceChildren(...blocks);
  }

  /** Open Settings at one tab. */
  openTab(tab: string): void {
    this.open();
    this.search.value = "";
    this.showTab(tab);
  }

  /** Open Settings at the saved prompts. */
  openSnippets(): void {
    this.open();
    this.showTab("prompts");
  }

  // ---- tabs and search ---------------------------------------------------

  private tab = "general";
  private search = el<HTMLInputElement>("set-search");

  private setupNav(): void {
    const saved = load("settingsTab");
    if (saved && document.querySelector(`.set-pane[data-tab="${saved}"]`)) this.tab = saved;
    for (const button of document.querySelectorAll<HTMLButtonElement>(".set-tab")) {
      // The label gets its own box, so a design can capitalise its first letter.
      const label = document.createElement("span");
      label.className = "set-tab-label";
      label.textContent = button.firstChild?.textContent?.trim() ?? "";
      button.firstChild?.replaceWith(label);
      button.prepend(glyph(TAB_ICONS[button.dataset.tab ?? ""] ?? "settings", 14));
      button.addEventListener("click", () => {
        this.search.value = "";
        this.showTab(button.dataset.tab ?? "general");
      });
    }
    this.search.addEventListener("input", () => this.filter());
    this.search.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.search.value) {
        event.preventDefault();
        event.stopPropagation();
        this.search.value = "";
        this.filter();
      } else if (event.key === "Enter") {
        // Jump to the first match's tab.
        const first = document.querySelector<HTMLElement>("#set-main .set-pane:not([hidden]) .set-row:not([hidden]), #set-main .set-pane:not([hidden]) .cmd:not([hidden])");
        const pane = first?.closest<HTMLElement>(".set-pane");
        if (pane) {
          this.search.value = "";
          this.showTab(pane.dataset.tab ?? "general");
          first?.scrollIntoView({ block: "center" });
          first?.classList.add("flash");
          window.setTimeout(() => first?.classList.remove("flash"), 1200);
        }
      }
    });
    // Ctrl+F in Settings goes to the search box.
    this.root.addEventListener("keydown", (event) => {
      if (mod(event) && event.code === "KeyF") {
        event.preventDefault();
        this.search.focus();
        this.search.select();
      }
    });
    this.showTab(this.tab);
  }

  /** Open Settings with a search already typed in. */
  find(query: string): void {
    this.open();
    this.search.value = query;
    this.filter();
  }

  private showTab(tab: string): void {
    this.tab = tab;
    save("settingsTab", tab);
    for (const button of document.querySelectorAll<HTMLElement>(".set-tab")) {
      button.setAttribute("aria-selected", String(button.dataset.tab === tab));
    }
    this.filter();
    el("set-main").scrollTop = 0;
    if (this.isOpen) this.animator?.tab?.();
  }

  /** Show the chosen tab, or every setting that matches the search. */
  private filter(): void {
    const words = this.search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const main = el("set-main");
    main.classList.toggle("searching", words.length > 0);
    let any = false;
    for (const pane of main.querySelectorAll<HTMLElement>(".set-pane")) {
      const name = pane.dataset.tab ?? "";
      if (!words.length) {
        pane.hidden = name !== this.tab;
        for (const row of pane.querySelectorAll<HTMLElement>(".set-row, .cmd, .snippet, .set-block, .cmd-group")) {
          if (row.classList.contains("cmd-group") && row.querySelector("#set-custom")) {
            row.hidden = !el("set-custom").childElementCount;
          } else {
            row.hidden = false;
          }
        }
        continue;
      }
      let paneHit = false;
      for (const row of pane.querySelectorAll<HTMLElement>(".set-row, .cmd, .snippet")) {
        const input = row.querySelector<HTMLInputElement | HTMLTextAreaElement>("input[type=text], textarea");
        const hay = `${row.textContent ?? ""} ${row.dataset.k ?? ""} ${input?.value ?? ""}`.toLowerCase();
        const hit = words.every((w) => hay.includes(w));
        row.hidden = !hit;
        paneHit ||= hit;
      }
      // Blocks and command groups with nothing left in them disappear.
      for (const block of pane.querySelectorAll<HTMLElement>(".set-block, .cmd-group")) {
        block.hidden = !block.querySelector(".set-row:not([hidden]), .cmd:not([hidden]), .snippet:not([hidden])");
      }
      pane.hidden = !paneHit;
      any ||= paneHit;
      document.querySelector(`.set-tab[data-tab="${name}"]`)?.classList.toggle("has-match", paneHit);
    }
    if (!words.length) for (const t of document.querySelectorAll(".set-tab")) t.classList.remove("has-match");
    el("set-no-match").hidden = !words.length || any;
  }

  // ---- storage ----------------------------------------------------------------

  private setupStorage(): void {
    const where = el("set-store-where");
    const status = el("set-store-status");
    const back = el<HTMLButtonElement>("set-store-back");
    const move = el<HTMLButtonElement>("set-store-move");
    const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
    const draw = async () => {
      try {
        const info = await this.backend.storageInfo();
        where.textContent = info.moved
          ? `${info.target}${info.available ? ` (${mb(info.bytes)})` : " (NOT REACHABLE: is the drive plugged in?)"}. Claude Code still finds them through ${info.link}.`
          : `${info.target} (${mb(info.bytes)}), Claude Code's default place. Move them to another drive to save space here.`;
        back.hidden = !info.moved;
      } catch (err) {
        where.textContent = String(err);
      }
    };
    const run = async (folder: string) => {
      status.classList.remove("error");
      status.textContent = "Moving the conversations… this can take a minute.";
      move.disabled = back.disabled = true;
      try {
        const to = await this.backend.storageMove(folder);
        status.textContent = `Done: conversations are now in ${to}.`;
      } catch (err) {
        status.classList.add("error");
        status.textContent = String(err);
      } finally {
        move.disabled = back.disabled = false;
        void draw();
      }
    };
    move.addEventListener("click", async () => {
      const folder = await this.backend.pickFolder(pref("projectsRoot") || this.host.cwd());
      if (folder) void run(folder);
    });
    back.addEventListener("click", () => void run(""));
    void draw();

    // Default projects folder: where folder pickers open.
    const projWhere = el("set-projects-where");
    const clear = el<HTMLButtonElement>("set-projects-clear");
    const drawProjects = () => {
      const root = pref("projectsRoot");
      projWhere.textContent = root
        ? `${root}. Folder pickers (new project, a terminal's folder, moving conversations) open here.`
        : "Where folder pickers open, for new projects and terminals. Not set: they open at the current project.";
      clear.hidden = !root;
    };
    el("set-projects-pick").addEventListener("click", async () => {
      const folder = await this.backend.pickFolder(pref("projectsRoot") || this.host.cwd());
      if (folder) {
        setPref("projectsRoot", folder);
        drawProjects();
      }
    });
    clear.addEventListener("click", () => {
      setPref("projectsRoot", "");
      drawProjects();
    });
    drawProjects();
  }

  // ---- appearance --------------------------------------------------------

  private renderLook(): void {
    const design = skin();
    const pick = async (next: Skin) => {
      if (next === design) return;
      const names: Record<Skin, string> = { classic: "Classic", studio: "Studio", noir: "Noir" };
      const ok = await confirmBox({
        title: `Switch to ${names[next]}?`,
        text: "Claude Terminal will close and open again in the new design. Anything Claude is doing right now stops.",
        action: "RESTART",
        cancel: "CANCEL",
      });
      if (!ok) return;
      setPref("skin", next);
      this.backend.restartApp();
    };
    el("set-skin").replaceChildren(
      chip("CLASSIC", "The themed terminal with rain, glyphs and the operator panel", design === "classic", () => void pick("classic")),
      chip("STUDIO", "Sessions on the left, the chat in the middle, Claude on the right", design === "studio", () => void pick("studio")),
      chip("NOIR", "Studio's layout in near-black, with a framed composer and a step timeline", design === "noir", () => void pick("noir")),
    );
    const theme = pref("theme") || themes[0].id;
    el("set-theme").replaceChildren(
      ...themes.map((t) =>
        chip(t.name.toUpperCase(), `Switch to the ${t.name} theme`, t.id === theme, () => setPref("theme", t.id)),
      ),
    );
    const family = fontFamily();
    el("set-font").replaceChildren(
      ...FONTS.map(([id, label]) =>
        chip(label, id ? `Use ${label.toLowerCase()} in the terminals` : "Use the theme's font", id === family, () =>
          setPref("fontFamily", id),
        ),
      ),
    );
    const base = this.host.baseFontSize();
    const size = fontSize() || base;
    const smaller = chip("A-", "Smaller text (Ctrl+-)", false, () => zoom(-1, base));
    smaller.disabled = size <= FONT_MIN;
    const now = chip(`${size}px`, "Back to the default size (Ctrl+0)", false, () => zoom(0, base));
    const bigger = chip("A+", "Bigger text (Ctrl+=)", false, () => zoom(1, base));
    bigger.disabled = size >= FONT_MAX;
    el("set-size").replaceChildren(smaller, now, bigger);
    const rainNow = pref("rainOpacity") || "0.8";
    el("set-rain").replaceChildren(
      ...([
        ["0", "OFF"],
        ["0.25", "FAINT"],
        ["0.5", "MEDIUM"],
        ["0.8", "FULL"],
      ] as [string, string][]).map(([v, label]) =>
        chip(label, v === "0" ? "No falling glyphs behind the app" : `Background rain at ${label.toLowerCase()} strength`, v === rainNow, () =>
          setPref("rainOpacity", v),
        ),
      ),
    );
    const operator = figureChoice();
    el("set-operator").replaceChildren(
      chip("PARTICLE AGENT", "A bust made of particles that shows what Claude is doing", operator === "particle", () => setPref("operator", "particle")),
      chip("CLAUDE", "The pixel Claude acting out what it is doing", operator === "claude", () => setPref("operator", "claude")),
      chip("ORB", "The spinning glyph orb", operator === "orb", () => setPref("operator", "orb")),
    );
  }

  // ---- saved prompts -------------------------------------------------------

  private renderSnippets(focus = -1): void {
    const list = loadSnippets();
    const root = el("set-snippets");
    const update = (i: number, change: Partial<Snippet>) => {
      const now = loadSnippets();
      if (!now[i]) return;
      now[i] = { ...now[i], ...change };
      saveSnippets(now);
    };
    root.replaceChildren(
      ...list.map((snippet, i) => {
        const row = document.createElement("div");
        row.className = "snippet";
        const name = document.createElement("input");
        name.type = "text";
        name.placeholder = "Name";
        name.value = snippet.name;
        name.spellcheck = false;
        name.addEventListener("input", () => update(i, { name: name.value }));
        const text = document.createElement("textarea");
        text.placeholder = "What to type into Claude's prompt";
        text.value = snippet.text;
        text.rows = 2;
        text.spellcheck = false;
        text.addEventListener("input", () => update(i, { text: text.value }));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "DELETE";
        remove.title = "Remove this prompt";
        remove.addEventListener("click", () => {
          const now = loadSnippets();
          now.splice(i, 1);
          saveSnippets(now);
          this.renderSnippets();
        });
        row.append(name, text, remove);
        if (i === focus) queueMicrotask(() => name.focus());
        return row;
      }),
    );
    if (!list.length) {
      const note = document.createElement("p");
      note.className = "set-hint";
      note.textContent = "No saved prompts yet.";
      root.append(note);
    }
  }

  // ---- new sessions ----------------------------------------------------

  private renderLaunch(): void {
    const models = el("set-model");
    const modes = el("set-mode");
    const efforts = el("set-effort");
    const modeHint = el("set-mode-hint");
    const effortButton: HTMLButtonElement = chip("", "", false, () =>
      openEffort(effortButton, {
        value: launchEffort(),
        recommended: "",
        caption: "Recommended",
        note: "Higher effort lets Claude think longer before answering, so replies take more time and usage. Auto leaves it to Claude Code. Used when a new terminal starts.",
        onCommit: (id) => {
          setLaunch("launchEffort", id);
          draw();
        },
      }),
    );
    effortButton.classList.add("eff-field");
    effortButton.removeAttribute("aria-pressed");
    effortButton.setAttribute("aria-haspopup", "dialog");
    efforts.replaceChildren(effortButton);
    const draw = () => {
      const model = launchModel();
      const mode = launchMode();
      models.replaceChildren(
        ...MODELS.map(([id, label]) =>
          chip(label, id ? `Start new sessions with ${id}` : "Use the model Claude Code picks", id === model, () => {
            setLaunch("launchModel", id);
            draw();
          }),
        ),
      );
      const effort = launchEffort();
      effortButton.title = EFFORTS.find(([id]) => id === effort)?.[2] ?? "";
      effortButton.replaceChildren(effortName(effort), chevron(true, 12));
      modes.replaceChildren(
        ...MODES.map(([id, label, text]) => {
          const b = chip(label, text, id === mode, () => {
            setLaunch("launchMode", id);
            draw();
          });
          if (id === "bypassPermissions") b.classList.add("risky");
          return b;
        }),
      );
      modeHint.textContent = MODES.find(([id]) => id === mode)?.[2] ?? "";
      modeHint.classList.toggle("warn", mode === "bypassPermissions");
    };
    draw();
  }

  // ---- slash commands --------------------------------------------------

  private renderCommands(): void {
    const quick = el("set-switch");
    quick.replaceChildren(
      ...MODEL_SWITCHES.map(([id, label]) => chip(label, `Run /model ${id} now`, false, () => this.run(`/model ${id}`))),
    );
    const root = el("set-commands");
    root.replaceChildren(
      ...GROUPS.map((group) => {
        const section = document.createElement("div");
        section.className = "cmd-group";
        const title = document.createElement("h3");
        title.textContent = group.title;
        const grid = document.createElement("div");
        grid.className = "cmd-grid";
        grid.append(...group.commands.map((c) => this.card(c)));
        section.append(title, grid);
        return section;
      }),
    );
  }

  private card(command: BuiltIn | CommandInfo): HTMLElement {
    const card = document.createElement("div");
    card.className = "cmd";
    const main = document.createElement("button");
    main.type = "button";
    main.className = "cmd-main";
    const name = document.createElement("b");
    name.textContent = `/${command.name}`;
    const text = document.createElement("span");
    text.textContent = command.description || "No description";
    main.append(name, text);
    if ("scope" in command) {
      const tag = document.createElement("i");
      tag.textContent = `${command.kind === "skill" ? "SKILL" : "COMMAND"} - ${command.scope.toUpperCase()}`;
      main.append(tag);
    }
    main.title = `Run /${command.name} in the focused terminal`;
    card.append(main);

    const arg = "arg" in command ? command.arg : undefined;
    if (arg === "folder") {
      main.addEventListener("click", async () => {
        const folder = await this.backend.pickFolder(this.host.cwd());
        if (folder) this.run(`/add-dir ${/\s/.test(folder) ? `"${folder}"` : folder}`);
      });
      main.title = "Choose a folder, then run /add-dir with it";
    } else if (arg === "text") {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "cmd-arg";
      input.placeholder = ("hint" in command && command.hint) || "";
      input.spellcheck = false;
      const go = () => this.run(`/${command.name}${input.value.trim() ? ` ${input.value.trim()}` : ""}`);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          go();
        }
      });
      main.addEventListener("click", go);
      card.append(input);
    } else {
      main.addEventListener("click", () => this.run(`/${command.name}`));
    }
    return card;
  }

  private async loadCustom(): Promise<void> {
    const section = this.customEl.closest(".cmd-group") as HTMLElement;
    try {
      const list = await this.backend.listCommands(this.host.cwd());
      section.hidden = !list.length;
      this.customEl.replaceChildren(...list.map((c) => this.card(c)));
      this.filter();
    } catch (err) {
      console.error("list commands", err);
      section.hidden = true;
    }
  }

  private run(command: string): void {
    if (this.host.run(command)) {
      this.close();
    } else {
      this.cmdStatus.textContent = "The focused terminal has no running session. Press Enter in it to start one.";
    }
  }

  close(): void {
    if (!this.isOpen) return;
    this.openButton.setAttribute("aria-pressed", "false");
    const hide = () => {
      this.closing = false;
      this.root.hidden = true;
    };
    if (this.animator) {
      this.closing = true;
      this.animator.close(() => {
        if (this.closing) hide();
      });
    } else hide();
    this.onClose();
  }

  private autoCheck(): void {
    if (this.autoBox.checked && !this.busy) void this.check(false);
  }

  private async check(manual: boolean): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.checkButton.disabled = true;
    this.status("Checking for updates…");
    try {
      const result = await this.backend.checkUpdate();
      this.update = result.update;
      this.newest = result.newest;
      this.checkedAt = Date.now();
      this.show();
    } catch (err) {
      // Silent background checks only report problems when the page is open.
      if (manual || this.isOpen) this.status(String(err), true);
      else this.status("");
    } finally {
      this.busy = false;
      this.checkButton.disabled = false;
    }
  }

  private show(): void {
    const update = this.update;
    this.openButton.classList.toggle("has-update", Boolean(update));
    el("set-tab-update").hidden = !update;
    this.installButton.hidden = !update;
    const at = new Date(this.checkedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (!update) {
      const newest = this.newest ? ` Newest on GitHub: v${this.newest}.` : "";
      this.status(`You have the latest version.${newest} Checked at ${at}.`);
      this.notesEl.hidden = true;
      return;
    }
    this.status(`Version ${update.version} is available (you have ${update.current}).`);
    this.notesEl.textContent = update.notes?.trim() || "";
    this.notesEl.hidden = !this.notesEl.textContent;
  }

  private async install(): Promise<void> {
    if (this.busy || !this.update) return;
    this.busy = true;
    this.checkButton.disabled = true;
    this.installButton.disabled = true;
    this.bar.hidden = false;
    this.fill.style.width = "0%";
    this.status("Downloading…");
    try {
      await this.backend.installUpdate((progress) => {
        if ("stage" in progress) {
          this.fill.style.width = "100%";
          this.status("Installing. The app will restart by itself…");
        } else if (progress.total) {
          const share = Math.min(1, progress.received / progress.total);
          this.fill.style.width = `${(share * 100).toFixed(1)}%`;
          this.status(`Downloading… ${megabytes(progress.received)} of ${megabytes(progress.total)}`);
        } else {
          this.status(`Downloading… ${megabytes(progress.received)}`);
        }
      });
    } catch (err) {
      this.status(String(err), true);
      this.bar.hidden = true;
      this.busy = false;
      this.checkButton.disabled = false;
      this.installButton.disabled = false;
    }
  }

  private status(text: string, error = false): void {
    this.statusEl.textContent = text;
    this.statusEl.classList.toggle("error", error);
  }
}
