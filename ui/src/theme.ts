import type { ITheme } from "@xterm/xterm";

/** What is happening in a terminal right now, as far as the app can tell. */
export type Activity =
  | "offline" // no Claude process
  | "idle" // waiting for you
  | "typing" // you are typing
  | "thinking" // Claude is working, nothing more specific known
  | "writing" // Claude is writing its reply
  | "waiting" // Claude needs an answer from you
  | "read"
  | "edit"
  | "run"
  | "search"
  | "web"
  | "agent"
  | "tool"; // any other tool

/** Shapes the operator can take. Its glyphs morph from one to the next. */
export type Form = "sphere" | "torus" | "wave" | "cube" | "helix" | "disc" | "twin" | "page";

export interface ActivityStyle {
  form: Form;
  /** Rotation speed, radians per second. */
  spin: number;
  /** Rock from side to side instead of turning all the way round. */
  sway?: boolean;
  /** Chance per frame that a glyph changes. */
  scramble: number;
  /** Size (1 = fills the panel) and brightness. */
  radius: number;
  alpha: number;
  /** Rain speed while this is going on. */
  rain: number;
  /** Use the alert colour. */
  alert?: boolean;
}

/**
 * A theme is one self-contained pack: colours, fonts, the background effect,
 * the logo, the operator's animations and its vocabulary. To add a new skin,
 * copy themes/matrix.ts, change the values and register it in themes/index.ts.
 */
export interface Theme {
  id: string;
  name: string;
  /** Page colours, exposed to CSS as --bg, --fg and so on. */
  colors: {
    bg: string;
    panel: string;
    fg: string;
    dim: string;
    line: string;
    bright: string;
    alert: string;
  };
  /** CSS filter that tints the whole terminal when MONO is on. */
  monoFilter: string;
  terminal: {
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
    palette: ITheme;
  };
  rain: {
    glyphs: string;
    fontSize: number;
  };
  logo: string[];
  tagline: string;
  bootLines: string[];
  /** One animation per activity. */
  activities: Record<Activity, ActivityStyle>;
  /** Status words shown in the operator panel. */
  words: {
    offline: string;
    idle: string;
    typing: string;
    thinking: string;
    writing: string;
    waiting: string;
    done: string;
    compacting: string;
  };
  /** Tool name (as Claude reports it) -> animation and verb. "*" is the fallback. */
  tools: Record<string, { activity: Activity; word: string }>;
}

/** "#35f070" -> "53, 240, 112", for rgba(var(--fg-rgb), alpha) in CSS. */
function rgbOf(hex: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return "53, 240, 112";
  return [m[1], m[2], m[3]].map((h) => parseInt(h, 16)).join(", ");
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement.style;
  for (const [key, value] of Object.entries(theme.colors)) {
    root.setProperty(`--${key}`, value);
  }
  root.setProperty("--fg-rgb", rgbOf(theme.colors.fg));
  root.setProperty("--mono-filter", theme.monoFilter);
  root.setProperty("--font", theme.terminal.fontFamily);
  document.documentElement.dataset.theme = theme.id;
}
