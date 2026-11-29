// Watching Claude work on the map: the file Claude is reading or editing
// glows, the files a search found flicker, and each move from one file to
// the next is drawn along the links between them (see maplive.ts).

import type { HookEvent } from "./backend";
import { cardName } from "./maplayout";
import { pref, setPref } from "./prefs";

export interface WatchHost {
  /** The project folder the map shows. */
  root(): string;
  /** The card of a file (path relative to the root), if it is on the map. */
  card(path: string): HTMLElement | undefined;
  /** The files linked to a file, both directions. */
  neighbours(path: string): Set<string> | undefined;
  /** Draw a move along a route of files. */
  travel(route: string[], jump: boolean, edit: boolean): void;
  /** Bring a file into view (only if it is outside it). */
  follow(path: string): void;
  /** Select a file and centre on it. */
  show(path: string): void;
}

const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Longest route searched between two files (links). */
const MAX_HOPS = 4;
/** How long a file keeps its afterglow once Claude is done with it. */
const AFTERGLOW_MS = 9000;
/** Search hits flicker one after another, this far apart. */
const HIT_STAGGER_MS = 35;
const MAX_HIT_FLASHES = 40;

type Kind = "read" | "edit" | "create";

const LABEL: Record<Kind, string> = { read: "READING", edit: "EDITING", create: "WRITING" };

export class MapWatch {
  readonly el: HTMLElement;
  private dot: HTMLElement;
  private text: HTMLButtonElement;
  private followButton: HTMLButtonElement;
  private following = pref("mapFollow", "1") === "1";
  /** Files being worked on now, by tool call id. */
  private open = new Map<string, { path: string; kind: Kind }>();
  /** The file Claude touched last (where the next move starts). */
  private last: string | null = null;
  /** Files edited while the map was open (they keep a mark). */
  private wrote = new Set<string>();
  private afterglow = new Map<string, number>();

  constructor(private host: WatchHost) {
    this.el = document.createElement("div");
    this.el.className = "map-watch";
    this.dot = document.createElement("i");
    this.dot.className = "map-watch-dot";
    this.text = document.createElement("button");
    this.text.className = "map-watch-text";
    this.text.type = "button";
    this.text.title = "Show this file";
    this.text.addEventListener("click", () => {
      const path = this.current()?.path ?? this.last;
      if (path) this.host.show(path);
    });
    this.followButton = document.createElement("button");
    this.followButton.type = "button";
    this.followButton.className = "map-btn map-watch-follow";
    this.followButton.textContent = "FOLLOW";
    this.followButton.title = "Keep the file Claude is on in view";
    this.followButton.addEventListener("click", () => this.setFollow(!this.following));
    this.el.append(this.dot, this.text, this.followButton);
    this.setFollow(this.following);
    this.idle();
  }

  setFollow(on: boolean): void {
    this.following = on;
    this.followButton.setAttribute("aria-pressed", String(on));
    setPref("mapFollow", on ? "1" : "0");
    const now = this.current();
    if (on && now) this.host.follow(now.path);
  }

  /** The person moved the board by hand: stop following until FOLLOW again. */
  handMoved(): void {
    if (this.following && this.open.size) this.setFollow(false);
  }

  /** One hook event of the terminal this map belongs to. */
  handle(event: HookEvent): void {
    switch (event.event) {
      case "PreToolUse":
        this.start(event);
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        this.finish(event);
        if (event.hits?.length) this.flashHits(event.hits);
        break;
      case "Stop":
      case "SessionEnd":
        for (const { path } of this.open.values()) this.release(path);
        this.open.clear();
        this.idle();
        break;
      case "UserPromptSubmit":
        this.setState("think", "THINKING", "");
        break;
    }
  }

  /** The map was drawn again: put the glows back on the new cards. */
  reapply(): void {
    for (const path of this.wrote) this.host.card(path)?.classList.add("wrote");
    for (const { path, kind } of this.open.values()) this.light(path, kind);
  }

  /** A new project: forget everything. */
  reset(): void {
    this.open.clear();
    this.last = null;
    this.wrote.clear();
    this.afterglow.clear();
    this.idle();
  }

  // ---- events ------------------------------------------------------------

  private start(event: HookEvent): void {
    const full = event.path ?? event.file ?? null;
    const path = full ? this.relative(full) : null;
    if (!path) {
      // A tool that isn't on a file (a command, a search, the web).
      const what = event.tool ? event.tool.replace(/^mcp__.*__/, "").toUpperCase() : "WORKING";
      if (!this.open.size) this.setState("busy", what, event.detail ?? "");
      return;
    }
    const kind: Kind = WRITES.has(event.tool ?? "") ? (event.fresh ? "create" : "edit") : "read";
    if (!this.host.card(path)) {
      this.setState(kind === "read" ? "busy" : "edit", LABEL[kind], `${path}${kind === "create" ? " · new, UPDATE adds it" : " · not on the map"}`);
      return;
    }
    if (this.last && this.last !== path && this.host.card(this.last)) {
      const route = this.route(this.last, path);
      this.host.travel(route ?? [this.last, path], !route, kind !== "read");
    }
    this.last = path;
    this.open.set(event.id ?? `${event.tool}:${path}`, { path, kind });
    this.light(path, kind);
    this.setState(kind === "read" ? "read" : "edit", LABEL[kind], cardName(path), path);
    if (this.following) this.host.follow(path);
  }

