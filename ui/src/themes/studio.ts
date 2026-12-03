import type { Theme } from "../theme";
import { matrix } from "./matrix";

/** Clay orange: the Studio design's one accent colour. */
export const CLAY = "#d97757";

/**
 * Colours for the Studio design: warm dark greys, soft off-white text and a
 * single clay accent. Not offered in the theme list; Studio always uses it.
 */
export const studio: Theme = {
  ...matrix,
  id: "studio",
  name: "Studio",
  colors: {
    bg: "#1f1e1c",
    panel: "#262523",
    fg: "#e8e5df",
    dim: "#8e8a83",
    line: "rgba(255, 255, 255, 0.08)",
    bright: "#f7f5f1",
    alert: CLAY,
  },
  monoFilter: "grayscale(1) brightness(1.05)",
  terminal: {
    ...matrix.terminal,
    fontSize: 13,
    lineHeight: 1.25,
    palette: {
      background: "rgba(0, 0, 0, 0)",
      foreground: "#e3dfd8",
      cursor: CLAY,
      cursorAccent: "#1f1e1c",
      selectionBackground: "rgba(217, 119, 87, 0.3)",
      black: "#2a2926",
      red: "#e5806b",
      green: "#9cc59a",
      yellow: "#e2c07f",
      blue: "#86a9d6",
      magenta: "#c79bd0",
      cyan: "#83c1bc",
      white: "#d9d5ce",
      brightBlack: "#77736c",
      brightRed: "#f1a291",
      brightGreen: "#b8dab6",
      brightYellow: "#f0d6a3",
      brightBlue: "#a9c4e6",
      brightMagenta: "#dcbbe2",
      brightCyan: "#a8d8d3",
      brightWhite: "#f7f5f1",
    },
  },
  rain: { ...matrix.rain, glyphs: "·" },
};
