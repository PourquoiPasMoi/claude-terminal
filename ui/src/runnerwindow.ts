import "./runnerwindow.css";
import { mountRunner, runnerInterrupt } from "./game";
import type { Theme } from "./theme";

/** The page of the game's own window. */
const inApp = "__TAURI_INTERNALS__" in window;
const theme = JSON.parse(localStorage.getItem("runnerColors") || "null") as Theme | null;
const colours = theme ?? ({ colors: { bg: "#141414", fg: "#d97757", bright: "#f2a888", dim: "#7a4a3a", alert: "#ffb000" }, terminal: { fontFamily: "monospace" } } as unknown as Theme);

const root = document.documentElement.style;
for (const [name, value] of Object.entries(colours.colors)) root.setProperty(`--${name}`, String(value));
root.setProperty("--line", colours.colors.dim);

const close = () => {
  if (!inApp) return window.close();
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close());
};
mountRunner(document.querySelector("main")!, colours, close);

if (inApp) {
  void import("@tauri-apps/api/event").then(({ listen }) => listen("runner-ready", runnerInterrupt));
  // Where it is put is where it opens next time.
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
    getCurrentWindow().onMoved(({ payload }) => {
      // A minimised window reports a place far off the screen.
      if (payload.x > -30000) localStorage.setItem("runnerAt", JSON.stringify({ x: payload.x, y: payload.y }));
    }),
  );
}
