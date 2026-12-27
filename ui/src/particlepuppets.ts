/**
 * The puppets are drawn in the figure's canvas; here are the buttons over them,
 * so one can be pointed at, tabbed to and opened, and the label that says who
 * it is.
 */
import type { FigureScene, SceneAgent, SceneMarker } from "./particlescene";

const STATUS: Partial<Record<SceneAgent["status"], string>> = { waiting: "waiting", running: "working" };

export class PuppetLayer {
  private readonly el = document.createElement("div");
  private readonly label = document.createElement("div");
  private readonly more = document.createElement("span");
  private readonly buttons = new Map<string, { el: HTMLButtonElement; agent: SceneAgent; at: string }>();
  private pointed: string | null = null;

  constructor() {
    this.el.className = "op-puppets";
    this.label.className = "op-puppet-label";
    this.label.hidden = true;
    this.label.setAttribute("aria-hidden", "true");
    this.more.className = "op-puppet-more";
    this.more.hidden = true;
    this.el.append(this.more, this.label);
  }

  remove(): void {
    this.el.remove();
    for (const button of this.buttons.values()) button.el.remove();
    this.buttons.clear();
    this.pointed = null;
    this.label.hidden = true;
  }

  /** Lie over the figure's box, and keep a button on every puppet. */
  place(box: HTMLElement, canvas: HTMLElement, markers: readonly SceneMarker[], more: FigureScene["more"]): void {
    if (!markers.length && !this.el.isConnected) return;
    // The floating figure sits in a button: these go beside it, not inside.
    const after = canvas.closest("button") ?? box;
    if (this.el.previousElementSibling !== after) after.after(this.el);
    const frame = this.el.offsetParent?.getBoundingClientRect();
    const rect = box.getBoundingClientRect();
    if (!frame || !rect.width || !markers.length) {
      this.remove();
      return;
    }
    const parent = this.el.offsetParent as HTMLElement;
    Object.assign(this.el.style, {
      left: `${Math.round(rect.left - frame.left - parent.clientLeft + parent.scrollLeft)}px`,
      top: `${Math.round(rect.top - frame.top - parent.clientTop + parent.scrollTop)}px`,
      width: `${Math.round(rect.width)}px`,
      height: `${Math.round(rect.height)}px`,
    });

    const seen = new Set<string>();
    for (const marker of markers) {
      const { agent } = marker;
      seen.add(agent.key);
      let button = this.buttons.get(agent.key);
      if (!button) {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "op-puppet";
        const made = { el, agent, at: "" };
        el.addEventListener("click", () => made.agent.open());
        const point = (on: boolean) => () => {
          this.pointed = on ? made.agent.key : this.pointed === made.agent.key ? null : this.pointed;
          this.say();
        };
        el.addEventListener("pointerenter", point(true));
        el.addEventListener("pointerleave", point(false));
        el.addEventListener("focus", point(true));
        el.addEventListener("blur", point(false));
        this.el.insertBefore(el, this.more);
        this.buttons.set(agent.key, (button = made));
      }
      const changed = button.agent !== agent;
      button.agent = agent;
      const at = [marker.left, marker.top, marker.width, marker.height].map(Math.round).join();
      if (at !== button.at) {
        button.at = at;
        const [left, top, width, height] = at.split(",");
        Object.assign(button.el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
      }
      if (changed || !button.el.hasAttribute("aria-label")) {
        button.el.setAttribute("aria-label", `Open agent: ${[agent.name, agent.kind, STATUS[agent.status], agent.doing].filter(Boolean).join(", ")}`);
        if (this.pointed === agent.key) this.say();
      }
    }
    for (const [key, button] of this.buttons) {
      if (seen.has(key)) continue;
      button.el.remove();
      this.buttons.delete(key);
      if (this.pointed === key) {
        this.pointed = null;
        this.say();
      }
    }

    this.more.hidden = !more;
    if (more) {
      const text = `+${more.count}`;
      if (this.more.textContent !== text) {
        this.more.textContent = text;
        this.more.title = `${more.count} more agent${more.count > 1 ? "s" : ""} working`;
      }
      this.more.style.left = `${Math.round(more.left)}px`;
      this.more.style.top = `${Math.round(more.top)}px`;
    }
  }

  private say(): void {
    const button = this.pointed === null ? undefined : this.buttons.get(this.pointed);
    this.label.hidden = !button;
    if (!button) return;
    const { agent, el } = button;
    const line = (tag: string, text: string) => Object.assign(document.createElement(tag), { textContent: text });
    this.label.replaceChildren(
      line("b", agent.name),
      line("span", agent.kind),
      ...(agent.doing || agent.status === "waiting" ? [line("span", agent.status === "waiting" ? "Waiting for you" : agent.doing)] : []),
    );
    const wide = this.label.offsetWidth;
    const room = this.el.clientWidth;
    this.label.style.left = `${Math.max(2, Math.min(room - wide - 2, el.offsetLeft + el.offsetWidth / 2 - wide / 2))}px`;
    this.label.style.top = `${Math.max(2, el.offsetTop - this.label.offsetHeight - 3)}px`;
  }
}
