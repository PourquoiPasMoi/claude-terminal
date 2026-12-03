import { showMenu } from "./menu";
import { pref, prefJson, setPref, setPrefJson } from "./prefs";

/**
 * The right panel's own layout: how tall the operator part is (dragged on
 * the line above the tabs) and which tabs show. Both are kept, and saved
 * with a layout.
 */
export interface HudState {
  /** Height of the operator part in px; null = as tall as its content. */
  top: number | null;
  /** Tabs turned off ("files", "git", "log", "ctx", "vision"). */
  hidden: string[];
  /** The tab shown. */
  tab: string;
}

const TABS: [string, string][] = [
  ["files", "Files"],
  ["plan", "Plan"],
  ["git", "Git"],
  ["log", "Log"],
  ["ctx", "Context"],
  ["vision", "Vision"],
];
const MIN_TOP = 0;
const MIN_LIST = 80;

const el = (id: string) => document.getElementById(id) as HTMLElement;

export class HudLayout {
  private top = el("hud-top");
  private split = el("hud-split");
  private tabs = el("hud-tabs");

  /** Set by main: float Claude over the app (the operator part leaves the panel). */
  floatOperator: (() => void) | null = null;

  constructor(private onResize: () => void) {
    // The Studio design made the operator part shorter: a height saved for
    // the old one would cut it off, so forget it once.
    if (document.body.classList.contains("skin-studio") && pref("hudTopStudio") !== "1") {
      setPref("hudTop", "");
      setPref("hudTopStudio", "1");
    }
    this.applyTop(pref("hudTop") ? Number(pref("hudTop")) : null);
    this.applyTabs();
    this.split.addEventListener("pointerdown", (event) => this.drag(event));
    this.split.addEventListener("dblclick", () => {
      this.applyTop(null);
      setPref("hudTop", "");
    });
    el("tab-more").addEventListener("click", (event) => this.chooseTabs(event));
    this.tabs.addEventListener("contextmenu", (event) => this.chooseTabs(event));
    new ResizeObserver(() => this.clamp()).observe(el("hud"));
  }

  private tabButton(id: string): HTMLButtonElement {
    return el(`tab-${id}`) as HTMLButtonElement;
  }

  private hidden(): string[] {
    return prefJson<string[]>("hudTabsHidden", []);
  }

  private applyTop(px: number | null): void {
    this.top.style.height = px === null ? "" : `${Math.round(px)}px`;
    this.top.classList.toggle("sized", px !== null);
    this.clamp();
  }

  /** Keep room for the tabs' list when the window gets shorter. */
  private clamp(): void {
    if (!this.top.style.height || document.body.classList.contains("hud-no-tabs")) return;
    const hud = el("hud").getBoundingClientRect().height;
    const max = Math.max(MIN_TOP, hud - MIN_LIST - this.tabs.offsetHeight - 40);
    if (this.top.offsetHeight > max) this.top.style.height = `${max}px`;
  }

  private drag(event: PointerEvent): void {
    event.preventDefault();
    this.split.setPointerCapture(event.pointerId);
    document.body.classList.add("dragging", "dragging-y");
    const startY = event.clientY;
    const startH = this.top.getBoundingClientRect().height;
    let height = startH;
    const move = (e: PointerEvent) => {
      height = Math.max(MIN_TOP, startH + e.clientY - startY);
      this.applyTop(height);
    };
    const up = () => {
      document.body.classList.remove("dragging", "dragging-y");
      this.split.removeEventListener("pointermove", move);
      this.split.removeEventListener("pointerup", up);
      this.split.removeEventListener("pointercancel", up);
      setPref("hudTop", String(Math.round(this.top.getBoundingClientRect().height)));
      this.onResize();
    };
    this.split.addEventListener("pointermove", move);
    this.split.addEventListener("pointerup", up);
    this.split.addEventListener("pointercancel", up);
  }

  /** Every tab is turned off: the tools part of the panel is hidden. */
  toolsHidden(): boolean {
    const hidden = this.hidden();
    return TABS.every(([id]) => hidden.includes(id));
  }

  /** Hide the tools part (every tab), or bring back the tabs shown before. */
  setToolsHidden(hide: boolean): void {
    if (hide) {
      setPrefJson("hudTabsBefore", this.hidden());
      setPrefJson("hudTabsHidden", TABS.map(([id]) => id));
    } else {
      const before = prefJson<string[]>("hudTabsBefore", []);
      setPrefJson("hudTabsHidden", TABS.every(([id]) => before.includes(id)) ? [] : before);
    }
    this.applyTabs();
    this.onResize();
  }

  private applyTabs(): void {
    const hidden = this.hidden();
    for (const [id] of TABS) this.tabButton(id).hidden = hidden.includes(id);
    const none = TABS.every(([id]) => hidden.includes(id));
    document.body.classList.toggle("hud-no-tabs", none);
    // The tab on screen was turned off: show the first one left.
    const current = TABS.find(([id]) => this.tabButton(id).getAttribute("aria-selected") === "true")?.[0];
    if (!none && current && hidden.includes(current)) {
      const first = TABS.find(([id]) => !hidden.includes(id));
      if (first) this.tabButton(first[0]).click();
    }
    this.clamp();
  }

  private chooseTabs(event: MouseEvent): void {
    event.preventDefault();
    const hidden = this.hidden();
    showMenu(event, [
      ...TABS.map(([id, label]) => ({
        label: `${hidden.includes(id) ? "  " : "✓ "}${label}`,
        action: () => {
          const now = this.hidden();
          setPrefJson("hudTabsHidden", now.includes(id) ? now.filter((t) => t !== id) : [...now, id]);
          this.applyTabs();
          this.onResize();
        },
      })),
      "-",
      { label: "Hide the tools part", action: () => this.setToolsHidden(true) },
      ...(this.floatOperator && !document.body.classList.contains("op-float")
        ? [{ label: "Float Claude over the app", action: () => this.floatOperator?.() }]
        : []),
      {
        label: "Show all tabs",
        action: () => {
          setPrefJson("hudTabsHidden", []);
          this.applyTabs();
        },
      },
      {
        label: "Operator part: natural height",
        action: () => {
          this.applyTop(null);
          setPref("hudTop", "");
        },
      },
    ]);
  }

  /** For saving with a layout. */
  snapshot(): HudState {
    const tab = TABS.find(([id]) => this.tabButton(id).getAttribute("aria-selected") === "true")?.[0] ?? "files";
    return { top: pref("hudTop") ? Number(pref("hudTop")) : null, hidden: this.hidden(), tab };
  }

  /** Put back a saved layout's panel. */
  apply(state: HudState): void {
    setPrefJson("hudTabsHidden", state.hidden ?? []);
    setPref("hudTop", state.top === null || state.top === undefined ? "" : String(state.top));
    this.applyTop(state.top ?? null);
    if (state.tab && !(state.hidden ?? []).includes(state.tab)) this.tabButton(state.tab)?.click();
    this.applyTabs();
    this.onResize();
  }
}
