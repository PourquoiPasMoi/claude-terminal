import type { Theme } from "../theme";
import { matrix } from "./matrix";

/** Cold blue and cyan on near-black. */
export const cobalt: Theme = {
  ...matrix,
  id: "cobalt",
  name: "Cobalt",
  colors: {
    bg: "#01040a",
    panel: "rgba(2, 6, 14, 0.82)",
    fg: "#46b8ff",
    dim: "#2a6a9c",
    line: "rgba(70, 184, 255, 0.22)",
    bright: "#d6efff",
    alert: "#ffb53d",
  },
  monoFilter: "grayscale(1) sepia(1) hue-rotate(170deg) saturate(3) brightness(0.98)",
  terminal: {
    ...matrix.terminal,
    palette: {
      background: "rgba(0, 0, 0, 0)",
      foreground: "#8fd3ff",
      cursor: "#d6efff",
      cursorAccent: "#01040a",
      selectionBackground: "rgba(70, 184, 255, 0.3)",
      black: "#06101c",
      red: "#ff6b7a",
      green: "#5fe0b4",
      yellow: "#ffd36b",
      blue: "#46b8ff",
      magenta: "#a78bff",
      cyan: "#5ff0ff",
      white: "#c4e4f8",
      brightBlack: "#3d6f96",
      brightRed: "#ff94a0",
      brightGreen: "#8cf0cc",
      brightYellow: "#ffe39a",
      brightBlue: "#86d0ff",
      brightMagenta: "#c4b2ff",
      brightCyan: "#9ef6ff",
      brightWhite: "#eef8ff",
    },
  },
  rain: { ...matrix.rain, glyphs: "01" },
  bootLines: ["opening cold channel", "mounting {cwd}", "loading construct", "calling claude"],
};
