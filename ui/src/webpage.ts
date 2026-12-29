import type { Backend, WebPlace } from "./backend";
import { glyph } from "./icons";

export interface WebHost {
  backend: Backend;
  /** The project the page belongs to: its last addresses are kept per project. */
  cwd(): string;
}

/** What was typed in the address box, as an address to open; plain words become a search. */
export function toAddress(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (/^about:blank$/i.test(text)) return "about:blank";
  const host = /^(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(:\d{1,5})?([/?#].*)?$/i.exec(text);
  if (host && !/\s/.test(text)) {
    // This computer and the local network speak plain http.
    const local = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[.*\]|.*\.local)$/i.test(host[1]);
    return `${local ? "http" : "https"}://${text}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

const keyOf = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const RECENT = 6;

function recent(cwd: string): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(`webRecent:${keyOf(cwd)}`) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((u): u is string => typeof u === "string").slice(0, RECENT) : [];
  } catch {
    return [];
  }
}

function remember(cwd: string, url: string): void {
  if (!/^https?:/i.test(url)) return;
  try {
    localStorage.setItem(`webRecent:${keyOf(cwd)}`, JSON.stringify([url, ...recent(cwd).filter((u) => u !== url)].slice(0, RECENT)));
  } catch {
    /* not kept */
  }
}

let nextId = 0;
/** The pages on screen, by id: the backend's events find theirs here. */
const pages = new Map<number, WebPage>();
let listening = false;

function listen(backend: Backend): void {
  if (listening) return;
  listening = true;
  backend.onWebPage((id, url, loading) => pages.get(id)?.loaded(url, loading));
  backend.onWebTitle((id, title) => pages.get(id)?.titled(title));
}

function iconButton(name: string, label: string, action: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `web-btn web-${name}`;
  b.title = label;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", action);
  return b;
}

/**
 * The WEB view of a pane: an address bar, and under it a web page. The page
 * is a webview of its own that the app lays over `stage`, so it is moved
 * with it, and hidden whenever something of the app (a menu, a dialog,
 * another view) is in front.
 */
export class WebPage {
  readonly el: HTMLElement;
  private id = ++nextId;
  private stage: HTMLElement;
  private note: HTMLElement;
  private input: HTMLInputElement;
  private back: HTMLButtonElement;
  private forward: HTMLButtonElement;
  private reload: HTMLButtonElement;
  private outside: HTMLButtonElement;
  /** The address the page is on ("" before the first one). */
  private url = "";
  private loading = false;
  /** The page exists (it is made with its first address). */
  private made = false;
  /** The view is the one its pane shows. */
  private on = false;
  private frame = 0;
  /** Where the page was last put ("" = hidden). */
  private placed = "";
  private disposed = false;

  constructor(private host: WebHost) {
    listen(host.backend);
    pages.set(this.id, this);

    this.el = document.createElement("div");
    this.el.className = "web-page";
    const bar = document.createElement("form");
    bar.className = "web-bar";
    bar.setAttribute("role", "search");
    this.back = iconButton("back", "Back", () => this.act("back"));
    this.back.append(glyph("chevron", 14));
    this.forward = iconButton("forward", "Forward", () => this.act("forward"));
    this.forward.append(glyph("chevron", 14));
    this.reload = iconButton("reload", "Load the page again", () => this.act(this.loading ? "stop" : "reload"));
    this.input = document.createElement("input");
    this.input.className = "web-url";
    this.input.type = "text";
    this.input.spellcheck = false;
    this.input.autocomplete = "off";
    this.input.placeholder = "Type an address or what to search for";
    this.input.setAttribute("aria-label", "Address");
    this.input.addEventListener("focus", () => this.input.select());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.input.value = this.url;
        this.input.blur();
      }
      e.stopPropagation();
    });
    this.outside = iconButton("outside", "Open this page in your browser", () => {
      if (this.url) void this.host.backend.openUrl(this.url).catch(() => {});
    });
    this.outside.append(glyph("external", 14));
    bar.append(this.back, this.forward, this.reload, this.input, this.outside);
    bar.addEventListener("submit", (e) => {
      e.preventDefault();
      this.go(this.input.value);
    });

    this.stage = document.createElement("div");
    this.stage.className = "web-stage";
    this.note = document.createElement("div");
    this.note.className = "web-note";
    this.stage.append(this.note);
    this.el.append(bar, this.stage);
    this.drawButtons();
    this.drawStart();
  }

  // ---- what the bar and the empty stage show ---------------------------------

  private drawButtons(): void {
    this.back.disabled = this.forward.disabled = this.reload.disabled = !this.made;
    this.outside.disabled = !this.url;
    this.reload.replaceChildren(glyph(this.loading ? "close" : "refresh", 14));
    this.reload.title = this.loading ? "Stop loading" : "Load the page again";
    this.reload.setAttribute("aria-label", this.reload.title);
    this.el.classList.toggle("loading", this.loading);
  }

  private say(text: string, cls = ""): void {
    this.note.className = `web-note ${cls}`.trim();
    this.note.replaceChildren();
    const line = document.createElement("p");
    line.textContent = text;
    this.note.append(line);
  }

  /** Before the first address: what this is, and the last pages of the project. */
  private drawStart(): void {
    this.say("Open a web page next to your work: type an address above, or a few words to search.");
    const list = recent(this.host.cwd());
    if (!list.length) return;
    const head = document.createElement("small");
    head.textContent = "LAST OPENED HERE";
    this.note.append(head);
    for (const url of list) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "web-recent";
      b.textContent = url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
      b.title = url;
      b.addEventListener("click", () => this.go(url));
      this.note.append(b);
    }
  }

  // ---- actions ---------------------------------------------------------------

  /** Open what was typed (or a full address). */
  go(text: string): void {
    const url = toAddress(text);
    if (!url || this.disposed) return;
    this.url = url;
    this.input.value = url;
    this.input.blur();
    remember(this.host.cwd(), url);
    if (this.host.backend.demo) {
      this.say("Web pages open here in the desktop app.");
      this.drawButtons();
      return;
    }
    this.loading = true;
    this.say("Loading…", "quiet");
    this.drawButtons();
    const place = this.where();
    this.host.backend
      .webOpen(this.id, url, place ?? { x: 0, y: 0, width: 1, height: 1 })
      .then(() => {
        if (this.disposed) {
          void this.host.backend.webClose(this.id).catch(() => {});
          return;
        }
        this.made = true;
        this.placed = place ? JSON.stringify(place) : "?";
        this.say("The page is hidden while something is in front of it.", "quiet");
        this.drawButtons();
        this.track();
      })
      .catch((err) => {
        this.loading = false;
        this.say(String(err), "error");
        this.drawButtons();
      });
  }

  private act(action: "back" | "forward" | "reload" | "stop"): void {
    if (this.made) void this.host.backend.webDo(this.id, action).catch(() => {});
  }

  /** The page started or finished loading an address. */
  loaded(url: string, loading: boolean): void {
    this.loading = loading;
    if (url && url !== "about:blank") {
      this.url = url;
      if (document.activeElement !== this.input) this.input.value = url;
      if (!loading) remember(this.host.cwd(), url);
    }
    this.drawButtons();
  }

  titled(title: string): void {
    this.input.title = title;
  }

  // ---- keeping the page over its place ----------------------------------------

  /** Where the page goes now, or null when it cannot show (out of sight, or something is in front). */
  private where(): WebPlace | null {
    if (!this.on || !this.stage.isConnected) return null;
    const box = this.stage.getBoundingClientRect();
    if (box.width < 40 || box.height < 40) return null;
    // The page is drawn over everything of the app: when a menu, a dialog
    // or another view covers its place, it has to go.
    const inset = 10;
    const points: Array<[number, number]> = [
      [box.left + box.width / 2, box.top + box.height / 2],
      [box.left + inset, box.top + inset],
      [box.right - inset, box.top + inset],
      [box.left + inset, box.bottom - inset],
      [box.right - inset, box.bottom - inset],
    ];
    for (const [x, y] of points) {
      const top = document.elementFromPoint(x, y);
      if (!top || !this.stage.contains(top)) return null;
    }
    return { x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) };
  }

  private track(): void {
    if (this.frame || this.disposed || !this.made) return;
    const step = () => {
      this.frame = 0;
      if (this.disposed || !this.made) return;
      const place = this.where();
      const key = place ? JSON.stringify(place) : "";
      if (key !== this.placed) {
        this.placed = key;
        void this.host.backend.webPlace(this.id, place).catch(() => {});
      }
      // Out of its pane's view there is nothing to follow until it is shown again.
      if (this.on) this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }

  /** The pane shows this view (true) or another one (false). */
  setOn(on: boolean): void {
    if (this.on === on) return;
    this.on = on;
    if (on) {
      if (!this.made && !this.url) this.drawStart();
      this.track();
      return;
    }
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.made && this.placed) {
      this.placed = "";
      void this.host.backend.webPlace(this.id, null).catch(() => {});
    }
  }

  focus(): void {
    if (!this.made) this.input.focus();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    pages.delete(this.id);
    if (this.made) void this.host.backend.webClose(this.id).catch(() => {});
    this.el.remove();
  }
}
