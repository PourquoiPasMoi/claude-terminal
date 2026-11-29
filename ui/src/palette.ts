import type { Backend, CommandInfo } from "./backend";
import { GROUPS } from "./commands";
import { mod } from "./platform";
import { prefJson, setPrefJson } from "./prefs";

export interface Snippet {
  name: string;
  text: string;
}

const DEFAULT_SNIPPETS: Snippet[] = [
  { name: "Explain this project", text: "Give me a short tour of this project: what it does, how it is laid out, and where to start reading." },
  { name: "Review my changes", text: "Review the uncommitted changes in this repo for bugs and unclear code. List problems by severity." },
  { name: "Write tests", text: "Write tests for the code you just changed, run them, and fix anything that fails." },
  { name: "Commit", text: "Commit the current changes with a clear, short commit message." },
];

export function loadSnippets(): Snippet[] {
  const list = prefJson<Snippet[] | null>("snippets", null);
  return Array.isArray(list) ? list.filter((s) => s && typeof s.text === "string") : DEFAULT_SNIPPETS;
}

export function saveSnippets(list: Snippet[]): void {
  setPrefJson("snippets", list);
}

export interface PaletteHost {
  backend: Backend;
  cwd(): string;
  /** Type text into the focused terminal, sending it when `send` is set. False if no session runs. */
  insert(text: string, send: boolean): boolean;
  /** Run a slash command in the focused terminal. */
  run(command: string): boolean;
  /** Open Settings at the snippet list. */
  editSnippets(): void;
  closed(): void;
}

type Item =
  | { kind: "snippet"; label: string; detail: string; text: string }
  | { kind: "command"; label: string; detail: string; tag: string }
  | { kind: "edit"; label: string; detail: string };

/**
 * Ctrl+Shift+K: saved prompts and slash commands, filtered as you type.
 * Enter types a prompt into the terminal (Ctrl+Enter sends it too) or runs
 * a command.
 */
export class Palette {
  private root: HTMLElement;
  private input: HTMLInputElement;
  private list: HTMLElement;
  private status: HTMLElement;
  private items: Item[] = [];
  private shown: Item[] = [];
  private index = 0;
  private custom: CommandInfo[] = [];

  constructor(private host: PaletteHost) {
    this.root = document.createElement("div");
    this.root.id = "palette";
    this.root.hidden = true;
    const box = document.createElement("div");
    box.className = "palette-box";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "Prompts and commands");
    this.input = document.createElement("input");
    this.input.type = "text";
    this.input.placeholder = "Find a saved prompt or a command…";
    this.input.spellcheck = false;
    this.list = document.createElement("ol");
    this.list.className = "palette-list";
    this.list.setAttribute("role", "listbox");
    this.status = document.createElement("div");
    this.status.className = "palette-foot";
    box.append(this.input, this.list, this.status);
    this.root.append(box);
    document.body.append(this.root);

    this.input.addEventListener("input", () => {
      this.index = 0;
      this.filter();
    });
    this.input.addEventListener("keydown", (event) => this.key(event));
    this.root.addEventListener("pointerdown", (event) => {
      if (event.target === this.root) this.close();
    });
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  open(): void {
    this.root.hidden = false;
    this.input.value = "";
    this.index = 0;
    this.build();
    this.input.focus();
    void this.host.backend
      .listCommands(this.host.cwd())
      .then((list) => {
        this.custom = list;
        if (this.isOpen) this.build();
      })
      .catch(() => {});
  }

  close(): void {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.host.closed();
  }

  private build(): void {
    const snippets: Item[] = loadSnippets().map((s) => ({
      kind: "snippet",
      label: s.name || s.text.slice(0, 40),
      detail: s.text,
      text: s.text,
    }));
    const custom: Item[] = this.custom.map((c) => ({
      kind: "command",
      label: `/${c.name}`,
      detail: c.description,
      tag: c.kind === "skill" ? "SKILL" : "COMMAND",
    }));
    const builtIn: Item[] = GROUPS.flatMap((g) =>
      g.commands.map((c) => ({ kind: "command" as const, label: `/${c.name}`, detail: c.description, tag: "BUILT-IN" })),
    );
    this.items = [...snippets, ...custom, ...builtIn, { kind: "edit", label: "Edit saved prompts…", detail: "Add, change or remove prompts in Settings" }];
    this.filter();
  }

  private filter(): void {
    const words = this.input.value.toLowerCase().split(/\s+/).filter(Boolean);
    this.shown = this.items.filter((item) => {
      const hay = `${item.label} ${item.detail}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    this.index = Math.min(this.index, Math.max(0, this.shown.length - 1));
    this.draw();
  }

  private draw(): void {
    const rows = this.shown.map((item, i) => {
      const li = document.createElement("li");
      li.className = `palette-item ${item.kind}${i === this.index ? " on" : ""}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === this.index));
      const name = document.createElement("b");
      name.textContent = item.label;
      const detail = document.createElement("span");
      detail.textContent = item.detail;
      const tag = document.createElement("i");
      tag.textContent = item.kind === "snippet" ? "PROMPT" : item.kind === "command" ? item.tag : "";
      li.append(name, detail, tag);
      li.addEventListener("pointermove", () => {
        if (this.index !== i) {
          this.index = i;
          this.draw();
        }
      });
      li.addEventListener("click", (event) => this.choose(item, mod(event)));
      return li;
    });
    if (!rows.length) {
      const li = document.createElement("li");
      li.className = "palette-empty";
      li.textContent = "Nothing matches.";
      rows.push(li);
    }
    this.list.replaceChildren(...rows);
    this.list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    const item = this.shown[this.index];
    this.status.textContent =
      item?.kind === "snippet"
        ? "Enter  type it in the prompt     Ctrl+Enter  type and send     Esc  close"
        : "Enter  run     Esc  close";
  }

  private key(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const n = this.shown.length;
      if (!n) return;
      this.index = (this.index + (event.key === "ArrowDown" ? 1 : -1) + n) % n;
      this.draw();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = this.shown[this.index];
      if (item) this.choose(item, mod(event));
    }
  }

  private choose(item: Item, send: boolean): void {
    if (item.kind === "edit") {
      this.close();
      this.host.editSnippets();
      return;
    }
    const ok = item.kind === "snippet" ? this.host.insert(item.text, send) : this.host.run(item.label);
    if (ok) this.close();
    else this.status.textContent = "The focused terminal has no running session. Press Enter in it to start one.";
  }
}
