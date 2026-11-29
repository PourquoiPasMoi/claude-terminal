import type { Backend } from "./backend";
import { pref, setPref, watchPrefs } from "./prefs";

/**
 * Spoken replies. Voicebox makes the speech (see voice.rs); this plays it
 * through Web Audio so the orb can follow the loudness, and so the volume
 * slider works without touching the computer's own volume.
 */

export const VOICE_DEFAULT_NAME = "Lou";
export const VOICE_DEFAULT_ID = "bf_emma";

export const voiceOn = () => pref("voiceOn") === "1";
export const voiceName = () => pref("voiceName", VOICE_DEFAULT_NAME).trim() || VOICE_DEFAULT_NAME;
export const voiceId = () => pref("voiceId", VOICE_DEFAULT_ID) || VOICE_DEFAULT_ID;
export const orbView = () => pref("voiceView") === "orb";
/** The language you speak to Claude in, for the transcription ("auto" = let it guess). */
export const listenLanguage = () => pref("listenLanguage", "en") || "en";
/** Replies are read aloud with spoken replies on, and always in the orb view. */
export const speechOn = () => voiceOn() || orbView();

export function voiceVolume(): number {
  const n = Number(pref("voiceVolume", "0.4"));
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.4;
}

export function toggleOrb(): void {
  setOrb(!orbView());
}

export function setOrb(on: boolean): void {
  if (orbView() !== on) setPref("voiceView", on ? "orb" : "chat");
}

/** A reply this long is spoken only as far as this many characters. */
const MAX_SPOKEN = 900;
const CHUNK_MIN = 40;
const CHUNK_MAX = 220;
const CHUNK_START = 130;

