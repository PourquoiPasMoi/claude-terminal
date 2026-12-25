import "./game.css";
import { ui } from "./sound";
import type { Theme } from "./theme";

/**
 * A hidden endless runner: the little figure runs along a terminal strip,
 * jumping bugs, error blocks and merge conflicts and ducking under stray
 * punctuation. Nothing of it exists until it is opened.
 */

const BODY = [".#########.", ".##e###e##.", "###########", ".#########."];
const LEGS = [1, 3, 7, 9];
const U = 3;
const PLAYER_X = 30;
const SECRET = ["arrowup", "arrowup", "arrowdown", "arrowdown", "arrowleft", "arrowright", "arrowleft", "arrowright", "b", "a"];

type Kind = "bug" | "block" | "semi" | "brace" | "merge" | "token";
interface Thing {
  kind: Kind;
  x: number;
  /** Height of its underside above the ground. */
  y: number;
  w: number;
  h: number;
}

const SIZE: Record<Kind, [number, number, number]> = {
  bug: [15, 9, 0],
  block: [13, 14, 0],
  semi: [8, 13, 11],
  brace: [9, 14, 11],
  merge: [18, 20, 0],
  token: [7, 7, 6],
};

export const runnerFound = (): boolean => localStorage.getItem("runnerFound") === "1";

const inApp = "__TAURI_INTERNALS__" in window;
let theme: Theme | null = null;
let game: Runner | null = null;

/** The colours to use when it is opened from the keyboard. */
export function runnerTheme(value: Theme): void {
  theme ??= value;
}

/**
 * Open the runner. From the start page it becomes part of that page;
 * from anywhere else it gets a small window of its own.
 */
export function openRunner(stage: HTMLElement | null, colours: Theme | null = theme): void {
  if (!colours) return;
  localStorage.setItem("runnerFound", "1");
  const column = stage?.closest<HTMLElement>(".sp-col");
  if (!column) return openRunnerWindow(colours);
  if (game) return game.focus();
  // It takes the place of the figure and the greeting, so the input stays put.
  const box = column.querySelector<HTMLElement>(":scope > .sp-box");
  const top = column.querySelector<HTMLElement>(":scope > .sp-stage");
  const room = box && top ? box.offsetTop - top.offsetTop - 16 : 0;
  column.classList.add("running");
  const made = new Runner(colours, () => {
    column.classList.remove("running");
    game = null;
  });
  made.el.classList.add("in-page");
  made.el.style.height = `${Math.max(150, room)}px`;
  made.el.style.boxSizing = "border-box";
  column.insertBefore(made.el, box);
  game = made;
  made.attach();
}

/** The separate window: always on top, to be put anywhere on the screen. */
function openRunnerWindow(colours: Theme): void {
  localStorage.setItem("runnerColors", JSON.stringify({ colors: colours.colors, terminal: { fontFamily: colours.terminal.fontFamily } }));
  if (!inApp) {
    window.open("runner.html", "runner", "popup,width=420,height=220");
    return;
  }
  const at = JSON.parse(localStorage.getItem("runnerAt") || "null") as { x: number; y: number } | null;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("runner_window", { x: at?.x ?? null, y: at?.y ?? null }))
    .catch((err) => console.error("runner window", err));
}

/** The game on its own, filling `into`: what the separate window shows. */
export function mountRunner(into: HTMLElement, colours: Theme, onClose: () => void): void {
  game = new Runner(colours, onClose);
  into.append(game.el);
  game.attach();
}

/** The app needs its owner: stop the run and give the keys back. */
export function runnerInterrupt(): void {
  game?.interrupt();
}

/** The same, told to the separate window too. */
export function runnerReady(): void {
  runnerInterrupt();
  if (inApp) void import("@tauri-apps/api/event").then(({ emit }) => emit("runner-ready")).catch(() => {});
}

