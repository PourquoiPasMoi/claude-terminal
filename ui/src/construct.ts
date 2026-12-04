// Settings is built in front of you by a swarm of little pixel Claudes.
// When it opens, and on every tab you move to, they fly out and share the
// work like a crew on a building site:
//   - surveyors run around each part and draw its outline,
//   - builders lay the part's block, row after row, from the bottom up,
//   - writers walk along the lines and write the content in,
//   - the linker strings a thread from part to part, tying them together.
// Each part goes through those steps in turn, so many parts are worked on at
// once. Nothing is blocked: everything stays clickable, a click on a part
// that is not built yet shows it at once, and scrolling or searching finishes
// the job.

import "./construct.css";
import { mascot } from "./mascot";
import { animationsOn } from "./scramble";

type Role = "survey" | "build" | "write" | "link";

/** What happens to a part, in order. */
const enum Stage {
  Survey,
  Surveying,
  Build,
  Building,
  Write,
  Writing,
  Done,
}

interface Part {
  el: HTMLElement;
  rect: DOMRect;
  plate: HTMLElement;
  edge: SVGRectElement;
  fill: HTMLElement;
  stage: Stage;
}

interface Thread {
  from: Part;
  to: Part;
  path: SVGPathElement;
  started: boolean;
}

interface Worker {
  role: Role;
  el: HTMLElement;
  x: number;
  y: number;
  vx: number;
  vy: number;
  tx: number;
  ty: number;
  facing: number;
  /** Seconds before it may set off (they leave the door one by one). */
  delay: number;
  part: Part | null;
  thread: Thread | null;
  working: boolean;
  start: number;
  span: number;
  /** A spot to drift around while there is nothing to do. */
  roam: number;
  dust: number;
}

const CREW: Role[] = [
  "survey", "survey", "survey",
  "build", "build", "build", "build",
  "write", "write", "write", "write",
  "link", "link",
];
/** Where a worker's feet are in its 22×12 px box. */
const FOOT_X = 11;
const FOOT_Y = 10;
/** A part taller than this is split into its own parts. */
const TALL = 200;
/** At most this many parts are built; the rest just appear. */
const MOST = 24;
const SVG = "http://www.w3.org/2000/svg";

function seen(el: HTMLElement): boolean {
  if (el.hidden) return false;
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}

/** The parts of `root` worth building one by one, in reading order. */
function parts(root: HTMLElement, depth = 0): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const child of root.children) {
    if (!(child instanceof HTMLElement) || !seen(child)) continue;
    if (depth < 2 && child.getBoundingClientRect().height > TALL && child.children.length > 1) {
      out.push(...parts(child, depth + 1));
    } else out.push(child);
  }
  return out;
}

/** A point `p` (0..1) of the way round a box, clockwise from its top left. */
function around(r: DOMRect, p: number): [number, number] {
  const total = 2 * (r.width + r.height);
  let d = p * total;
  if (d < r.width) return [r.left + d, r.top];
  d -= r.width;
  if (d < r.height) return [r.right, r.top + d];
  d -= r.height;
  if (d < r.width) return [r.right - d, r.bottom];
  d -= r.width;
  return [r.left, r.bottom - d];
}

function rows(r: DOMRect): number {
  return Math.max(1, Math.min(5, Math.round(r.height / 26)));
}

export class Swarm {
  private layer: HTMLElement;
  private threads: SVGSVGElement;
  private crew: Worker[] = [];
  private list: Part[] = [];
  private links: Thread[] = [];
  private frame = 0;
  private last = 0;
  private home = { x: 0, y: 0 };
  private leaving = false;
  private scrollAt = 0;

