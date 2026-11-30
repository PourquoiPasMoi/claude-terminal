// The map's crew: little pixel Claudes that act out Claude's work on the
// board. One sits on each file Claude has open (reading with a page, typing
// on a file it edits, dropping a new card on a file it creates); when Claude
// goes from one file to the next, a courier runs along the links carrying a
// page. Several tool calls at once mean several Claudes working together.
// They live inside the board, so they pan and zoom with the cards.

import { type Box } from "./maplayout";
import { linkCurve } from "./maplinks";
import { mascot } from "./mascot";

export type CrewJob = "read" | "edit" | "create";

export interface CrewHost {
  /** A file's card box on the board, if it is there. */
  box(path: string): Box | undefined;
  /** BOARD (links run top to bottom) or FOLDERS. */
  board(): boolean;
}

/** Time per link, the same as the comet's, so the courier rides it. */
const SEG_MS = 560;
/** Points sampled along each link for the courier's path. */
const SAMPLES = 10;
/** Most couriers on the board at once (older ones finish instantly). */
const MAX_COURIERS = 4;
/** Stations on one file sit side by side, this far apart. */
const SEAT_GAP = 24;

const PROP: Record<CrewJob, string> = {
  // a page with lines
  read: '<svg viewBox="0 0 8 10" class="crew-prop prop-read"><path d="M.5.5h5l2 2v7h-7z"/><path class="ink" d="M2 4h4M2 5.6h4M2 7.2h3"/></svg>',
  // a pencil
  edit: '<svg viewBox="0 0 10 10" class="crew-prop prop-edit"><path d="M1 9l1-3 5-5 2 2-5 5z"/><path class="ink" d="M6 2l2 2"/></svg>',
  // a new card with a plus
  create: '<svg viewBox="0 0 12 9" class="crew-prop prop-create"><path d="M.5.5h11v8H.5z"/><path class="ink" d="M6 2.5v4M4 4.5h4"/></svg>',
};

interface Station {
  path: string;
  job: CrewJob;
  el: HTMLElement;
}

export class MapCrew {
  readonly el: HTMLElement;
  private stations = new Map<string, Station>();
  private couriers: Animation[] = [];

  constructor(private host: CrewHost) {
    this.el = document.createElement("div");
    this.el.className = "map-crew";
    this.el.setAttribute("aria-hidden", "true");
  }

  private worker(job: CrewJob, extra: string): HTMLElement {
    const el = document.createElement("div");
    el.className = `crew-claude job-${job} ${extra}`;
    // The inner part keeps a readable size at any zoom (scaled in CSS).
    const inner = document.createElement("div");
    inner.className = "crew-inner";
    inner.append(mascot("crew-body"));
    inner.insertAdjacentHTML("beforeend", PROP[job]);
    if (job === "edit") inner.insertAdjacentHTML("beforeend", '<i class="crew-spark">+</i><i class="crew-spark s2">✦</i>');
    el.append(inner);
    return el;
  }

  /** A tool call started on a file: a Claude sits down on its card. */
  start(id: string, path: string, job: CrewJob): void {
    this.stop(id, true);
    const el = this.worker(job, "station");
    this.stations.set(id, { path, job, el });
    this.el.append(el);
    this.seat(path);
  }

  /** The tool call finished: that Claude hops off (or vanishes at once). */
  stop(id: string, now = false): void {
    const s = this.stations.get(id);
    if (!s) return;
    this.stations.delete(id);
    if (now) s.el.remove();
    else {
      s.el.classList.add("leaving");
      window.setTimeout(() => s.el.remove(), 420);
    }
    this.seat(s.path);
  }

  /** Every Claude leaves (the turn ended). */
  clear(): void {
    for (const id of [...this.stations.keys()]) this.stop(id);
    for (const a of this.couriers) a.finish();
    this.couriers = [];
  }

  /** Cards moved or were drawn again: put everyone back on their file. */
  reposition(): void {
    for (const path of new Set([...this.stations.values()].map((s) => s.path))) this.seat(path);
  }

  /** Line up the Claudes working on one file along the top of its card. */
  private seat(path: string): void {
    const box = this.host.box(path);
    const here = [...this.stations.values()].filter((s) => s.path === path);
    here.forEach((s, i) => {
      if (!box) {
        s.el.hidden = true;
        return;
      }
      s.el.hidden = false;
      const x = box.x + box.w - 30 - i * SEAT_GAP;
      s.el.style.transform = `translate(${Math.round(Math.max(box.x + 12, x + 11))}px, ${Math.round(box.y)}px)`;
    });
  }

  /** Claude went along `route`: a courier runs it carrying a page. */
  walk(route: string[], job: CrewJob, jump: boolean): void {
    const points = this.path(route, jump);
    if (points.length < 2 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const el = this.worker(job === "read" ? "read" : job, "courier");
    this.el.append(el);
    if (points[points.length - 1][0] < points[0][0]) el.classList.add("flip");
    const frames = points.map(([x, y]) => ({ transform: `translate(${Math.round(x)}px, ${Math.round(y)}px)` }));
    const anim = el.animate(frames, { duration: SEG_MS * (route.length - 1), easing: "ease-in-out", fill: "forwards" });
    this.couriers.push(anim);
    if (this.couriers.length > MAX_COURIERS) this.couriers.shift()!.finish();
    anim.onfinish = () => {
      this.couriers = this.couriers.filter((a) => a !== anim);
      el.classList.add("leaving");
      window.setTimeout(() => el.remove(), 300);
    };
  }

  /** Points along the links of a route, in board units. */
  private path(route: string[], jump: boolean): [number, number][] {
    const out: [number, number][] = [];
    for (let i = 1; i < route.length; i++) {
      const a = this.host.box(route[i - 1]);
      const b = this.host.box(route[i]);
      if (!a || !b) return [];
      const c = jump
        ? [a.x + a.w / 2, a.y + a.h / 2, a.x + a.w / 2, a.y + a.h / 2, b.x + b.w / 2, b.y + b.h / 2, b.x + b.w / 2, b.y + b.h / 2]
        : linkCurve(a, b, this.host.board());
      for (let s = i === 1 ? 0 : 1; s <= SAMPLES; s++) out.push(bezier(c, s / SAMPLES));
    }
    return out;
  }
}

function bezier(c: number[], t: number): [number, number] {
  const u = 1 - t;
  const x = u * u * u * c[0] + 3 * u * u * t * c[2] + 3 * u * t * t * c[4] + t * t * t * c[6];
  const y = u * u * u * c[1] + 3 * u * u * t * c[3] + 3 * u * t * t * c[5] + t * t * t * c[7];
  return [x, y];
}
