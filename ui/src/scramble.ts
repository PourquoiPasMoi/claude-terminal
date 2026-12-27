/**
 * Text effects for the chat view, in the spirit of the rain: letters you
 * type flicker through random glyphs before they settle, and Claude's
 * replies are "decoded" onto the screen instead of appearing all at once.
 */

const FALLBACK = "ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄ0123456789<>/*+=";

function pick(glyphs: string): string {
  const set = glyphs.length > 3 ? glyphs : FALLBACK;
  return set[(Math.random() * set.length) | 0];
}

/** Animations are wanted (Settings) and the system doesn't ask for less motion. */
export function animationsOn(): boolean {
  try {
    if (localStorage.getItem("chatFx") === "0") return false;
  } catch {
    /* default */
  }
  return !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

// ---- typing ----------------------------------------------------------------------

const SETTLE_MS = 160;

/**
 * Draws a textarea's text in an overlay so freshly typed characters can
 * scramble for a moment. The textarea keeps working as usual (caret,
 * selection, IME, undo); only its own text is made transparent.
 */
export class TypingFx {
  private mirror: HTMLElement;
  /** Characters still settling: index in the text and when they settle. */
  private hot: { at: number; until: number }[] = [];
  private last = "";
  private frame = 0;

  constructor(
    private input: HTMLTextAreaElement,
    private glyphs: () => string,
    /** Words to mark in the drawn text, and a faint hint after it. */
    private decor?: (text: string) => { marks: { from: number; to: number; kind: string }[]; ghost: string },
    /** Off where typed letters should just appear. */
    private scramble = true,
  ) {
    this.mirror = document.createElement("div");
    this.mirror.className = "ch-mirror";
    this.mirror.setAttribute("aria-hidden", "true");
    input.insertAdjacentElement("afterend", this.mirror);
    input.classList.add("fx");
    input.addEventListener("input", () => this.changed());
    input.addEventListener("scroll", () => (this.mirror.scrollTop = input.scrollTop));
    // Lay the overlay over the text box's own text area (its scrollbar and
    // any margin excluded), or the drawn text wraps at another place than the
    // real text and the caret ends up away from the words.
    new ResizeObserver(() => this.fit()).observe(input);
    this.last = input.value;
    this.draw();
  }

  private fit(): void {
    const m = this.mirror.style;
    m.inset = "auto";
    m.left = `${this.input.offsetLeft}px`;
    m.top = `${this.input.offsetTop}px`;
    m.width = `${this.input.clientWidth}px`;
    m.height = `${this.input.clientHeight}px`;
    this.mirror.scrollTop = this.input.scrollTop;
  }

  /** What `decor` answers has changed: draw again. */
  refresh(): void {
    this.draw();
  }

  /** The text was replaced from code (history, sending): no animation. */
  reset(): void {
    this.hot = [];
    this.last = this.input.value;
    this.draw();
  }

  private changed(): void {
    const now = this.input.value;
    const before = this.last;
    this.last = now;
    if (!this.scramble || !animationsOn()) {
      this.hot = [];
      this.draw();
      return;
    }
    // What was inserted: the part between the common start and end.
    let start = 0;
    while (start < now.length && start < before.length && now[start] === before[start]) start++;
    let endNow = now.length;
    let endBefore = before.length;
    while (endNow > start && endBefore > start && now[endNow - 1] === before[endBefore - 1]) {
      endNow--;
      endBefore--;
    }
    const shift = endNow - start - (endBefore - start);
    this.hot = this.hot
      .filter((h) => h.at < start || h.at >= endBefore)
      .map((h) => (h.at >= endBefore ? { ...h, at: h.at + shift } : h));
    // Only typed characters scramble; a big paste just appears.
    if (endNow - start <= 6) {
      const t = performance.now();
      for (let i = start; i < endNow; i++) if (!/\s/.test(now[i])) this.hot.push({ at: i, until: t + SETTLE_MS });
    }
    this.draw();
    if (this.hot.length && !this.frame) this.frame = requestAnimationFrame(() => this.tick());
  }

  private tick(): void {
    this.frame = 0;
    const t = performance.now();
    this.hot = this.hot.filter((h) => h.until > t);
    this.draw();
    if (this.hot.length) this.frame = requestAnimationFrame(() => this.tick());
  }

  private draw(): void {
    const text = this.input.value;
    const { marks, ghost } = this.decor?.(text) ?? { marks: [], ghost: "" };
    const hot = [...this.hot].sort((a, b) => a.at - b.at);
    // Plain text from `from` to `to`, its fresh letters scrambling.
    let next = 0;
    const run = (from: number, to: number): (string | HTMLElement)[] => {
      const out: (string | HTMLElement)[] = [];
      let at = from;
      while (next < hot.length && hot[next].at < to) {
        const h = hot[next++];
        if (h.at < at || h.at >= text.length) continue;
        out.push(text.slice(at, h.at));
        const span = document.createElement("span");
        span.className = "scr";
        // Same width as the real letter, so the overlay never reflows.
        const c = text[h.at];
        span.textContent = c.charCodeAt(0) > 0x2e80 ? pick(this.glyphs()) : ASCII_GLYPHS[(Math.random() * ASCII_GLYPHS.length) | 0];
        span.dataset.c = c;
        out.push(span);
        at = h.at + 1;
      }
      out.push(text.slice(at, to));
      return out;
    };
    const parts: (string | HTMLElement)[] = [];
    let from = 0;
    for (const mark of marks) {
      if (mark.from < from || mark.to > text.length) continue;
      parts.push(...run(from, mark.from));
      const span = document.createElement("span");
      span.className = `mk-${mark.kind}`;
      span.append(...run(mark.from, mark.to));
      parts.push(span);
      from = mark.to;
    }
    parts.push(...run(from, text.length));
    // A trailing newline needs a character after it to take up a line.
    parts.push("\u200b");
    if (ghost) {
      const faint = document.createElement("span");
      faint.className = "ta-ghost";
      faint.textContent = ghost;
      parts.push(faint);
    }
    this.mirror.replaceChildren(...parts);
    this.fit();
    this.mirror.scrollTop = this.input.scrollTop;
  }
}

// ---- decoding a reply --------------------------------------------------------------

const ASCII_GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#$%&*+=<>/\\|";


import { clack } from "./sound";

/** How a reply is typed out: characters per second, and the longest it may take. */
export interface TypeSpeed {
  cps: number;
  maxSeconds: number;
  /** Make typewriter sounds while typing. */
  sound?: boolean;
}

/** Claude's replies: typed at a readable pace, faster for long ones. */
export const REPLY_SPEED: TypeSpeed = { cps: 70, maxSeconds: 9, sound: true };
/** Your own prompt, echoed into the conversation: quick. */
export const PROMPT_SPEED: TypeSpeed = { cps: 400, maxSeconds: 1.2 };

/**
 * Types out the text inside an element the way the prompt box shows your
 * typing: one character after another, each flickering through random
 * glyphs (with a glow) for a moment before it settles, and a block caret
 * at the end. The text is hidden as soon as this is created; `start()`
 * begins typing, `finish()` shows everything at once.
 */
export class Typer {
  private items: { node: Text; text: string; start: number; noise: HTMLElement }[] = [];
  private total = 0;
  private caret: HTMLElement;
  private frame = 0;
  private began = 0;
  private cps = 0;
  private boost = 1;
  private lastAt = 0;
  private shown = 0;
  private resolve: () => void = () => {};
  readonly done: Promise<void>;
  finished = false;

  constructor(
    private root: HTMLElement,
    private speed: TypeSpeed,
    private step: () => void,
    /** Told the characters as they appear. */
    private typed?: (text: string) => void,
  ) {
    this.done = new Promise((r) => (this.resolve = r));
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    for (const node of nodes) {
      const text = node.data;
      if (!text) continue;
      // Scrambling characters live in a span right after their text, so
      // they can glow like the typed ones in the prompt box.
      const noise = document.createElement("span");
      noise.className = "scr";
      node.after(noise);
      this.items.push({ node, text, start: this.total, noise });
      this.total += text.length;
      node.data = "";
    }
    this.caret = document.createElement("span");
    this.caret.className = "ch-caret";
    this.caret.textContent = "▌";
    root.classList.add("typing");
    if (!this.total) this.finish();
  }

  start(): void {
    if (this.finished || this.began) return;
    this.began = performance.now();
    this.lastAt = this.began;
    this.cps = Math.max(this.speed.cps, this.total / this.speed.maxSeconds);
    this.frame = requestAnimationFrame(() => this.tick());
  }

  /** Something else is waiting to be typed: go faster. */
  hurry(): void {
    this.boost = Math.min(8, this.boost * 2.5);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    cancelAnimationFrame(this.frame);
    for (const item of this.items) {
      item.node.data = item.text;
      item.noise.remove();
    }
    this.caret.remove();
    this.root.classList.remove("typing");
    this.step();
    this.resolve();
  }

  private tick(): void {
    const now = performance.now();
    const before = Math.floor(this.shown);
    this.shown += ((now - this.lastAt) / 1000) * this.cps * this.boost;
    if (this.speed.sound && Math.floor(this.shown) > before && this.shown <= this.total) clack("reply");
    this.lastAt = now;
    if (this.typed) this.tell(before, Math.min(this.total, Math.floor(this.shown)));
    if (this.shown >= this.total + this.window()) {
      this.finish();
      return;
    }
    this.render(Math.floor(this.shown));
    this.step();
    this.frame = requestAnimationFrame(() => this.tick());
  }

  /** Report what appeared between two counts, with a line break where a new block begins. */
  private tell(from: number, to: number): void {
    if (to <= from) return;
    const block = (node: Text) => node.parentElement?.closest("p, li, pre, h1, h2, h3, h4, tr, blockquote, div");
    let text = "";
    this.items.forEach((item, i) => {
      if (item.start >= to || item.start + item.text.length <= from) return;
      if (i && item.start >= from && block(item.node) !== block(this.items[i - 1].node) && !text.endsWith("\n")) text += "\n";
      text += item.text.slice(Math.max(0, from - item.start), to - item.start);
    });
    if (text) this.typed!(text);
  }

  /** How many characters are still flickering: those typed in the last 160 ms. */
  private window(): number {
    return Math.max(1, Math.round(this.cps * this.boost * 0.16));
  }

  private render(typed: number): void {
    const hot = this.window();
    let caretAfter: HTMLElement | null = null;
    for (const item of this.items) {
      const local = typed - item.start;
      if (local <= 0) {
        if (item.node.data) item.node.data = "";
        if (item.noise.textContent) item.noise.textContent = "";
        continue;
      }
      const upto = Math.min(item.text.length, local);
      const settled = Math.max(0, Math.min(upto, local - hot));
      const plain = item.text.slice(0, settled);
      if (item.node.data !== plain) item.node.data = plain;
      let noise = "";
      for (let i = settled; i < upto; i++) {
        const c = item.text[i];
        noise += /\s/.test(c) ? c : ASCII_GLYPHS[(Math.random() * ASCII_GLYPHS.length) | 0];
      }
      item.noise.textContent = noise;
      if (local < item.text.length + 1) caretAfter = item.noise;
    }
    if (caretAfter && this.caret.previousSibling !== caretAfter) caretAfter.after(this.caret);
  }
}

/**
 * Types replies one after another: a new one waits for the one being typed,
 * which speeds up so the conversation never falls behind.
 */
export class TypeQueue {
  private current: Typer | null = null;
  private waiting: Typer[] = [];

  add(typer: Typer): void {
    if (typer.finished) return;
    if (!this.current) {
      this.run(typer);
      return;
    }
    this.waiting.push(typer);
    this.current.hurry();
    for (const t of this.waiting) t.hurry();
  }

  /** Show everything now (switching conversations, sending a new prompt). */
  flush(): void {
    this.current?.finish();
    for (const t of this.waiting.splice(0)) t.finish();
    this.current = null;
  }

  private run(typer: Typer): void {
    this.current = typer;
    typer.start();
    void typer.done.then(() => {
      if (this.current !== typer) return;
      this.current = null;
      const next = this.waiting.shift();
      if (next) this.run(next);
    });
  }
}
