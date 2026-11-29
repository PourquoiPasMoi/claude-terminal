/**
 * Typing sounds, made on the fly with Web Audio (no sound files), in a few
 * profiles: a typewriter, a clicky mechanical keyboard, a deep "thocky"
 * keyboard, retro computer blips and soft bubble pops. Keys you press, and
 * the characters of Claude's replies as they are typed out, each make one,
 * a little different every time.
 */

let ctx: AudioContext | null = null;
let noise: AudioBuffer | null = null;
let lastReply = 0;

export type Clack = "key" | "space" | "enter" | "back" | "reply";

export const PROFILES: [string, string, string][] = [
  ["typewriter", "TYPEWRITER", "Metal strikes, a carriage bell on Enter"],
  ["mechanical", "MECHANICAL", "A clicky mechanical keyboard"],
  ["thock", "THOCK", "A deep, soft keyboard"],
  ["retro", "RETRO", "Old computer blips"],
  ["bubble", "BUBBLE", "Soft little pops"],
];

function pref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Switches and volumes from Settings: your typing, Claude's typing, the interface. */
function level(key: string, fallback: number): number {
  const v = Number(pref(key, String(fallback)));
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}
export function soundOn(): boolean {
  return pref("typeSound", "1") !== "0";
}
export function replySoundOn(): boolean {
  // In the orb view the reply is spoken, so it is not typed out loud as well.
  if (pref("voiceView", "chat") === "orb") return false;
  return pref("replySound", "1") !== "0";
}
export function soundVolume(): number {
  return level("typeVolume", 0.5);
}
function replyVolume(): number {
  return level("replyVolume", 0.3);
}
function uiVolume(): number {
  return level("uiVolume", 0.5);
}
export function soundProfile(): string {
  const p = pref("typeProfile", "typewriter");
  return PROFILES.some(([id]) => id === p) ? p : "typewriter";
}

function audio(): AudioContext | null {
  if (!ctx) {
    try {
      ctx = new AudioContext();
    } catch {
      return null;
    }
    // A second of white noise, reused for every click.
    noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

const vary = (n: number, by = 0.15) => n * (1 - by + Math.random() * by * 2);

/** A filtered burst of noise: the strike of a key. */
function burst(
  ac: AudioContext,
  at: number,
  type: BiquadFilterType,
  freq: number,
  q: number,
  peak: number,
  length: number,
): void {
  const src = ac.createBufferSource();
  src.buffer = noise;
  const filter = ac.createBiquadFilter();
  filter.type = type;
  filter.frequency.value = freq;
  filter.Q.value = q;
  const gain = ac.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), at + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  src.connect(filter).connect(gain).connect(ac.destination);
  src.start(at, Math.random() * 0.8, length + 0.02);
}

/** A short tone that slides from one pitch to another. */
function tone(
  ac: AudioContext,
  at: number,
  type: OscillatorType,
  from: number,
  to: number,
  peak: number,
  length: number,
): void {
  const osc = ac.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), at + length * 0.8);
  const gain = ac.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), at + Math.min(0.004, length / 4));
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  osc.connect(gain).connect(ac.destination);
  osc.start(at);
  osc.stop(at + length + 0.02);
}

type Player = (ac: AudioContext, t: number, kind: Clack, v: number) => void;

