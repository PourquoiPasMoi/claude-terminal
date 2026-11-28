import { loadBackend } from "./backend";
import { playBoot } from "./boot";
import { Entity } from "./entity";
import { Hud } from "./hud";
import { launchLatest } from "./launch";
import { showMenu } from "./menu";
import type { Pane } from "./pane";
import { Rain } from "./rain";
import { Settings } from "./settings";
import { Sidebar } from "./sidebar";
import { applyTheme } from "./theme";
import { getTheme } from "./themes";
import { Viewer } from "./viewer";
import { Workspace } from "./workspace";

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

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
    /* settings just won't persist */
  }
}

async function main(): Promise<void> {
  const theme = getTheme(load("theme"));
  applyTheme(theme);

  const backend = await loadBackend();
  const cwd = load("cwd") || (await backend.defaultCwd());

  const rain = new Rain(el<HTMLCanvasElement>("rain"), theme);
  const entity = new Entity(el<HTMLCanvasElement>("entity"), theme);
  const viewer = new Viewer(backend, () => {
    workspace.active.focus();
    sidebar.render();
  });
  new Settings(backend, () => workspace.active.focus(), {
    run: (command) => {
      viewer.close();
      return workspace.active.command(command);
    },
    cwd: () => workspace.active.cwd,
  });
  const hud = new Hud(theme, backend, (file) => void viewer.open(file));
  const wasOffline = new WeakMap<Pane, string>();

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

  function watch(pane: Pane): void {
    pane.model.onChange = (what, pulse) => {
      if (what === "activity") {
        pane.showActivity();
        updateRain();
        // Starting or ending a session changes what the sidebar marks as live.
        // So does Claude starting or stopping work (the walking icon).
        const state = pane.model.activity === "offline" ? "offline" : pane.model.working ? "working" : "on";
        if (wasOffline.get(pane) !== state) {
          wasOffline.set(pane, state);
          sidebar.render();
        }
        if (pane === workspace.active) {
          entity.setActivity(pane.model.activity);
          if (pulse) entity.pulse();
        }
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

  const workspace = new Workspace(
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
      cwdChanged: (pane) => {
        save("cwd", pane.cwd);
        if (pane === workspace.active) hud.bind(pane.model);
        sidebar.syncPanes();
      },
    },
    (pane) => {
      hud.bind(pane.model);
      entity.setActivity(pane.model.activity);
      sidebar.render();
    },
    () => {
      for (const pane of workspace.panes) watch(pane);
      document.body.classList.toggle("multi", workspace.panes.length > 1);
      updateRain();
      sidebar.syncPanes();
    },
  );

  const sidebar = new Sidebar(el("side"), {
    backend,
    panes: () => workspace.panes,
    active: () => workspace.active,
    focus: (pane) => {
      viewer.close();
      workspace.focus(pane);
    },
    newSession: (cwd) => {
      viewer.close();
      workspace.openSession(cwd);
    },
    resume: (cwd, session) => {
      viewer.close();
      workspace.openSession(cwd, session.id);
    },
    preview: (cwd, session) => {
      void viewer.openConversation(session, cwd, () => workspace.openSession(cwd, session.id));
      sidebar.render();
    },
    previewing: () => viewer.conversation,
    deleted: (id) => {
      if (viewer.conversation === id) viewer.close();
    },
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
    // A new prompt creates or updates the conversation file; a reply updates it.
    if (event.event === "UserPromptSubmit" || event.event === "Stop") sidebar.touched(pane);
  });

  backend.onFileDrop((paths, x, y) => {
    (workspace.paneAt(x, y) ?? workspace.active).pasteFiles(paths);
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

  el("win-min").addEventListener("click", () => backend.minimize());
  el("win-max").addEventListener("click", () => backend.toggleMaximize());
  el("win-close").addEventListener("click", () => backend.close());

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
    rain.step();
    entity.draw(now / 1000, dt);
    hud.tick(now);
  };
  requestAnimationFrame(loop);

  // --- go -----------------------------------------------------------------
  // Reopen the most recent conversation in this folder instead of starting
  // an empty one (unless turned off in Settings).
  let latest: string | null = null;
  if (launchLatest()) {
    try {
      latest = (await backend.listSessions(cwd))[0]?.id ?? null;
    } catch {
      /* start fresh */
    }
  }
  const first = workspace.open(cwd, latest);
  void first.start();
  await playBoot(theme, cwd);
  first.fit();
  first.focus();
}

main().catch((err) => {
  console.error(err);
  // The boot screen covers the page; remove it so the message can be read.
  document.getElementById("boot")?.remove();
  document.body.append(`Claude Terminal failed to start: ${String(err)}`);
});
