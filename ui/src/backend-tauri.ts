import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { SubAgent } from "./agentview";
import type { AgentInstallPlan, AgentStatus, AgentUsage } from "./agentsettings";
import type {
  AgentAsk,
  AgentRun,
  AgentRunRows,
  Backend,
  PlanDoc,
  PlanOp,
  QuestionDoc,
  QuestionOp,
  BrainActivity,
  BrainEvent,
  BrainGraph,
  BrainInfo,
  BrainNote,
  BrainPurged,
  HeldDeletion,
  PendingLine,
  ChatChunk,
  CommandInfo,
  DroppedPath,
  MentionList,
  SlashCommandList,
  ContextInfo,
  CopyProgress,
  CopyReport,
  Conversation,
  DirEntry,
  EditorFile,
  EditorSave,
  FileDiff,
  FileStat,
  FileView,
  GitStatus,
  MapScan,
  HistoryRow,
  HookEvent,
  Peer,
  PlanUsage,
  LearnEstimate,
  LearnProgress,
  Consolidated,
  JoinStatus,
  LearnPlan,
  SourceEstimate,
  VaultStatus,
  PastState,
  LearnPrivate,
  PrivacyFinding,
  LearnReport,
  ProjectSync,
  NowReport,
  Notice,
  SyncProgress,
  RemoteIndex,
  SetupProgress,
  SetupStep,
  StorageInfo,
  SyncReport,
  ToolReport,
  PeerUsage,
  ProjectStat,
  SearchHit,
  SessionInfo,
  UpdateCheck,
  VisionChunk,
  UpdateProgress,
  UsageReport,
  BiliStatus,
  ChatProjectMade,
  ChatProjectPlan,
} from "./backend";

type PtyMessage = ArrayBuffer | number[] | { exit: number };

