import type { Backend } from "./backend";
import { keys } from "./platform";

/** What Noir needs from the app: kept narrow so this file stays UI-only. */
export interface NoirHost {
  backend: Backend;
  /** Attach a picked image to the active conversation. */
  attachImage: (file: File) => void;
  /** Open the saved-prompts palette. */
  openPrompts: () => void;
}

/**
 * Extra pieces for the Noir design, added on top of what Studio builds:
 *  - a short list of shortcut rows at the top of the sessions sidebar,
 *  - a clipped long message with a "Show full message" toggle,
 *  - a copy button on code blocks,
 *  - small section ticks at the right edge of a conversation,
 *  - line numbers in code blocks,
 *  - a tool row in the composer (attach an image, saved prompts, files),
 *  - an account avatar at the foot of the icon rail.
 * Everything is plain DOM added next to the existing nodes; the stylesheet
 * (noir.css) decides how it looks. Nothing here runs outside Noir.
 */

const NS = "http://www.w3.org/2000/svg";
/** A message taller than this (px) is clipped until the reader opens it. */
const CLIP_HEIGHT = 168;
/** Most ticks drawn along the edge of one conversation. */
const MAX_TICKS = 24;

const ICON_PATHS: Record<string, string> = {
  compose: "M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z M14 7l3 3",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z M20 20l-4-4",
  prompts: "M5 5h14v10H9l-4 4z",
  chart: "M5 20V10 M12 20V4 M19 20v-7",
  copy: "M9 9h10v10H9z M5 15V5h10",
  check: "M5 12.5l4.5 4.5L19 7.5",
  plus: "M12 5v14 M5 12h14",
  files: "M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z",
  person: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4.5 20a7.5 7.5 0 0 1 15 0",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 7v5l3 2",
};

function svg(name: string, size = 16): SVGSVGElement {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("width", String(size));
  s.setAttribute("height", String(size));
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "1.7");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", ICON_PATHS[name] ?? "");
  s.append(p);
  return s;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

/** The text of a code block, without the gutter or the copy button we add. */
function codeOf(pre: HTMLElement): string {
  return [...pre.childNodes]
    .filter((n) => !(n instanceof HTMLElement && n.classList.contains("nr-skip")))
    .map((n) => n.textContent ?? "")
    .join("");
}

export class Noir {
  private pending = 0;

  private picker: HTMLInputElement | null = null;

  constructor(private host: NoirHost) {
    this.buildNav();
    this.buildAvatar();
    this.watch();
  }

  // ---- account avatar at the foot of the rail ----------------------------

  /** The signed-in GitHub login's initial, or a neutral person icon. Opens Settings. */
  private buildAvatar(): void {
    const group = document.querySelector<HTMLElement>("#rail .rail-end");
    if (!group || group.querySelector(".nr-avatar")) return;
    const b = make("button", "nr-avatar");
    b.type = "button";
    b.title = "Account and settings";
    b.setAttribute("aria-label", "Account and settings");
    b.append(svg("person", 16));
    b.addEventListener("click", () => document.getElementById("btn-settings")?.click());
    group.append(b);
    this.host.backend
      .githubAccounts()
      .then((accounts) => {
        const me = accounts.find((a) => a.active && a.signed_in) ?? accounts.find((a) => a.signed_in);
        if (!me?.login) return;
        b.replaceChildren(make("span", "nr-initial", me.login.charAt(0).toUpperCase()));
        b.title = `${me.login}: account and settings`;
        b.setAttribute("aria-label", b.title);
      })
      .catch(() => undefined);
  }

  // ---- sidebar shortcuts -------------------------------------------------

  private buildNav(): void {
    const side = document.getElementById("side");
    if (!side || side.querySelector(".nr-nav")) return;
    const row = (icon: string, label: string, hint: string, run: () => void): HTMLButtonElement => {
      const b = make("button", "nr-row");
      b.type = "button";
      const text = make("span", "nr-row-label", label);
      b.append(svg(icon), text);
      if (hint) b.append(make("kbd", "nr-kbd", keys(hint)));
      b.addEventListener("click", run);
      return b;
    };
    const click = (id: string) => () => document.getElementById(id)?.click();
    const nav = make("nav", "nr-nav");
    nav.setAttribute("aria-label", "Shortcuts");
    nav.append(
      row("compose", "New chat", "", () => document.querySelector<HTMLElement>(".rail-new")?.click()),
      row("search", "Search", "Ctrl+Shift+F", () => {
        const input = side.querySelector<HTMLInputElement>(".side-search input");
        if (input && input.offsetParent) input.focus();
        else document.getElementById("btn-side")?.click();
      }),
      row("prompts", "Prompts", "Ctrl+Shift+K", click("btn-prompts")),
      row("chart", "Dashboard", "", click("btn-dash")),
    );
    side.prepend(nav);
  }

  // ---- conversation extras ----------------------------------------------

  private watch(): void {
    const root = document.getElementById("workspace") ?? document.body;
    const obs = new MutationObserver(() => this.schedule());
    obs.observe(root, { childList: true, subtree: true });
    root.addEventListener("scroll", () => this.markActive(), true);
    window.addEventListener("resize", () => this.schedule());
    this.schedule();
  }

