/**
 * The strip under the brain: when things were learned, as thin bars, and a
 * handle that takes the brain back to any day or plays it growing.
 */
import { glyph } from "./icons";
import { animationsOn } from "./scramble";

/** Playing from the first note to today takes this long. */
const PLAY_MS = 16000;
const BAR = 5;
const DAY = 86_400_000;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = cls;
  return node;
};

const dayText = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export class BrainTime {
  readonly root = el("div", "bn-time");
  private play = el("button", "bn-icon");
  private track = el("div", "bn-track");
  private bars = el("canvas", "bn-bars");
  private handle = el("div", "bn-handle");
  private from = el("span", "bn-from");
  private label = el("span", "bn-day");
  private start = 0;
  private end = 0;
  private marks: number[] = [];
  /** Where the handle is, 0..1; 1 is now. */
  private at = 1;
  private raf = 0;
  private readonly watcher: ResizeObserver;

  /** `moved` gets the time shown, or null for now. */
  constructor(private moved: (time: number | null) => void) {
    this.play.type = "button";
    this.track.tabIndex = 0;
    this.track.setAttribute("role", "slider");
    this.track.setAttribute("aria-label", "The brain on a day in the past");
    this.track.setAttribute("aria-valuemin", "0");
    this.track.setAttribute("aria-valuemax", "100");
    this.track.append(this.bars, this.handle);
    this.root.append(this.play, this.from, this.track, this.label);
    this.play.addEventListener("click", () => (this.raf ? this.stop() : this.run()));
    this.track.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      this.track.focus({ preventScroll: true });
      this.stop();
      this.track.setPointerCapture(event.pointerId);
      const go = (e: PointerEvent) => {
        const box = this.track.getBoundingClientRect();
        this.set((e.clientX - box.left) / Math.max(1, box.width));
      };
      go(event);
      const done = () => {
        this.track.removeEventListener("pointermove", go);
        this.track.removeEventListener("pointerup", done);
        this.track.removeEventListener("pointercancel", done);
      };
      this.track.addEventListener("pointermove", go);
      this.track.addEventListener("pointerup", done);
      this.track.addEventListener("pointercancel", done);
    });
    this.track.addEventListener("keydown", (event) => {
      const step = { ArrowLeft: -0.02, ArrowRight: 0.02, PageDown: -0.1, PageUp: 0.1, Home: -1, End: 1 }[event.key];
      if (!step) return;
      event.preventDefault();
      event.stopPropagation();
      this.stop();
      this.set(this.at + step);
    });
    this.watcher = new ResizeObserver(() => this.draw());
    this.watcher.observe(this.track);
    this.button();
  }

  /** The moments to show, in any order. */
  setMarks(marks: number[]): void {
    this.marks = marks.filter((m) => m > 0).sort((a, b) => a - b);
    this.end = Date.now();
    this.start = Math.min(this.marks[0] ?? this.end, this.end - 7 * DAY);
    this.root.classList.toggle("off", !this.marks.length);
    this.from.textContent = dayText(this.start);
    this.show();
    this.draw();
  }

  private get time(): number | null {
    return this.at >= 1 ? null : this.start + (this.end - this.start) * this.at;
  }

  private set(at: number): void {
    this.at = Math.min(1, Math.max(0, at));
    // The last stretch is now: nobody can aim at a single pixel.
    if (!this.raf && this.at > 0.994) this.at = 1;
    this.show();
    this.draw();
    this.moved(this.time);
  }

  private show(): void {
    this.handle.style.left = `${this.at * 100}%`;
    const text = this.time === null ? "Today" : dayText(this.time);
    this.label.textContent = text;
    this.track.setAttribute("aria-valuenow", String(Math.round(this.at * 100)));
    this.track.setAttribute("aria-valuetext", text);
  }

  private button(): void {
    const on = this.raf !== 0;
    const label = on ? "Stop" : "Play how it grew";
    this.play.title = label;
    this.play.setAttribute("aria-label", label);
    this.play.replaceChildren(glyph(on ? "stop" : "play", 16));
  }

  private run(): void {
    if (!this.marks.length) return;
    const from = this.at >= 1 ? 0 : this.at;
    const began = performance.now();
    let last = 0;
    // Without movement it still plays, in a few steps.
    const every = animationsOn() ? 32 : 900;
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      if (now - last < every) return;
      last = now;
      const at = from + Math.max(0, now - began) / PLAY_MS;
      if (at >= 1) this.stop();
      this.set(at);
    };
    this.raf = requestAnimationFrame(tick);
    this.button();
  }

  private stop(): void {
    if (!this.raf) return;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.button();
  }

  private draw(): void {
    const { clientWidth: w, clientHeight: h } = this.track;
    const ctx = this.bars.getContext("2d");
    if (!w || !h || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.bars.width !== Math.round(w * dpr)) this.bars.width = Math.round(w * dpr);
    if (this.bars.height !== Math.round(h * dpr)) this.bars.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const many = Math.max(1, Math.floor(w / BAR));
    const bins = new Uint16Array(many);
    for (const m of this.marks) bins[Math.min(many - 1, Math.max(0, Math.floor(((m - this.start) / (this.end - this.start || 1)) * many)))]++;
    const top = Math.max(3, ...bins);
    const colour = getComputedStyle(this.root).color;
    ctx.fillStyle = colour;
    for (let i = 0; i < many; i++) {
      if (!bins[i]) continue;
      const tall = Math.max(3, Math.round(Math.sqrt(bins[i] / top) * (h - 10)));
      ctx.globalAlpha = (i + 0.5) / many <= this.at ? 0.75 : 0.22;
      ctx.fillRect(i * BAR + 1, h - 3 - tall, BAR - 2, tall);
    }
    ctx.globalAlpha = 1;
  }

  destroy(): void {
    this.stop();
    this.watcher.disconnect();
  }
}
