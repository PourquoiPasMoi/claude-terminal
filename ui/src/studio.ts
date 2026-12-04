// The Studio design: the same app, laid out like a calm desktop chat client.
// A slim icon rail on the left holds the buttons the title bar had, the
// conversation sits in a rounded card, the model picker moves into the
// composer and Claude itself floats in a card on the right.
// Everything here only moves existing elements and adds a few small ones, so
// every feature keeps working exactly as in the Classic design.

import { mascot } from "./mascot";
import { closeMenu, menuOpenFrom, showMenuBelow } from "./menu";

export interface StudioHost {
  /** Start a new conversation in the active project. */
  newChat(): void;
}

import { bellIcon, gearIcon, limitsIcon, setLimits, setUpdate, syncCalm, updateIcon, watchBell, glyph, hasGlyph, heatIcons } from "./icons";

const NS = "http://www.w3.org/2000/svg";

/** Line icons, drawn on a 20 x 20 grid. */
const ICONS: Record<string, string> = {
  new: "M10 4.5v11M4.5 10h11",
  edit: "M4 16h3l8.5-8.5-3-3L4 13v3zM11 6l3 3",
  side: "M3.5 4.5h13v11h-13zM8 4.5v11",
  sideRight: "M3.5 4.5h13v11h-13zM12 4.5v11",
  dash: "M4 16V10M8 16V5M12 16v-7M16 16v-4",
  prompts: "M5 4.5h10v11l-5-3-5 3z",
  bell: "M6 13.5V9a4 4 0 0 1 8 0v4.5M4.5 13.5h11M8.5 16h3",
  claude: "M4 6.5h12v6H4zM6 12.5v2.5M9 12.5v2.5M11 12.5v2.5M14 12.5v2.5M7.5 9h.01M12.5 9h.01",
  settings:
    "M8.6 2.5h2.8l.4 2.1 1.5.9 2-.7 1.4 2.4-1.6 1.4v1.8l1.6 1.4-1.4 2.4-2-.7-1.5.9-.4 2.1H8.6l-.4-2.1-1.5-.9-2 .7-1.4-2.4 1.6-1.4V9.6L3.3 8.2l1.4-2.4 2 .7 1.5-.9zM10 7.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8z",
  download: "M10 5.5v6.5M7.25 9.5 10 12.25 12.75 9.5M6.5 14.5h7",
  send: "M10 15.5v-11M5.5 9 10 4.5 14.5 9",
  // pane header tools
  remote: "M7 3.5h6a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1zM9 14h2",
  work: "M4.5 4.5h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM3.5 11.5h13",
  splitRight: "M4.5 4.5h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM10 4.5v11",
  splitDown: "M4.5 4.5h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM3.5 10h13",
  close: "M6 6l8 8M14 6l-8 8",
  more: "M5 10h.01M10 10h.01M15 10h.01",
};

function icon(name: string, size = 18): SVGSVGElement {
  if (hasGlyph(name)) {
    const g = glyph(name, size);
    g.classList.add("st-icon");
    return g;
  }
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("st-icon");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name] ?? "");
  svg.append(path);
  return svg;
}

/** Words that stay in capitals, and names that keep one. */
const KEEP = new Set(["MCP", "API", "CPU", "GPU", "RAM", "URL", "PR", "PRS", "ID", "UI", "CLI", "SSH", "JSON", "CSV", "HTML", "CSS", "README", "OK", "PID", "IP", "LAN", "USB", "AI", "MD", "TS", "JS", "VS", "NPM", "SF"]);
const NAMES = new Set(["OPUS", "SONNET", "HAIKU", "FABLE", "CLAUDE", "GIT", "GITHUB", "WINDOWS", "MAC", "MACOS", "MAX", "PRO"]);