  private schedule(): void {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      this.decorate();
    });
  }

  private decorate(): void {
    document.querySelectorAll<HTMLElement>(".ch-user").forEach((u) => this.clip(u));
    document.querySelectorAll<HTMLElement>("pre.md-code").forEach((p) => {
      this.copyButton(p);
      this.numberLines(p);
    });
    document.querySelectorAll<HTMLElement>(".ch-input .st-bar").forEach((bar) => this.tools(bar));
    document.querySelectorAll<HTMLElement>(".chat").forEach((c) => this.ticks(c));
  }

  /** Long messages are cut short with a fade; a button opens the rest. */
  private clip(user: HTMLElement): void {
    if (user.dataset.nrClip) return;
    if (!user.offsetHeight) return; // hidden pane: measure later
    user.dataset.nrClip = "1";
    if (user.scrollHeight <= CLIP_HEIGHT + 24) return;
    user.classList.add("nr-clipped");
    const more = make("button", "nr-more", "Show full message");
    more.type = "button";
    more.setAttribute("aria-expanded", "false");
    more.addEventListener("click", () => {
      const open = user.classList.toggle("nr-open");
      more.textContent = open ? "Show less" : "Show full message";
      more.setAttribute("aria-expanded", String(open));
    });
    user.append(more);
  }

  /** A copy button in the corner of every code block. */
  private copyButton(pre: HTMLElement): void {
    if (pre.dataset.nrCopy) return;
    pre.dataset.nrCopy = "1";
    const b = make("button", "nr-copy nr-skip");
    b.type = "button";
    b.setAttribute("aria-label", "Copy code");
    b.title = "Copy";
    b.append(svg("copy", 14));
    b.addEventListener("click", () => {
      void navigator.clipboard?.writeText(codeOf(pre)).then(() => {
        b.replaceChildren(svg("check", 14));
        window.setTimeout(() => b.replaceChildren(svg("copy", 14)), 1400);
      });
    });
    pre.append(b);
  }

  /** Line numbers: a sticky gutter that stays put when long lines scroll sideways. */
  private numberLines(pre: HTMLElement): void {
    const count = codeOf(pre).replace(/\n$/, "").split("\n").length;
    let gutter = pre.querySelector<HTMLElement>(".nr-lines");
    if (count < 2) {
      gutter?.remove();
      return;
    }
    if (gutter?.dataset.n === String(count)) return;
    if (!gutter) {
      gutter = make("span", "nr-lines nr-skip");
      gutter.setAttribute("aria-hidden", "true");
      pre.prepend(gutter);
    }
    gutter.dataset.n = String(count);
    gutter.textContent = Array.from({ length: count }, (_, i) => i + 1).join("\n");
  }

  // ---- composer tool row -------------------------------------------------

  /** + (attach an image), a divider, then saved prompts and the files panel. */
  private tools(bar: HTMLElement): void {
    if (bar.querySelector(".nr-tools")) return;
    const group = make("span", "nr-tools");
    const tool = (icon: string, label: string, run: () => void): HTMLButtonElement => {
      const b = make("button", "nr-tool");
      b.type = "button";
      b.title = label;
      b.setAttribute("aria-label", label);
      b.append(svg(icon, 18));
      b.addEventListener("click", run);
      return b;
    };
    group.append(
      tool("plus", "Attach an image", () => this.pick()),
      make("span", "nr-tools-sep"),
      tool("prompts", "Saved prompts and commands", () => this.host.openPrompts()),
      tool("files", "Show or hide the operator panel (files, git, plan)", () => document.getElementById("btn-hud")?.click()),
    );
    bar.prepend(group);
  }

  private pick(): void {
    if (!this.picker) {
      const input = make("input");
      input.type = "file";
      input.accept = "image/*";
      input.multiple = true;
      input.hidden = true;
      input.addEventListener("change", () => {
        for (const file of Array.from(input.files ?? [])) this.host.attachImage(file);
        input.value = "";
      });
      document.body.append(input);
      this.picker = input;
    }
    this.picker.click();
  }

  /** One tick per user message along the right edge; the visible one is long. */
  private ticks(chat: HTMLElement): void {
    const list = chat.querySelector<HTMLElement>(".ch-list");
    if (!list) return;
    const marks = [...list.querySelectorAll<HTMLElement>(".ch-user")];
    let bar = chat.querySelector<HTMLElement>(".nr-ticks");
    if (marks.length < 2) {
      bar?.remove();
      return;
    }
    if (!bar) {
      bar = make("div", "nr-ticks");
      bar.setAttribute("aria-hidden", "true");
      chat.append(bar);
    }
    const shown = marks.slice(-MAX_TICKS);
    if (bar.childElementCount !== shown.length) {
      bar.replaceChildren(
        ...shown.map((m) => {
          const t = make("span", "nr-tick");
          t.addEventListener("click", () => m.scrollIntoView({ block: "start", behavior: "smooth" }));
          return t;
        }),
      );
    }
    (bar as HTMLElement & { _marks?: HTMLElement[] })._marks = shown;
    this.markActive();
  }

  private markActive(): void {
    document.querySelectorAll<HTMLElement>(".nr-ticks").forEach((bar) => {
      const marks = (bar as HTMLElement & { _marks?: HTMLElement[] })._marks ?? [];
      const list = bar.parentElement?.querySelector<HTMLElement>(".ch-list");
      if (!list) return;
      const top = list.getBoundingClientRect().top + 8;
      let active = 0;
      marks.forEach((m, i) => {
        if (m.getBoundingClientRect().top <= top + 40) active = i;
      });
      [...bar.children].forEach((t, i) => t.classList.toggle("on", i === active));
    });
  }
}