  private finish(event: HookEvent): void {
    let key = event.id ?? null;
    if (!key || !this.open.has(key)) {
      // Older Claude versions send no id: take the oldest call of that tool.
      key = [...this.open.keys()].find((k) => k.startsWith(`${event.tool}:`)) ?? null;
    }
    if (!key) return;
    const done = this.open.get(key)!;
    this.open.delete(key);
    if (done.kind !== "read" && event.event === "PostToolUse") {
      this.wrote.add(done.path);
      this.host.card(done.path)?.classList.add("wrote");
    }
    if (![...this.open.values()].some((o) => o.path === done.path)) this.release(done.path);
    const next = this.current();
    if (next) this.setState(next.kind === "read" ? "read" : "edit", LABEL[next.kind], cardName(next.path), next.path);
    else this.setState("think", "THINKING", "");
  }

  private current(): { path: string; kind: Kind } | undefined {
    return [...this.open.values()].pop();
  }

  // ---- cards -------------------------------------------------------------

  private light(path: string, kind: Kind): void {
    const card = this.host.card(path);
    if (!card) return;
    card.classList.remove("afterglow", "live-read", "live-edit");
    card.classList.add("live", kind === "read" ? "live-read" : "live-edit");
    let tag = card.querySelector<HTMLElement>(".map-live-tag");
    if (!tag) {
      tag = document.createElement("span");
      tag.className = "map-live-tag";
      card.append(tag);
    }
    tag.textContent = LABEL[kind];
  }

  /** Claude is done with a file: the glow fades out. */
  private release(path: string): void {
    const card = this.host.card(path);
    if (!card) return;
    card.classList.remove("live", "live-read", "live-edit");
    card.querySelector(".map-live-tag")?.remove();
    // Restart the fade if it was already fading.
    card.classList.remove("afterglow");
    void card.offsetWidth;
    card.classList.add("afterglow");
    window.clearTimeout(this.afterglow.get(path));
    this.afterglow.set(
      path,
      window.setTimeout(() => {
        this.host.card(path)?.classList.remove("afterglow");
        this.afterglow.delete(path);
      }, AFTERGLOW_MS),
    );
  }

  /** The files a search found flicker, one after the other. */
  private flashHits(hits: string[]): void {
    const cards = hits
      .map((h) => this.relative(h))
      .filter((p): p is string => !!p)
      .map((p) => this.host.card(p))
      .filter((c): c is HTMLElement => !!c)
      .slice(0, MAX_HIT_FLASHES);
    cards.forEach((card, i) => {
      card.classList.remove("hit");
      card.style.setProperty("--hit-delay", `${i * HIT_STAGGER_MS}ms`);
      void card.offsetWidth;
      card.classList.add("hit");
    });
    const clear = cards.length * HIT_STAGGER_MS + 1600;
    window.setTimeout(() => cards.forEach((c) => c.classList.remove("hit")), clear);
  }

  // ---- routes ------------------------------------------------------------

  /** The shortest chain of links from `a` to `b` (null: none within MAX_HOPS). */
  private route(a: string, b: string): string[] | null {
    const prev = new Map<string, string>([[a, ""]]);
    let ring = [a];
    for (let hop = 0; hop < MAX_HOPS && ring.length; hop++) {
      const next: string[] = [];
      for (const at of ring) {
        for (const n of this.host.neighbours(at) ?? []) {
          if (prev.has(n)) continue;
          prev.set(n, at);
          if (n === b) {
            const out = [b];
            for (let p = at; p; p = prev.get(p)!) out.unshift(p);
            return out;
          }
          next.push(n);
        }
      }
      ring = next;
    }
    return null;
  }

  /** A full path as the map names it (relative, with "/"), or null if outside the project. */
  private relative(full: string): string | null {
    const root = this.host.root().replace(/\\/g, "/").replace(/\/+$/, "");
    const path = full.replace(/\\/g, "/");
    if (!/^([a-z]:)?\//i.test(path)) return path.replace(/^\.\//, "");
    if (!root || path.toLowerCase().indexOf(root.toLowerCase() + "/") !== 0) return null;
    return path.slice(root.length + 1);
  }

  // ---- the status pill ---------------------------------------------------

  private idle(): void {
    this.setState("idle", "WATCHING", "Claude's moves show here");
  }

  private setState(state: string, label: string, detail: string, path?: string): void {
    this.el.dataset.state = state;
    this.text.replaceChildren();
    const b = document.createElement("b");
    b.textContent = label;
    this.text.append(b);
    if (detail) {
      const span = document.createElement("span");
      span.textContent = detail;
      this.text.append(span);
    }
    this.text.disabled = !path && !this.last;
    this.text.title = path ?? "Show this file";
  }
}