export function createBackend(): Backend {
  const appWindow = getCurrentWindow();
  const report = (what: string) => (err: unknown) => console.error(what, err);
  // Windows only: the webview hands file objects to the app, which answers with their paths.
  type Host = { postMessageWithAdditionalObjects?(message: unknown, objects: File[]): void };
  const asked = new Map<number, (paths: string[]) => void>();
  let lastAsk = 0;
  const answers = listen<{ id: number; paths: string[] }>("dropped-paths", (event) => asked.get(event.payload.id)?.(event.payload.paths)).catch(report("dropped-paths"));
  const dropPaths = async (files: File[]): Promise<string[]> => {
    const none = () => files.map(() => "");
    const host = (window as unknown as { chrome?: { webview?: Host } }).chrome?.webview;
    if (!files.length || !host?.postMessageWithAdditionalObjects) return none();
    await answers;
    const id = ++lastAsk;
    return new Promise((resolve) => {
      const done = (paths: string[]) => {
        asked.delete(id);
        window.clearTimeout(late);
        resolve(paths);
      };
      const late = window.setTimeout(() => done(none()), 3000);
      asked.set(id, done);
      try {
        // A string, not an object: the app's own message handler comes first
        // and ends the event for anything that is not one. It cannot read this
        // one either, and notes that in the console.
        host.postMessageWithAdditionalObjects!(`claude-terminal:dropped:${id}`, files);
      } catch (err) {
        report("dropped-paths")(err);
        done(none());
      }
    });
  };
  /** Sign-ins cancelled while the command that starts them was still looking. */
  const loginDropped = new Set<string>();

  return {
    demo: false,

    spawn({ cols, rows, cwd, args, focus, onData, onExit }) {
      const channel = new Channel<PtyMessage>();
      channel.onmessage = (message) => {
        if (message instanceof ArrayBuffer) onData(new Uint8Array(message));
        else if (Array.isArray(message)) onData(Uint8Array.from(message));
        else onExit(message.exit);
      };
      return invoke<number>("pty_spawn", { cols, rows, cwd, args: args ?? null, focus: focus ?? false, onData: channel });
    },

    write(id, data) {
      invoke("pty_write", { id, data }).catch(report("pty_write"));
    },

    resize(id, cols, rows) {
      invoke("pty_resize", { id, cols, rows }).catch(report("pty_resize"));
    },

    kill(id) {
      return invoke<void>("pty_kill", { id });
    },

    spawnShell({ cols, rows, cwd, onData, onExit }) {
      const channel = new Channel<PtyMessage>();
      channel.onmessage = (message) => {
        if (message instanceof ArrayBuffer) onData(new Uint8Array(message));
        else if (Array.isArray(message)) onData(Uint8Array.from(message));
        else onExit(message.exit);
      };
      return invoke<number>("shell_spawn", { cols, rows, cwd, onData: channel });
    },

    webOpen(id, url, place) {
      return invoke<void>("web_open", { id, url, place });
    },
    webPlace(id, place) {
      return invoke<void>("web_place", { id, place });
    },
    webDo(id, action) {
      return invoke<void>("web_do", { id, action });
    },
    webClose(id) {
      return invoke<void>("web_close", { id });
    },
    onWebPage(listener) {
      listen<{ id: number; url: string; loading: boolean }>("web-page", (e) => listener(e.payload.id, e.payload.url, e.payload.loading)).catch(report("listen web"));
    },
    onWebTitle(listener) {
      listen<{ id: number; title: string }>("web-title", (e) => listener(e.payload.id, e.payload.title)).catch(report("listen web"));
    },

    onHook(listener) {
      listen<HookEvent>("claude-hook", (event) => listener(event.payload)).catch(report("listen"));
    },

    onFileDrop(listener) {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (event.payload.type !== "drop") return;
          const scale = window.devicePixelRatio || 1;
          const { x, y } = event.payload.position;
          listener(event.payload.paths, x / scale, y / scale);
        })
        .catch(report("drag-drop"));
    },

    onFileDrag(listener) {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          const scale = window.devicePixelRatio || 1;
          if (event.payload.type === "enter" || event.payload.type === "over") {
            const { x, y } = event.payload.position;
            listener({ x: x / scale, y: y / scale });
          } else {
            listener(null);
          }
        })
        .catch(report("drag-hover"));
    },

    defaultCwd() {
      return invoke<string>("default_cwd");
    },

    chatsDir() {
      return invoke<string>("chats_dir");
    },

    chatProjectPlan(id, title, root) {
      return invoke<ChatProjectPlan>("chat_project_plan", { id, title, root });
    },

    chatProjectMake(id, folder, files, offsets) {
      return invoke<ChatProjectMade>("chat_project_make", { id, folder, files, offsets });
    },

    pickFolder(start, title) {
      return invoke<string | null>("pick_folder", { start, title });
    },

    usage(cwd, transcript) {
      return invoke<UsageReport>("project_usage", { cwd, transcript });
    },
    bili(transcript) {
      return invoke<BiliStatus | null>("bili_status", { transcript });
    },

    readFile(path) {
      return invoke<FileView>("read_file", { path });
    },

    editorFolder(dir) {
      return invoke<void>("editor_folder", { dir });
    },
    editorOpen(path) {
      return invoke<EditorFile>("editor_open", { path });
    },
    editorBytes(path) {
      return invoke<ArrayBuffer>("editor_bytes", { path });
    },
    editorStat(path) {
      return invoke<FileStat>("editor_stat", { path });
    },
    editorSave(path, text, base, encoding, force) {
      return invoke<{ saved: boolean; hash: string }>("editor_save", { path, text, base, encoding, force });
    },
    editorHistory(path) {
      return invoke<EditorSave[]>("editor_history", { path });
    },
    editorVersion(name) {
      return invoke<string>("editor_version", { name });
    },
    editorDiff(before, after) {
      return invoke<FileDiff>("editor_diff", { before, after });
    },

    listDir(path) {
      return invoke<DirEntry[]>("list_dir", { path });
    },

    listSessions(cwd) {
      return invoke<SessionInfo[]>("list_sessions", { cwd });
    },

    openSessions() {
      return invoke<string[]>("open_sessions");
    },

    outsideReadsBlocked() {
      return invoke<boolean>("outside_reads_blocked");
    },

    allowOutsideReads() {
      return invoke<void>("allow_outside_reads");
    },

    visionSince(path, offset) {
      return invoke<VisionChunk>("vision_since", { path, offset });
    },

    chatSince(path, offset, agent) {
      return invoke<ChatChunk>("chat_since", { path, offset, agent: agent ?? false });
    },
    chatBefore(path, before, agent) {
      return invoke<ChatChunk>("chat_before", { path, before, agent: agent ?? false });
    },

    subAgents(transcript) {
      return invoke<SubAgent[]>("subagents_list", { transcript });
    },

    agentsStatus() {
      return invoke<AgentStatus[]>("agents_status");
    },
    agentInstallPlan(id) {
      return invoke<AgentInstallPlan>("agent_install_plan", { id });
    },
    // Installing and signing in answer at once; how they end comes as an event.
    async agentInstall(id, onLine) {
      let finish: (ok: boolean) => void = () => {};
      const done = new Promise<boolean>((resolve) => (finish = resolve));
      const stop = await listen<{ id: string; line: string; done: boolean; ok: boolean }>("agent-install", ({ payload }) => {
        if (payload.id !== id) return;
        if (payload.line) onLine(payload.line);
        if (payload.done) finish(payload.ok);
      });
      try {
        await invoke("agent_install", { id });
        return await done;
      } finally {
        stop();
      }
    },
    async agentLogin(id) {
      let finish: (ok: boolean) => void = () => {};
      let fail: (why: string) => void = () => {};
      const done = new Promise<boolean>((resolve, reject) => ((finish = resolve), (fail = reject)));
      const stop = await listen<{ id: string; ok: boolean; cancelled: boolean; detail: string }>("agent-login", ({ payload }) => {
        if (payload.id !== id) return;
        if (payload.ok || payload.cancelled) finish(payload.ok);
        else fail(`Sign in did not finish. ${payload.detail}`);
      });
      try {
        loginDropped.delete(id);
        await invoke("agent_login", { id });
        if (loginDropped.has(id)) await invoke("agent_login_cancel", { id });
        return await done;
      } finally {
        stop();
      }
    },
    agentLoginCancel(id) {
      loginDropped.add(id);
      return invoke<void>("agent_login_cancel", { id });
    },
    async agentLogout(id) {
      await invoke("agent_logout", { id });
    },
    agentConnect(id, on) {
      return invoke<void>("agent_connect", { id, on });
    },
    agentUsage(id) {
      return invoke<AgentUsage | null>("agent_usage", { id });
    },
    agentRuns(sessionId) {
      return invoke<AgentRun[]>("agent_runs", { sessionId });
    },
    agentRunSince(id, offset) {
      return invoke<AgentRunRows>("agent_run_since", { id, offset });
    },
    agentStop(id) {
      return invoke<void>("agent_stop", { id });
    },
    agentAnswer(ask, allow, remember) {
      return invoke<void>("agent_answer", { ask, allow, remember });
    },
    onAgentAsk(listener) {
      listen<AgentAsk>("agent-ask", (event) => listener(event.payload)).catch(report("listen"));
    },
    onAgentRun(listener) {
      listen<AgentRun>("agent-run", (event) => listener(event.payload)).catch(report("listen"));
    },

    readSession(path) {
      return invoke<Conversation>("read_session", { path });
    },

    planUsage() {
      return invoke<PlanUsage>("plan_usage");
    },

    contextInfo(cwd) {
      return invoke<ContextInfo>("context_info", { cwd });
    },

    deleteSession(cwd, id) {
      return invoke<void>("delete_session", { cwd, id });
    },

    revealFile(path) {
      return invoke<void>("reveal_file", { path });
    },

    openPath(path) {
      return invoke<void>("open_path", { path });
    },

    openTerminal(dir) {
      return invoke<void>("open_terminal", { dir });
    },

    saveImage(bytes, extension) {
      return invoke<string>("save_image", bytes, { headers: { "x-ext": extension } });
    },

    listCommands(cwd) {
      return invoke<CommandInfo[]>("list_commands", { cwd });
    },

    claudeCommands(cwd, mcp) {
      return invoke<SlashCommandList>("claude_commands", { cwd, mcp });
    },

    mentionFiles(cwd) {
      return invoke<MentionList>("mention_files", { cwd });
    },

    describePaths(paths) {
      return invoke<DroppedPath[]>("describe_paths", { paths });
    },

    saveDropped(bytes, name) {
      return invoke<string>("save_dropped", bytes, { headers: { "x-name": encodeURIComponent(name) } });
    },

    dropPaths,

    searchSessions(cwds, query) {
      return invoke<SearchHit[]>("search_sessions", { cwds, query });
    },

    mapScan(root, index) {
      return invoke<MapScan>("map_scan", { root, index });
    },
    mapLoad(root) {
      return invoke<string | null>("map_load", { root });
    },
    mapSave(root, data) {
      return invoke<void>("map_save", { root, data });
    },
    planLoad(root) {
      return invoke<PlanDoc>("plan_load", { root });
    },
    planChange(root, op: PlanOp) {
      return invoke<PlanDoc>("plan_change", { root, op });
    },
    planConfigure(enabled, ask) {
      return invoke<void>("plan_configure", { enabled, ask });
    },
    questionsLoad(root) {
      return invoke<QuestionDoc>("questions_load", { root });
    },
    questionsChange(root, op: QuestionOp) {
      return invoke<QuestionDoc>("questions_change", { root, op });
    },
    onQuestionsChanged(listener) {
      listen<{ root: string; by: string; added: number }>("questions-changed", (e) => listener(e.payload.root, e.payload.by, e.payload.added)).catch(report("listen questions"));
    },
    onPlanChanged(listener) {
      listen<{ root: string; by: string }>("plan-changed", (e) => listener(e.payload.root, e.payload.by)).catch(report("listen plans"));
    },
    gitStatus(cwd) {
      return invoke<GitStatus>("git_status", { cwd });
    },
    gitDiff(root, path, untracked) {
      return invoke<string>("git_diff", { root, path, untracked });
    },
    gitCommit(root, message, paths) {
      return invoke<string>("git_commit", { root, message, paths });
    },
    gitDiscard(root, path, kind) {
      return invoke<void>("git_discard", { root, path, kind });
    },

    usageHistory(since) {
      return invoke<HistoryRow[]>("usage_history", { since });
    },

    projectStats() {
      return invoke<ProjectStat[]>("project_stats");
    },

    githubAccounts() {
      return invoke("github_accounts");
    },
    githubRepo(cwd, again = false) {
      return invoke("github_repo", { cwd, again });
    },
    githubTree(cwd, path) {
      return invoke("github_tree", { cwd, path });
    },
    githubFile(cwd, path) {
      return invoke("github_file", { cwd, path });
    },
    githubReadme(cwd) {
      return invoke("github_readme", { cwd });
    },
    githubRender(cwd, text) {
      return invoke("github_render", { cwd, text });
    },
    openUrl(url) {
      return invoke("open_url", { url });
    },
    gitTree(cwd, path) {
      return invoke("git_tree", { cwd, path });
    },
    gitOverview(cwd) {
      return invoke("git_overview", { cwd });
    },

    sessionTime(transcript) {
      return invoke<number>("session_time", { transcript });
    },

    windowShown() {
      return invoke<boolean>("window_shown");
    },

    usagePeers() {
      return invoke<PeerUsage[]>("usage_peers");
    },

    saveText(name, content, kind) {
      return invoke<string | null>("save_text", { name, content, kind });
    },

    attention(title, body, toast, sound) {
      return invoke<void>("attention", { title, body, toast, sound });
    },

    trayState(tooltip, muted) {
      invoke("tray_state", { tooltip, muted }).catch(report("tray_state"));
    },
    onTray(listener) {
      listen<string>("tray", (event) => listener(event.payload)).catch(report("listen tray"));
    },
    autostartGet() {
      return invoke<[boolean, boolean]>("autostart_get");
    },
    autostartSet(enabled, minimized) {
      return invoke<void>("autostart_set", { enabled, minimized });
    },
    hideToTray() {
      invoke("hide_to_tray").catch(report("hide_to_tray"));
    },
    restartApp() {
      invoke("restart_app").catch(report("restart_app"));
    },
    quit() {
      invoke("quit_app").catch(report("quit_app"));
    },
    onCloseRequested(listener) {
      listen("close-requested", () => listener()).catch(report("listen close"));
    },

    hostname() {
      return invoke<string>("netsync_hostname");
    },
    netsyncStart(name, internet) {
      return invoke<string>("netsync_start", { name, internet });
    },
    netsyncStop() {
      return invoke<void>("netsync_stop");
    },
    netsyncPeers() {
      return invoke<Peer[]>("netsync_peers");
    },
    netsyncSync(folders) {
      return invoke<SyncReport>("netsync_sync", { folders });
    },
    netsyncAllowFirewall() {
      return invoke<void>("netsync_allow_firewall");
    },
    netsyncTree(id, project, git) {
      return invoke<{ files: number; bytes: number }>("netsync_tree", { id, project, git });
    },
    netsyncGetProject(id, project, target, git) {
      return invoke<CopyReport>("netsync_get_project", { id, project, target, git });
    },
    netsyncStopCopy(target) {
      return invoke<void>("netsync_stop_copy", { target });
    },
    onNetProgress(listener) {
      let stop = () => {};
      let stopped = false;
      listen<CopyProgress>("netsync-progress", (e) => listener(e.payload))
        .then((un) => {
          if (stopped) un();
          else stop = un;
        })
        .catch(report("listen progress"));
      return () => {
        stopped = true;
        stop();
      };
    },
    linkPair(id) {
      return invoke<void>("link_pair", { id });
    },
    linkPairAnswer(id, yes) {
      return invoke<void>("link_pair_answer", { id, yes });
    },
    linkForget(id) {
      return invoke<void>("link_forget", { id });
    },
    linkInviteStart() {
      return invoke<string>("link_invite_start");
    },
    linkInviteStop() {
      return invoke<void>("link_invite_stop");
    },
    linkInviteJoin(code) {
      return invoke<string>("link_invite_join", { code });
    },
    onLink(listener) {
      type Pair = { id: string; name: string; os: string; code: string; incoming: boolean; nearby?: boolean };
      type Done = { id: string; ok: boolean; name?: string; reason?: string };
      type Invite = { state: "used" | "expired"; name?: string };
      listen<Pair>("link-pair", (e) => listener({ type: "pair", ...e.payload })).catch(report("listen link"));
      listen<Done>("link-pair-done", (e) => listener({ type: "pair-done", ...e.payload })).catch(report("listen link"));
      listen<Invite>("link-invite", (e) => listener({ type: "invite", ...e.payload })).catch(report("listen link"));
      listen("link-changed", () => listener({ type: "changed" })).catch(report("listen link"));
    },
    projectSetupPlan(root) {
      return invoke<string[]>("project_setup_plan", { root });
    },
    projectSetup(root) {
      return invoke<SetupStep[]>("project_setup", { root });
    },
    learnConfigure(on) {
      return invoke<void>("learn_configure", { on });
    },
    learnEstimate() {
      return invoke<LearnEstimate>("learn_estimate");
    },
    learnPast(on, projects, maxCalls) {
      return invoke<void>("learn_past", { on, projects, maxCalls });
    },
    onLearnProgress(listener) {
      listen<LearnProgress>("learn-progress", (e) => listener(e.payload)).catch(report("listen learn"));
    },
    learnEverythingPlan(sources, exportFile) {
      return invoke<LearnPlan>("learn_everything_plan", { sources, export: exportFile });
    },
    learnEverything(sources, exportFile, projects, maxCalls) {
      return invoke<void>("learn_everything", { sources, export: exportFile, projects, maxCalls });
    },
    learnImportExport(path, run) {
      return invoke<SourceEstimate>("learn_import_export", { path, run });
    },
    brainJoinStatus() {
      return invoke<JoinStatus>("brain_join_status");
    },
    brainConsolidate(dryRun) {
      return invoke<Consolidated>("brain_consolidate", { dryRun });
    },
    vaultStatus() {
      return invoke<VaultStatus>("vault_status");
    },
    vaultCreate(passphrase) {
      return invoke<VaultStatus>("vault_create", { passphrase });
    },
    vaultUnlock(passphrase) {
      return invoke<VaultStatus>("vault_unlock", { passphrase });
    },
    vaultLock() {
      return invoke<VaultStatus>("vault_lock");
    },
    vaultChangePassphrase(old, next) {
      return invoke<VaultStatus>("vault_change_passphrase", { old, new: next });
    },
    vaultProtect(id, lines, hash) {
      return invoke<string>("vault_protect", { id, lines, hash });
    },
    vaultUnprotect(id) {
      return invoke<string>("vault_unprotect", { id });
    },
    learnModel(model) {
      return invoke<string>("learn_model", { model });
    },
    learnPastOn() {
      return invoke<boolean>("learn_past_on");
    },
    learnPastState() {
      return invoke<PastState | null>("learn_past_state");
    },
    learnPrivate() {
      return invoke<LearnPrivate>("learn_private");
    },
    learnPrivateSet({ project, session }, on) {
      return invoke<LearnPrivate>("learn_private_set", { project, session, on });
    },
    brainPrivacyScan() {
      return invoke<PrivacyFinding[]>("brain_privacy_scan");
    },
    learnRun() {
      return invoke<LearnReport>("learn_run");
    },
    filesyncList() {
      return invoke<ProjectSync[]>("filesync_list");
    },
    filesyncSet(path, on) {
      return invoke<ProjectSync[]>("filesync_set", { path, on });
    },
    filesyncAllow(key) {
      return invoke<void>("filesync_allow", { key });
    },
    filesyncBackups(path) {
      return invoke<string>("filesync_backups", { path });
    },
    filesyncRun(folders) {
      return invoke<ProjectSync[]>("filesync_run", { folders });
    },
    onFilesyncChanged(listener) {
      listen("filesync-changed", () => listener()).catch(report("listen filesync"));
    },
    filesyncDismiss(key) {
      return invoke<void>("filesync_dismiss", { key });
    },
    filesyncConfigure(manual) {
      return invoke<void>("filesync_configure", { manual });
    },
    projectSyncNow(path, folders) {
      return invoke<NowReport>("project_sync_now", { path, folders });
    },
    onFilesyncProgress(listener) {
      listen<SyncProgress>("filesync-progress", (e) => listener(e.payload)).catch(report("listen filesync progress"));
    },
    noticesList() {
      return invoke<Notice[]>("notices_list");
    },
    noticesPost(spec) {
      return invoke<void>("notices_post", { spec });
    },
    noticesRead(ids) {
      return invoke<void>("notices_read", { ids });
    },
    noticesClear() {
      return invoke<void>("notices_clear");
    },
    onNoticesChanged(listener) {
      listen("notices-changed", () => listener()).catch(report("listen notices"));
    },
    onSetupProgress(listener) {
      listen<SetupProgress>("setup-progress", (e) => listener(e.payload)).catch(report("listen setup"));
    },
    netsyncRemoteIndex(id, force) {
      return invoke<RemoteIndex>("netsync_remote_index", { id, force: force ?? false });
    },
    brainConfigure(enabled, dir) {
      return invoke<BrainInfo>("brain_configure", { enabled, dir });
    },
    brainSync() {
      return invoke<{ pulled: number; pushed: number; merged: number; queued: number; errors: string[] }>("brain_sync");
    },
    brainGraph() {
      return invoke<BrainGraph>("brain_graph");
    },
    brainNote(id) {
      return invoke<BrainNote>("brain_note", { id });
    },
    brainDelete(id) {
      return invoke<void>("brain_delete", { id });
    },
    brainPurge(id) {
      return invoke<BrainPurged>("brain_purge", { id });
    },
    brainHeld() {
      return invoke<HeldDeletion[]>("brain_held");
    },
    brainHeldResolve(id, apply, digest) {
      return invoke<void>("brain_held_resolve", { id, apply, digest });
    },
    brainPending() {
      return invoke<PendingLine[]>("brain_pending");
    },
    brainPendingResolve(id, accept) {
      return invoke<void>("brain_pending_resolve", { id, accept });
    },
    brainHistory(id, limit) {
      return invoke<BrainEvent[]>("brain_history", { id, limit });
    },
    onBrainActivity(listener) {
      listen<BrainActivity>("brain-activity", (e) => listener(e.payload)).catch(report("listen brain"));
    },
    toolsyncCheck(id) {
      return invoke<ToolReport>("toolsync_check", { id });
    },
    toolsyncInstall(id, keys) {
      return invoke<ToolReport>("toolsync_install", { id, keys });
    },
    toolsyncSetupDir() {
      return invoke<string>("toolsync_setup_dir");
    },
    toolsyncForget(key) {
      return invoke<void>("toolsync_forget", { key });
    },
    netsyncFetch(id, dir, session) {
      return invoke<string>("netsync_fetch", { id, dir, session });
    },
    storageInfo() {
      return invoke<StorageInfo>("storage_info");
    },
    storageMove(folder) {
      return invoke<string>("storage_move", { folder });
    },

    appVersion() {
      return invoke<string>("app_version");
    },

    checkUpdate() {
      return invoke<UpdateCheck>("update_check");
    },

    openReleases() {
      return invoke<void>("open_releases");
    },

    installUpdate(onProgress) {
      const channel = new Channel<UpdateProgress>();
      channel.onmessage = onProgress;
      return invoke<void>("update_install", { onProgress: channel });
    },

    minimize() {
      appWindow.minimize().catch(report("minimize"));
    },
    toggleMaximize() {
      appWindow.toggleMaximize().catch(report("toggleMaximize"));
    },
    async toggleFullscreen() {
      try {
        const next = !(await appWindow.isFullscreen());
        await appWindow.setFullscreen(next);
        return next;
      } catch (err) {
        report("toggleFullscreen")(err);
        return false;
      }
    },
    close() {
      appWindow.close().catch(report("close"));
    },
  };
}
