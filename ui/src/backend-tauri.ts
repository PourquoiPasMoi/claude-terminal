import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  Backend,
  CommandInfo,
  ContextInfo,
  Conversation,
  DirEntry,
  FileView,
  HookEvent,
  PlanUsage,
  SessionInfo,
  UpdateInfo,
  UpdateProgress,
  UsageReport,
} from "./backend";

type PtyMessage = ArrayBuffer | number[] | { exit: number };

export function createBackend(): Backend {
  const appWindow = getCurrentWindow();
  const report = (what: string) => (err: unknown) => console.error(what, err);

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

    defaultCwd() {
      return invoke<string>("default_cwd");
    },

    pickFolder(start) {
      return invoke<string | null>("pick_folder", { start });
    },

    usage(cwd, transcript) {
      return invoke<UsageReport>("project_usage", { cwd, transcript });
    },

    readFile(path) {
      return invoke<FileView>("read_file", { path });
    },

    listDir(path) {
      return invoke<DirEntry[]>("list_dir", { path });
    },

    listSessions(cwd) {
      return invoke<SessionInfo[]>("list_sessions", { cwd });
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

    saveImage(bytes, extension) {
      return invoke<string>("save_image", bytes, { headers: { "x-ext": extension } });
    },

    listCommands(cwd) {
      return invoke<CommandInfo[]>("list_commands", { cwd });
    },

    appVersion() {
      return invoke<string>("app_version");
    },

    checkUpdate() {
      return invoke<UpdateInfo | null>("update_check");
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
    close() {
      appWindow.close().catch(report("close"));
    },
  };
}
