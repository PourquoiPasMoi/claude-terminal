/**
 * Typewriter sounds, made on the fly with Web Audio (no sound files): a
 * short filtered click with a soft thump under it, a little different each
 * time. Keys you press, and the characters of Claude's replies as they are
 * typed out, can each make one.
 */

let ctx: AudioContext | null = null;
let noise: AudioBuffer | null = null;
let lastReply = 0;

export type Clack = "key" | "space" | "enter" | "back" | "reply";

function pref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Sound on/off and volume, from Settings. */
export function soundOn(): boolean {
  return pref("typeSound", "1") !== "0";
}
export function soundVolume(): number {
  const v = Number(pref("typeVolume", "0.5"));
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5;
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

/** Play one typewriter sound. Replies are thinned out so they never buzz. */
export function clack(kind: Clack, force = false): void {
  if (!force && !soundOn()) return;
  const now = performance.now();
  if (kind === "reply") {
    if (now - lastReply < 38) return;
    lastReply = now;
  }
  const ac = audio();
  if (!ac || !noise) return;
  const t = ac.currentTime;
  const volume = soundVolume() * (kind === "reply" ? 0.45 : 1);
  if (volume <= 0) return;

  // The strike: a burst of noise through a band-pass filter.
  const src = ac.createBufferSource();
  src.buffer = noise;
  const band = ac.createBiquadFilter();
  band.type = "bandpass";
  const base = kind === "space" ? 1400 : kind === "enter" ? 900 : kind === "back" ? 2600 : 2200;
  band.frequency.value = base * (0.85 + Math.random() * 0.3);
  band.Q.value = 2.5 + Math.random();
  const gain = ac.createGain();
  const length = kind === "enter" ? 0.09 : kind === "space" ? 0.05 : 0.035;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.9 * volume, t + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  src.connect(band).connect(gain).connect(ac.destination);
  src.start(t, Math.random() * 0.8, length + 0.02);

  // The body of the machine: a short low thump.
  const osc = ac.createOscillator();
  osc.type = "triangle";
  osc.frequency.setValueAtTime((kind === "enter" ? 110 : 170) * (0.9 + Math.random() * 0.2), t);
  osc.frequency.exponentialRampToValueAtTime(60, t + 0.05);
  const thump = ac.createGain();
  thump.gain.setValueAtTime(0.0001, t);
  thump.gain.exponentialRampToValueAtTime((kind === "enter" ? 0.5 : 0.25) * volume, t + 0.003);
  thump.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
  osc.connect(thump).connect(ac.destination);
  osc.start(t);
  osc.stop(t + 0.08);

  // Enter ends with the carriage bell.
  if (kind === "enter") {
    const bell = ac.createOscillator();
    bell.type = "sine";
    bell.frequency.value = 2350;
    const ring = ac.createGain();
    ring.gain.setValueAtTime(0.0001, t + 0.05);
    ring.gain.exponentialRampToValueAtTime(0.12 * volume, t + 0.055);
    ring.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
    bell.connect(ring).connect(ac.destination);
    bell.start(t + 0.05);
    bell.stop(t + 0.5);
  }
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
