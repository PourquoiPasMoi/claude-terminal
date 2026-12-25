import type { HookEvent, Work } from "./backend";
import { clock } from "./model";
import { glyph } from "./icons";

export interface WorkHost {
  /** Show a file Claude worked on in the viewer. */
  openFile(path: string): void;
  /** Path relative to the project, for display. */
  relative(path: string): string;
}

/** Short verb per tool, as shown on each card. */
const VERBS: Record<string, string> = {
  Write: "WRITE",
  Edit: "EDIT",
  MultiEdit: "EDIT",
  NotebookEdit: "NOTEBOOK",
  Read: "READ",
  Bash: "RUN",
  PowerShell: "RUN",
  Grep: "SEARCH",
  Glob: "FIND",
  WebFetch: "FETCH",
  WebSearch: "WEB",
  Task: "AGENT",
  Agent: "AGENT",
  TodoWrite: "PLAN",
  Skill: "SKILL",
};

const MAX_CARDS = 150;
const MAX_LINES = 600;

interface Card {
  el: HTMLElement;
  tool: string;
  state: HTMLElement;
  body: HTMLElement | null;
  done: boolean;
}

/** Lines of an edit: unchanged context around the part that changed. */
export function diffLines(before: string, after: string): { sign: " " | "-" | "+"; text: string }[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: { sign: " " | "-" | "+"; text: string }[] = [];
  const context = 2;
  for (let i = Math.max(0, start - context); i < start; i++) out.push({ sign: " ", text: a[i] });
  for (let i = start; i < endA; i++) out.push({ sign: "-", text: a[i] });
  for (let i = start; i < endB; i++) out.push({ sign: "+", text: b[i] });
  for (let i = endA; i < Math.min(a.length, endA + context); i++) out.push({ sign: " ", text: a[i] });
  return out;
}

function pre(className: string, text: string): HTMLElement {
  const el = document.createElement("pre");
  el.className = className;
  el.textContent = text;
  return el;
}

function note(text: string): HTMLElement {
  const el = document.createElement("p");
  el.className = "wk-note";
  el.textContent = text;
  return el;
}

/**
 * The panel under a terminal that shows what Claude is doing in it, in
 * full: the code it writes, every edit as a diff, commands and their output.
 * Each terminal has its own, fed by the same hook events as the HUD.
 */
export class WorkPanel {
  readonly el: HTMLElement;
  private list: HTMLOListElement;
  private count: HTMLElement;
  private cards = new Map<string, Card>();
  private open: Card[] = [];
  private total = 0;
  /** Keep scrolled to the newest work. Off while you scroll up to read. */
  private follow = true;
  private followButton: HTMLButtonElement;

