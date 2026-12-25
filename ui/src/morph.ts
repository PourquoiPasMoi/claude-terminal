// Open/close animations: Settings fades in and out; Studio's side panels ease
// in and out from their edge.
// Transform and opacity only, so they stay smooth.

import { animationsOn } from "./scramble";
import { pullPanel } from "./puller";

const SPRING = "cubic-bezier(0.32, 1.25, 0.5, 1)";
const EASE_IN = "cubic-bezier(0.55, 0, 0.75, 0.2)";

/** Centre of the element that opened the panel, relative to the panel. */
function origin(panel: HTMLElement, from: HTMLElement | null): string {
  const r = panel.getBoundingClientRect();
  const b = from?.getBoundingClientRect();
  if (!b || (!b.width && !b.height)) return "50% 50%";
  return `${b.left + b.width / 2 - r.left}px ${b.top + b.height / 2 - r.top}px`;
}

/**
 * Settings (see Settings.animator): the page is there at once and only fades
 * in with a small slide; a tab switched to does the same. Opacity and
 * transform only.
 */
export function settingsAnimator(root: HTMLElement, panel: HTMLElement) {
  let running: Animation[] = [];
  const stop = () => {
    for (const a of running) a.cancel();
    running = [];
  };
  const rise: Keyframe[] = [
    { opacity: 0, transform: "translateY(4px)" },
    { opacity: 1, transform: "none" },
  ];
  return {
    stop,
    open(): void {
      stop();
      if (!animationsOn()) return;
      running = [
        root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: "ease-out" }),
        panel.animate(rise, { duration: 150, easing: "ease-out" }),
      ];
    },
    tab(): void {
      if (!animationsOn()) return;
      panel.querySelector<HTMLElement>(".set-pane:not([hidden])")?.animate(rise, { duration: 150, easing: "ease-out" });
    },
    close(done: () => void): void {
      stop();
      if (!animationsOn()) return done();
      const a = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: "ease-out", fill: "forwards" });
      running = [a];
      a.onfinish = () => {
        if (running[0] !== a) return;
        done();
        stop();
      };
    },
  };
}

/**
 * A small list opening out of the button beside it, or going back into it
 * (`done` is called when it is gone).
 */
export function popFrom(panel: HTMLElement, button: HTMLElement, done?: () => void): void {
  if (!animationsOn()) return done?.();
  panel.style.transformOrigin = origin(panel, button);
  const frames: Keyframe[] = [
    { opacity: 0, transform: "scale(0.92)" },
    { opacity: 1, transform: "none" },
  ];
  const a = done
    ? panel.animate(frames.reverse(), { duration: 150, easing: "ease-in", fill: "forwards" })
    : panel.animate(frames, { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  if (done) a.onfinish = done;
}

/**
 * Studio's side panels: when one is shown or hidden (a body class flips),
 * its contents ease in from the edge while the panel's width slides as before.
 */
export function morphPanels(): void {
  const panels: [string, string, "left" | "right"][] = [
    ["side", "side-on", "left"],
    ["hud", "hud-on", "right"],
  ];
  const state = new Map<string, boolean>();
  for (const [id, cls] of panels) state.set(id, document.body.classList.contains(cls));

  new MutationObserver(() => {
    for (const [id, cls, edge] of panels) {
      const on = document.body.classList.contains(cls);
      if (state.get(id) === on) continue;
      state.set(id, on);
      if (!document.body.classList.contains("st-ready") || !animationsOn()) continue;
      const panel = document.getElementById(id);
      if (!panel) continue;
      if (!document.body.classList.contains("dragging-x")) {
        pullPanel(panel, on, edge);
        continue;
      }
      const push = edge === "left" ? "-24px" : "24px";
      const frames: Keyframe[] = [
        { opacity: 0, transform: `translateX(${push}) scale(0.97)` },
        { opacity: 1, transform: "none" },
      ];
      panel.style.transformOrigin = edge === "left" ? "left center" : "right center";
      panel.animate(on ? frames : [...frames].reverse(), {
        duration: on ? 320 : 200,
        easing: on ? SPRING : EASE_IN,
      });
    }
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
}