/** The prose of a reply, as it should be read aloud: no code, links, tables or markup. */
export function plainProse(markdown: string): string {
  let t = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/```[\s\S]*$/, " ")
    .replace(/<[^>\n]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/`([^`\n]*)`/g, "$1");
  const lines: string[] = [];
  for (const raw of t.split("\n")) {
    let line = raw.trim();
    if (!line) {
      lines.push("");
      continue;
    }
    if (/^\|/.test(line) || /^([-*_]\s*){3,}$/.test(line) || /^[-=|:\s]+$/.test(line)) continue;
    line = line.replace(/^#{1,6}\s+/, "").replace(/^>\s?/, "").replace(/^([-*+]|\d+[.)])\s+/, "");
    if (line && !/[.!?:;,]["')\]]*$/.test(line)) line += ".";
    lines.push(line);
  }
  t = lines.join("\n");
  t = t
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, "$1$2")
    .replace(/[\p{Extended_Pictographic}️‍]/gu, "")
    .replace(/[→←↑↓▸▾●•·│├└─┌┐┘┬┴┼]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n\n")
    .replace(/\s*\n\s*/g, (m) => (m.includes("\n\n") ? "\n\n" : " "))
    .trim();
  return t;
}

/**
 * Dots inside numbers said as "point", so 0.29.3 is read in one breath as
 * "zero point twenty-nine point three" instead of being cut into sentences.
 */
export function spokenNumbers(text: string): string {
  // Versions (two dots or more) only; a plain 3.50 is left for the voice to read.
  return text
    .replace(/\bv(?=\d+\.\d)/g, "version ")
    .replace(/\d+(?:\.\d+){2,}/g, (n) => n.split(".").join(" point "));
}

/** Sentences to send one by one: short enough to start quickly, long enough to flow. */
export function speakable(markdown: string): string[] {
  let text = spokenNumbers(plainProse(markdown));
  if (text.length > MAX_SPOKEN) {
    const cut = text.slice(0, MAX_SPOKEN);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "), cut.lastIndexOf("\n"));
    text = end > MAX_SPOKEN / 2 ? cut.slice(0, end + 1) : cut;
  }
  // A dot between digits (3.50) does not end a sentence.
  const sentences = text.match(/(?:[^.!?\n]|\.(?=\d))+(?:[.!?]+["')\]]*|\n|$)/g) ?? [];
  const out: string[] = [];
  let line = "";
  for (const raw of sentences) {
    const s = raw.replace(/\s+/g, " ").trim();
    if (!s || !/[\p{L}\p{N}]/u.test(s)) continue;
    // The first piece is one sentence and the second stays short, so the voice
    // starts quickly and the next piece is ready before the first one ends.
    const max = out.length < 2 ? CHUNK_START : CHUNK_MAX;
    if (line && line.length + s.length + 1 > max) {
      out.push(line);
      line = "";
    }
    line = line ? `${line} ${s}` : s;
    if (out.length === 0 || line.length >= CHUNK_MIN) {
      out.push(line);
      line = "";
    }
  }
  if (line) out.push(line);
  return out;
}

/** Short text for the caption under the orb. */
export function caption(markdown: string, max = 200): string {
  const text = plainProse(markdown).replace(/\s+/g, " ");
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > max * 0.5 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, "")}…`;
}

export interface VoiceSource {
  /** Loudness of what is being said, 0 to 1. */
  level(): number;
  speaking(): boolean;
}

export class Voice implements VoiceSource {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private samples = new Uint8Array(512);
  private smooth = 0;
  private queue: string[] = [];
  private epoch = 0;
  private running = false;
  private current: AudioBufferSourceNode | null = null;
  private isSpeaking = false;
  private quiet = false;
  private listeners: ((speaking: boolean) => void)[] = [];
  /** The last thing that went wrong, for the Settings page. */
  lastError = "";

  constructor(private backend: Backend) {
    watchPrefs((key) => {
      if (key === "voiceVolume" && this.gain) this.gain.gain.value = voiceVolume();
      if ((key === "voiceOn" || key === "voiceView") && !speechOn()) {
        this.stop();
        void this.setQuiet(false);
      }
      if ((key === "voiceName" || key === "voiceId") && speechOn()) this.stop();
    });
  }

  speaking(): boolean {
    return this.isSpeaking;
  }

  onSpeaking(listener: (speaking: boolean) => void): void {
    this.listeners.push(listener);
  }

  /** Loudness now, smoothed, 0 to 1. */
  level(): number {
    if (!this.isSpeaking || !this.analyser) {
      this.smooth *= 0.9;
      return this.smooth < 0.003 ? 0 : this.smooth;
    }
    this.analyser.getByteTimeDomainData(this.samples);
    let sum = 0;
    for (const v of this.samples) {
      const d = (v - 128) / 128;
      sum += d * d;
    }
    const rms = Math.sqrt(sum / this.samples.length);
    // Speech is quiet next to full scale; the volume slider is not part of the shape.
    const target = Math.min(1, (rms / Math.max(0.15, voiceVolume())) * 6);
    this.smooth += (target - this.smooth) * (target > this.smooth ? 0.5 : 0.18);
    return this.smooth;
  }

  /** Saying something, or about to. */
  busy(): boolean {
    return this.running || this.isSpeaking || this.queue.length > 0;
  }

  /** Read this aloud (when voice is on). Queued behind what is already being said. */
  say(markdown: string): void {
    if (!speechOn()) return;
    const parts = speakable(markdown);
    if (!parts.length) return;
    this.queue.push(...parts);
    void this.pump();
  }

  /** Say one line now, whether or not voice is on (the Test button). */
  async test(text: string): Promise<void> {
    this.stop();
    this.lastError = "";
    this.queue.push(text);
    await this.pump(true);
  }

  /** Be quiet now: stop what is playing and forget what was waiting. */
  stop(): void {
    this.epoch++;
    this.queue = [];
    try {
      this.current?.stop();
    } catch {
      /* already ended */
    }
    this.current = null;
    this.setSpeaking(false);
  }

  private setSpeaking(on: boolean): void {
    if (this.isSpeaking === on) return;
    this.isSpeaking = on;
    for (const l of this.listeners) l(on);
  }

  private async setQuiet(quiet: boolean): Promise<void> {
    if (this.quiet === quiet) return;
    this.quiet = quiet;
    try {
      await this.backend.voiceQuiet(quiet);
    } catch {
      this.quiet = !quiet;
    }
  }

  private audio(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = voiceVolume();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.4;
      this.samples = new Uint8Array(this.analyser.fftSize);
      this.gain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  /** The next queued sentence as audio, or null when nothing is waiting. */
  private fetchNext(epoch: number): Promise<AudioBuffer | null> | null {
    const text = this.queue.shift();
    if (!text) return null;
    return this.request(text)
      .then((bytes) => this.audio().decodeAudioData(bytes.slice(0)))
      .catch((err) => {
        if (epoch === this.epoch) this.lastError = String(err);
        return null;
      });
  }

  /** Speech for one sentence; starts Voicebox first if it was not running. */
  private async request(text: string): Promise<ArrayBuffer> {
    try {
      return await this.backend.voiceSpeak(text, voiceName(), voiceId());
    } catch (err) {
      if (!/not running/i.test(String(err))) throw err;
      if (!(await this.backend.voiceLaunch())) throw err;
      // Its own playback could not be switched off while it was down: do it now.
      this.quiet = false;
      await this.setQuiet(true);
      return this.backend.voiceSpeak(text, voiceName(), voiceId());
    }
  }

  private async pump(force = false): Promise<void> {
    if (this.running) return;
    if (!force && !speechOn()) return;
    this.running = true;
    const epoch = this.epoch;
    try {
      await this.setQuiet(true);
      const ctx = this.audio();
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});
      let pending = this.fetchNext(epoch);
      while (pending) {
        const buffer = await pending;
        if (epoch !== this.epoch) break;
        // Start making the next sentence while this one plays.
        pending = this.fetchNext(epoch);
        if (buffer) await this.play(buffer, epoch);
      }
    } finally {
      this.running = false;
      if (epoch === this.epoch) this.setSpeaking(false);
      if (this.queue.length && epoch === this.epoch) void this.pump(force);
    }
  }

  private play(buffer: AudioBuffer, epoch: number): Promise<void> {
    return new Promise((resolve) => {
      if (epoch !== this.epoch || !this.ctx || !this.gain) return resolve();
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      this.current = source;
      this.setSpeaking(true);
      source.onended = () => {
        if (this.current === source) this.current = null;
        resolve();
      };
      source.start();
    });
  }
}

let shared: Voice | null = null;

export function initVoice(backend: Backend): Voice {
  shared = new Voice(backend);
  return shared;
}

/** The app's one voice (after initVoice). */
export function voice(): Voice | null {
  return shared;
}
