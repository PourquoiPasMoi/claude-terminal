// Open/close animations: Settings grows out of the button that opened it and
// shrinks back into it; Studio's side panels ease in and out from their edge.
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
 * Animator for Settings (see Settings.animator): grows from `button` on open
 * and shrinks back into it on close. Only transform and opacity move, so the
 * GPU does the work and it stays smooth on a big window.
 */
export function overlayAnimator(root: HTMLElement, panel: HTMLElement, button: () => HTMLElement | null) {
  let running: Animation[] = [];
  const stop = () => {
    for (const a of running) a.cancel();
    running = [];
  };
  return {
    stop,
    open(): void {
      stop();
      if (!animationsOn()) return;
      panel.style.transformOrigin = origin(panel, button());
      running = [
        root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" }),
        panel.animate(
          [
            { transform: "scale(0.08)", opacity: 0, borderRadius: "40px" },
            { transform: "scale(1.015)", opacity: 1, offset: 0.7 },
            { transform: "scale(1)", opacity: 1 },
          ],
          { duration: 380, easing: SPRING },
        ),
      ];
    },
    close(done: () => void): void {
      stop();
      if (!animationsOn()) return done();
      panel.style.transformOrigin = origin(panel, button());
      const a = panel.animate(
        [
          { transform: "scale(1)", opacity: 1 },
          { transform: "scale(0.08)", opacity: 0, borderRadius: "40px" },
        ],
        { duration: 220, easing: EASE_IN, fill: "forwards" },
      );
      const b = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: "ease-in", fill: "forwards" });
      running = [a, b];
      a.onfinish = () => {
        if (running[0] !== a) return;
        done();
        stop();
      };
    },
  };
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
