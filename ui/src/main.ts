import { loadBackend } from "./backend";
import { AgentAsks, modeWords } from "./agentask";
import { agentName, conversationId, runViewHost, runAsAgent } from "./agentruns";
import type { AgentViewHost, SubAgent } from "./agentview";
import { playBoot } from "./boot";
import { Brain } from "./brainview";
import { Dashboard } from "./dashboard";
import { Character } from "./character";
import { runnerReady } from "./game";
import { confirmBox } from "./confirm";
import { chatsHome, folderName, isChat, setChatsHome } from "./chats";
import { clack, clackFor, ui } from "./sound";
import { Entity } from "./entity";
import { ParticleFigure, softTint } from "./particlefigure";
import { fileName, toHtml, toMarkdown } from "./export";
import { Hud } from "./hud";
import { inUse, launchLatest, power } from "./launch";
import { showMenu } from "./menu";
import { HudLayout } from "./hudlayout";
import { OperatorDock } from "./operator";
import { matchKey, Network, type FileSyncMark, type RemoteProject } from "./network";
import { NoticeCenter } from "./notices";
import type { SessionInfo } from "./backend";
import { Notifier } from "./notify";
import { Palette } from "./palette";
import type { Pane } from "./pane";
import { isMac, keys, mod } from "./platform";
import { makeProject } from "./makeproject";
import { notifyNeeds, notifySound, pref, setPref, watchPrefs, zoom } from "./prefs";
import { Rain } from "./rain";
import { Settings } from "./settings";
import { Sidebar } from "./sidebar";
import { onStart, StartPage, wireStartSetting } from "./startpage";
import { type DropSpot, watchDrops } from "./filedrop";
import { applyTheme, type Theme } from "./theme";
import { getTheme } from "./themes";
import { VIOLET, noir } from "./themes/noir";
import { CLAY, studio } from "./themes/studio";
import { skin } from "./skin";
import { Studio } from "./studio";
import { Noir } from "./noir";
import { morphPanels, settingsAnimator } from "./morph";
import { Viewer } from "./viewer";
import { setTraceHost } from "./agenttrace";
import { Workspace, type Layout } from "./workspace";

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
/** A layout read back from storage, or null when it is missing or damaged. */
function storedLayout(raw: string | null): Layout | null {
  if (!raw) return null;
  try {
    const ok = (l: unknown): l is Layout => {
      if (!l || typeof l !== "object") return false;
      const o = l as Record<string, unknown>;
      if ("cwd" in o) return typeof o.cwd === "string" && o.cwd !== "" && (o.resume === null || typeof o.resume === "string");
      return (o.dir === "row" || o.dir === "col") && ok(o.a) && ok(o.b);
    };
    const parsed: unknown = JSON.parse(raw);
    return ok(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
/**
 * The layout without terminals that never got a conversation (an empty new
 * session is not worth reopening). Null when nothing is left.
 */
function withConversations(layout: Layout | null): Layout | null {
  if (!layout) return null;
  if ("cwd" in layout) return layout.resume ? layout : null;
  const a = withConversations(layout.a);
  const b = withConversations(layout.b);
  if (a && b) return { ...layout, a, b };
  return a ?? b;
}
function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* settings just won't persist */
  }
}

/** "C:/a/b.md" -> "b.md". */
const fileNameOf = (path: string) => path.replace(/\\/g, "/").split("/").pop() ?? path;

/** The folder most of these sit in ("" when there are none). */
function commonParent(folders: string[]): string {
  const count = new Map<string, number>();
  for (const folder of folders) {
    const parent = folder.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]+$/, "");
    if (parent) count.set(parent, (count.get(parent) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

async function main(): Promise<void> {
  // One theme object shared by every part of the app. Switching theme
  // overwrites its values, so everything that holds it picks up the change.
  // The design (Settings > Appearance) is fixed for the whole run: switching
  // it restarts the app. Studio has its own colours and ignores the theme.
  // Noir is built on Studio: same layout code, its own colours and stylesheet.
  const design = skin();
  const isStudio = design !== "classic";
  const isNoir = design === "noir";
  if (isStudio) document.body.classList.add("skin-studio");
  if (isNoir) document.body.classList.add("skin-noir");
  const theme: Theme = structuredClone(isNoir ? noir : isStudio ? studio : getTheme(load("theme")));
  applyTheme(theme);

  const backend = await loadBackend();
  // Where conversations outside any project run; without it there are none.
  setChatsHome(await backend.chatsDir().catch((err) => (console.error("chats", err), "")));
  const cwd = load("cwd") || (await backend.defaultCwd());

  const rain = new Rain(el<HTMLCanvasElement>("rain"), theme);
  // The operator figure: the pixel Claude acting out what it does, or the
  // glyph orb (Settings > Appearance). Both get every event; one is drawn.
  const orb = new Entity(el<HTMLCanvasElement>("entity"), theme);
  // In Studio the pixel Claude keeps its clay orange (violet in Noir).
  const character = new Character(
    el<HTMLCanvasElement>("entity"),
    isNoir
      ? { ...theme, colors: { ...theme.colors, fg: VIOLET, bright: "#c8b3f8", dim: "#4f4570" } }
      : isStudio
        ? { ...theme, colors: { ...theme.colors, fg: CLAY, bright: "#f2a888", dim: "#7a4a3a" } }
        : theme,
  );
  // Its eyes follow the mouse over the window.
  const figure = el<HTMLCanvasElement>("entity");
  window.addEventListener("pointermove", (event) => {
    const box = figure.getBoundingClientRect();
    if (!box.width) return;
    // The figure can be shown smaller than it is drawn (floating): scale to canvas pixels.
    const scale = (parseFloat(figure.style.width) || figure.width) / box.width;
    character.setPointer((event.clientX - box.left) * scale, (event.clientY - box.top) * scale);
  });
  document.documentElement.addEventListener("pointerleave", () => character.setPointer(null));
  window.addEventListener("blur", () => character.setPointer(null));
  // The particle figure stands in the same place and is fed by what Claude
  // does (hooks below); it takes the drawing over while it is the chosen one.
  const particle = new ParticleFigure({
    canvas: figure,
    pane: () => workspace?.active,
    hidden: () => !shown || brain.isOpen,
    sync: () => ({
      busy: network.syncingNow.size > 0 || network.synced.some((s) => s.status.syncing),
      moved: network.synced.map((s) => `${s.status.pulled}/${s.status.pushed}/${s.status.removed}`).join(),
    }),
    tint: () => (isNoir ? softTint(VIOLET) : isStudio ? softTint(CLAY) : theme.colors.fg),
    alert: () => theme.colors.alert,
    runnerTheme: Character.theme ?? theme,
  });
  const entity = {
    setPower: (p: number) => (orb.setPower(p), character.setPower(p)),
    setActivity: (a: Parameters<Entity["setActivity"]>[0]) => (orb.setActivity(a), character.setActivity(a)),
    pulse: () => (orb.pulse(), character.pulse()),
    poke: () => (orb.poke(), character.poke(), particle.keystroke()),
    draw: (time: number, dt: number) => {
      if (!particle.tick()) (pref("operator") === "orb" ? orb : character).draw(time, dt);
    },
  };
  // The memory as a brain to move around in. Made before the viewer, whose
  // Esc closes everything: the brain steps back from a note first.
  const brain: Brain = new Brain({
    backend,
    network: () => network,
    show: (title, body) => {
      viewer.openPanel("brain", title, "", body);
      document.getElementById("btn-dash")?.setAttribute("aria-pressed", "false");
    },
    close: () => viewer.close(),
    setMeta: (text) => viewer.setMeta(text),
    changed: (open) => {
      el("viewer").classList.toggle("brain", open);
      el("btn-brain").setAttribute("aria-pressed", String(open));
    },
    openFile: (path) => void viewer.open({ path, rel: fileNameOf(path), fresh: false, edits: 0, time: "" }),
    openConversation: (cwd, session) => {
      void viewer.openConversation(session, cwd, () => showChat(cwd, session));
      sidebar.render();
    },
    openSettings: () => {
      viewer.close();
      settings.openTab("network");
    },
    colours: () =>
      isNoir ? { tint: softTint(VIOLET), accent: VIOLET } : isStudio ? { tint: softTint(CLAY), accent: CLAY } : { tint: theme.colors.fg, accent: theme.colors.bright },
  });
  const viewer: Viewer = new Viewer(
    backend,
    () => {
      workspace.active.focus();
      sidebar.render();
      document.getElementById("btn-dash")?.setAttribute("aria-pressed", "false");
    },
    {
      exportChat: (session, cwd, turns, as) => {
        if (as === "copy") {
          void navigator.clipboard.writeText(toMarkdown(session, cwd, turns)).catch(() => {});
          viewer.setMeta("copied as Markdown");
          return;
        }
        const content = as === "html" ? toHtml(session, cwd, turns) : toMarkdown(session, cwd, turns);
        backend
          .saveText(fileName(session, as), content, as)
          .then((path) => path && viewer.setMeta(`saved to ${path}`))
          .catch((err) => viewer.setMeta(String(err)));
      },
      fileSaved: (rel) => workspace.active.model.savedByHand(rel),
    },
  );
  setTraceHost((title, body) => {
    viewer.openPanel("trace", title, "", body);
    return (subtitle) => viewer.setMeta(subtitle);
  });
  const settings = new Settings(backend, () => workspace.active.focus(), {
    run: (command) => {
      viewer.close();
      return workspace.active.command(command);
    },
    cwd: () => workspace.active.cwd,
    baseFontSize: () => theme.terminal.fontSize,
    openLearning: () => brain.openLearning(),
  });
  {
    const root = document.getElementById("settings");
    const panel = root?.querySelector<HTMLElement>(".settings-panel");
    if (root && panel) settings.animator = settingsAnimator(root, panel);
  }
  if (isStudio) morphPanels();
  const hud = new Hud(theme, backend, {
    openFile: (file) => void viewer.open(file),
    insert: (text) => {
      viewer.close();
      workspace.active.insert(text);
    },
    send: (text) => workspace.active.reply(text),
    newSession: (dir) => {
      viewer.close();
      workspace.openSession(dir);
    },
    showDiff: (title, path, text, meta) => viewer.openDiff(title, path, text, meta),
    openImage: (src, title) => viewer.openImage(src, title, ""),
    // A chat has no project dashboard: the overall one then.
    dashboard: (cwd) => void dashboard.open(isChat(cwd) ? null : cwd),
  });
  // The right panel: operator part height and which tabs show.
  const hudLayout = new HudLayout(() => {
    for (const pane of workspace.panes) pane.fit();
  });
  // Claude can float over the app instead (drag it anywhere, click it for the details).
  const operator = new OperatorDock({
    resized: () => {
      for (const pane of workspace.panes) pane.fit();
    },
    toolsHidden: () => hudLayout.toolsHidden(),
    setToolsHidden: (hidden) => hudLayout.setToolsHidden(hidden),
  });
  hudLayout.floatOperator = () => operator.setFloat(true);
  const notifier = new Notifier(backend);
  const dashboard = new Dashboard({
    backend,
    projects: () => sidebar.folders,
    preview: (cwd, session) => {
      void viewer.openConversation(session, cwd, () => showChat(cwd, session));
      sidebar.render();
    },
    resume: (cwd, session) => void openChat(cwd, session),
    show: (id, title, meta, body, tools, path) => {
      viewer.openPanel(id, title, meta, body, tools, path);
      document.getElementById("btn-dash")?.setAttribute("aria-pressed", String(id === "dash:all"));
      sidebar.render();
    },
    showing: (id) => viewer.panel === id,
  });
  const palette = new Palette({
    backend,
    cwd: () => workspace.active.cwd,
    insert: (text, send) => {
      viewer.close();
      if (startPage?.isOpen) {
        startPage.insert(text);
        if (send) startPage.submit();
        return true;
      }
      return send ? workspace.active.command(text) : workspace.active.insert(text);
    },
    run: (command) => {
      viewer.close();
      return workspace.active.command(command);
    },
    editSnippets: () => settings.openSnippets(),
    closed: () => workspace.active.focus(),
  });
  const wasOffline = new WeakMap<Pane, string>();

  /** Put a past conversation in a terminal, ready to carry on. */
  function showChat(cwd: string, session: SessionInfo): void {
    viewer.close();
    startPage?.dismiss();
    workspace.openConversation(cwd, session.id, session.path);
  }

  /** The latest click wins while the check below runs. */
  let opening = 0;
  async function openChat(cwd: string, session: SessionInfo): Promise<void> {
    const mine = ++opening;
    const here = workspace.panes.some((p) => !p.blank && p.conversation === session.id);
    // Two Claudes writing one conversation would mix it up: ask first.
    if (!here && (await backend.openSessions().catch(() => [] as string[])).includes(session.id)) {
      const yes = await confirmBox({
        title: "Open it here too?",
        text: "This conversation is still open in another window (a terminal or the Claude app). Two copies writing to it at once would mix it up: close it there first.",
        action: "OPEN ANYWAY",
      });
      if (!yes) return;
    }
    if (mine === opening) showChat(cwd, session);
  }

  /** A chat that grew into something: its conversation moves to a project folder. */
  async function chatToProject(id: string): Promise<void> {
    const paneOf = () => workspace.panes.find((p) => !p.blank && p.conversation === id);
    const chats = await backend.listSessions(chatsHome()).catch(() => []);
    await makeProject(
      {
        backend,
        // Where projects live: as set, else where most of them are.
        root: () => pref("projectsRoot") || commonParent(sidebar.folders),
        blocked: async () => {
          const pane = paneOf();
          if (pane?.unfinished) return "Claude is still working in this chat. Make it a project once it is done.";
          if (!pane?.isRunning && (await backend.openSessions().catch(() => [] as string[])).includes(id)) {
            return "This chat is open in another window (a terminal or the Claude app). Close it there first.";
          }
          return null;
        },
        move: async (_id, folder, files) => {
          const run = (positions: number[]) => backend.chatProjectMake(id, folder, files, positions);
          const pane = paneOf();
          return pane ? pane.becomeProject(run) : run([]);
        },
        done: (_id, made) => {
          sidebar.addPath(made.cwd);
          sidebar.reload();
          viewer.close();
          startPage?.dismiss();
          const pane = paneOf();
          if (pane) workspace.focus(pane);
          else workspace.openConversation(made.cwd, id, made.transcript);
          save("cwd", made.cwd);
          remember();
        },
      },
      id,
      chats.find((s) => s.id === id)?.title ?? "",
    );
  }

  /** The rain follows the busiest terminal; the operator follows the focused one. */
  function updateRain(): void {
    let speed = 0;
    let alert = false;
    for (const pane of workspace.panes) {
      const style = theme.activities[pane.model.activity];
      speed = Math.max(speed, style.rain);
      alert ||= Boolean(style.alert);
    }
    rain.set(speed, alert ? theme.colors.alert : theme.colors.bright);
  }

  /** The operator figure grows with the model the focused terminal uses. */
  function updatePower(pane: Pane): void {
    const m = pane.model;
    const now = inUse(m.pick, m.usage ? { model: m.usage.model, effort: m.usage.effort } : null);
    entity.setPower(power(now.model, now.effort === "AUTO" ? "" : now.effort));
  }

  function watch(pane: Pane): void {
    pane.model.onChange = (what, pulse) => {
      if (what === "activity") {
        if (pane.model.activity === "waiting") runnerReady();
        pane.showActivity();
        if (pane.relaunchWhenIdle && !pane.model.busy && pane.isRunning) void pane.relaunch();
        updateRain();
        // Starting or ending a session changes what the sidebar marks as live.
        // So does Claude starting or stopping work (the walking icon).
        const state = pane.model.activity === "offline" || pane.model.activity === "waiting" ? pane.model.activity : pane.model.working ? "working" : "on";
        if (wasOffline.get(pane) !== state) {
          wasOffline.set(pane, state);
          sidebar.render();
        }
        if (pane === workspace.active) {
          entity.setActivity(pane.model.activity);
          if (pulse) entity.pulse();
        }
      }
      if (what === "usage" && pane === workspace.active) updatePower(pane);
      if (what === "background" && pane === workspace.active) {
        character.setWorkers(pane.model.tasks());
        if (pulse) entity.pulse();
      }
      if (what === "files" && viewer.path) {
        // Reload the open preview if Claude just edited that file again.
        const file = [...pane.model.files.values()].find((f) => f.path === viewer.path);
        if (file) void viewer.open(file);
      }
      hud.changed(pane.model, what);
    };
    pane.showActivity();
  }

  // What is open (folders, conversations, splits) is kept so the app comes
  // back the same after a restart or an update.
  let restored = false;
  const remember = () => {
    // The start page is not an arrangement: what was last open stays saved.
    if (!restored || !workspace?.active || workspace.blank) return;
    save("lastLayout", JSON.stringify(workspace.snapshot()));
  };
  // Studio and Noir have a start page over the terminals.
  let startPage: StartPage | null = null;
  // A connected agent starts only once the question in its conversation is answered.
  const asks: AgentAsks = new AgentAsks({
    panes: () => workspace.panes,
    active: () => workspace.active,
    focus: (pane) => {
      startPage?.dismiss();
      workspace.focus(pane);
    },
    answer: (ask, allow, remember) => backend.agentAnswer(ask, allow, remember),
    attention(ask, seen) {
      sidebar.render();
      runnerReady();
      if (seen) return ui("alert");
      if (!notifyNeeds()) return;
      const project = folderName(ask.cwd);
      const title = `${project}: ${agentName(ask.agent)} is asking to run a task`;
      const body = `${modeWords(ask.mode, ask.cwd)}. ${ask.prompt.trim().split("\n")[0].slice(0, 160)}`;
      backend.attention(title, body, true, notifySound()).catch((err) => console.error("notify", err));
    },
  });

  const workspace: Workspace = new Workspace(
    el("workspace"),
    {
      backend,
      theme,
      keystroke: (pane) => {
        if (pane === workspace.active) entity.poke();
      },
      openFile: (pane, path) => {
        const key = path.replace(/\\/g, "/");
        const file = pane.model.files.get(key) ?? {
          path,
          rel: pane.model.relative(path),
          fresh: false,
          edits: 0,
          time: "",
        };
        void viewer.open(file);
      },
      openImage: (src, title, path) => viewer.openImage(src, title, path),
      openAgent: (pane, transcript, agent) => showAgent(pane.cwd, folderName(pane.cwd), transcript, agent),
      replyTyped: (pane, text) => particle.typed(pane, text),
      showText: (title, path, text, meta) => viewer.openDiff(title, path, text, meta),
      appShortcut: (which) => {
        if (which === "prompts") palette.toggle();
        else if (which === "search") {
          if (!document.body.classList.contains("side-on")) el("btn-side").click();
          sidebar.focusSearch();
        }
        else if (which === "zoom-in") zoom(1, theme.terminal.fontSize);
        else if (which === "zoom-out") zoom(-1, theme.terminal.fontSize);
        else if (which === "zoom-reset") zoom(0, theme.terminal.fontSize);
      },
      makeProject: (pane) => {
        const id = pane.conversation;
        if (id) void chatToProject(id);
        else void confirmBox({ title: "Nothing to move yet", text: "Say something in this chat first, then make it a project.", action: "OK" });
      },
      cwdChanged: (pane) => {
        if (pane === workspace.active) save("cwd", pane.cwd);
        remember();
        if (pane === workspace.active) hud.bind(pane.model);
        sidebar.syncPanes();
      },
    },
    (pane) => {
      save("cwd", pane.cwd);
      remember();
      hud.bind(pane.model);
      entity.setActivity(pane.model.activity);
      character.setWorkers(pane.model.tasks());
      updatePower(pane);
      sidebar.render();
    },
    () => {
      for (const pane of workspace.panes) watch(pane);
      remember();
      document.body.classList.toggle("multi", workspace.panes.filter((p) => !workspace.isAway(p)).length > 1);
      updateRain();
      sidebar.syncPanes();
      startPage?.show(workspace.blank);
      asks.place();
    },
  );


  /** An agent's conversation in the viewer, from the sidebar or the chat. */
  function showAgent(cwd: string, title: string, transcript: string, agent: SubAgent): void {
    const host = agent.run ? runViewHost(backend, agentHost(cwd), conversationId(transcript), agent.id) : agentHost(cwd);
    viewer.openAgent(host, transcript, agent, title);
    watched = transcript;
    document.getElementById("btn-dash")?.setAttribute("aria-pressed", "false");
    sidebar.render();
  }

  // The agent on screen is kept up to date while it is open.
  let watched = "";
  window.setInterval(() => {
    const transcript = watched;
    if (!viewer.agent || document.hidden) return;
    void Promise.all([
      backend.subAgents(transcript).catch(() => []),
      backend.agentRuns(conversationId(transcript)).catch(() => []),
    ]).then(([own, runs]) => viewer.updateAgents(transcript, [...own, ...runs.map(runAsAgent)]));
  }, 2000);

  // The read-only view of an agent: files open as they do from the chat.
  const agentHost = (dir: string): AgentViewHost => {
    const relative = (path: string) => {
      const text = path.replace(/\\/g, "/");
      const base = `${dir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
      return text.toLowerCase().startsWith(base.toLowerCase()) ? text.slice(base.length) : text;
    };
    return {
      listSubAgents: (transcript) => backend.subAgents(transcript),
      readChat: (path, offset) => backend.chatSince(path, offset, true),
      readOlder: (path, before) => backend.chatBefore(path, before, true),
      openFile: (path) => void viewer.open({ path, rel: relative(path), fresh: false, edits: 0, time: "" }),
      relative,
      openPath: (path) => backend.openPath(path),
      revealPath: (path) => backend.revealFile(path),
      imageData: (path) =>
        backend
          .readFile(path)
          .then((view) => (view.kind === "image" ? view.data : null))
          .catch(() => null),
      glyphs: () => theme.rain.glyphs,
      showAsk(id) {
        viewer.close();
        asks.show(id);
      },
    };
  };

  let remoteProjects: () => RemoteProject[] = () => [];
  // Filled in once the network part exists, further down.
  const fileSync = {
    mark: (_path: string): FileSyncMark | null => null,
    set: (_path: string, _on: boolean) => {},
    now: (_path: string) => {},
    progress: (_path: string): string | null => null,
    apply: (_key: string) => {},
    dismiss: (_key: string) => {},
    backups: (_path: string) => {},
  };
  let getRemote: (project: RemoteProject, local: string | null) => void = () => {};
  let previewRemote: (project: RemoteProject, session: SessionInfo) => void = () => {};
  const sidebar = new Sidebar(el("side"), {
    backend,
    remote: () => remoteProjects(),
    getRemote: (project, local) => getRemote(project, local),
    fileSync: (path) => fileSync.mark(path),
    setFileSync: (path, on) => fileSync.set(path, on),
    syncNow: (path) => fileSync.now(path),
    syncProgress: (path) => fileSync.progress(path),
    applyDeletions: (key) => fileSync.apply(key),
    dismissConflicts: (key) => fileSync.dismiss(key),
    openBackups: (path) => fileSync.backups(path),
    previewRemote: (project, session) => previewRemote(project, session),
    panes: () => workspace.panes,
    active: () => workspace.active,
    away: (pane) => workspace.isAway(pane),
    needsYou: (pane) => pane.model.activity === "waiting" || asks.waitingIn(pane),
    focus: (pane) => {
      viewer.close();
      startPage?.dismiss();
      workspace.focus(pane);
    },
    newSession: (cwd) => {
      viewer.close();
      workspace.openSession(cwd);
    },
    resume: (cwd, session) => void openChat(cwd, session),
    makeProject: (chat) => void chatToProject(chat.id),
    preview: (cwd, session, find) => {
      startPage?.dismiss();
      void viewer.openConversation(session, cwd, () => showChat(cwd, session), find);
      sidebar.render();
    },
    previewing: () => viewer.conversation,
    deleted: (id) => {
      if (viewer.conversation === id) viewer.close();
    },
    dashboard: (cwd) => void dashboard.open(cwd),
    dashboardShown: () => viewer.panel,
    findProjects: () => void findProjects(true),
    exportSession: (cwd, session, as) => {
      backend
        .readSession(session.path)
        .then(({ turns }) =>
          backend.saveText(fileName(session, as), as === "html" ? toHtml(session, cwd, turns) : toMarkdown(session, cwd, turns), as),
        )
        .catch((err) => console.error("export", err));
    },
  });

  backend.onAgentRun((run) => {
    asks.runChanged(run);
    particle.runChanged(run);
    for (const pane of workspace.panes) pane.runChanged(run);
    sidebar.render();
  });
  backend.onAgentAsk((ask) => asks.add(ask));

  // Every folder Claude has worked in (this app, the CLI or the Claude app)
  // shows up in the sessions panel, with cost and time per conversation.
  async function findProjects(all: boolean): Promise<void> {
    try {
      sidebar.discover(await backend.projectStats(), all);
    } catch (err) {
      console.error("find projects", err);
    }
  }
  window.setTimeout(() => void findProjects(false), 2500);
  window.setInterval(() => void findProjects(false), 5 * 60_000);

  // Network sync: shared projects stay in step; the other computers'
  // projects show in the sessions panel and come over when asked.
  const network = new Network({
    backend,
    folders: () => sidebar.folders,
    busy: () => workspace.panes.some((p) => p.model.working),
    addProject: (path) => sidebar.addPath(path),
    redraw: () => sidebar.render(),
    synced: () => {
      sidebar.reload();
      sidebar.render();
      // A conversation open for reading follows what the other computer adds.
      void viewer.refreshChat();
    },
    startWith: (cwd, prompt, terminal) => {
      viewer.close();
      const pane = workspace.openSession(cwd);
      // Installing things often needs a yes in the terminal: show it right away.
      if (terminal) pane.setChat(false);
      pane.sendWhenReady(prompt);
    },
  });
  remoteProjects = () => network.projects();
  fileSync.mark = (path) => network.fileSync(path);
  fileSync.set = (path, on) => network.setFileSync(path, on);
  fileSync.now = (path) => network.syncNow(path);
  fileSync.progress = (path) => network.syncProgress(path);
  // The bell: entries about syncs, conflicts and problems.
  new NoticeCenter({
    backend,
    open: (n) => {
      if (n.action === "settings") settings.openTab("network");
      else if (n.action === "sync" && n.project) network.syncNow(n.project);
      else if (n.action === "apply" && n.project) network.applyDeletions(matchKey(n.project));
      else if (n.project) void dashboard.open(n.project);
    },
  });
  fileSync.apply = (key) => network.applyDeletions(key);
  fileSync.dismiss = (key) => network.dismissConflicts(key);
  fileSync.backups = (path) => network.openBackups(path);
  getRemote = (project, local) => void network.getProject(project, local);
  previewRemote = (project, session) => {
    void network
      .fetch(project, session)
      .then((s) => viewer.openConversation(s, project.cwd, () => void network.getProject(project, null)))
      .catch((err) => console.error("remote session", err));
  };
  settings.attachNetwork(network);

  // How strong the falling-glyph background is (Settings > Appearance).
  const rainCanvas = el<HTMLCanvasElement>("rain");
  const applyRain = () => {
    const v = Number(pref("rainOpacity") || "0.8");
    rainCanvas.style.opacity = String(Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.8);
  };
  applyRain();

  // Theme and font changes apply at once.
  watchPrefs((key) => {
    if (key === "rainOpacity") applyRain();
    if (key === "theme" && !isStudio) {
      Object.assign(theme, structuredClone(getTheme(pref("theme"))));
      applyTheme(theme);
      rain.repaint();
      updateRain();
    }
    if (key === "theme" || key === "fontSize" || key === "fontFamily") {
      for (const pane of workspace.panes) pane.restyle();
    }
    // Skipping permission checks needs Claude restarted: idle terminals now,
    // busy ones as soon as Claude finishes. Each keeps its conversation.
    if (key === "skipPermissions") {
      for (const pane of workspace.panes) {
        if (!pane.isRunning) continue;
        if (pane.model.busy) pane.relaunchWhenIdle = true;
        else void pane.relaunch();
      }
    }
    // Turning the chat view on or off in Settings applies to every terminal.
    if (key === "chatView") {
      for (const pane of workspace.panes) pane.setChat(pref("chatView") !== "0", pane === workspace.active);
    }
  });

  el("btn-prompts").addEventListener("click", () => palette.toggle());
  el("btn-brain").addEventListener("click", () => brain.toggle());
  el("btn-dash").addEventListener("click", () => {
    if (viewer.panel === "dash:all") viewer.close();
    else void dashboard.open(null);
  });

  // ---- interface sounds: clicks, selections, folders, menus, panels ----
  const CLICKABLE =
    "button, [role=tab], [role=button], input[type=checkbox], .node, .sess, .hit, .dash-col, .chip, .palette-item";
  window.addEventListener(
    "click",
    (event) => {
      const target = event.target as HTMLElement | null;
      if (!target || target.closest(".xterm")) return;
      const hit = target.closest(CLICKABLE) as HTMLElement | null;
      if (!hit) return;
      // Folders and lists that fold: an opening or closing sound.
      const fold = hit.matches(".node.dir, .proj-chev") ? hit.querySelector(".ic-chevron") : null;
      if (fold) {
        ui(fold.classList.contains("open") ? "close" : "open");
      } else if (hit.matches("input[type=checkbox]")) {
        ui("toggle");
      } else if (hit.closest(".ctx-menu") || hit.matches("[role=tab], .chip, .dash-range, .palette-item, [aria-pressed]")) {
        ui("select");
      } else {
        ui("tap");
      }
    },
    true,
  );
  window.addEventListener("contextmenu", (event) => {
    if (!(event.target as HTMLElement | null)?.closest?.(".xterm")) window.setTimeout(() => ui("menu"), 0);
    else ui("menu");
  });
  // A faint tick when the mouse moves onto something you can click.
  let hovered: Element | null = null;
  window.addEventListener("pointerover", (event) => {
    const hit = (event.target as HTMLElement | null)?.closest?.(CLICKABLE) ?? null;
    if (hit && hit !== hovered && !(hit as HTMLButtonElement).disabled) ui("hover");
    hovered = hit;
  });
  // Panels opening and closing: the viewer (dashboard, files, diffs), Settings and the prompts list.
  const watchPanel = (node: Element | null) => {
    if (!node) return;
    let open = !(node as HTMLElement).hidden;
    new MutationObserver(() => {
      const now = !(node as HTMLElement).hidden;
      if (now !== open) ui(now ? "panelOpen" : "panelClose");
      open = now;
    }).observe(node, { attributes: true, attributeFilter: ["hidden"] });
  };
  watchPanel(document.getElementById("viewer"));
  watchPanel(document.getElementById("settings"));
  watchPanel(document.getElementById("palette"));

  // Typewriter sounds for keys pressed in a terminal or the chat's prompt box.
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest?.(".xterm, .ch-input")) return;
      const kind = clackFor(event);
      if (kind) clack(kind);
    },
    true,
  );

  // Typing in a terminal hidden behind the dashboard brings the terminal back.
  // (A real key press: the terminal also answers Claude's queries by itself.)
  window.addEventListener(
    "keydown",
    (event) => {
      const inTerminal = (event.target as HTMLElement | null)?.closest?.(".xterm, .ch-input");
      if (inTerminal && viewer.panel?.startsWith("dash:") && !mod(event) && !event.ctrlKey && !event.altKey && event.key.length === 1) {
        viewer.close();
      }
    },
    true,
  );

  // Shortcuts that also work outside a terminal (the terminals handle their own).
  window.addEventListener("keydown", (event) => {
    if ((event.target as HTMLElement | null)?.closest?.(".xterm")) return;
    const ctrl = mod(event) && !event.altKey;
    if (ctrl && event.shiftKey && event.code === "KeyK") {
      event.preventDefault();
      palette.toggle();
    } else if (ctrl && event.shiftKey && event.code === "KeyF") {
      event.preventDefault();
      if (!document.body.classList.contains("side-on")) el("btn-side").click();
      sidebar.focusSearch();
    } else if (ctrl && !event.shiftKey && (event.code === "Equal" || event.code === "Minus" || event.code === "Digit0")) {
      if ((event.target as HTMLElement | null)?.closest?.("input, textarea")) return;
      event.preventDefault();
      zoom(event.code === "Equal" ? 1 : event.code === "Minus" ? -1 : 0, theme.terminal.fontSize);
    }
  });

  // --- right-click ----------------------------------------------------------
  // Parts of the app add their own menus; everywhere else the WebView's menu
  // (Save image as, Reload...) is replaced with copy/paste where it applies.
  window.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const target = event.target as HTMLElement;
    const field = target.closest("input, textarea") as HTMLInputElement | HTMLTextAreaElement | null;
    if (field && !field.closest(".xterm") && !(field instanceof HTMLInputElement && field.type === "checkbox")) {
      const selected = (field.selectionEnd ?? 0) > (field.selectionStart ?? 0);
      field.focus();
      showMenu(event, [
        { label: "Cut", hint: "Ctrl+X", disabled: !selected, action: () => document.execCommand("cut") },
        { label: "Copy", hint: "Ctrl+C", disabled: !selected, action: () => document.execCommand("copy") },
        {
          label: "Paste",
          hint: "Ctrl+V",
          action: () =>
            void navigator.clipboard
              .readText()
              .then((text) => document.execCommand("insertText", false, text))
              .catch(() => {}),
        },
        "-",
        { label: "Select all", hint: "Ctrl+A", action: () => field.select() },
      ]);
      return;
    }
    const text = window.getSelection()?.toString() ?? "";
    if (text) {
      showMenu(event, [
        { label: "Copy", hint: "Ctrl+C", action: () => void navigator.clipboard.writeText(text).catch(() => {}) },
      ]);
    }
  });

  backend.onHook((event) => {
    const pane = workspace.panes.find((p) => p.isRunning && p.id === event.session);
    if (!pane) return;
    pane.handleHook(event);
    particle.hook(pane, event, pane === workspace.active);
    notifier.handle(pane, event);
    asks.place();
    if (["Stop", "PermissionRequest", "Notification"].includes(event.event)) runnerReady();
    // While you are in the app: a chime when Claude is done, a call when it needs you.
    if (document.hasFocus()) {
      if (event.event === "Stop") ui("done");
      else if (event.event === "PermissionRequest") ui("alert");
    }
    hud.setWorking(workspace.panes.some((p) => p.model.working));
    // A new prompt creates or updates the conversation file; a reply updates it.
    if (event.event === "UserPromptSubmit" || event.event === "Stop") sidebar.touched(pane);
    if (event.event === "Stop" || event.event === "PostToolUse") {
      hud.pulse();
      if (viewer.panel?.startsWith("dash:")) refreshDash();
    }
  });

  // Conversation time: counts while Claude is working in it, and for the
  // focused one while you are using the app (window in front, on screen,
  // touched in the last minute).
  let shown = true;
  let usedAt = Date.now();
  for (const type of ["pointermove", "pointerdown", "keydown", "wheel"]) {
    window.addEventListener(type, () => (usedAt = Date.now()), { capture: true, passive: true });
  }
  window.setInterval(() => {
    void backend.windowShown().then((v) => (shown = v)).catch(() => {});
    const present = shown && !document.hidden && document.hasFocus() && Date.now() - usedAt < 60_000;
    for (const pane of workspace.panes) pane.model.countLive(present && pane === workspace.active);
  }, 1000);

  // A dashboard on screen follows new usage, at most every 15 seconds.
  let dashAt = 0;
  function refreshDash(): void {
    if (Date.now() - dashAt < 15_000) return;
    dashAt = Date.now();
    window.setTimeout(() => void dashboard.refresh(), 1500);
  }

  // An image pasted while no text box has focus goes to the active pane.
  document.addEventListener("paste", (event) => {
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, [contenteditable], .xterm")) return;
    workspace.active.pasteAnywhere(event);
  });

  // Files dragged onto the window go to what they are over, which lights up.
  watchDrops(backend, (x, y): DropSpot | null => {
    const page = startPage;
    if (page?.isOpen) {
      return { el: page.dropBox, label: "Drop to attach", take: (items) => page.take(items), text: (value) => page.drop(value) };
    }
    const hit = document.elementFromPoint(x, y);
    // The list of projects and the panels over the app are not places to drop on.
    if (!hit || hit.closest("#side, #settings, #palette, dialog, [role='dialog']")) return null;
    const open = hit.closest<HTMLElement>("#viewer");
    if (open) {
      return {
        el: open,
        label: "Drop to open",
        take: (items) => {
          const file = items.find((item) => !item.dir);
          if (file) void viewer.open({ path: file.path, rel: file.name, fresh: false, edits: 0, time: "" });
        },
      };
    }
    const pane = workspace.paneAt(x, y) ?? workspace.active;
    if (pane.blank) return null;
    return { el: pane.el, label: "Drop to attach", take: (items) => pane.pasteFiles(items), text: (value) => pane.insert(value) };
  });

  // --- title bar ----------------------------------------------------------
  const toggle = (button: HTMLElement, key: string, className: string, fallback: boolean) => {
    const apply = (on: boolean) => {
      document.body.classList.toggle(className, on);
      button.setAttribute("aria-pressed", String(on));
    };
    const stored = load(key);
    apply(stored === null ? fallback : stored === "1");
    button.addEventListener("click", () => {
      const on = !document.body.classList.contains(className);
      apply(on);
      save(key, on ? "1" : "0");
      workspace.active.focus();
    });
  };
  toggle(el("btn-mono"), "mono", "mono", true);
  toggle(el("btn-hud"), "hud", "hud-on", true);
  toggle(el("btn-side"), "side", "side-on", true);

  // --- resizable side panels ----------------------------------------------
  const resizable = (divider: HTMLElement, panel: HTMLElement, key: string, edge: "left" | "right", min: number, max: number) => {
    const apply = (width: number) => {
      const w = Math.round(Math.min(max, Math.max(min, width)));
      panel.style.width = `${w}px`;
      return w;
    };
    const stored = Number(load(key));
    if (stored) apply(stored);
    divider.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      divider.setPointerCapture(event.pointerId);
      document.body.classList.add("dragging", "dragging-x");
      const startX = event.clientX;
      const startW = panel.getBoundingClientRect().width;
      let width = startW;
      const move = (e: PointerEvent) => {
        const dx = e.clientX - startX;
        width = apply(edge === "left" ? startW + dx : startW - dx);
      };
      const up = () => {
        document.body.classList.remove("dragging", "dragging-x");
        divider.removeEventListener("pointermove", move);
        divider.removeEventListener("pointerup", up);
        divider.removeEventListener("pointercancel", up);
        save(key, String(width));
        for (const pane of workspace.panes) pane.fit();
      };
      divider.addEventListener("pointermove", move);
      divider.addEventListener("pointerup", up);
      divider.addEventListener("pointercancel", up);
    });
    // Double-click puts the default width back.
    divider.addEventListener("dblclick", () => {
      panel.style.width = "";
      save(key, "");
      for (const pane of workspace.panes) pane.fit();
    });
  };
  resizable(el("side-divider"), el("side"), "sideWidth", "left", 180, 520);
  resizable(el("hud-divider"), el("hud"), "hudWidth", "right", 240, 560);

  el("win-min").addEventListener("click", () => backend.minimize());
  el("win-max").addEventListener("click", () => backend.toggleMaximize());
  // Full screen button: Mac only (Windows already has maximize).
  const fullBtn = el("win-full");
  const toggleFullscreen = async () => {
    const on = await backend.toggleFullscreen();
    fullBtn.classList.toggle("on", on);
    fullBtn.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
  };
  if (isMac) {
    fullBtn.hidden = false;
    fullBtn.addEventListener("click", toggleFullscreen);
    // Ctrl+Cmd+F, the usual Mac shortcut, works everywhere in the window.
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.metaKey && event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyF") {
          event.preventDefault();
          event.stopPropagation();
          void toggleFullscreen();
        }
      },
      true,
    );
  }
  // ---- closing: to the tray, and never quit in the middle of Claude's work unasked ----
  const busyPanes = () => workspace.panes.filter((p) => p.isRunning && p.model.busy);
  let asking = false;
  const confirmQuit = () => {
    const busy = busyPanes();
    if (!busy.length) {
      backend.quit();
      return;
    }
    if (asking) return;
    asking = true;
    const where = [...new Set(busy.map((p) => folderName(p.cwd)))].join(", ");
    const shade = document.createElement("div");
    shade.className = "confirm-shade";
    const box = document.createElement("div");
    box.className = "confirm-box";
    box.setAttribute("role", "alertdialog");
    const title = document.createElement("b");
    title.textContent = "CLAUDE IS STILL WORKING";
    const text = document.createElement("p");
    text.textContent =
      `${busy.length === 1 ? "A session" : `${busy.length} sessions`} in ${where} ${busy.length === 1 ? "is" : "are"} not finished. ` +
      "Quitting now stops Claude in the middle of its work.";
    const row = document.createElement("div");
    row.className = "confirm-actions";
    const done = () => {
      asking = false;
      shade.remove();
    };
    const keep = document.createElement("button");
    keep.type = "button";
    keep.className = "primary";
    keep.textContent = "KEEP RUNNING IN THE TRAY";
    keep.addEventListener("click", () => {
      done();
      backend.hideToTray();
    });
    const stay = document.createElement("button");
    stay.type = "button";
    stay.textContent = "CANCEL";
    stay.addEventListener("click", done);
    const quit = document.createElement("button");
    quit.type = "button";
    quit.className = "danger";
    quit.textContent = "QUIT ANYWAY";
    quit.addEventListener("click", () => {
      done();
      backend.quit();
    });
    row.append(keep, stay, quit);
    box.append(title, text, row);
    shade.append(box);
    shade.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        done();
      }
    });
    document.body.append(shade);
    keep.focus();
  };
  // The X (and Alt+F4, the taskbar): hide to the tray unless that is turned
  // off; then quit, asking first if Claude is working.
  const requestClose = () => {
    if (pref("closeToTray") !== "0") backend.hideToTray();
    else confirmQuit();
  };
  el("win-close").addEventListener("click", requestClose);
  backend.onCloseRequested(requestClose);

  // ---- tray icon: its menu, and its hover text showing what Claude does ----
  backend.onTray((item) => {
    if (item === "new") workspace.openSession(workspace.active.cwd);
    else if (item === "dashboard") void dashboard.open(null);
    else if (item === "prompts") palette.open();
    else if (item === "settings") settings.open();
    else if (item === "updates") settings.openTab("updates");
    else if (item === "mute") setPref("muted", pref("muted") === "1" ? "0" : "1");
    else if (item === "quit") confirmQuit();
    pushTray();
  });
  let trayText = "";
  const pushTray = () => {
    const waiting = workspace.panes.find((p) => p.model.activity === "waiting");
    const busy = workspace.panes.filter((p) => p.model.working);
    const question = asks.first();
    const text = waiting
      ? `Claude needs you in ${folderName(waiting.cwd)}`
      : question
        ? `${agentName(question.agent)} is waiting for your answer in ${folderName(question.cwd)}`
        : busy.length
        ? `Claude is working${busy.length > 1 ? ` in ${busy.length} terminals` : ` in ${folderName(busy[0].cwd)}: ${busy[0].model.status.toLowerCase()}`}`
        : `Claude Terminal: ${workspace.panes.length} terminal${workspace.panes.length === 1 ? "" : "s"}, idle`;
    const key = `${text}|${pref("muted")}`;
    if (key === trayText) return;
    trayText = key;
    backend.trayState(text, pref("muted") === "1");
  };
  window.setInterval(pushTray, 1500);

  // --- animation loop: 30 fps, slower when the window is not focused -----
  let focused = document.hasFocus();
  window.addEventListener("focus", () => (focused = true));
  window.addEventListener("blur", () => (focused = false));
  let last = performance.now();
  const loop = (now: number) => {
    requestAnimationFrame(loop);
    const interval = focused ? 33 : 125;
    if (now - last < interval) return;
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    for (const pane of workspace.panes) pane.model.tick(now);
    if (rainCanvas.style.opacity !== "0" && !brain.isOpen) rain.step();
    entity.draw(now / 1000, dt);
    hud.tick(now);
  };
  requestAnimationFrame(loop);

  // --- go -----------------------------------------------------------------
  // On a Mac, shortcut labels say ⌘ instead of Ctrl.
  if (isMac) {
    document.body.classList.add("mac");
    const relabel = (root: ParentNode) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        // A file's own text (the editor and previews) stays as written.
        if (/Ctrl\+/.test(n.nodeValue ?? "") && !n.parentElement?.closest(".fv")) n.nodeValue = keys(n.nodeValue ?? "");
      }
      root.querySelectorAll?.("[title], [placeholder]").forEach((e) => {
        for (const attr of ["title", "placeholder"]) {
          const v = e.getAttribute(attr);
          if (v && /Ctrl\+/.test(v)) e.setAttribute(attr, keys(v));
        }
      });
    };
    relabel(document.body);
    new MutationObserver((changes) => {
      for (const c of changes) c.addedNodes.forEach((n) => n.nodeType === 1 && relabel(n as Element));
    }).observe(document.body, { childList: true, subtree: true });
  }

  // Start where you left off (unless turned off in Settings): the terminals
  // that were open last time, minus empty ones that never got a conversation.
  // Without a saved layout, the latest conversation of the last folder, or of
  // the most recently used project when that folder has none.
  async function latestConversation(dir: string): Promise<{ cwd: string; id: string | null }> {
    try {
      const here = (await backend.listSessions(dir))[0];
      if (here) return { cwd: dir, id: here.id };
      const recent = (await backend.projectStats())
        .filter((p) => p.exists && p.sessions.length)
        .sort((x, y) => y.last - x.last)[0];
      if (recent) return { cwd: recent.cwd, id: (await backend.listSessions(recent.cwd))[0]?.id ?? null };
    } catch {
      /* start fresh */
    }
    return { cwd: dir, id: null };
  }
  const startMode = isStudio && onStart() === "start";
  const reopen = isStudio ? !startMode : launchLatest();
  wireStartSetting();
  if (isStudio) {
    workspace.startPage = true;
    startPage = new StartPage(el("work"), el("workspace"), {
      lastFolder: () => load("cwd") || cwd,
      projects: async () => {
        try {
          sidebar.discover(await backend.projectStats(), false);
        } catch (err) {
          console.error("find projects", err);
        }
        return sidebar.recentFolders();
      },
      sessions: (dir) => backend.listSessions(dir),
      pickFolder: (start) => backend.pickFolder(start),
      theme: () => theme,
      backend,
      imageData: (path) =>
        backend
          .readFile(path)
          .then((view) => (view.kind === "image" ? view.data : null))
          .catch(() => null),
      saveImage: (bytes, extension) => backend.saveImage(bytes, extension),
      send: (dir, text, pick) => {
        viewer.close();
        workspace.openSession(dir, null, pick).sendWhenReady(text);
      },
      resume: (dir, session) => void openChat(dir, session),
      closed: () => workspace.active.focus(),
    });
  }

  const lastLayout = reopen ? withConversations(storedLayout(load("lastLayout"))) : null;
  let first: Pane;
  if (startMode) {
    first = workspace.open(cwd, null, true);
  } else if (lastLayout) {
    await workspace.load(lastLayout, true);
    first = workspace.active;
  } else {
    const start = reopen ? await latestConversation(cwd) : { cwd, id: null };
    first = workspace.open(start.cwd, start.id);
    void first.start();
  }
  restored = true;
  // Questions asked before the window was reloaded are still waiting.
  void backend
    .agentRuns("")
    .then((runs) => asks.recover(runs))
    .catch((err) => console.error("agent runs", err));
  remember();
  window.setInterval(remember, 5000);
  // Sessions that ended out of sight are let go.
  window.setInterval(() => workspace.sweep(), 5000);
  window.addEventListener("beforeunload", remember);
  if (isStudio) {
    document.getElementById("boot")?.remove();
    new Studio({
      // The start page asks where: a project, or none.
      newChat: () => {
        viewer.close();
        startPage?.open();
      },
    });
    if (isNoir) {
      new Noir({
        attachImage: (file) => void workspace.active?.attachImageFile(file),
        openPrompts: () => palette.toggle(),
      });
    }
  } else await playBoot(theme, first.cwd);
  for (const pane of workspace.panes) pane.fit();
  first.focus();
  // "#vision" opens the VISION tab (handy for previews).
  if (location.hash === "#vision") {
    document.getElementById("tab-vision")?.click();
    return;
  }
  // "#settings" in the address opens Settings (handy for previews).
  if (location.hash.startsWith("#settings")) {
    const query = decodeURIComponent(location.hash.split("q=")[1] ?? "");
    if (query) settings.find(query);
    else settings.open();
    return;
  }
  // "#brain" opens the brain, "#brain=lessons/name.md" with that note, "#brain=learn" at learning.
  if (location.hash.startsWith("#brain")) {
    const note = decodeURIComponent(location.hash.split("=")[1] ?? "");
    if (note === "learn") brain.openLearning();
    else brain.open(note);
    return;
  }
  // The dashboard greets you on start (can be turned off in Settings).
  if (startPage?.isOpen) startPage.focus();
  else if (pref("dashStart") !== "0") void dashboard.open(null);
}

main().catch((err) => {
  console.error(err);
  // The boot screen covers the page; remove it so the message can be read.
  document.getElementById("boot")?.remove();
  document.body.append(`Claude Terminal failed to start: ${String(err)}`);
});
