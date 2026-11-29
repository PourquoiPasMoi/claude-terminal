/**
 * Talking to Claude: records from the microphone until you stop speaking,
 * then Voicebox (Whisper Base) writes down what you said.
 *
 * The recording ends by itself after a short silence once you have spoken,
 * or when record() is called again (tap to send). Nothing said for a while
 * and it gives up quietly.
 */

/** How long a pause ends what you are saying, in seconds. */
const END_SILENCE = 1.0;
/** Give up when nothing is said for this long, in seconds. */
const NO_SPEECH = 8;
/** The longest recording, in seconds. */
const MAX_LENGTH = 90;
const RATE = 16000;

export type ListenState = "off" | "listening" | "writing";

export class Listener {
  state: ListenState = "off";
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];
  private finish: ((keep: boolean) => void) | null = null;
  private smooth = 0;
  private listeners: ((state: ListenState) => void)[] = [];

  constructor(private transcribe: (wav: ArrayBuffer) => Promise<string>) {}

  onState(listener: (state: ListenState) => void): void {
    this.listeners.push(listener);
  }

  /** Loudness of your voice now, 0 to 1. */
  level(): number {
    return this.state === "listening" ? this.smooth : 0;
  }

  /**
   * Listen and return what was said, or "" when nothing was. While already
   * listening, this ends the recording now and sends it.
   */
  async record(): Promise<string> {
    if (this.state === "listening") {
      this.finish?.(true);
      return "";
    }
    if (this.state !== "off") return "";
    this.set("listening");
    try {
      const samples = await this.capture();
      if (!samples) return "";
      this.set("writing");
      return (await this.transcribe(wav(samples, RATE))).trim();
    } finally {
      this.release();
      this.set("off");
    }
  }

  /** Stop listening and throw the recording away. */
  cancel(): void {
    this.finish?.(false);
  }

  private set(state: ListenState): void {
    if (this.state === state) return;
    this.state = state;
    for (const l of this.listeners) l(state);
  }

  /** Mono samples at 16 kHz, or null when nothing was said. */
  private async capture(): Promise<Float32Array | null> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const ctx = new AudioContext();
    this.ctx = ctx;
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(this.stream);
    // Simple and dependable everywhere; the work per block is tiny.
    const node = ctx.createScriptProcessor(2048, 1, 1);
    this.node = node;
    this.chunks = [];

    const block = 2048 / ctx.sampleRate;
    let elapsed = 0;
    let floor = 0.004;
    let spoke = false;
    let quiet = 0;

    const done = new Promise<boolean>((resolve) => (this.finish = resolve));
    node.onaudioprocess = (event) => {
      const data = event.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(data));
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      this.smooth += (Math.min(1, rms * 12) - this.smooth) * 0.35;
      elapsed += block;
      // The room's own noise, learned while nobody speaks.
      if (!spoke && elapsed < 0.5) floor = Math.max(floor, rms * 1.3);
      const speaking = rms > Math.max(0.012, floor * 2.5);
      if (speaking) {
        spoke = true;
        quiet = 0;
      } else if (spoke) {
        quiet += block;
      }
      if ((spoke && quiet >= END_SILENCE) || elapsed >= MAX_LENGTH) this.finish?.(true);
      else if (!spoke && elapsed >= NO_SPEECH) this.finish?.(false);
    };
    source.connect(node);
    // A script node only runs while connected to the output; it writes silence.
    node.connect(ctx.destination);

    const keep = await done;
    this.finish = null;
    node.onaudioprocess = null;
    if (!keep || !spoke) return null;
    return resample(join(this.chunks), ctx.sampleRate, RATE);
  }

  private release(): void {
    this.finish = null;
    this.node?.disconnect();
    this.node = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.chunks = [];
    this.smooth = 0;
  }
}

function join(chunks: Float32Array[]): Float32Array {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Down to `to` Hz, averaging the samples each output sample covers. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

/** 16-bit mono WAV. */
export function wav(samples: Float32Array, rate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

let shared: Listener | null = null;

export function initListener(transcribe: (wav: ArrayBuffer) => Promise<string>): Listener {
  shared = new Listener(transcribe);
  return shared;
}

/** The app's one microphone (after initListener). */
export function listener(): Listener | null {
  return shared;
}