  constructor(
    private host: WorkHost,
    onHide: () => void,
  ) {
    this.el = document.createElement("div");
    this.el.className = "work";

    const head = document.createElement("header");
    head.className = "work-head";
    const label = document.createElement("span");
    label.className = "work-title";
    label.textContent = "WORK";
    this.count = document.createElement("span");
    this.count.className = "work-count";
    const spacer = document.createElement("span");
    spacer.className = "spacer";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "CLEAR";
    clear.title = "Clear this panel";
    clear.addEventListener("click", () => this.clear());
    const hide = document.createElement("button");
    hide.type = "button";
    hide.textContent = "HIDE";
    hide.title = "Hide the work panel";
    hide.addEventListener("click", onHide);
    this.followButton = document.createElement("button");
    this.followButton.type = "button";
    this.followButton.className = "work-follow";
    this.followButton.append(glyph("down", 11), "LATEST");
    this.followButton.title = "Jump to the newest work and keep following it";
    this.followButton.hidden = true;
    this.followButton.addEventListener("click", () => this.setFollow(true));
    head.append(label, this.count, spacer, this.followButton, clear, hide);

    this.list = document.createElement("ol");
    this.list.className = "work-list";
    this.el.append(head, this.list);

    // Scrolling up (wheel, keys, dragging the bar) pauses following;
    // getting back to the bottom resumes it.
    this.list.addEventListener("wheel", (event) => {
      if (event.deltaY < 0) this.setFollow(false);
    }, { passive: true });
    this.list.addEventListener("scroll", () => {
      if (this.atBottom()) this.setFollow(true, false);
      else if (this.userScrolling) this.setFollow(false);
    });
    this.list.addEventListener("pointerdown", () => (this.userScrolling = true));
    window.addEventListener("pointerup", () => (this.userScrolling = false));
    this.list.addEventListener("keydown", (event) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event.key)) this.setFollow(false);
    });
    // Cards growing (output arriving, folding) also keep it at the bottom.
    new ResizeObserver(() => {
      if (this.follow) this.scrollDown();
    }).observe(this.list);
    this.clear();
  }

  clear(): void {
    this.cards.clear();
    this.open = [];
    this.total = 0;
    this.count.textContent = "";
    const empty = document.createElement("li");
    empty.className = "work-empty";
    empty.textContent = "Code Claude writes, edits and commands it runs show up here as they happen.";
    this.list.replaceChildren(empty);
  }

  handle(event: HookEvent): void {
    switch (event.event) {
      case "UserPromptSubmit":
        // A new prompt always brings the panel back to the latest work.
        this.setFollow(true, false);
        this.separator("PROMPT");
        break;
      case "PreToolUse":
        this.start(event);
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        this.finish(event, event.event === "PostToolUseFailure");
        break;
      case "Stop":
        // Anything still marked as running has ended with the reply.
        for (const card of this.open) this.mark(card, "DONE");
        this.open = [];
        break;
    }
  }

  // ---- cards --------------------------------------------------------------

  private start(event: HookEvent): void {
    const tool = event.tool ?? "";
    const short = tool.startsWith("mcp__") ? (tool.split("__").pop() ?? tool) : tool;
    const verb = VERBS[tool] ?? short.toUpperCase();

    const el = document.createElement("li");
    el.className = `wk wk-${event.work?.kind ?? "plain"}`;
    const head = document.createElement("div");
    head.className = "wk-head";
    const time = document.createElement("time");
    time.textContent = clock();
    const name = document.createElement("b");
    name.textContent = event.file && event.fresh ? "CREATE" : verb;
    head.append(time, name);

    const target = event.file ?? event.detail ?? "";
    if (target) {
      const shown = event.work?.kind === "bash" ? "" : this.host.relative(target);
      if (shown) {
        const link = document.createElement(event.file ? "button" : "span");
        link.className = "wk-target";
        link.textContent = shown;
        link.title = target;
        if (event.file && link instanceof HTMLButtonElement) {
          link.type = "button";
          link.title = `${target}\nClick to open`;
          const file = event.file;
          link.addEventListener("click", (e) => {
            e.stopPropagation();
            this.host.openFile(file);
          });
        }
        head.append(link);
      }
    }
    const state = document.createElement("em");
    state.className = "wk-state";
    state.textContent = "RUNNING";
    head.append(state);
    el.append(head);

    const body = event.work ? this.renderWork(event.work) : null;
    if (body) {
      el.append(body);
      el.classList.add("has-body");
      head.title = "Click to fold";
      head.addEventListener("click", () => el.classList.toggle("folded"));
    }

    const card: Card = { el, tool, state, body, done: false };
    if (event.id) this.cards.set(event.id, card);
    this.open.push(card);
    this.add(el);
    this.total++;
    this.count.textContent = String(this.total);
  }

  private finish(event: HookEvent, failed: boolean): void {
    let card = event.id ? this.cards.get(event.id) : undefined;
    // Older Claude versions send no id: take the oldest open call of that tool.
    card ??= this.open.find((c) => c.tool === event.tool && !c.done);
    if (!card) return;
    this.open = this.open.filter((c) => c !== card);
    if (event.id) this.cards.delete(event.id);

    if (event.work?.kind === "output") {
      const out = pre(`wk-out${failed ? " failed" : ""}`, event.work.text);
      let body = card.body;
      if (!body) {
        body = document.createElement("div");
        body.className = "wk-body";
        card.el.append(body);
        card.el.classList.add("has-body");
        card.body = body;
        const head = card.el.firstElementChild as HTMLElement;
        head.addEventListener("click", () => card!.el.classList.toggle("folded"));
      }
      if (event.work.clipped) body.append(note("Only the end of the output is shown."));
      body.append(out);
      if (this.follow) this.scrollDown();
    }
    this.mark(card, failed ? "FAILED" : "DONE");
  }

  private mark(card: Card, state: "DONE" | "FAILED"): void {
    card.done = true;
    card.state.textContent = state;
    card.el.classList.add(state === "FAILED" ? "failed" : "done");
  }

  private renderWork(work: Work): HTMLElement | null {
    const body = document.createElement("div");
    body.className = "wk-body";
    switch (work.kind) {
      case "write": {
        let lines = work.text.split("\n");
        if (lines[lines.length - 1] === "") lines.pop();
        const more = lines.length - MAX_LINES;
        if (more > 0) lines = lines.slice(0, MAX_LINES);
        const code = document.createElement("div");
        code.className = "wk-code";
        code.append(pre("wk-gutter", lines.map((_, i) => i + 1).join("\n")), pre("wk-text", lines.join("\n")));
        body.append(code);
        if (more > 0 || work.clipped) body.append(note("The rest of the file is not shown. Open it to see all of it."));
        break;
      }
      case "edit": {
        for (const edit of work.edits) {
          const diff = document.createElement("div");
          diff.className = "wk-diff";
          for (const line of diffLines(edit.old, edit.new).slice(0, MAX_LINES)) {
            const row = document.createElement("div");
            row.className = line.sign === "-" ? "del" : line.sign === "+" ? "add" : "ctx";
            row.textContent = `${line.sign} ${line.text}`;
            diff.append(row);
          }
          body.append(diff);
        }
        if (work.clipped) body.append(note("Part of this edit is not shown."));
        break;
      }
      case "bash":
        body.append(pre("wk-cmd", work.text));
        break;
      case "todos": {
        const list = document.createElement("ul");
        list.className = "wk-todos";
        for (const item of work.items) {
          const row = document.createElement("li");
          row.className = item.status;
          const box = document.createElement("i");
          box.textContent = item.status === "completed" ? "x" : item.status === "in_progress" ? ">" : " ";
          const text = document.createElement("span");
          text.textContent = item.text;
          row.append(box, text);
          list.append(row);
        }
        body.append(list);
        break;
      }
      case "output":
        body.append(pre("wk-out", work.text));
        break;
    }
    return body.childElementCount ? body : null;
  }

  private separator(label: string): void {
    const el = document.createElement("li");
    el.className = "wk-sep";
    el.textContent = `${label}  ${clock()}`;
    this.add(el);
  }

  private add(el: HTMLElement): void {
    this.list.querySelector(".work-empty")?.remove();
    this.list.append(el);
    while (this.list.childElementCount > MAX_CARDS) this.list.firstElementChild?.remove();
    if (this.follow) this.scrollDown();
  }

  private userScrolling = false;

  private setFollow(on: boolean, jump = true): void {
    this.follow = on;
    this.followButton.hidden = on;
    if (on && jump) this.scrollDown();
  }

  /** Follow new work unless you scrolled up to read something. */
  private atBottom(): boolean {
    const l = this.list;
    return l.scrollHeight - l.scrollTop - l.clientHeight < 40;
  }

  private scrolling = false;

  /** Scroll to the end once the new cards are laid out (merged per frame). */
  private scrollDown(): void {
    if (this.scrolling) return;
    this.scrolling = true;
    requestAnimationFrame(() => {
      this.scrolling = false;
      this.list.scrollTop = this.list.scrollHeight;
    });
  }
}
