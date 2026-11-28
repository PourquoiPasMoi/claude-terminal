import type { Theme } from "../theme";
import { matrix } from "./matrix";

/** Amber phosphor, like an old monochrome CRT. */
export const amber: Theme = {
  ...matrix,
  id: "amber",
  name: "Amber",
  colors: {
    bg: "#070400",
    panel: "rgba(10, 6, 1, 0.82)",
    fg: "#ffb000",
    dim: "#9a6a08",
    line: "rgba(255, 176, 0, 0.22)",
    bright: "#ffe2a8",
    alert: "#ff5f4a",
  },
  monoFilter: "grayscale(1) sepia(1) hue-rotate(-14deg) saturate(3.6) brightness(0.98)",
  terminal: {
    ...matrix.terminal,
    palette: {
      background: "rgba(0, 0, 0, 0)",
      foreground: "#ffbe2e",
      cursor: "#ffe2a8",
      cursorAccent: "#070400",
      selectionBackground: "rgba(255, 176, 0, 0.3)",
      black: "#140c02",
      red: "#ff6a4d",
      green: "#d9c34a",
      yellow: "#ffd35c",
      blue: "#e0a24a",
      magenta: "#ff9a5c",
      cyan: "#f5c77a",
      white: "#f8deb0",
      brightBlack: "#9a6a08",
      brightRed: "#ff927a",
      brightGreen: "#ecd97a",
      brightYellow: "#ffe58f",
      brightBlue: "#f0bd75",
      brightMagenta: "#ffb98a",
      brightCyan: "#ffdca3",
      brightWhite: "#fff3dc",
    },
  },
  rain: { ...matrix.rain, glyphs: "0123456789ABCDEF:;=+-*/<>|#" },
  bootLines: ["warming up the tube", "mounting {cwd}", "loading construct", "calling claude"],
};
