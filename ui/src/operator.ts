import { showMenu } from "./menu";
import { pref, prefJson, setPref, setPrefJson } from "./prefs";

/**
 * The operator part of the right panel can float: the pixel Claude leaves
 * the panel and sits over the app, where it can be dragged anywhere and
 * stays where it is dropped. A click opens a speech bubble with the
 * operator details (status, uptime, prompts, tools, context, plan limits,
 * cost). The panel's own elements are moved, not copied, so everything
 * keeps updating as before.
 */
export interface OperatorState {
  float: boolean;
  side: "left" | "right";
  /** Height of the figure's top edge, as a share of the window height. */
  y: number;
  /** Left edge, as a share of the window width; missing: against `side`. */
  x?: number;
}

export interface OperatorHost {
  /** The panels changed size: refit the terminals. */
  resized(): void;
  toolsHidden(): boolean;
  setToolsHidden(hidden: boolean): void;
}

const EDGE = 14;
const GAP = 10;
const DRAG_SLOP = 4;
const TAIL_MIN = 18;
const DEFAULT: OperatorState = { float: false, side: "right", y: 0.7 };

const el = (id: string) => document.getElementById(id) as HTMLElement;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class OperatorDock {
  private root = el("op-float");
  private bubble = el("op-bubble");
  private mascot = el("op-mascot");
  private top = el("hud-top");
  private canvas = el("entity");
  private hud = el("hud");
  private state: OperatorState;
  private isOpen = false;
  /** Where the figure is on screen now (its top-left corner). */
  private x = 0;
  private y = 0;

  constructor(private host: OperatorHost) {
    this.state = { ...DEFAULT, ...prefJson<Partial<OperatorState>>("opPos", {}), float: pref("opFloat") === "1" };
    el("op-pop").addEventListener("click", () => this.setFloat(true));
    el("op-dock").addEventListener("click", () => this.setFloat(false));
    el("op-tools").addEventListener("click", () => this.toggleTools());
    this.mascot.addEventListener("pointerdown", (e) => this.press(e));
    // Keyboard: Enter / Space on the figure opens the details.
    this.mascot.addEventListener("click", (e) => {
      if (e.detail === 0) this.toggle();
    });
    this.mascot.addEventListener("dblclick", () => this.setFloat(false));
    this.mascot.addEventListener("contextmenu", (e) => this.menu(e));
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (this.isOpen && !this.root.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".ctx-menu")) this.toggle(false);
      },
      true,
    );
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.isOpen) this.toggle(false);
    });
    window.addEventListener("resize", () => this.floating && this.place());
    // The details change height as they update (limits arrive, status wraps): keep the bubble on screen.
    new ResizeObserver(() => this.isOpen && this.placeBubble()).observe(this.bubble);
    // The link state (LINKED / NO LINK / DEMO) is shown in the bubble too.
    const link = el("hud-link");
    const opLink = el("op-link");
    const copyLink = () => {
      opLink.textContent = link.textContent;
      opLink.classList.toggle("on", link.classList.contains("on"));
    };
    new MutationObserver(copyLink).observe(link, { childList: true, characterData: true, subtree: true, attributes: true });
    copyLink();
    // At start-up the terminals don't exist yet: no refit.
    if (this.state.float) this.setFloat(true, false, false);
  }

  get floating(): boolean {
    return this.state.float;
  }

  /** For saving with a layout. */
  snapshot(): OperatorState {
    return { ...this.state };
  }

  /** Put back a saved layout's operator. */
  apply(state: OperatorState | undefined): void {
    const next = { ...DEFAULT, ...(state ?? {}) };
    this.state = { ...next, float: this.state.float };
    setPrefJson("opPos", { side: next.side, y: next.y, x: next.x });
    this.setFloat(next.float);
  }

  /** Float Claude over the app, or put it back in the right panel. */
  setFloat(on: boolean, save = true, refit = true): void {
    this.state = { ...this.state, float: on };
    if (save) setPref("opFloat", on ? "1" : "");
    document.body.classList.toggle("op-float", on);
    if (on) {
      this.mascot.append(this.canvas);
      this.bubble.append(this.top);
      this.root.hidden = false;
      this.place();
      this.root.classList.remove("arrive");
      void this.root.offsetWidth;
      this.root.classList.add("arrive");
    } else {
      this.toggle(false);
      this.top.prepend(this.canvas);
      this.hud.querySelector(".hud-head")!.after(this.top);
      this.root.hidden = true;
    }
    if (refit) this.host.resized();
  }

  /** Open or close the details bubble. */
  toggle(open = !this.isOpen): void {
    if (open === this.isOpen || (open && !this.floating)) return;
    this.isOpen = open;
    if (open) this.placeBubble();
    this.root.classList.toggle("open", open);
    this.mascot.setAttribute("aria-expanded", String(open));
  }

  private toggleTools(): void {
    this.host.setToolsHidden(!this.host.toolsHidden());
    this.host.resized();
  }

  private menu(event: MouseEvent): void {
    event.preventDefault();
    showMenu(event, [
      { label: this.isOpen ? "Hide the details" : "Show the details", action: () => this.toggle() },
      { label: this.host.toolsHidden() ? "Show the tools panel" : "Hide the tools panel", action: () => this.toggleTools() },
      "-",
      { label: "Put Claude back in the panel", action: () => this.setFloat(false) },
    ]);
  }

  // ---- position ------------------------------------------------------------

  private get size(): [number, number] {
    const box = this.mascot.getBoundingClientRect();
    return [box.width || 180, box.height || 100];
  }

  /** The top of the area the figure may use (under the title bar). */
  private get minY(): number {
    return (document.getElementById("titlebar")?.getBoundingClientRect().bottom ?? 0) + 8;
  }

  /** Put the figure at its saved side and height. */
  private place(): void {
    const [w, h] = this.size;
    const edge = this.state.side === "left" ? EDGE : window.innerWidth - w - EDGE;
    this.x = this.state.x === undefined ? edge : clamp(this.state.x * window.innerWidth, 4, window.innerWidth - w - 4);
    this.y = clamp(this.state.y * window.innerHeight, this.minY, window.innerHeight - h - EDGE);
    this.moveTo(this.x, this.y);
  }

  private moveTo(x: number, y: number): void {
    this.root.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    if (this.isOpen) this.placeBubble();
  }

  /** Open the bubble on the side with room, kept inside the window, its tail pointing at Claude. */
  private placeBubble(): void {
    const [w, h] = this.size;
    const left = this.x + w / 2 < window.innerWidth / 2;
    this.root.classList.toggle("on-left", left);
    const bh = this.bubble.offsetHeight;
    const wanted = h / 2 - bh / 2;
    const top = clamp(wanted, this.minY - this.y, window.innerHeight - EDGE - this.y - bh);
    this.bubble.style.top = `${Math.round(top)}px`;
    const tail = clamp(h / 2 - top, TAIL_MIN, Math.max(TAIL_MIN, bh - TAIL_MIN));
    this.bubble.style.setProperty("--tail-y", `${Math.round(tail)}px`);
    // A narrow window: the bubble must not run off the far side either.
    const room = left ? window.innerWidth - (this.x + w + GAP) - EDGE : this.x - GAP - EDGE;
    this.bubble.style.maxWidth = `${Math.max(220, room)}px`;
  }

  /** Press on the figure: a click opens the details, a drag moves it. */
  private press(event: PointerEvent): void {
    if (event.button !== 0) return;
    event.preventDefault();
    this.mascot.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const fromX = this.x;
    const fromY = this.y;
    let dragging = false;
    const move = (e: PointerEvent) => {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!dragging && Math.hypot(dx, dy) < DRAG_SLOP) return;
      if (!dragging) {
        dragging = true;
        this.root.classList.add("dragging");
      }
      const [w, h] = this.size;
      this.x = clamp(fromX + dx, 0, window.innerWidth - w);
      this.y = clamp(fromY + dy, this.minY, window.innerHeight - h - 4);
      this.moveTo(this.x, this.y);
    };
    const up = () => {
      this.mascot.removeEventListener("pointermove", move);
      this.mascot.removeEventListener("pointerup", up);
      this.mascot.removeEventListener("pointercancel", up);
      if (!dragging) {
        this.toggle();
        return;
      }
      this.root.classList.remove("dragging");
      // It stays where it was dropped (only kept inside the window).
      const [w] = this.size;
      const side = this.x + w / 2 < window.innerWidth / 2 ? "left" : "right";
      this.state = { ...this.state, side, x: this.x / window.innerWidth, y: this.y / window.innerHeight };
      setPrefJson("opPos", { side, x: this.state.x, y: this.state.y });
      this.place();
    };
    this.mascot.addEventListener("pointermove", move);
    this.mascot.addEventListener("pointerup", up);
    this.mascot.addEventListener("pointercancel", up);
  }
}
