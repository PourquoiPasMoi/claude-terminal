import type { Theme } from "../theme";
import { matrix } from "./matrix";

/** Violet: the Noir design's one accent, kept to small details. */
export const VIOLET = "#a78bfa";

/**
 * Colours for the Noir design: neutral near-black surfaces, white text and
 * a touch of violet. Not offered in the theme list; Noir always uses it.
 */
export const noir: Theme = {
  ...matrix,
  id: "noir",
  name: "Noir",
  colors: {
    bg: "#0b0b0c",
    panel: "#151516",
    fg: "#ededee",
    dim: "#8b8b90",
    line: "rgba(255, 255, 255, 0.07)",
    bright: "#ffffff",
    alert: "#e5736f",
  },
  monoFilter: "grayscale(1) brightness(1.05)",
  terminal: {
    ...matrix.terminal,
    fontSize: 13,
    lineHeight: 1.25,
    palette: {
      ...matrix.terminal.palette,
      background: "rgba(0, 0, 0, 0)",
      foreground: "#e4e4e6",
      cursor: VIOLET,
      cursorAccent: "#0b0b0c",
      selectionBackground: "rgba(167, 139, 250, 0.28)",
      black: "#1c1c1e",
      red: "#e5736f",
      green: "#7bc08a",
      yellow: "#d9b779",
      blue: "#7da6e8",
      magenta: "#b79cf5",
      cyan: "#6fc3c9",
      white: "#d6d6d9",
      brightBlack: "#6b6b70",
      brightRed: "#f08a86",
      brightGreen: "#94d3a1",
      brightYellow: "#e8c98f",
      brightBlue: "#97b9f0",
      brightMagenta: "#c8b3f8",
      brightCyan: "#8ad3d8",
      brightWhite: "#ffffff",
    },
  },
  rain: { ...matrix.rain, glyphs: "·" },
};