const PLAYERS: Record<string, Player> = {
  typewriter(ac, t, kind, v) {
    const base = kind === "space" ? 1400 : kind === "enter" ? 900 : kind === "back" ? 2600 : 2200;
    const length = kind === "enter" ? 0.09 : kind === "space" ? 0.05 : 0.035;
    burst(ac, t, "bandpass", vary(base), 2.5 + Math.random(), 0.9 * v, length);
    tone(ac, t, "triangle", vary(kind === "enter" ? 110 : 170, 0.1), 60, (kind === "enter" ? 0.5 : 0.25) * v, 0.06);
    if (kind === "enter") tone(ac, t + 0.05, "sine", 2350, 2350, 0.12 * v, 0.4);
  },

  mechanical(ac, t, kind, v) {
    // A sharp click on the way down, a softer one on the way back up.
    const big = kind === "space" || kind === "enter";
    burst(ac, t, "highpass", vary(big ? 2500 : 3800), 0.8, 0.8 * v, 0.018);
    burst(ac, t + 0.004, "bandpass", vary(big ? 700 : 1100), 1.5, 0.35 * v, big ? 0.05 : 0.03);
    burst(ac, t + vary(0.07, 0.2), "highpass", vary(3200), 0.8, 0.25 * v, 0.012);
  },

  thock(ac, t, kind, v) {
    // Deep and rounded: low-passed noise over a low, quick-falling tone.
    const big = kind === "space" || kind === "enter";
    burst(ac, t, "lowpass", vary(big ? 600 : 900), 1, 0.9 * v, big ? 0.08 : 0.05);
    tone(ac, t, "sine", vary(big ? 140 : 220, 0.08), big ? 70 : 110, (big ? 0.6 : 0.4) * v, big ? 0.1 : 0.06);
  },

  retro(ac, t, kind, v) {
    // Square-wave blips on a pentatonic scale; Enter plays a little chime.
    const notes = [523, 587, 659, 784, 880, 1047];
    if (kind === "enter") {
      tone(ac, t, "square", 784, 784, 0.12 * v, 0.06);
      tone(ac, t + 0.07, "square", 1047, 1047, 0.12 * v, 0.09);
      return;
    }
    const f = kind === "back" ? 330 : kind === "space" ? 392 : notes[(Math.random() * notes.length) | 0];
    tone(ac, t, "square", f, f, 0.1 * v, 0.035);
  },

  bubble(ac, t, kind, v) {
    // A pop: a sine sweeping up quickly. Enter pops twice.
    const from = kind === "back" ? 700 : kind === "space" ? 260 : vary(380, 0.25);
    tone(ac, t, "sine", from, from * 2.4, 0.5 * v, 0.05);
    if (kind === "enter") tone(ac, t + 0.06, "sine", 520, 1250, 0.45 * v, 0.06);
  },
};

/** Play one sound. Replies are thinned out so they never buzz. */
/** "Mute sounds" from the tray menu. */
export function muted(): boolean {
  return pref("muted", "0") === "1";
}

export function clack(kind: Clack, force = false): void {
  if (muted() && !force) return;
  if (!force && !(kind === "reply" ? replySoundOn() : soundOn())) return;
  const now = performance.now();
  if (kind === "reply") {
    if (now - lastReply < 38) return;
    lastReply = now;
  }
  const ac = audio();
  if (!ac || !noise) return;
  const volume = kind === "reply" ? replyVolume() : soundVolume();
  if (volume <= 0) return;
  // Replies sound like ordinary keys, only quieter.
  PLAYERS[soundProfile()](ac, ac.currentTime, kind === "reply" ? "key" : kind, volume);
}

/** The sound for a key press, or null for keys that make none. */
export function clackFor(event: KeyboardEvent): Clack | null {
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  if (event.key === "Enter") return "enter";
  if (event.key === " ") return "space";
  if (event.key === "Backspace" || event.key === "Delete") return "back";
  if (event.key.length === 1) return "key";
  return null;
}

// ---- interface sounds --------------------------------------------------------------

export type UiSound =
  | "tap"
  | "select"
  | "open"
  | "close"
  | "toggle"
  | "hover"
  | "menu"
  | "panelOpen"
  | "panelClose"
  | "done"
  | "alert";

export function uiSoundOn(): boolean {
  return pref("uiSound", "1") !== "0";
}
export function hoverSoundOn(): boolean {
  return pref("hoverSound", "1") !== "0";
}

