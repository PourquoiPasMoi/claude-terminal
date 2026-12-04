// The side panels are moved by hand: when it is hidden, a pixel Claude pops up at
// its edge, grabs it with both hands and drags it away; when it is shown,
// Claude rises at the window's edge, takes hold of the folded panel and walks
// backwards pulling it out, then lets go and ducks away.

import "./puller.css";
import { mascot } from "./mascot";

const SVG = "http://www.w3.org/2000/svg";
/** Body box (px) of the big Claude. */
const BW = 44;
const BH = 24;

function clamp(t: number): number {
  return Math.max(0, Math.min(1, t));
}
function inOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}
function back(t: number): number {
  const c = 1.7;
  return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2;
}

interface Run {
  stop(): void;
}

const running = new Map<string, Run>();

/** Animate `panel` to shown (`on`) or hidden; its class has already changed. */
export function pullPanel(panel: HTMLElement, on: boolean, side: "left" | "right" = "left"): void {
  running.get(side)?.stop();
  // d: the way the panel opens (+1 the left one, opening to the right).
  const d = side === "left" ? 1 : -1;
  const prop = side === "left" ? "marginLeft" : "marginRight";
  const width =
    parseFloat(getComputedStyle(document.body).getPropertyValue(side === "left" ? "--st-side-w" : "--st-hud-w")) ||
    panel.offsetWidth ||
    (side === "left" ? 248 : 264);
  const style = panel.style;
  style.transition = "none";
  style.visibility = "visible";
  style.opacity = "1";
  style[prop] = on ? `${-width}px` : "0px";
  const box = panel.getBoundingClientRect();
  // The panel's inner edge (the one Claude holds) when fully shown.
  const baseEdge = d > 0 ? box.right + (on ? width : 0) : box.left - (on ? width : 0);
  const y = box.top + Math.min(box.height * 0.42, 260);

  const layer = document.createElement("div");
  layer.className = "pl-layer";
  const arms = document.createElementNS(SVG, "svg");
  arms.setAttribute("class", "pl-arms");
  const armA = document.createElementNS(SVG, "path");
  const armB = document.createElementNS(SVG, "path");
  arms.append(armA, armB);
  const handA = document.createElement("i");
  const handB = document.createElement("i");
  handA.className = handB.className = "pl-hand";
  const body = document.createElement("div");
  body.className = "pl-body";
  body.append(mascot("pl-mascot"));
  layer.append(arms, body, handA, handB);
  document.body.append(layer);

  // Times (ms) of each beat.
  const REACH = 150;
  const GRIP = 230;
  const PULL = 560;
  const END = 720;
  const start = performance.now();
  let frame = 0;

  const finish = () => {
    cancelAnimationFrame(frame);
    layer.remove();
    style.removeProperty("transition");
    style.removeProperty("visibility");
    style.removeProperty("opacity");
    style.removeProperty(d > 0 ? "margin-left" : "margin-right");
    if (running.get(side) === run) running.delete(side);
  };
  const run: Run = { stop: finish };
  running.set(side, run);

  const tick = (now: number) => {
    const t = now - start;
    // How far the panel is out (0 hidden .. 1 shown).
    let out = on ? 0 : 1;
    let tug = 0;
    if (t > GRIP) {
      const q = inOut(clamp((t - GRIP) / (PULL - GRIP)));
      out = on ? q : 1 - q;
    } else if (t > REACH) {
      // A quick tug the other way before the pull: it gets a hold.
      tug = Math.sin(clamp((t - REACH) / (GRIP - REACH)) * Math.PI) * 5 * (on ? -1 : 1);
    }
    const margin = -width * (1 - out) + tug;
    style[prop] = `${margin.toFixed(1)}px`;
    if (!on) style.opacity = String(clamp(out * 3));
    const edge = baseEdge + d * (margin);

    // Claude stands just right of the edge, its hands on it.
    const appear = back(clamp(t / REACH));
    const leave = clamp((t - PULL) / (END - PULL));
    const pulling = t > GRIP && t < PULL;
    const lean = t > REACH && t <= GRIP ? 4 : pulling ? (on ? 6 : -5) : 0;
    const bx = edge + d * (30 + lean);
    const by = y + (1 - appear) * 26 + leave * leave * 40 + (pulling ? -Math.abs(Math.sin(t / 55)) * 3 : 0);
    const reach = clamp(t / REACH);
    const letGo = clamp(leave * 2.5);
    const rest = bx - d * 8;
    const hx = rest - (rest - edge) * reach * (1 - letGo) - d * letGo * 4;
    body.style.transform = `translate(${(bx - BW / 2).toFixed(1)}px, ${(by - BH / 2).toFixed(1)}px) scale(${(d * (0.5 + 0.5 * appear)).toFixed(3)}, ${(0.5 + 0.5 * appear).toFixed(3)})`;
    body.classList.toggle("walking", pulling);
    const hy = [by - 3, by + 6];
    const shoulder = [
      [bx - d * (BW / 2 - 6), by - 2],
      [bx - d * (BW / 2 - 6), by + 5],
    ];
    [handA, handB].forEach((h, i) => {
      h.style.transform = `translate(${(hx - 4).toFixed(1)}px, ${(hy[i] - 4).toFixed(1)}px)`;
    });
    [armA, armB].forEach((a, i) => {
      const [sx, sy] = shoulder[i];
      const mx = (sx + hx) / 2;
      const sag = 3 + (1 - reach) * 4;
      a.setAttribute("d", `M${sx.toFixed(1)} ${sy.toFixed(1)} Q${mx.toFixed(1)} ${(sy + sag).toFixed(1)} ${hx.toFixed(1)} ${hy[i].toFixed(1)}`);
    });
    layer.style.opacity = String(1 - leave);
    layer.classList.toggle("pl-grip", t > REACH && t < PULL);

    if (t >= END) return finish();
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
}