  constructor(
    panel: HTMLElement,
    private scroller: HTMLElement,
  ) {
    this.layer = document.createElement("div");
    this.layer.className = "cx-layer";
    this.threads = document.createElementNS(SVG, "svg");
    this.threads.setAttribute("class", "cx-threads");
    this.layer.append(this.threads);
    document.body.append(this.layer);

    // A part that is not built yet still takes a click: it shows at once.
    const reveal = (e: Event) => {
      const hit = (e.target as Element | null)?.closest<HTMLElement>(".cx-wait, .cx-writing");
      if (hit) this.show(hit);
    };
    panel.addEventListener("pointerdown", reveal, true);
    panel.addEventListener("focusin", reveal);
    // The outlines sit where the parts were: once the page moves, finish.
    scroller.addEventListener(
      "scroll",
      () => {
        if (this.list.length && Math.abs(scroller.scrollTop - this.scrollAt) > 2) this.finish();
      },
      { passive: true },
    );
    panel.querySelector("#set-search")?.addEventListener("input", () => this.finish());
    window.addEventListener("resize", () => this.finish());
  }

  /** Build these areas, the crew setting off from `from` (a point on screen) when it is not out yet. */
  build(areas: HTMLElement[], from?: { x: number; y: number }): void {
    this.clear();
    if (!animationsOn()) return;
    this.scrollAt = this.scroller.scrollTop;
    const view = this.scroller.getBoundingClientRect();
    const els: HTMLElement[] = [];
    for (const area of areas) {
      const inMain = !!area.closest("#set-main");
      for (const el of area.classList.contains("set-pane") ? parts(area) : [area]) {
        const r = el.getBoundingClientRect();
        if (!inMain || (r.bottom > view.top && r.top < view.bottom)) els.push(el);
      }
    }
    if (!els.length) return;
    els.splice(MOST);

    for (const [i, el] of els.entries()) {
      const rect = el.getBoundingClientRect();
      el.classList.add("cx-wait");
      const plate = document.createElement("div");
      plate.className = "cx-plate";
      Object.assign(plate.style, {
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      const fill = document.createElement("div");
      fill.className = "cx-fill";
      const svg = document.createElementNS(SVG, "svg");
      svg.setAttribute("class", "cx-edge");
      const edge = document.createElementNS(SVG, "rect");
      edge.setAttribute("x", "0.5");
      edge.setAttribute("y", "0.5");
      edge.setAttribute("width", String(Math.max(1, rect.width - 1)));
      edge.setAttribute("height", String(Math.max(1, rect.height - 1)));
      edge.setAttribute("rx", "6");
      edge.setAttribute("pathLength", "1");
      svg.append(edge);
      plate.append(fill, svg);
      this.layer.append(plate);
      const part: Part = { el, rect, plate, edge, fill, stage: Stage.Survey };
      this.list.push(part);
      if (i > 0) this.thread(this.list[i - 1], part);
    }

    const first = this.list[0].rect;
    this.home = from ?? { x: first.left - 30, y: first.top - 20 };
    this.leaving = false;
    if (!this.crew.length) this.hire();
    else for (const w of this.crew) w.el.classList.remove("cx-gone");
    if (!this.frame) {
      this.last = performance.now();
      this.frame = requestAnimationFrame((t) => this.tick(t));
    }
  }

  /** Show everything at once; the crew heads home. */
  finish(): void {
    if (!this.list.length) return;
    this.clear();
    this.goHome();
  }

  /** Stop at once: Settings is closing. */
  stop(): void {
    this.clear();
    for (const w of this.crew) w.el.remove();
    this.crew = [];
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private hire(): void {
    CREW.forEach((role, i) => {
      const el = document.createElement("div");
      el.className = `cx-worker cx-${role}`;
      el.append(mascot("cx-mascot"));
      const hat = document.createElement("i");
      hat.className = "cx-hat";
      el.append(hat);
      this.layer.append(el);
      this.crew.push({
        role,
        el,
        x: this.home.x,
        y: this.home.y,
        vx: (Math.random() - 0.5) * 600,
        vy: -400 - Math.random() * 300,
        tx: this.home.x,
        ty: this.home.y,
        facing: 1,
        delay: i * 0.015,
        part: null,
        thread: null,
        working: false,
        start: 0,
        span: 0,
        roam: Math.random() * Math.PI * 2,
        dust: 0,
      });
    });
  }

  private thread(from: Part, to: Part): void {
    const path = document.createElementNS(SVG, "path");
    const gx = Math.min(from.rect.left, to.rect.left) - 7;
    const a = [from.rect.left, from.rect.top + Math.min(14, from.rect.height / 2)];
    const b = [to.rect.left, to.rect.top + Math.min(14, to.rect.height / 2)];
    path.setAttribute("d", `M${a[0]} ${a[1]} C${gx - 10} ${a[1]} ${gx - 10} ${b[1]} ${b[0]} ${b[1]}`);
    path.setAttribute("pathLength", "1");
    path.setAttribute("class", "cx-thread");
    this.threads.append(path);
    this.links.push({ from, to, path, started: false });
  }

  /** Put every part as it should be and take the scaffolding down. */
  private clear(): void {
    for (const p of this.list) this.done(p, true);
    this.list = [];
    for (const t of this.links) t.path.remove();
    this.links = [];
    for (const w of this.crew) {
      w.part = null;
      w.thread = null;
      w.working = false;
    }
  }

  private done(p: Part, now = false): void {
    p.stage = Stage.Done;
    p.el.classList.remove("cx-wait", "cx-writing");
    p.el.style.removeProperty("mask");
    p.el.style.removeProperty("-webkit-mask");
    if (now) {
      p.plate.remove();
      return;
    }
    p.plate.classList.add("cx-out");
    window.setTimeout(() => p.plate.remove(), 260);
  }

  private show(el: HTMLElement): void {
    const p = this.list.find((x) => x.el === el);
    if (!p || p.stage === Stage.Done) return;
    for (const w of this.crew) {
      if (w.part === p) {
        w.part = null;
        w.working = false;
      }
    }
    this.done(p);
  }

  private goHome(): void {
    this.leaving = true;
  }

  /** The next job for a worker of this role, if any. */
  private assign(w: Worker): void {
    if (w.role === "link") {
      const t = this.links.find((l) => !l.started && l.from.stage >= Stage.Build && l.to.stage >= Stage.Build);
      if (!t) return;
      t.started = true;
      w.thread = t;
      const len = t.path.getTotalLength?.() ?? 60;
      w.span = Math.max(0.08, Math.min(0.2, len / 1600));
      const s = t.path.getPointAtLength(0);
      w.tx = s.x;
      w.ty = s.y;
      return;
    }
    const want = w.role === "survey" ? Stage.Survey : w.role === "build" ? Stage.Build : Stage.Write;
    const p = this.list.find((x) => x.stage === want);
    if (!p) return;
    p.stage = want + 1;
    w.part = p;
    const r = p.rect;
    if (w.role === "survey") {
      w.span = Math.max(0.1, Math.min(0.24, (2 * (r.width + r.height)) / 6000));
      [w.tx, w.ty] = around(r, 0);
    } else if (w.role === "build") {
      w.span = Math.max(0.1, Math.min(0.24, (r.width * rows(r)) / 5000));
      w.tx = r.left;
      w.ty = r.bottom;
    } else {
      w.span = Math.max(0.12, Math.min(0.28, (r.width * rows(r)) / 4500));
      w.tx = r.left;
      w.ty = r.top + r.height / rows(r) / 2 + 4;
    }
  }

  /** Move the job on: `p` is how far along (0..1) it is. */
  private work(w: Worker, p: number, now: number): void {
    if (w.thread) {
      const t = w.thread;
      const len = t.path.getTotalLength();
      const pt = t.path.getPointAtLength(len * p);
      w.tx = pt.x;
      w.ty = pt.y;
      t.path.style.strokeDashoffset = String(1 - p);
      if (p >= 1) {
        t.path.classList.add("cx-tied");
        w.thread = null;
      }
      return;
    }
    const part = w.part;
    if (!part) return;
    const r = part.rect;
    if (w.role === "survey") {
      [w.tx, w.ty] = around(r, p);
      part.edge.style.strokeDashoffset = String(1 - p);
      if (p >= 1) {
        part.stage = Stage.Build;
        w.part = null;
      }
    } else if (w.role === "build") {
      // Row after row from the bottom; it walks each row, turning at the ends.
      const n = rows(r);
      const at = Math.min(n - 0.0001, p * n);
      const row = Math.floor(at);
      const f = at - row;
      const x = row % 2 ? 1 - f : f;
      w.tx = r.left + r.width * x;
      w.ty = r.bottom - (r.height / n) * row;
      part.fill.style.transform = `scaleY(${(row + f) / n})`;
      if (p >= 1) {
        part.stage = Stage.Write;
        w.part = null;
      }
      if (now > w.dust) {
        this.bit(w.tx, w.ty, "cx-brick", 6);
        w.dust = now + 40;
      }
    } else {
      // Writes line by line, the text showing behind it.
      const n = rows(r);
      const at = Math.min(n - 0.0001, p * n);
      const row = Math.floor(at);
      const f = at - row;
      const lineH = r.height / n;
      w.tx = r.left + r.width * f;
      w.ty = r.top + lineH * row + Math.min(lineH / 2 + 4, lineH);
      const doneH = (lineH * row).toFixed(1);
      const edge = (f * 100).toFixed(1);
      const soft = Math.min(100, f * 100 + 5).toFixed(1);
      const mask =
        p >= 1
          ? ""
          : `linear-gradient(#000, #000) 0 0 / 100% ${doneH}px no-repeat, ` +
            `linear-gradient(90deg, #000 ${edge}%, transparent ${soft}%) 0 ${doneH}px / 100% ${(lineH + 1).toFixed(1)}px no-repeat`;
      part.el.style.setProperty("mask", mask);
      part.el.style.setProperty("-webkit-mask", mask);
      if (now > w.dust) {
        this.bit(w.tx, w.ty - 4, "cx-ink", 10);
        w.dust = now + 35;
      }
      if (p >= 1) {
        this.done(part);
        w.part = null;
      }
    }
  }

  private bit(x: number, y: number, cls: string, spread: number): void {
    const s = document.createElement("i");
    s.className = `cx-bit ${cls}`;
    s.style.left = `${x}px`;
    s.style.top = `${y}px`;
    this.layer.append(s);
    const dx = (Math.random() - 0.5) * spread * 2;
    const dy = -4 - Math.random() * spread;
    const a = s.animate(
      [
        { transform: "translate(-50%, -50%) scale(1)", opacity: 0.9 },
        { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.3)`, opacity: 0 },
      ],
      { duration: 360 + Math.random() * 160, easing: "cubic-bezier(0.2, 0.6, 0.4, 1)" },
    );
    a.onfinish = () => s.remove();
  }

  private tick(now: number): void {
    const dt = Math.min(0.033, (now - this.last) / 1000);
    this.last = now;

    for (const w of this.crew) {
      if (w.delay > 0) {
        w.delay -= dt;
        w.el.style.transform = `translate(${w.x - FOOT_X}px, ${w.y - FOOT_Y}px) scale(0.4)`;
        w.el.style.opacity = "0";
        continue;
      }
      w.el.style.opacity = "";
      const busy = !!(w.part || w.thread);
      if (!busy && !this.leaving) this.assign(w);
      const job = !!(w.part || w.thread);

      if (job && !w.working && Math.hypot(w.tx - w.x, w.ty - w.y) < 16) {
        w.working = true;
        w.start = now;
        if (w.part && w.role === "write") w.part.el.classList.replace("cx-wait", "cx-writing");
      }
      if (job && w.working) {
        this.work(w, Math.min(1, (now - w.start) / 1000 / w.span), now);
        if (!w.part && !w.thread) w.working = false;
      } else if (!job) {
        w.working = false;
        if (this.leaving) {
          w.tx = this.home.x;
          w.ty = this.home.y;
        } else {
          // Nothing for it yet: hover near the work, waiting its turn.
          w.roam += dt * (0.8 + (CREW.indexOf(w.role) % 3) * 0.3);
          const near = this.list.find((p) => p.stage !== Stage.Done)?.rect ?? this.list[0]?.rect;
          if (near) {
            w.tx = near.left + near.width * (0.5 + 0.45 * Math.cos(w.roam));
            w.ty = near.top - 14 + Math.sin(w.roam * 1.7) * 8;
          }
        }
      }

      // Springs: stiff while on a job, so it keeps up with its own line.
      const k = w.working ? 3000 : w.role === "link" ? 900 : 700;
      const c = 2 * Math.sqrt(k) * (w.working ? 1 : 0.75);
      w.vx += ((w.tx - w.x) * k - w.vx * c) * dt;
      w.vy += ((w.ty - w.y) * k - w.vy * c) * dt;
      w.x += w.vx * dt;
      w.y += w.vy * dt;
      if (Math.abs(w.vx) > 30) w.facing = w.vx > 0 ? 1 : -1;
      const speed = Math.hypot(w.vx, w.vy);
      w.el.classList.toggle("cx-move", speed > 25);
      w.el.classList.toggle("cx-busy", w.working);
      // Fliers lean into the move; workers on a job hop to their beat.
      const lean = Math.max(-18, Math.min(18, w.vx * 0.03));
      const hop = w.working ? -Math.abs(Math.sin(now / (w.role === "build" ? 70 : 95))) * 3 : 0;
      w.el.style.transform =
        `translate(${(w.x - FOOT_X).toFixed(1)}px, ${(w.y - FOOT_Y + hop).toFixed(1)}px) ` +
        `rotate(${lean.toFixed(1)}deg) scaleX(${w.facing})`;
    }

    // Everyone is back at the door: the crew goes in.
    if (this.leaving && this.crew.every((w) => Math.hypot(w.x - this.home.x, w.y - this.home.y) < 30)) {
      for (const w of this.crew) w.el.remove();
      this.crew = [];
      this.leaving = false;
    }
    if (!this.leaving && this.list.length && this.list.every((p) => p.stage === Stage.Done) && this.links.every((l) => l.path.classList.contains("cx-tied"))) {
      // The job is done: threads fade, the crew leaves.
      const links = this.links;
      this.links = [];
      this.list = [];
      for (const l of links) l.path.classList.add("cx-fade");
      window.setTimeout(() => links.forEach((l) => l.path.remove()), 700);
      this.goHome();
    }
    if (!this.crew.length && !this.list.length) {
      this.frame = 0;
      return;
    }
    this.frame = requestAnimationFrame((t) => this.tick(t));
  }
}

/**
 * Animator for Settings (see Settings.animator): the page fades in and the
 * swarm builds the menu and the open tab; each tab moved to is built too.
 */
export function constructAnimator(root: HTMLElement, panel: HTMLElement, button: () => HTMLElement | null) {
  const scroller = panel.querySelector<HTMLElement>("#set-main") ?? panel;
  const nav = panel.querySelector<HTMLElement>(".set-nav");
  const swarm = new Swarm(panel, scroller);
  let running: Animation[] = [];
  const stopFades = () => {
    for (const a of running) a.cancel();
    running = [];
  };
  const pane = () => scroller.querySelector<HTMLElement>(".set-pane:not([hidden])");
  const origin = () => {
    const b = button()?.getBoundingClientRect();
    return b && b.width ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : undefined;
  };
  return {
    stop(): void {
      stopFades();
      swarm.stop();
    },
    open(): void {
      stopFades();
      swarm.stop();
      if (!animationsOn()) return;
      running = [
        root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: "ease-out" }),
        panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" }),
      ];
      const areas: HTMLElement[] = [];
      if (nav) areas.push(...(parts(nav).length > 1 ? parts(nav) : [nav]));
      const p = pane();
      if (p) areas.push(p);
      swarm.build(areas, origin());
    },
    tab(): void {
      if (!animationsOn()) return;
      const p = pane();
      if (p) swarm.build([p], origin());
    },
    close(done: () => void): void {
      stopFades();
      swarm.stop();
      if (!animationsOn()) return done();
      const a = panel.animate(
        [
          { opacity: 1, transform: "none" },
          { opacity: 0, transform: "scale(0.985)" },
        ],
        { duration: 160, easing: "ease-in", fill: "forwards" },
      );
      const b = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease-in", fill: "forwards" });
      running = [a, b];
      a.onfinish = () => {
        if (running[0] !== a) return;
        done();
        stopFades();
      };
    },
  };
}
