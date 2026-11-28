import type { Theme } from "../theme";
import { matrix } from "./matrix";

/** Quiet grey with a soft teal accent, for long sessions. */
export const slate: Theme = {
  ...matrix,
  id: "slate",
  name: "Slate",
  colors: {
    bg: "#0d0f11",
    panel: "rgba(20, 23, 26, 0.9)",
    fg: "#9fb4b0",
    dim: "#5c6b69",
    line: "rgba(159, 180, 176, 0.18)",
    bright: "#e6ecea",
    alert: "#e3a85b",
  },
  monoFilter: "grayscale(1) brightness(1.04)",
  terminal: {
    ...matrix.terminal,
    palette: {
      background: "rgba(0, 0, 0, 0)",
      foreground: "#cfd8d6",
      cursor: "#e6ecea",
      cursorAccent: "#0d0f11",
      selectionBackground: "rgba(159, 180, 176, 0.28)",
      black: "#181c1f",
      red: "#e07a76",
      green: "#8fc49a",
      yellow: "#e0c07a",
      blue: "#7fa6c8",
      magenta: "#b99ac8",
      cyan: "#7ec2bb",
      white: "#c9d1cf",
      brightBlack: "#5c6b69",
      brightRed: "#f0a09c",
      brightGreen: "#b2dcbb",
      brightYellow: "#f0d6a0",
      brightBlue: "#a4c3de",
      brightMagenta: "#d2bce0",
      brightCyan: "#a6dbd5",
      brightWhite: "#f2f5f4",
    },
  },
  rain: { ...matrix.rain, glyphs: "·:.'`" },
  bootLines: ["starting", "mounting {cwd}", "loading", "calling claude"],
};