class Runner {
  readonly el = document.createElement("div");
  private readonly canvas = document.createElement("canvas");
  private readonly ctx = this.canvas.getContext("2d")!;
  private readonly unbind = new AbortController();
  private back: HTMLElement | null = null;
  private readonly still = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly watch = new ResizeObserver(() => this.place());
  private readonly openedAt = performance.now();
  private w = 260;
  private h = 140;
  private k = 1;
  private frame = 0;
  private last = 0;
  private state: "ready" | "run" | "paused" | "over" = "ready";
  private note = "";
  private things: Thing[] = [];
  private y = 0;
  private vy = 0;
  private holding = false;
  private ducking = false;
  private speed = 110;
  private distance = 0;
  private bonus = 0;
  private next = 200;
  private shake = 0;
  private best = Number(localStorage.getItem("runnerBest")) || 0;

  constructor(
    private colours: Theme,
    private onClose: () => void,
  ) {
    this.el.className = "runner";
    this.el.tabIndex = 0;
    this.el.setAttribute("role", "application");
    this.el.setAttribute("aria-label", "Runner game. Space jumps, Down ducks, P pauses, Escape closes.");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "runner-close";
    close.textContent = "×";
    close.setAttribute("aria-label", "Close the game");
    close.addEventListener("click", () => this.close());
    this.el.append(this.canvas, close);

    const { signal } = this.unbind;
    this.canvas.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      // The last of the clicks that opened it is not a move.
      if (performance.now() - this.openedAt < 500) return;
      this.el.focus();
      this.jump();
    });
    window.addEventListener("pointerup", () => (this.holding = false), { signal });
    window.addEventListener(
      "pointerdown",
      (e) => {
        if (this.el.contains(e.target as Node)) return;
        this.pause();
        setTimeout(() => {
          if (document.activeElement === document.body || this.el.contains(document.activeElement)) this.giveBack();
        });
      },
      { capture: true, signal },
    );
    this.el.addEventListener("focusout", (e) => {
      if (!this.el.contains(e.relatedTarget as Node)) this.pause();
    });
    window.addEventListener("blur", () => this.pause(), { signal });
    document.addEventListener("visibilitychange", () => document.hidden && this.pause(), { signal });
  }

  /** Once it is in the page. */
  attach(): void {
    this.watch.observe(this.el);
    this.place();
    this.focus();
  }

  focus(): void {
    const from = document.activeElement as HTMLElement | null;
    if (!this.el.contains(from)) this.back = from;
    this.el.focus();
    this.draw();
  }

  close(): void {
    this.stop();
    this.unbind.abort();
    this.watch.disconnect();
    const had = this.el.contains(document.activeElement);
    this.el.remove();
    this.onClose();
    if (had) this.giveBack();
  }

  interrupt(): void {
    if (this.state === "run") this.state = "paused";
    this.note = "Claude is ready";
    this.stop();
    if (this.el.contains(document.activeElement)) this.giveBack();
    this.draw();
  }

  private giveBack(): void {
    if (this.back?.isConnected && this.back !== document.body) this.back.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
  }

  /** Fit the drawing to the element; a hidden one (its page was left) pauses. */
  private place(): void {
    const width = this.el.clientWidth;
    const height = this.el.clientHeight;
    if (!width || !height) return this.pause();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    // At least 260 wide and 140 tall, in the game's own units.
    const z = Math.min(width / 260, height / 140);
    this.w = width / z;
    this.h = height / z;
    this.k = z * dpr;
    this.draw();
  }

  // ---- control ----------------------------------------------------------------

  private jump(): void {
    if (this.state === "over") this.reset();
    if (this.state !== "run") return this.start();
    this.holding = true;
    if (this.y === 0) {
      this.vy = 270;
      ui("tap");
    }
  }

  private start(): void {
    this.state = "run";
    this.note = "";
    this.last = 0;
    this.frame ||= requestAnimationFrame(this.loop);
  }

  private stop(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.holding = this.ducking = false;
  }

  private pause(): void {
    if (this.state !== "run") return;
    this.state = "paused";
    this.stop();
    this.draw();
  }

  private reset(): void {
    this.things = [];
    this.y = this.vy = this.distance = this.bonus = this.shake = 0;
    this.speed = 110;
    this.next = 200;
    this.state = "ready";
  }

  /** A key while the game has focus. True when it was the game's. */
  key(key: string, down: boolean, repeat: boolean): boolean {
    if (key === " " || key === "arrowup") {
      if (down && !repeat) this.jump();
      if (!down) this.holding = false;
    } else if (key === "arrowdown") {
      this.ducking = down;
    } else if (key === "p") {
      if (down && !repeat) {
        if (this.state === "run") this.pause();
        else if (this.state === "paused") this.start();
      }
    } else if (key === "escape") {
      if (down) this.close();
    } else return false;
    return true;
  }

  // ---- the run ------------------------------------------------------------------

  private get score(): number {
    return Math.floor(this.distance / 10) + this.bonus;
  }

  private loop = (now: number): void => {
    this.frame = 0;
    const dt = this.last ? Math.min(0.033, (now - this.last) / 1000) : 0;
    this.last = now;
    this.step(dt);
    this.draw();
    // After a hit, a few more frames for the shake.
    if (this.state === "run" || this.shake > 0) this.frame = requestAnimationFrame(this.loop);
  };

  private spawn(): void {
    const score = this.score;
    const pool: Kind[] = ["bug", "bug", "block"];
    if (score > 40) pool.push("semi", "brace");
    if (score > 150) pool.push("merge");
    const kind = pool[(Math.random() * pool.length) | 0];
    const add = (k: Kind, x: number, y = SIZE[k][2]) => this.things.push({ kind: k, x, y, w: SIZE[k][0], h: SIZE[k][1] });
    add(kind, this.w + 10);
    this.next = this.speed * (1.05 + Math.random() * 0.7);
    if (Math.random() < 0.6) add("token", this.w + 10 + this.next / 2, Math.random() < 0.5 ? 5 : 30);
  }

  private step(dt: number): void {
    if (this.state !== "run") {
      this.shake = Math.max(0, this.shake - dt);
      return;
    }
    this.speed = Math.min(230, this.speed + dt * 2);
    this.distance += this.speed * dt;
    this.next -= this.speed * dt;
    if (this.next <= 0) this.spawn();

    if (this.y > 0 || this.vy > 0) {
      const gravity = this.ducking ? 2600 : this.vy > 0 ? (this.holding ? 800 : 2000) : 1300;
      this.vy -= gravity * dt;
      this.y = Math.max(0, this.y + this.vy * dt);
      if (this.y === 0) this.vy = 0;
    }

    const low = this.ducking && this.y === 0;
    const bottom = this.y;
    const top = this.y + (low ? 9 : 15);
    for (const t of this.things) {
      t.x -= (this.speed + (t.kind === "bug" ? 18 : 0)) * dt;
      // A little forgiveness at the edges.
      const hit = t.x + 2 < PLAYER_X + 29 && t.x + t.w - 2 > PLAYER_X + 4 && bottom < t.y + t.h - 2 && top > t.y + 1;
      if (!hit) continue;
      if (t.kind === "token") {
        this.bonus += 25;
        t.x = -99;
        ui("toggle");
      } else {
        this.state = "over";
        this.holding = false;
        this.shake = this.still.matches ? 0 : 0.3;
        this.best = Math.max(this.best, this.score);
        localStorage.setItem("runnerBest", String(this.best));
        ui("close");
        break;
      }
    }
    this.things = this.things.filter((t) => t.x > -30);
  }

  // ---- drawing --------------------------------------------------------------------

  private draw(): void {
    const { ctx, w, h } = this;
    const { fg, bright, dim, alert, bg } = this.colours.colors;
    const ground = h - 18;
    const travel = this.distance;
    ctx.setTransform(this.k, 0, 0, this.k, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    // Every few hundred points the sky changes between night and day.
    const day = Math.floor(this.score / 300) % 2 === 1;
    if (day) {
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = bright;
      ctx.fillRect(0, 0, w, h);
    }
    if (this.shake > 0) ctx.translate((Math.random() - 0.5) * 8 * this.shake * 3, 0);

    // Far off: a square moon or sun, and lines of code drifting by.
    const drift = travel * (this.still.matches ? 0.06 : 0.2);
    ctx.fillStyle = bright;
    ctx.globalAlpha = day ? 0.5 : 0.28;
    ctx.fillRect(w - 58, 24, 12, 12);
    if (!day) {
      ctx.fillStyle = bg;
      ctx.globalAlpha = 1;
      ctx.fillRect(w - 54, 22, 11, 10);
    }
    ctx.fillStyle = dim;
    ctx.globalAlpha = 0.45;
    for (let i = 0; i < 9; i++) {
      const x = ((((i * 97 - drift) % (w + 80)) + w + 80) % (w + 80)) - 60;
      const y = ground - 34 - ((i * 37) % Math.max(20, ground - 62));
      ctx.fillRect(x, y, 14 + ((i * 13) % 22), 2);
      ctx.fillRect(x + 6, y + 5, 8 + ((i * 7) % 14), 2);
    }

    // The strip.
    ctx.globalAlpha = 1;
    ctx.fillStyle = fg;
    ctx.fillRect(0, ground, w, 1);
    ctx.fillStyle = dim;
    for (let i = 0; i < w / 14 + 2; i++) {
      const x = i * 14 - (travel % 14);
      const n = i + Math.floor(travel / 14);
      ctx.fillRect(x, ground + 4 + ((n * 5) % 8), 2 + (n % 3) * 2, 2);
    }

    for (const t of this.things) this.drawThing(t, ground, fg, bright, alert, bg);
    this.drawPlayer(ground, fg, bright, bg);

    ctx.globalAlpha = 1;
    ctx.font = `10px ${this.colours.terminal.fontFamily}`;
    ctx.textBaseline = "top";
    ctx.fillStyle = bright;
    ctx.textAlign = "right";
    ctx.fillText(`${String(this.score).padStart(5, "0")}  HI ${String(this.best).padStart(5, "0")}`, w - 28, 7);
    ctx.textAlign = "center";
    const line = (text: string, y: number, color: string) => {
      ctx.fillStyle = color;
      ctx.fillText(text, w / 2, y);
    };
    const mid = h / 2 - 20;
    if (this.note) line(this.note, mid - 16, bright);
    if (this.state === "ready") {
      line("press space to run", mid, fg);
      line("down ducks / p pauses / esc closes", mid + 14, fg);
    } else if (this.state === "paused") {
      line("paused", mid, fg);
      line("space to go on", mid + 14, fg);
    } else if (this.state === "over") {
      line("process exited", mid, alert);
      line(`score ${this.score}  best ${this.best}`, mid + 14, bright);
      line("space to run again", mid + 28, fg);
    }
  }

  private drawPlayer(ground: number, fg: string, bright: string, bg: string): void {
    const { ctx } = this;
    const low = this.ducking && this.y === 0;
    const uw = low ? 3.4 : U;
    const uh = low ? 1.8 : U;
    const top = Math.round(ground - 5 * uh - this.y);
    const stride = Math.floor(this.distance / 9) % 2;
    ctx.fillStyle = fg;
    BODY.forEach((row, ry) =>
      [...row].forEach((c, rx) => {
        if (c !== ".") ctx.fillRect(PLAYER_X + rx * uw, top + ry * uh, uw + 0.3, uh + 0.3);
      }),
    );
    LEGS.forEach((lx, i) => {
      const lift = this.state === "run" && this.y === 0 && i % 2 === stride ? uh * 0.6 : 0;
      ctx.fillRect(PLAYER_X + lx * uw, top + 4 * uh, uw, uh - lift);
    });
    for (const ex of [3, 7]) {
      const x = PLAYER_X + ex * uw;
      ctx.fillStyle = bg;
      if (this.state === "over") {
        ctx.fillRect(x, top + uh, 1, 1);
        ctx.fillRect(x + 2, top + uh, 1, 1);
        ctx.fillRect(x + 1, top + uh + 1, 1, 1);
        ctx.fillRect(x, top + uh + 2, 1, 1);
        ctx.fillRect(x + 2, top + uh + 2, 1, 1);
      } else {
        ctx.fillRect(x + 0.5, top + uh, uw - 1, uh);
        ctx.fillStyle = bright;
        ctx.fillRect(x + 1.5, top + uh, 1, 1);
      }
    }
  }

  private drawThing(t: Thing, ground: number, fg: string, bright: string, alert: string, bg: string): void {
    const { ctx } = this;
    const x = Math.round(t.x);
    const y = ground - t.y - t.h;
    const box = (bx: number, by: number, bw: number, bh: number, color: string) => {
      ctx.fillStyle = color;
      ctx.fillRect(x + bx, y + by, bw, bh);
    };
    switch (t.kind) {
      case "bug": {
        const step = Math.floor(this.distance / 7) % 2;
        box(3, 2, 11, 5, alert);
        box(0, 3, 4, 4, alert);
        box(1, 0, 1, 3, alert);
        box(1, 4, 1, 1, bg);
        box(8, 2, 1, 5, bg);
        for (let i = 0; i < 3; i++) box(3 + i * 4 + ((i + step) % 2), 7, 2, 2, alert);
        break;
      }
      case "block":
        box(0, 0, t.w, t.h, alert);
        for (let i = 0; i < 7; i++) {
          box(3 + i, 3 + i, 2, 2, bg);
          box(9 - i, 3 + i, 2, 2, bg);
        }
        break;
      case "semi":
        box(2, 0, 4, 4, bright);
        box(2, 6, 4, 4, bright);
        box(3, 10, 3, 1, bright);
        box(1, 11, 3, 2, bright);
        break;
      case "brace":
        box(1, 0, 5, 2, bright);
        box(4, 2, 2, 4, bright);
        box(6, 6, 3, 2, bright);
        box(4, 8, 2, 4, bright);
        box(1, 12, 5, 2, bright);
        break;
      case "merge":
        box(0, 0, t.w, t.h, bg);
        // Arrows one way, a rule, arrows the other.
        for (let i = 0; i < 3; i++) {
          const cx = 1 + i * 6;
          for (let j = 0; j < 3; j++) {
            box(cx + 2 - j, j * 2, 2, 2, alert);
            box(cx + 2 - j, 4 - j * 2 + 0, 2, 2, alert);
            box(cx + j, 14 + j * 2, 2, 2, fg);
            box(cx + j, 18 - j * 2, 2, 2, fg);
          }
        }
        box(0, 8, t.w, 2, bright);
        box(0, 11, t.w, 2, bright);
        break;
      case "token":
        box(2, 0, 3, 7, bright);
        box(0, 2, 7, 3, bright);
        box(3, 3, 1, 1, bg);
        break;
    }
  }
}

// ---- keys -------------------------------------------------------------------

let entered = 0;

const typing = (node: Element | null) =>
  !!node && (node.matches("input, textarea, select") || (node as HTMLElement).isContentEditable);

function onKey(event: KeyboardEvent): void {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const key = event.key.toLowerCase();
  const down = event.type === "keydown";
  const focused = document.activeElement;
  if (game && focused?.closest(".runner")) {
    // Enter and Space on the close button stay its own.
    if (focused.matches("button") && (key === " " || key === "enter")) return;
    if (!game.key(key, down, event.repeat)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (!down || event.repeat) return;
  if (typing(focused)) {
    entered = 0;
    return;
  }
  entered = key === SECRET[entered] ? entered + 1 : key === SECRET[0] ? (entered === 2 ? 2 : 1) : 0;
  if (entered < SECRET.length) return;
  entered = 0;
  event.preventDefault();
  openRunner(document.querySelector<HTMLElement>(".start-page:not([hidden]) .sp-stage"));
}

window.addEventListener("keydown", onKey, true);
window.addEventListener("keyup", onKey, true);