/** One "note" in the voice of the chosen profile. */
function voice(ac: AudioContext, at: number, freq: number, peak: number, length: number, up = true): void {
  switch (soundProfile()) {
    case "retro":
      tone(ac, at, "square", freq, freq, peak * 0.22, length);
      break;
    case "bubble":
      tone(ac, at, "sine", freq * 0.6, up ? freq * 1.4 : freq * 0.5, peak * 0.9, length + 0.02);
      break;
    case "thock":
      burst(ac, at, "lowpass", freq * 0.7, 1, peak * 0.8, length + 0.02);
      tone(ac, at, "sine", freq * 0.25, freq * 0.15, peak * 0.5, length + 0.03);
      break;
    case "mechanical":
      burst(ac, at, "highpass", freq * 2.2, 0.8, peak * 0.7, Math.min(0.02, length));
      burst(ac, at + 0.003, "bandpass", freq * 0.6, 1.5, peak * 0.3, length);
      break;
    default:
      // Typewriter: small metal taps.
      burst(ac, at, "bandpass", freq * 1.6, 3, peak * 0.8, length);
      tone(ac, at, "triangle", freq * 0.12, 50, peak * 0.2, 0.04);
  }
}

/** A soft rush of air, rising or falling: panels opening and closing. */
function whoosh(ac: AudioContext, at: number, up: boolean, peak: number): void {
  const src = ac.createBufferSource();
  src.buffer = noise;
  const filter = ac.createBiquadFilter();
  filter.type = "bandpass";
  filter.Q.value = 1.2;
  filter.frequency.setValueAtTime(up ? 400 : 2400, at);
  filter.frequency.exponentialRampToValueAtTime(up ? 2400 : 400, at + 0.16);
  const gain = ac.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + 0.05);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.2);
  src.connect(filter).connect(gain).connect(ac.destination);
  src.start(at, Math.random() * 0.5, 0.25);
}

let lastHover = 0;
let lastUi = 0;

/**
 * Sounds for the rest of the app, in the same family as the typing profile:
 * clicks, selections, folders opening and closing, menus, panels, and a
 * chime when Claude is done or needs you.
 */
export function ui(kind: UiSound, force = false): void {
  if (muted() && !force) return;
  if (!force && !uiSoundOn()) return;
  if (kind === "hover" && !hoverSoundOn()) return;
  const now = performance.now();
  if (kind === "hover") {
    if (now - lastHover < 70) return;
    lastHover = now;
  } else {
    if (now - lastUi < 25) return;
    lastUi = now;
  }
  const ac = audio();
  if (!ac || !noise) return;
  const v = uiVolume();
  if (v <= 0) return;
  const t = ac.currentTime;
  switch (kind) {
    case "hover":
      voice(ac, t, 3200, 0.12 * v, 0.012);
      break;
    case "tap":
      voice(ac, t, vary(1500, 0.06), 0.55 * v, 0.03);
      break;
    case "toggle":
      voice(ac, t, 1900, 0.5 * v, 0.025);
      voice(ac, t + 0.045, 2300, 0.35 * v, 0.02);
      break;
    case "select":
      voice(ac, t, 1300, 0.45 * v, 0.03);
      voice(ac, t + 0.05, 1950, 0.45 * v, 0.035);
      break;
    case "open":
      [900, 1200, 1600].forEach((f, i) => voice(ac, t + i * 0.035, f, 0.4 * v, 0.03, true));
      break;
    case "close":
      [1600, 1200, 900].forEach((f, i) => voice(ac, t + i * 0.035, f, 0.35 * v, 0.03, false));
      break;
    case "menu":
      voice(ac, t, 1100, 0.45 * v, 0.04);
      break;
    case "panelOpen":
      whoosh(ac, t, true, 0.18 * v);
      voice(ac, t + 0.12, 1700, 0.3 * v, 0.04);
      break;
    case "panelClose":
      whoosh(ac, t, false, 0.14 * v);
      break;
    case "done":
      // A small rising chime.
      [784, 988, 1319].forEach((f, i) => tone(ac, t + i * 0.09, "sine", f, f, 0.18 * v, 0.35));
      break;
    case "alert":
      [1047, 784, 1047].forEach((f, i) => tone(ac, t + i * 0.13, "triangle", f, f, 0.22 * v, 0.12));
      break;
  }
}

/** A few characters of a reply, to hear Claude's typing volume. */
export function sampleReply(force = false): void {
  for (let i = 0; i < 8; i++) window.setTimeout(() => {
    lastReply = 0;
    clack("reply", force);
  }, i * 45);
}