/** "PLAN LIMITS · MAX" -> "Plan limits · Max". */
function sentence(text: string): string {
  let first = true;
  return text.replace(/[A-Za-z][A-Za-z']*/g, (word) => {
    const up = word.toUpperCase();
    let out: string;
    if (word !== up) out = word;
    else if (KEEP.has(up)) out = up;
    else if (NAMES.has(up) || first) out = up[0] + up.slice(1).toLowerCase();
    else out = up.toLowerCase();
    first = false;
    return out;
  });
}

export class Studio {
  constructor(private host: StudioHost) {
    this.buildRail();
    this.retitle();
    this.watchPanes();
    this.watchCase();
  }

  /**
   * Classic writes its labels in capitals (MODEL, PLAN LIMITS, LIVE). Studio
   * reads them as sentences: rewrite those text nodes as they appear. The
   * conversation, code and terminals are never touched.
   */
  private watchCase(): void {
    const skip = ".ch-status, .ch-list, .xterm, .md, code, pre, textarea, input, #hud-list .node, .term";
    const fix = (node: Node) => {
      if (node.nodeType !== 3) return;
      let text = node.textContent ?? "";
      // "PROJECT  project": a capital label glued to a name
      const glued = /^([A-Z][A-Z ·]{2,}?)(\s{2,})(\S.*)$/s.exec(text);
      if (glued && !glued[3].match(/^[A-Z ·]+$/)) {
        const parent = node.parentElement;
        if (!parent || parent.closest(skip)) return;
        node.textContent = sentence(glued[1]) + (glued[3].startsWith("·") ? " " : " · ") + glued[3];
        return;
      }
      if (!/[A-Z]{3}/.test(text) || /[a-z]{2}/.test(text.replace(/[A-Za-z]+\.[a-z]+/g, ""))) return;
      const parent = node.parentElement;
      if (!parent || parent.closest(skip)) return;
      const next = sentence(text);
      if (next !== text) node.textContent = next;
    };
    const walk = (root: Node) => {
      if (root.nodeType === 3) return fix(root);
      if (root.nodeType !== 1 || (root as Element).closest(skip)) return;
      const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = it.nextNode(); n; n = it.nextNode()) fix(n);
    };
    walk(document.body);
    let queued = new Set<Node>();
    let pending = false;
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "characterData") queued.add(r.target);
        else r.addedNodes.forEach((n) => queued.add(n));
      }
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        const batch = queued;
        queued = new Set();
        pending = false;
        batch.forEach(walk);
      });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  /** Move the title bar's buttons into an icon rail on the left. */
  private buildRail(): void {
    const stage = document.getElementById("stage");
    if (!stage) return;
    const rail = document.createElement("nav");
    rail.id = "rail";
    rail.setAttribute("aria-label", "Main");

    const top = document.createElement("div");
    top.className = "rail-group";
    const fresh = document.createElement("button");
    fresh.type = "button";
    fresh.className = "rail-btn rail-new";
    fresh.title = "New chat in this project";
    fresh.setAttribute("aria-label", "New chat");
    fresh.append(icon("edit"));
    fresh.addEventListener("click", () => this.host.newChat());
    top.append(fresh);

    const move = (id: string, name: string | SVGSVGElement, label: string, group: HTMLElement) => {
      const button = document.getElementById(id);
      if (!button) return;
      // Keep any live parts (the bell's count), swap the words for an icon.
      const keep = [...button.children].filter((child) => child.tagName === "SPAN");
      button.replaceChildren(typeof name === "string" ? icon(name) : name, ...keep);
      button.classList.add("rail-btn");
      button.setAttribute("aria-label", label);
      if (!button.title) button.title = label;
      group.append(button);
    };
    move("btn-dash", "dash", "Usage dashboard", top);
    move("btn-prompts", "prompts", "Saved prompts", top);

    const bottom = document.createElement("div");
    bottom.className = "rail-group rail-end";
    move("btn-bell", bellIcon(), "Notifications", bottom);
    move("btn-settings", gearIcon(), "Settings", bottom);
    const bell = document.getElementById("btn-bell");
    const count = document.getElementById("bell-n");
    if (bell && count) watchBell(bell, count);
    syncCalm();
    heatIcons();
    document.getElementById("set-fx")?.addEventListener("change", () => window.setTimeout(syncCalm, 0));

    rail.append(top, bottom);
    stage.prepend(rail);
    this.buildSideToggle();
    this.buildHudToggle();
    this.watchPanelWidths();
    this.buildUptime();
    this.buildPopOut();
    this.buildUsage(bottom);
    this.buildUpdate(bottom);
    this.buildClaudeSplit();
  }

  /**
   * Plan limits live behind a ring at the foot of the rail: the ring shows
   * how much of the tightest limit is used, a click opens the full list.
   */
  private buildUsage(group: HTMLElement): void {
    const limits = document.getElementById("limits");
    if (!limits) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rail-btn st-usage-btn";
    btn.setAttribute("aria-expanded", "false");
    const ring = limitsIcon();
    btn.append(ring);
    const card = document.createElement("div");
    card.id = "st-usage";
    card.hidden = true;
    card.append(limits);
    document.body.append(card);
    group.prepend(btn);

    const sync = () => {
      const used = [...limits.querySelectorAll(".limit .row > b")].map((b) => parseInt(b.textContent ?? "", 10)).filter((n) => !Number.isNaN(n));
      const top = used.length ? Math.max(...used) : 0;
      setLimits(ring, top);
      btn.classList.toggle("high", top >= 80);
      btn.title = used.length ? `Plan limits: ${top}% of the tightest one used` : "Plan limits";
    };
    new MutationObserver(sync).observe(limits, { childList: true, subtree: true, characterData: true });
    sync();

    const close = () => {
      card.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    };
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!card.hidden) return close();
      const box = btn.getBoundingClientRect();
      card.style.left = `${Math.round(box.right + 8)}px`;
      card.style.bottom = `${Math.round(window.innerHeight - box.bottom)}px`;
      card.hidden = false;
      btn.setAttribute("aria-expanded", "true");
    });
    document.addEventListener("pointerdown", (event) => {
      if (!card.hidden && !card.contains(event.target as Node) && !btn.contains(event.target as Node)) close();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") close();
    });
  }

  /**
   * An update shows as its own round button at the top of the rail's bottom
   * group, like other desktop apps; a click downloads and installs it (the
   * app restarts by itself). Settings' dot is not shown in Studio.
   */
  private buildUpdate(group: HTMLElement): void {
    const settings = document.getElementById("btn-settings");
    const install = document.getElementById("set-install") as HTMLButtonElement | null;
    if (!settings || !install) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "st-update";
    btn.className = "rail-btn";
    btn.hidden = true;
    const glyph = updateIcon();
    btn.append(glyph);
    const tip = document.createElement("span");
    tip.className = "st-tip";
    tip.textContent = "Update available";
    btn.append(tip);
    btn.setAttribute("aria-label", "Update available");
    group.prepend(btn);
    btn.addEventListener("click", () => {
      if (install.disabled) return;
      install.click();
    });
    const sync = () => {
      btn.hidden = !settings.classList.contains("has-update");
      const busy = install.disabled;
      btn.classList.toggle("busy", busy);
      const width = parseFloat(fill?.style.width ?? "") || 0;
      const installing = busy && /install/i.test(statusEl?.textContent ?? "");
      setUpdate(glyph, installing ? "done" : busy ? "down" : "idle", width / 100);
      tip.textContent = installing ? "Installing, the app will restart…" : busy ? `Downloading the update… ${Math.round(width)}%` : "Update available";
    };
    const fill = document.getElementById("set-progress-fill");
    const statusEl = document.getElementById("set-update-status");
    if (fill) new MutationObserver(sync).observe(fill, { attributes: true, attributeFilter: ["style"] });
    if (statusEl) new MutationObserver(sync).observe(statusEl, { childList: true, characterData: true, subtree: true });
    new MutationObserver(sync).observe(settings, { attributes: true, attributeFilter: ["class"] });
    if (import.meta.env.DEV) {
      // Test build only: Ctrl+Alt+U plays a pretend update (waiting, downloading, installing).
      document.addEventListener("keydown", (event) => {
        if (!(event.ctrlKey && event.altKey && event.key.toLowerCase() === "u")) return;
        btn.hidden = false;
        setUpdate(glyph, "idle");
        let share = 0;
        window.setTimeout(() => {
          const timer = window.setInterval(() => {
            share = Math.min(1, share + 0.02 + Math.random() * 0.03);
            setUpdate(glyph, "down", share);
            tip.textContent = `Downloading the update… ${Math.round(share * 100)}%`;
            if (share >= 1) {
              window.clearInterval(timer);
              setUpdate(glyph, "done");
              tip.textContent = "Installing, the app will restart…";
              window.setTimeout(() => setUpdate(glyph, "idle"), 2500);
            }
          }, 120);
        }, 2000);
      });
    }
    new MutationObserver(sync).observe(install, { attributes: true, attributeFilter: ["disabled"] });
    sync();
  }

  /** A bar under Claude, like the one above the tabs: drag it to give the avatar more or less room. */
  private buildClaudeSplit(): void {
    const detail = document.getElementById("detail");
    if (!detail || document.getElementById("st-claude-split")) return;
    const bar = document.createElement("div");
    bar.id = "st-claude-split";
    bar.className = "hud-split";
    bar.setAttribute("role", "separator");
    bar.title = "Drag to make Claude's part taller or shorter. Double-click: back to its normal height.";
    detail.after(bar);
    // One bar is enough: this one sizes Claude and the tabs take the rest, so
    // the old bar above the tabs goes and its fixed height with it.
    const top = document.getElementById("hud-top");
    if (top) {
      top.style.height = "";
      top.classList.remove("sized");
    }
    const apply = (px: number | null) => {
      if (px === null) document.body.style.removeProperty("--st-entity-h");
      else document.body.style.setProperty("--st-entity-h", `${Math.round(px)}px`);
      window.dispatchEvent(new Event("resize"));
    };
    const saved = Number(localStorage.getItem("stEntityH"));
    if (saved) apply(saved);
    bar.addEventListener("dblclick", () => {
      localStorage.removeItem("stEntityH");
      apply(null);
    });
    bar.addEventListener("pointerdown", (event) => {
      const entity = document.getElementById("entity");
      if (!entity) return;
      event.preventDefault();
      bar.setPointerCapture(event.pointerId);
      document.body.classList.add("dragging-y");
      const start = entity.getBoundingClientRect().height;
      let height = start;
      const move = (e: PointerEvent) => {
        height = Math.min(420, Math.max(56, start + e.clientY - event.clientY));
        apply(height);
      };
      const up = () => {
        document.body.classList.remove("dragging-y");
        bar.removeEventListener("pointermove", move);
        bar.removeEventListener("pointerup", up);
        bar.removeEventListener("pointercancel", up);
        localStorage.setItem("stEntityH", String(Math.round(height)));
      };
      bar.addEventListener("pointermove", move);
      bar.addEventListener("pointerup", up);
      bar.addEventListener("pointercancel", up);
    });
  }

  /**
   * The sessions panel folds away from a button at the top left, like other
   * desktop apps, or with Ctrl+Shift+S from anywhere (terminals included).
   */
  private buildSideToggle(): void {
    const button = document.getElementById("btn-side");
    const bar = document.getElementById("titlebar");
    if (!button || !bar) return;
    button.replaceChildren(icon("side"));
    button.classList.add("st-side-toggle");
    button.title = "Show or hide the sidebar (Ctrl+Shift+S)";
    button.setAttribute("aria-label", "Toggle sidebar");
    bar.prepend(button);
    window.addEventListener(
      "keydown",
      (event) => {
        const ctrl = (event.ctrlKey || event.metaKey) && !event.altKey;
        if (!ctrl || !event.shiftKey || event.code !== "KeyS") return;
        event.preventDefault();
        event.stopPropagation();
        button.click();
      },
      true,
    );
  }

  /** The operator panel is on the right: so is its button, at the end of the title bar. */
  private buildHudToggle(): void {
    const button = document.getElementById("btn-hud");
    const bar = document.getElementById("titlebar");
    if (!button || !bar) return;
    button.replaceChildren(icon("sideRight"));
    button.classList.add("st-side-toggle", "st-hud-toggle");
    button.title = "Show or hide the operator panel";
    button.setAttribute("aria-label", "Toggle operator panel");
    const win = bar.querySelector(".win");
    if (win) bar.insertBefore(button, win);
    else bar.append(button);
  }

  /** The side panels slide out by their own width: keep it where the styles can read it. */
  /**
   * The session's running time sits next to its cost in the active terminal's
   * header (copied from the Operator panel's clock, which keeps counting).
   */
  private buildUptime(): void {
    const source = document.getElementById("stat-uptime");
    if (!source) return;
    const chip = document.createElement("span");
    chip.className = "pane-up";
    chip.title = "How long this session has been running";
    const place = () => {
      chip.textContent = source.textContent ?? "";
      const head = document.querySelector(".pane.active .pane-cost") ?? document.querySelector(".pane .pane-cost");
      if (head && chip.previousElementSibling !== head) head.after(chip);
    };
    new MutationObserver(place).observe(source, { childList: true, characterData: true, subtree: true });
    place();
  }

  private watchPanelWidths(): void {
    for (const id of ["side", "hud"]) {
      const panel = document.getElementById(id);
      if (!panel) continue;
      const set = () => {
        if (panel.offsetWidth) document.body.style.setProperty(`--st-${id}-w`, `${panel.offsetWidth}px`);
      };
      new ResizeObserver(set).observe(panel);
      set();
    }
    // No slide on the first paint.
    requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add("st-ready")));
  }

  /** The operator's float button says what it does, instead of a link state. */
  private buildPopOut(): void {
    const pop = document.getElementById("op-pop");
    if (!pop || pop.querySelector(".st-pop-label")) return;
    const label = document.createElement("span");
    label.className = "st-pop-label";
    label.textContent = "Pop out";
    pop.prepend(label);
    pop.title = "Float Claude over the app and free this space";
  }

  /** A quieter title: just the name, like a native window. */
  private retitle(): void {
    const brand = document.querySelector("#titlebar .brand");
    if (!brand) return;
    // The app's own figure (the same pixel Claude as the window icon).
    const mark = mascot("st-mark");
    mark.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "st-name";
    name.textContent = "Claude Terminal";
    brand.replaceChildren(mark, name);
    brand.setAttribute("data-tauri-drag-region", "");
  }

  /** Every terminal pane, now and later, gets the Studio composer. */
  private watchPanes(): void {
    const root = document.getElementById("workspace");
    if (!root) return;
    const fit = () => root.querySelectorAll<HTMLElement>(".pane").forEach((pane) => this.fitPane(pane));
    fit();
    new MutationObserver(fit).observe(root, { childList: true, subtree: true });
  }

  /**
   * The composer: the chat's input field gets a bottom bar with the model
   * picker (moved from the pane header) and a round send button.
   */
  private fitPane(pane: HTMLElement): void {
    this.fitHead(pane);
    const input = pane.querySelector<HTMLElement>(".ch-input");
    if (!input || input.querySelector(".st-bar")) return;
    const textarea = input.querySelector<HTMLTextAreaElement>("textarea");
    if (!textarea) return;
    textarea.placeholder = "Message Claude";

    const bar = document.createElement("div");
    bar.className = "st-bar";
    const spacer = document.createElement("span");
    spacer.className = "st-spacer";
    const pick = pane.querySelector<HTMLElement>(".pane-head .pane-pick");
    const ctx = pane.querySelector<HTMLElement>(".pane-head .pane-ctx");
    const slot = document.createElement("span");
    slot.className = "st-pick-slot";
    if (pick) slot.append(pick);

    const send = document.createElement("button");
    send.type = "button";
    send.className = "st-send";
    send.title = "Send (Enter)";
    send.setAttribute("aria-label", "Send");
    send.append(icon("send", 16));
    send.addEventListener("click", () => {
      textarea.focus();
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    });
    const sync = () => send.classList.toggle("ready", textarea.value.trim().length > 0);
    textarea.addEventListener("input", sync);
    textarea.addEventListener("keyup", sync);

    bar.append(slot, spacer, send);
    if (ctx) bar.insertBefore(ctx, send);
    input.append(bar);
  }

  /**
   * The pane header: Chat, Terminal, Map and Plan become one segmented
   * control with short labels; the other buttons stay icons only.
   */
  private fitHead(pane: HTMLElement): void {
    const head = pane.querySelector<HTMLElement>(".pane-head");
    if (!head || head.querySelector(".st-seg")) return;
    const modes = [...head.querySelectorAll<HTMLElement>(".pane-mode-btn")];
    if (!modes.length) return;
    const names = ["Chat", "Terminal", "Map", "Plan", "Local", "GitHub"];
    const seg = document.createElement("div");
    seg.className = "st-seg";
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "View");
    modes[0].before(seg);
    const keys = ["chat", "terminal", "map", "plan", "local", "github"];
    modes.forEach((b, i) => {
      const old = b.querySelector("svg");
      if (old && keys[i]) old.replaceWith(glyph(keys[i], 15));
      const label = b.querySelector("span");
      if (label) {
        label.className = "st-seg-label";
        label.textContent = names[i] ?? label.textContent;
      }
      seg.append(b);
    });
    const tools = document.createElement("span");
    tools.className = "st-head-sep";
    seg.after(tools);
    // The tools: Remote as a small labelled switch, everything else in one
    // "more" menu, so the header holds two quiet controls instead of a row
    // of little pictures. The original buttons stay (hidden) and do the work.
    const remote = head.querySelector<HTMLElement>(".pane-remote-btn");
    if (remote) {
      remote.querySelector("svg")?.remove();
      const label = remote.querySelector("span");
      if (label) {
        label.className = "st-remote-label";
        label.textContent = "Remote";
      }
      const lamp = document.createElement("i");
      lamp.className = "st-lamp";
      remote.prepend(lamp);
      remote.classList.add("st-remote");
    }
    const hidden = (selector: string) => head.querySelector<HTMLElement>(selector);
    const work = hidden(".pane-work-btn");
    const right = hidden(".pane-split-right");
    const down = hidden(".pane-split-down");
    const close = hidden(".pane-close-btn");
    for (const b of [work, right, down, close]) b?.classList.add("st-tucked");
    const more = document.createElement("button");
    more.type = "button";
    more.className = "pane-btn st-more";
    more.title = "More";
    more.setAttribute("aria-label", "More");
    more.setAttribute("aria-haspopup", "menu");
    more.append(icon("more", 16));
    more.addEventListener("click", () => {
      if (menuOpenFrom(more)) {
        closeMenu();
        return;
      }
      showMenuBelow(more, [
        { label: "Split right", hint: "Ctrl+Shift+D", action: () => right?.click() },
        { label: "Split down", hint: "Ctrl+Shift+E", action: () => down?.click() },
        { label: "Work panel", hint: "Ctrl+Shift+J", checked: work?.getAttribute("aria-pressed") === "true", action: () => work?.click() },
        // Only with more than one terminal, as in Classic.
        ...(document.body.classList.contains("multi")
          ? (["-", { label: "Close terminal", hint: "Ctrl+Shift+W", danger: true, action: () => close?.click() }] as const)
          : []),
      ]);
    });
    // Before the close button: the base rules hide a header's last button.
    if (close) close.before(more);
    else head.append(more);
  }
}
