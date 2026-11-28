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
  ) {
    this.mirror = document.createElement("div");
    this.mirror.className = "ch-mirror";
    this.mirror.setAttribute("aria-hidden", "true");
    input.insertAdjacentElement("afterend", this.mirror);
    input.classList.add("fx");
    input.addEventListener("input", () => this.changed());
    input.addEventListener("scroll", () => (this.mirror.scrollTop = input.scrollTop));
    this.last = input.value;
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
    if (!animationsOn()) {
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
    if (!this.hot.length) {
      // A trailing newline needs a character after it to take up a line.
      this.mirror.textContent = text + "​";
      this.mirror.scrollTop = this.input.scrollTop;
      return;
    }
    const hot = [...this.hot].sort((a, b) => a.at - b.at);
    const parts: (string | HTMLElement)[] = [];
    let from = 0;
    for (const h of hot) {
      if (h.at < from || h.at >= text.length) continue;
      parts.push(text.slice(from, h.at));
      const span = document.createElement("span");
      span.className = "scr";
      // Same width as the real letter, so the overlay never reflows.
      const c = text[h.at];
      span.textContent = c.charCodeAt(0) > 0x2e80 ? pick(this.glyphs()) : ASCII_GLYPHS[(Math.random() * ASCII_GLYPHS.length) | 0];
      span.dataset.c = text[h.at];
      parts.push(span);
      from = h.at + 1;
    }
    parts.push(text.slice(from) + "​");
    this.mirror.replaceChildren(...parts);
    this.mirror.scrollTop = this.input.scrollTop;
  }
}

// ---- decoding a reply --------------------------------------------------------------

const ASCII_GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#$%&*+=<>/\\|";

/**
 * Reveal the text inside `root` from start to end, with a few scrambled
 * characters running ahead of the settled ones. Returns a function that
 * finishes it at once. `step` is called on every frame (to keep scrolling).
 */
export function decode(root: HTMLElement, step: () => void): () => void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; text: string; start: number }[] = [];
  let total = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    const text = node.data;
    if (!text) continue;
    nodes.push({ node, text, start: total });
    total += text.length;
    node.data = "";
  }
  root.classList.add("decoding");
  if (!total) {
    root.classList.remove("decoding");
    return () => {};
  }
  // About 1.5 ms per character, between a quarter second and two seconds.
  const duration = Math.min(2000, Math.max(250, total * 1.5 + 200));
  const tail = 5;
  const began = performance.now();
  let frame = 0;
  let done = false;

  const render = (shown: number) => {
    for (const item of nodes) {
      const local = shown - item.start;
      if (local <= 0) {
        if (item.node.data) item.node.data = "";
        continue;
      }
      if (local >= item.text.length + tail) {
        if (item.node.data !== item.text) item.node.data = item.text;
        continue;
      }
      const settled = item.text.slice(0, Math.max(0, Math.min(item.text.length, local - tail)));
      let noise = "";
      for (let i = settled.length; i < Math.min(item.text.length, local); i++) {
        const c = item.text[i];
        noise += /\s/.test(c) ? c : ASCII_GLYPHS[(Math.random() * ASCII_GLYPHS.length) | 0];
      }
      item.node.data = settled + noise;
    }
  };

  const finish = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(frame);
    for (const item of nodes) item.node.data = item.text;
    root.classList.remove("decoding");
    step();
  };

  const tick = () => {
    const share = (performance.now() - began) / duration;
    if (share >= 1) {
      finish();
      return;
    }
    // Ease out: fast at first, settling at the end.
    const eased = 1 - (1 - share) ** 2;
    render(Math.floor(eased * (total + tail)));
    step();
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return finish;
}
