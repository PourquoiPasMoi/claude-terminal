// Liquid "morph" animations for things that open and close: the Settings
// window grows out of the button that opened it (a drop that swells into the
// window, sharpening as it lands) and shrinks back into it; the side panels
// in Studio pour in and out from their edge instead of only sliding.
// Purely visual: open/close logic stays where it is, this only watches the
// `hidden` attribute and plays an animation around it.

import { animationsOn } from "./scramble";

const SPRING = "cubic-bezier(0.32, 1.25, 0.5, 1)";
const EASE_IN = "cubic-bezier(0.55, 0, 0.75, 0.2)";

/** Centre of the element that opened `root`, in `root`'s coordinates. */
function origin(root: HTMLElement, from: HTMLElement | null): [number, number] {
  const r = root.getBoundingClientRect();
  const b = from?.getBoundingClientRect();
  if (!b || (!b.width && !b.height)) return [r.width / 2, r.height / 2];
  return [b.left + b.width / 2 - r.left, b.top + b.height / 2 - r.top];
}

/**
 * Settings (or any overlay toggled with `hidden`): grows from `button` on
 * open, drains back into it on close.
 */
export function morphOverlay(root: HTMLElement, panel: HTMLElement, button: () => HTMLElement | null): void {
  let closing: Animation[] | null = null;
  let quiet = false;

  const open = () => {
    if (!animationsOn()) return;
    const [x, y] = origin(root, button());
    const r = panel.getBoundingClientRect();
    const root0 = root.getBoundingClientRect();
    // The panel's own origin, relative to itself.
    const px = x - (r.left - root0.left);
    const py = y - (r.top - root0.top);
    panel.style.transformOrigin = `${px}px ${py}px`;
    root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: "ease-out" });
    panel.animate(
      [
        { clipPath: `circle(18px at ${px}px ${py}px)`, transform: "scale(0.55)", filter: "blur(14px) saturate(1.6)", opacity: 0.4, borderRadius: "48px" },
        { clipPath: `circle(70% at ${px}px ${py}px)`, filter: "blur(3px) saturate(1.2)", opacity: 1, offset: 0.55 },
        { clipPath: `circle(150% at ${px}px ${py}px)`, transform: "scale(1)", filter: "blur(0) saturate(1)", opacity: 1 },
      ],
      { duration: 560, easing: SPRING },
    );
    // The contents settle a beat later, like liquid catching up.
    const body = panel.querySelector<HTMLElement>(".settings-body") ?? panel;
    body.animate(
      [
        { opacity: 0, transform: "translateY(10px) scale(0.985)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 380, delay: 140, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "backwards" },
    );
  };

  const close = () => {
    if (!animationsOn()) return;
    // Show it again for the length of the animation, then hide for real.
    quiet = true;
    root.hidden = false;
    quiet = false;
    const [x, y] = origin(root, button());
    const r = panel.getBoundingClientRect();
    const root0 = root.getBoundingClientRect();
    const px = x - (r.left - root0.left);
    const py = y - (r.top - root0.top);
    panel.style.transformOrigin = `${px}px ${py}px`;
    const a = panel.animate(
      [
        { clipPath: `circle(150% at ${px}px ${py}px)`, transform: "scale(1)", filter: "blur(0)", opacity: 1 },
        { clipPath: `circle(40% at ${px}px ${py}px)`, filter: "blur(4px)", opacity: 1, offset: 0.5 },
        { clipPath: `circle(14px at ${px}px ${py}px)`, transform: "scale(0.5)", filter: "blur(12px)", opacity: 0 },
      ],
      { duration: 340, easing: EASE_IN, fill: "forwards" },
    );
    const b = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 340, easing: "ease-in", fill: "forwards" });
    closing = [a, b];
    root.style.pointerEvents = "none";
    void a.finished
      .catch(() => undefined)
      .then(() => {
        if (closing?.[0] !== a) return;
        closing = null;
        quiet = true;
        root.hidden = true;
        quiet = false;
        root.style.pointerEvents = "";
        a.cancel();
        b.cancel();
      });
  };

  let wasHidden = root.hidden;
  new MutationObserver(() => {
    if (quiet) return;
    const now = root.hidden;
    if (now === wasHidden) return;
    wasHidden = now;
    if (!now) {
      // Opened again while still closing: stop the close where it is.
      if (closing) {
        for (const c of closing) c.cancel();
        closing = null;
        root.style.pointerEvents = "";
      }
      open();
    } else {
      close();
    }
  }).observe(root, { attributes: true, attributeFilter: ["hidden"] });
}

/**
 * Studio's side panels: when one is shown or hidden (a body class flips),
 * its contents pour in from the edge: a rounded blob that stretches, blurs
 * and then firms up, while the panel's width slides as before.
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
      const hidden = edge === "left" ? "inset(8% 100% 8% 0 round 0 60px 60px 0)" : "inset(8% 0 8% 100% round 60px 0 0 60px)";
      const mid = edge === "left" ? "inset(2% 18% 2% 0 round 0 40px 40px 0)" : "inset(2% 0 2% 18% round 40px 0 0 40px)";
      const shown = "inset(0 0 0 0 round 0)";
      const push = edge === "left" ? "-18px" : "18px";
      const frames: Keyframe[] = [
        { clipPath: hidden, filter: "blur(10px)", transform: `translateX(${push}) scaleY(0.94)` },
        { clipPath: mid, filter: "blur(3px)", transform: "translateX(0) scaleY(1.01)", offset: 0.6 },
        { clipPath: shown, filter: "blur(0)", transform: "none" },
      ];
      panel.style.transformOrigin = edge === "left" ? "left center" : "right center";
      panel.animate(on ? frames : [...frames].reverse(), {
        duration: on ? 520 : 320,
        easing: on ? SPRING : EASE_IN,
      });
    }
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
}
