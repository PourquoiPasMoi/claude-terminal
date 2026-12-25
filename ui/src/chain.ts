/**
 * Claude's work between two messages, as a thought chain: steps on a rail,
 * each with its state and a title that folds it, and under it one row per
 * call on a thin tree. What a row holds is built when it is first opened, and
 * only what is at work animates.
 */

import "./chain.css";
import { chevron, glyph } from "./icons";

export type StepState = "active" | "done" | "failed" | "pending" | "waiting";

/** A step Claude has moved on from stays open this long before it folds. */
const FOLD_AFTER = 1600;
const STEP_MS = 220;
const ROW_MS = 140;
const STAGGER_MS = 65;

/** Show tool details (commands, diffs, output) unfolded (Settings). */
export function detailsShown(): boolean {
  try {
    return localStorage.getItem("chatDetails") === "1";
  } catch {
    return false;
  }
}

const calm = () => document.body.classList.contains("ic-calm") || matchMedia("(prefers-reduced-motion: reduce)").matches;

const WORDS: Record<StepState, string> = { active: "In progress", done: "Done", failed: "Failed", pending: "Not finished", waiting: "Waiting for you" };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Open or close a box, sliding its height and opacity. */
function fold(box: HTMLElement, open: boolean, ms: number, moving: boolean): void {
  box.getAnimations().forEach((animation) => animation.cancel());
  if (!moving || calm() || !box.isConnected) {
    box.hidden = !open;
    return;
  }
  box.hidden = false;
  const full = { height: `${box.scrollHeight}px`, opacity: 1 };
  const none = { height: "0px", opacity: 0 };
  const animation = box.animate(open ? [none, full] : [full, none], { duration: ms, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
  animation.onfinish = () => (box.hidden = !open);
}

const steps = new WeakMap<Element, Step>();
const rows = new WeakMap<Element, Row>();

export const stepOf = (node: Element | null | undefined): Step | undefined => (node ? steps.get(node) : undefined);
export const rowOf = (node: Element | null | undefined): Row | undefined => (node ? rows.get(node) : undefined);

/** The chain at the end of the conversation, or a new one after a message. */
export function chainIn(list: HTMLElement): HTMLElement {
  const last = list.lastElementChild;
  if (last instanceof HTMLElement && last.classList.contains("tc")) return last;
  const chain = el("div", "tc");
  list.append(chain);
  return chain;
}

/** Take a step off its chain, and the chain with it once that is empty. */
export function removeStep(step: HTMLElement): void {
  const chain = step.parentElement;
  step.remove();
  if (chain?.classList.contains("tc") && !chain.childElementCount) chain.remove();
}

// ---- a step ---------------------------------------------------------------------------------

export class Step {
  readonly el = el("div", "tc-step");
  /** The calls, folded with the step. */
  readonly body = el("div", "tc-tree");
  /** Stays in sight when the step is folded: pictures. */
  readonly after = el("div", "tc-after");
  /** Beside the title: what kind of agent, or that it is at work. */
  readonly tag = el("span", "tc-tag");
  /** Under the title: time and tokens. */
  readonly meta = el("div", "tc-meta");
  /** The end of the title row, for a button. */
  readonly tools = el("span", "tc-tools");
  readonly title = el("span", "tc-title");
  /** Called when the step opens. */
  opened: (() => void) | null = null;

  private icon = el("span", "tc-icon");
  private note = el("span", "tc-note");
  private content = el("div", "tc-fold");
  private toggle: HTMLButtonElement;
  private arrow = chevron(false);
  private state: StepState | "" = "";
  private open = false;
  /** The owner opened or closed it: it is left that way. */
  private chosen = false;
  private folding = 0;

  /** With `onTitle`, a click on the title does that and only the arrow folds. */
  constructor(onTitle?: () => void) {
    steps.set(this.el, this);
    const rail = el("div", "tc-rail");
    rail.append(this.icon, el("span", "tc-line"));

    const head = el("div", "tc-head");
    this.toggle = el("button", "tc-toggle");
    this.toggle.type = "button";
    this.toggle.setAttribute("aria-expanded", "false");
    this.toggle.addEventListener("click", () => {
      this.chosen = true;
      window.clearTimeout(this.folding);
      this.setOpen(!this.open, true);
    });
    if (onTitle) {
      const name = el("button", "tc-name");
      name.type = "button";
      name.title = "Open what it is doing";
      name.append(this.title);
      name.addEventListener("click", onTitle);
      this.toggle.append(this.arrow);
      this.toggle.setAttribute("aria-label", "Show or hide its last steps");
      head.append(name, this.toggle);
    } else {
      this.toggle.classList.add("tc-name");
      this.toggle.append(this.title, this.note, this.arrow);
      head.append(this.toggle);
    }
    head.append(this.tag, this.tools);

    this.content.hidden = true;
    this.content.append(this.body);
    this.meta.hidden = true;
    this.tag.hidden = true;

    const main = el("div", "tc-main");
    main.append(head, this.meta, this.content, this.after);
    this.el.append(rail, main);
  }

  get isOpen(): boolean {
    return this.open;
  }

  setState(state: StepState): void {
    if (state === this.state) return;
    this.state = state;
    this.el.dataset.state = state;
    this.icon.setAttribute("role", "img");
    this.icon.setAttribute("aria-label", WORDS[state]);
    this.icon.title = WORDS[state];
    const mark = state === "done" ? "check" : state === "failed" ? "close" : state === "waiting" ? "clock" : "";
    this.icon.replaceChildren(...(mark ? [glyph(mark, 10)] : []));
  }

  setTitle(text: string, note = ""): void {
    this.title.textContent = text;
    this.title.title = text;
    this.note.textContent = note;
  }

  /** Open or fold by itself; `later` leaves it in sight for a moment first. */
  auto(open: boolean, later = false): void {
    if (this.chosen) return;
    window.clearTimeout(this.folding);
    if (open) this.setOpen(true, false);
    else if (later && this.open) this.folding = window.setTimeout(() => this.setOpen(false, true), FOLD_AFTER);
    else this.setOpen(false, false);
  }

  private setOpen(open: boolean, moving: boolean): void {
    if (open === this.open) return;
    this.open = open;
    this.el.classList.toggle("open", open);
    this.toggle.setAttribute("aria-expanded", String(open));
    this.arrow.classList.toggle("open", open);
    if (open) this.opened?.();
    fold(this.content, open, STEP_MS, moving);
  }
}

// ---- a call: one row on the tree ------------------------------------------------------------

export interface RowSpec {
  /** What kind of call, for the summary of its step. */
  tool: string;
  label: string;
  icon: string;
  /** A command or pattern, shown in the code face. */
  pill?: string;
  detail?: string;
  file?: { path: string; open(): void };
  title?: string;
}

const SVG = "http://www.w3.org/2000/svg";

/** One drawing for the trunk, the elbow and the branch, so the joints do not step. */
function rail(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "tc-tie");
  svg.setAttribute("width", "28");
  svg.setAttribute("height", "100%");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML =
    '<path class="tc-up" d="M12.5 -10V0"/><path d="M12.5 0V10Q12.5 16 18.5 16H28"/><line class="tc-go" x1="12.5" y1="10" x2="12.5" y2="100%"/>';
  return svg;
}

export class Row {
  readonly el = el("div", "tc-row");
  private head = el("div", "tc-row-head");
  private toggle = el("button", "tc-toggle");
  private ico = el("span", "tc-ico");
  private counts = el("span", "tc-counts");
  private note = el("span", "tc-figure");
  private box = el("div", "tc-fold");
  private body = el("div", "tc-body");
  private make: (() => Node[]) | null = null;
  private built = false;
  private open = false;
  private running = false;

  constructor(readonly spec: RowSpec) {
    rows.set(this.el, this);
    this.el.dataset.tool = spec.tool;
    if (spec.file) this.el.dataset.path = spec.file.path;

    this.toggle.type = "button";
    this.toggle.disabled = true;
    this.toggle.append(el("span", "tc-label", spec.label));
    if (spec.pill) this.toggle.append(el("span", "tc-pill", spec.pill));
    else if (spec.detail) this.toggle.append(el("span", "tc-detail", spec.detail));
    if (spec.title) this.toggle.title = spec.title;
    this.head.append(this.ico, this.toggle);

    if (spec.file) {
      const file = spec.file;
      const badge = el("button", "tc-file ch-open");
      badge.type = "button";
      badge.title = `${file.path}\nOpen the file`;
      const well = el("span", "tc-well");
      well.append(glyph("file", 13));
      badge.append(well, el("span", "tc-file-name", file.path.split(/[\\/]/).filter(Boolean).pop() ?? file.path));
      badge.addEventListener("click", (event) => {
        event.stopPropagation();
        file.open();
      });
      this.head.append(badge);
    }

    const arrow = el("span", "tc-chev");
    arrow.append(chevron(false, 11));
    this.head.append(this.counts, this.note, arrow);
    this.head.addEventListener("click", () => {
      if (this.make) this.setOpen(!this.open, true);
    });

    this.box.hidden = true;
    this.box.append(this.body);
    this.el.append(rail(), this.head, this.box);
    this.drawIcon();
  }

  /** Slide in, a moment after the row before it. */
  enter(place: number): void {
    this.el.classList.add("tc-new");
    this.el.style.animationDelay = `${Math.min(place, 6) * STAGGER_MS}ms`;
    this.el.addEventListener("animationend", () => this.el.classList.remove("tc-new"), { once: true });
  }

  setRunning(running: boolean): void {
    if (running === this.running) return;
    this.running = running;
    this.el.classList.toggle("running", running);
    this.drawIcon();
  }

  private drawIcon(): void {
    this.ico.replaceChildren(this.running ? el("span", "tc-spin") : glyph(this.spec.icon, 14));
  }

  setCounts(added: number, removed: number): void {
    this.counts.replaceChildren();
    if (added) this.counts.append(el("span", "add", `+${added}`));
    if (removed) this.counts.append(el("span", "del", `−${removed}`));
  }

  /** A faint figure after the content: seconds, lines read. */
  setNote(text: string): void {
    this.note.textContent = text;
  }

  /** What the row unfolds to; it is built the first time that is seen. */
  content(make: (() => Node[]) | null): void {
    this.make = make;
    this.toggle.disabled = !make;
    this.el.classList.toggle("folds", !!make);
    if (make) this.toggle.setAttribute("aria-expanded", String(this.open));
    else this.toggle.removeAttribute("aria-expanded");
    if (this.open) this.build();
    else this.built = false;
  }

  private build(): void {
    this.body.replaceChildren(...(this.make?.() ?? []));
    this.built = true;
  }

  setOpen(open: boolean, moving = false): void {
    if (open === this.open || (open && !this.make)) return;
    this.open = open;
    if (open && !this.built) this.build();
    this.el.classList.toggle("open", open);
    this.toggle.setAttribute("aria-expanded", String(open));
    this.head.querySelector(".ic-chevron")?.classList.toggle("open", open);
    fold(this.box, open, ROW_MS, moving);
    // A thought is opened at its end, where it arrived.
    if (open) this.body.querySelectorAll<HTMLElement>(".tc-thought-text").forEach((text) => (text.scrollTop = text.scrollHeight));
  }
}
