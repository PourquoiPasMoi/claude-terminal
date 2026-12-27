/**
 * The list that opens over a prompt box for "/" (commands, at the start) and
 * "@" (files, folders and sub-agents, anywhere). It takes the arrow keys,
 * Enter, Tab and Escape only while it is open.
 */

import "./typeahead.css";
import type { Backend } from "./backend";
import { isChat } from "./chats";
import { commandSuggestions, commandsFor, filesFor, mentionSuggestions, recentCommandsKey, recentRefsKey, remember, type Suggestion } from "./complete";
import { glyph } from "./icons";
import { commandOf, marks, route, type Mark } from "./refs";

export interface ComposeHost {
  backend: Backend;
  /** The folder the conversation runs in. */
  cwd(): string;
  /** Files worked on in this conversation, newest first. */
  touched?(): string[];
  /** Pick files in a dialog and attach them. */
  chooseFiles?(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The label with the matched letters standing out. */
function lit(label: string, hits: number[]): (Node | string)[] {
  if (!hits.length) return [label];
  const on = new Set(hits);
  const out: (Node | string)[] = [];
  let from = 0;
  for (let i = 0; i < label.length; i++) {
    if (!on.has(i)) continue;
    let end = i;
    while (on.has(end + 1)) end++;
    out.push(label.slice(from, i), el("b", "", label.slice(i, end + 1)));
    from = end + 1;
    i = end;
  }
  out.push(label.slice(from));
  return out;
}

interface Trigger {
  kind: "/" | "@";
  /** Where the "/" or "@" stands. */
  from: number;
  query: string;
}

let openList: Typeahead | null = null;

export class Typeahead {
  private box: HTMLElement | null = null;
  private list!: HTMLElement;
  private items: Suggestion[] = [];
  private rows: HTMLElement[] = [];
  private at = 0;
  /** The choice was moved by hand, so a list arriving late keeps it. */
  private moved = false;
  private trigger: Trigger | null = null;
  /** Escape closed the list for the word starting here. */
  private dismissed: number | null = null;
  private composing = false;
  private hints = new Map<string, string>();
  private place = () => this.position();
  /** One of each, so a list being read is waited for once. */
  private commandsRead = () => this.arrived();
  private filesRead = () => {
    if (this.box) this.draw(true);
  };

  constructor(
    private input: HTMLTextAreaElement,
    /** What the list stands over. */
    private anchor: HTMLElement,
    private host: ComposeHost,
    /** The marks or the faint hint changed: draw the text again. */
    private redraw: () => void = () => {},
  ) {
    input.addEventListener("input", () => this.update());
    input.addEventListener("compositionstart", () => (this.composing = true));
    input.addEventListener("compositionend", () => {
      this.composing = false;
      this.update();
    });
    // Capture: before the box's own Enter, arrows and Escape.
    input.addEventListener("keydown", (event) => this.key(event), { capture: true });
    input.addEventListener("keyup", (event) => {
      if (/^(ArrowLeft|ArrowRight|Home|End)$/.test(event.key)) this.update();
    });
    input.addEventListener("click", () => this.update());
    input.addEventListener("blur", () => this.close());
  }

  get isOpen(): boolean {
    return !!this.box;
  }

  /** What to draw over the text: the marked words and the argument hint. */
  decor(text: string): { marks: Mark[]; ghost: string } {
    const command = /^\/([\w:.-]+) $/.exec(text);
    const ghost = command ? (this.hints.get(command[1]) ?? "") : "";
    return { marks: marks(text), ghost };
  }

  close(): void {
    this.trigger = null;
    if (!this.box) return;
    const box = this.box;
    this.box = null;
    this.rows = [];
    this.items = [];
    if (openList === this) openList = null;
    window.removeEventListener("resize", this.place);
    this.input.removeAttribute("aria-expanded");
    this.input.removeAttribute("aria-activedescendant");
    box.classList.add("leaving");
    window.setTimeout(() => box.remove(), 120);
  }

  private arrived(): void {
    this.learnHints();
    this.redraw();
    if (this.box) this.draw(true);
    else if (document.activeElement === this.input) this.update();
  }

  private learnHints(): void {
    const kept = commandsFor(this.host.backend, this.host.cwd(), this.commandsRead);
    for (const c of kept.value?.commands ?? []) if (c.hint) this.hints.set(c.name, c.hint);
  }

  private find(): Trigger | null {
    const value = this.input.value;
    const caret = this.input.selectionStart ?? value.length;
    if (caret !== this.input.selectionEnd) return null;
    const before = value.slice(0, caret);
    const slash = /^\/([^\s/]*)$/.exec(before);
    if (slash) return { kind: "/", from: 0, query: slash[1] };
    const at = /(^|\s)@(?:"([^"\n]*)|([^\s"]*))$/.exec(before);
    if (at) {
      const query = at[2] ?? at[3] ?? "";
      return { kind: "@", from: at.index + at[1].length, query };
    }
    return null;
  }

  private update(): void {
    if (this.composing) return;
    const trigger = this.find();
    if (!trigger) {
      this.dismissed = null;
      this.close();
      return;
    }
    if (trigger.from === this.dismissed) return;
    this.dismissed = null;
    const same = this.trigger?.kind === trigger.kind && this.trigger.query === trigger.query && this.trigger.from === trigger.from;
    this.trigger = trigger;
    if (same && this.box) return;
    this.draw(false);
  }

  /** The suggestions for what is typed, and whether they are still coming. */
  private gather(): { items: Suggestion[]; note: string } {
    const cwd = this.host.cwd();
    const { kind, query } = this.trigger!;
    if (kind === "/") {
      const kept = commandsFor(this.host.backend, cwd, this.commandsRead);
      this.learnHints();
      const note = kept.value ? "" : kept.failed ? "Claude Code's own list could not be read" : "Reading commands…";
      return { items: commandSuggestions(query, kept.value), note };
    }
    const files = filesFor(this.host.backend, cwd, this.filesRead);
    const commands = commandsFor(this.host.backend, cwd, this.commandsRead);
    const items = mentionSuggestions(query, cwd, files.value, commands.value?.agents ?? [], this.host.touched?.() ?? []);
    if (this.host.chooseFiles && isChat(cwd) && !query) {
      items.push({ group: "Elsewhere", icon: "attach", label: "Choose a file…", hits: [], detail: "Attach from anywhere on this computer", tag: "", insert: "", key: "" });
    }
    const note = !files.value ? (files.failed ? "The folder could not be read" : "Reading files…") : files.value.truncated ? "Very large folder: not every file is listed" : "";
    return { items, note };
  }

  private draw(keep: boolean): void {
    if (!this.trigger || document.activeElement !== this.input) return;
    if (!keep) this.moved = false;
    const chosen = this.moved ? this.items[this.at]?.label : undefined;
    const { items, note } = this.gather();
    // A sentence with an "@" in it, or a path: nothing to offer, stay out of the way.
    if (!items.length && !note && this.trigger.query.length > 24) return this.close();
    this.items = items;
    this.at = Math.max(0, chosen ? items.findIndex((i) => i.label === chosen) : 0);

    if (!this.box) this.open();
    this.rows = [];
    const children: HTMLElement[] = [];
    let group = "";
    items.forEach((item, i) => {
      if (item.group && item.group !== group) {
        group = item.group;
        children.push(el("div", "ta-group", group));
      }
      const row = el("div", "ta-row");
      row.id = `ta-row-${i}`;
      row.setAttribute("role", "option");
      const name = el("span", "ta-name");
      name.append(...lit(item.label, item.hits));
      const detail = el("span", "ta-detail", item.detail);
      row.append(glyph(item.icon, 15), name, detail);
      if (item.tag) row.append(el("span", item.tag.startsWith("opens") ? "ta-tag ta-away" : "ta-tag", item.tag));
      row.title = item.detail ? `${item.label}\n${item.detail}` : item.label;
      row.addEventListener("mousemove", () => {
        this.moved = true;
        this.select(i, false);
      });
      // Keep the caret in the text box.
      row.addEventListener("mousedown", (event) => event.preventDefault());
      row.addEventListener("click", () => this.accept(i, false));
      this.rows.push(row);
      children.push(row);
    });
    if (!items.length) children.push(el("div", "ta-empty", note || (this.trigger.kind === "/" ? "No command matches" : "No file matches")));
    else if (note) children.push(el("div", "ta-note", note));
    this.list.replaceChildren(...children);
    this.select(this.at, true);
    this.position();
  }

  private open(): void {
    openList?.close();
    openList = this;
    const box = el("div", "ta-pop");
    this.list = el("div", "ta-list");
    this.list.id = "ta-list";
    this.list.setAttribute("role", "listbox");
    this.list.setAttribute("aria-label", this.trigger!.kind === "/" ? "Commands" : "Files and agents");
    const keys = el("div", "ta-keys");
    const hint = (key: string, does: string) => {
      const span = el("span", "");
      span.append(el("kbd", "", key), ` ${does}`);
      return span;
    };
    keys.append(hint("↑↓", "move"), hint("Enter", "pick"), hint("Tab", this.trigger!.kind === "/" ? "complete" : "open folder"), hint("Esc", "close"));
    box.append(this.list, keys);
    box.addEventListener("mousedown", (event) => event.preventDefault());
    document.body.append(box);
    this.box = box;
    this.input.setAttribute("aria-expanded", "true");
    window.addEventListener("resize", this.place);
  }

  private position(): void {
    if (!this.box) return;
    const r = this.anchor.getBoundingClientRect();
    if (!r.width) return this.close();
    const width = Math.min(Math.max(r.width, 260), 620, window.innerWidth - 16);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
    const above = r.top - 14;
    const below = window.innerHeight - r.bottom - 14;
    const up = above >= Math.min(260, this.box.offsetHeight) || above >= below;
    const s = this.box.style;
    s.width = `${width}px`;
    s.left = `${left}px`;
    s.top = up ? "auto" : `${r.bottom + 6}px`;
    s.bottom = up ? `${window.innerHeight - r.top + 6}px` : "auto";
    this.box.classList.toggle("down", !up);
    this.box.style.setProperty("--ta-room", `${Math.max(90, (up ? above : below) - 34)}px`);
  }

  private select(i: number, scroll: boolean): void {
    this.at = i;
    this.rows.forEach((row, n) => {
      row.classList.toggle("on", n === i);
      row.setAttribute("aria-selected", String(n === i));
    });
    const row = this.rows[i];
    if (!row) return;
    this.input.setAttribute("aria-activedescendant", row.id);
    if (!scroll) return;
    const head = row.previousElementSibling?.classList.contains("ta-group") ? (row.previousElementSibling as HTMLElement).offsetHeight : 0;
    if (row.offsetTop - head < this.list.scrollTop) this.list.scrollTop = row.offsetTop - head;
    else if (row.offsetTop + row.offsetHeight > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = row.offsetTop + row.offsetHeight - this.list.clientHeight;
  }

  private key(event: KeyboardEvent): void {
    if (!this.box || event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const take = () => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    if (event.key === "Escape") {
      take();
      event.stopPropagation();
      this.dismissed = this.trigger?.from ?? null;
      this.close();
      return;
    }
    if (!this.items.length) return;
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey) {
      take();
      const step = event.key === "ArrowUp" ? -1 : 1;
      this.moved = true;
      this.select((this.at + step + this.items.length) % this.items.length, true);
      return;
    }
    if ((event.key !== "Enter" && event.key !== "Tab") || event.shiftKey) return;
    const item = this.items[this.at];
    // A command typed out in full that needs nothing more: Enter sends it, as in the terminal.
    if (event.key === "Enter" && this.trigger?.kind === "/" && this.input.value.trim() === item.insert.trim()) {
      const where = route(commandOf(item.insert)!);
      if (!item.hint || where !== "send") {
        this.close();
        return;
      }
    }
    take();
    this.accept(this.at, event.key === "Tab");
  }

  private accept(i: number, tab: boolean): void {
    const item = this.items[i];
    const trigger = this.trigger;
    if (!item || !trigger) return;
    const caret = this.input.selectionStart ?? this.input.value.length;
    if (!item.insert) {
      // "Choose a file…": the "@" is replaced by what gets attached.
      this.replace(trigger.from, caret, "");
      this.close();
      this.host.chooseFiles?.();
      return;
    }
    const drill = tab && !!item.into;
    if (item.hint) this.hints.set(item.key, item.hint);
    if (!drill) remember(trigger.kind === "/" ? recentCommandsKey : recentRefsKey(this.host.cwd()), item.key);
    // No second space when one follows already.
    let text = drill ? item.into! : item.insert;
    if (text.endsWith(" ") && this.input.value[caret] === " ") text = text.slice(0, -1);
    this.replace(trigger.from, caret, text);
    if (!drill) this.close();
    else this.update();
  }

  /** Put text in place of a range, keeping the box's undo history. */
  private replace(from: number, to: number, text: string): void {
    this.input.focus();
    this.input.setSelectionRange(from, to);
    const done = text ? document.execCommand("insertText", false, text) : document.execCommand("delete");
    if (!done) {
      this.input.setRangeText(text, from, to, "end");
      this.input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
}
