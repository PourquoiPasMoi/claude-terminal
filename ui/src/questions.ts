import type { Backend, Question, QuestionDoc, QuestionOp } from "./backend";
import { showMenu } from "./menu";
import { chevron } from "./icons";

export interface QuestionsHost {
  backend: Backend;
  /** Send a message to the conversation on screen. False when none is running. */
  send(text: string): boolean;
  /** The list needs drawing again. */
  redraw(): void;
}

const keyOf = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function li(cls: string, text = ""): HTMLLIElement {
  const item = document.createElement("li");
  item.className = cls;
  if (text) item.textContent = text;
  return item;
}

function button(cls: string, text: string, title: string, action: (e: MouseEvent) => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.textContent = text;
  b.title = title;
  b.addEventListener("click", action);
  return b;
}

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Answers written but not sent yet, kept across redraws, project changes and restarts. */
const DRAFTS = "questionDrafts";

function readDrafts(): Map<string, string> {
  try {
    return new Map(Object.entries(JSON.parse(localStorage.getItem(DRAFTS) ?? "{}") as Record<string, string>));
  } catch {
    return new Map();
  }
}

/** The question in one line, short enough to quote in a message. */
function quoted(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/**
 * The QUESTIONS tab of the operator panel: what Claude asked (through the
 * app's MCP tools), each with a box to answer in. REPLY sends the answer to
 * the conversation as a message and files the question under ANSWERED.
 */
export class QuestionsView {
  private cwd = "";
  private doc: QuestionDoc | { error: string } | null = null;
  private loading = false;
  /** The answer boxes, kept from one drawing to the next so what is typed stays. */
  private boxes = new Map<string, HTMLTextAreaElement>();
  /** What is written and not sent, by project and question: the boxes are filled from it. */
  private drafts = readDrafts();
  private closedOpen = false;
  /** Questions that just arrived, flashed once. */
  private flash = new Set<string>();
  /** Why the last reply could not be sent. */
  private problem = "";

  constructor(private host: QuestionsHost) {}

  /** Read the questions of `cwd` again (or for the first time). */
  refresh(cwd: string): void {
    if (keyOf(cwd) !== keyOf(this.cwd)) {
      this.cwd = cwd;
      this.doc = null;
      this.boxes.clear();
      this.problem = "";
      this.closedOpen = false;
    }
    void this.load();
  }

  /** Questions changed somewhere (Claude): reload if they are this project's. Returns true when they are. */
  changed(root: string): boolean {
    if (!this.cwd || keyOf(root) !== keyOf(this.cwd)) return false;
    const before = new Set(this.items().map((q) => q.id));
    void this.load().then(() => {
      for (const q of this.items()) if (!before.has(q.id)) this.flash.add(q.id);
      this.host.redraw();
      window.setTimeout(() => this.flash.clear(), 1500);
    });
    return true;
  }

  private draftKey(id: string): string {
    return `${keyOf(this.cwd)}|${id}`;
  }

  private saveDrafts(): void {
    try {
      localStorage.setItem(DRAFTS, JSON.stringify(Object.fromEntries(this.drafts)));
    } catch {
      /* kept for this run only */
    }
  }

  private setDraft(id: string, text: string): void {
    const key = this.draftKey(id);
    if (text.trim()) this.drafts.set(key, text);
    else if (!this.drafts.delete(key)) return;
    this.saveDrafts();
  }

  /** What is written for a question: the box when it exists, else what was kept. */
  private written(id: string): string {
    return (this.boxes.get(id)?.value ?? this.drafts.get(this.draftKey(id)) ?? "").trim();
  }

  /** Forget what was written for questions of this project that are no longer open. */
  private pruneDrafts(): void {
    const prefix = `${keyOf(this.cwd)}|`;
    const open = new Set(this.items().filter((q) => q.status === "open").map((q) => q.id));
    let changed = false;
    for (const key of [...this.drafts.keys()]) {
      if (key.startsWith(prefix) && !open.has(key.slice(prefix.length))) {
        this.drafts.delete(key);
        changed = true;
      }
    }
    if (changed) this.saveDrafts();
  }

  private items(): Question[] {
    return this.doc && !("error" in this.doc) ? this.doc.items : [];
  }

  private async load(): Promise<void> {
    const cwd = this.cwd;
    if (!cwd || this.loading) return;
    this.loading = true;
    try {
      const doc = await this.host.backend.questionsLoad(cwd);
      if (cwd === this.cwd) {
        this.doc = doc;
        this.pruneDrafts();
      }
    } catch (err) {
      if (cwd === this.cwd) this.doc = { error: String(err) };
    } finally {
      this.loading = false;
      this.host.redraw();
    }
  }

  private async change(op: QuestionOp): Promise<void> {
    const cwd = this.cwd;
    try {
      const doc = await this.host.backend.questionsChange(cwd, op);
      if (cwd === this.cwd) this.doc = doc;
    } catch (err) {
      this.problem = String(err);
    }
    this.host.redraw();
  }

  /** Questions still waiting for an answer, for the tab's badge. */
  get open(): number {
    return this.items().filter((q) => q.status === "open").length;
  }

  // ---- drawing -------------------------------------------------------------

  render(cwd: string): HTMLElement[] {
    if (keyOf(cwd) !== keyOf(this.cwd) || (!this.doc && !this.loading)) this.refresh(cwd);
    const doc = this.doc;
    if (!doc) return [li("empty", "Reading the questions…")];
    if ("error" in doc) return [li("empty error", doc.error)];

    const open = doc.items.filter((q) => q.status === "open");
    const closed = doc.items.filter((q) => q.status !== "open").reverse();
    for (const id of [...this.boxes.keys()]) if (!open.some((q) => q.id === id)) this.boxes.delete(id);

    const items: HTMLElement[] = [this.heading(open)];
    if (this.problem) items.push(li("empty error", this.problem));
    if (!open.length) {
      items.push(
        li(
          "empty q-intro",
          closed.length
            ? "Nothing waiting for you. New questions from Claude show up here."
            : "No questions yet. When Claude needs to ask you several things, it puts them here so you can answer them one by one. Each answer is sent to the conversation.",
        ),
      );
    }
    for (const q of open) items.push(this.openRow(q));
    if (open.length > 1) {
      const bar = li("q-allbar");
      bar.append(this.allButton(open));
      items.push(bar);
    }
    if (closed.length) {
      const head = li("q-group");
      const fold = button("q-fold", "", this.closedOpen ? "Hide them" : "Show them", () => {
        this.closedOpen = !this.closedOpen;
        this.host.redraw();
      });
      fold.append(chevron(this.closedOpen, 11), `ANSWERED · ${closed.length}`);
      head.append(fold);
      if (this.closedOpen) head.append(button("q-clear", "CLEAR", "Forget the answered and skipped questions", () => void this.change({ op: "clear" })));
      items.push(head);
      if (this.closedOpen) for (const q of closed) items.push(this.closedRow(q));
    }
    return items;
  }

  private heading(open: Question[]): HTMLElement {
    const item = li("heading");
    const label = document.createElement("span");
    label.textContent = open.length ? `QUESTIONS · ${open.length} OPEN` : "QUESTIONS";
    item.append(label);
    if (open.length > 1) item.append(this.allButton(open));
    return item;
  }

  /** Sends every answer written so far, as one message. */
  private allButton(open: Question[]): HTMLButtonElement {
    const all = button("q-all", "", "Send every answer you have written, together in one message", () => void this.replyAll());
    this.labelAll(all, open.filter((q) => this.written(q.id)).length);
    return all;
  }

  private labelAll(all: HTMLButtonElement, ready: number): void {
    all.textContent = ready ? `SEND ${ready} ANSWER${ready === 1 ? "" : "S"}` : "SEND ALL ANSWERS";
    all.disabled = ready === 0;
  }

  private box(q: Question): HTMLTextAreaElement {
    let box = this.boxes.get(q.id);
    if (box) return box;
    box = document.createElement("textarea");
    box.className = "q-input";
    box.rows = 2;
    box.spellcheck = true;
    box.placeholder = "Your answer";
    box.setAttribute("aria-label", `Answer to ${q.id}`);
    box.value = this.drafts.get(this.draftKey(q.id)) ?? "";
    const fit = () => {
      box!.style.height = "auto";
      box!.style.height = `${Math.min(220, box!.scrollHeight + 2)}px`;
    };
    box.addEventListener("input", () => {
      fit();
      this.setDraft(q.id, box!.value);
      this.syncButtons();
    });
    // A box filled from what was kept takes its height once it is on screen.
    if (box.value) requestAnimationFrame(fit);
    box.addEventListener("keydown", (e) => {
      // Enter sends, Shift+Enter is a new line.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void this.reply(q);
      } else if (e.key === "Escape") box!.blur();
      e.stopPropagation();
    });
    this.boxes.set(q.id, box);
    return box;
  }

  /** REPLY and REPLY ALL follow what is typed, without drawing the list again. */
  private syncButtons(): void {
    let ready = 0;
    for (const box of this.boxes.values()) {
      const filled = box.value.trim().length > 0;
      if (filled) ready++;
      const send = box.closest(".q-item")?.querySelector<HTMLButtonElement>(".q-send");
      if (send) send.disabled = !filled;
    }
    for (const all of document.querySelectorAll<HTMLButtonElement>("#hud-list .q-all")) this.labelAll(all, ready);
  }

  private openRow(q: Question): HTMLElement {
    const row = li(`q-item${this.flash.has(q.id) ? " flash" : ""}`);
    const head = document.createElement("div");
    head.className = "q-head";
    const id = document.createElement("i");
    id.className = "q-id";
    id.textContent = q.id;
    const when = document.createElement("small");
    when.textContent = ago(q.asked);
    head.append(id, when);

    const text = document.createElement("p");
    text.className = "q-text";
    text.textContent = q.text;
    row.append(head, text);
    if (q.context) {
      const why = document.createElement("small");
      why.className = "q-why";
      why.textContent = q.context;
      row.append(why);
    }

    const box = this.box(q);
    if (q.options?.length) {
      const picks = document.createElement("div");
      picks.className = "q-options";
      for (const option of q.options) {
        picks.append(
          button("q-option", option, "Use this as your answer (you can still change it)", () => {
            box.value = option;
            box.dispatchEvent(new Event("input"));
            box.focus();
          }),
        );
      }
      row.append(picks);
    }
    row.append(box);

    const foot = document.createElement("div");
    foot.className = "q-foot";
    const skip = button("q-skip", "SKIP", "Leave this one unanswered and put it away", () => void this.close({ op: "skip", id: q.id }));
    const send = button("q-send", "REPLY", "Send this answer to the conversation (Enter)", () => void this.reply(q));
    send.disabled = !box.value.trim();
    foot.append(skip, send);
    row.append(foot);
    row.addEventListener("contextmenu", (e) => {
      if ((e.target as HTMLElement).closest("textarea")) return;
      showMenu(e, [
        { heading: q.id },
        { label: "Copy the question", action: () => void navigator.clipboard.writeText(q.text).catch(() => {}) },
        { label: "Skip", action: () => void this.close({ op: "skip", id: q.id }) },
        { label: "Remove", danger: true, action: () => void this.close({ op: "remove", id: q.id }) },
      ]);
    });
    return row;
  }

  private closedRow(q: Question): HTMLElement {
    const row = li(`q-item closed ${q.status}`);
    const head = document.createElement("div");
    head.className = "q-head";
    const id = document.createElement("i");
    id.className = "q-id";
    id.textContent = q.id;
    const when = document.createElement("small");
    when.textContent = `${q.status === "skipped" ? "skipped" : "answered"} ${ago(q.closed || q.asked)}`;
    head.append(id, when);
    const text = document.createElement("p");
    text.className = "q-text";
    text.textContent = q.text;
    row.append(head, text);
    if (q.status === "answered" && q.answer) {
      const answer = document.createElement("p");
      answer.className = "q-answer";
      answer.textContent = q.answer;
      row.append(answer);
    }
    row.addEventListener("contextmenu", (e) =>
      showMenu(e, [
        { heading: q.id },
        { label: "Ask it again", action: () => void this.change({ op: "reopen", id: q.id }) },
        { label: "Copy the question", action: () => void navigator.clipboard.writeText(q.text).catch(() => {}) },
        { label: "Remove", danger: true, action: () => void this.change({ op: "remove", id: q.id }) },
      ]),
    );
    return row;
  }

  /** Put the focus back in the box a redraw moved. */
  restoreFocus(had: string | null, start: number | null, end: number | null): void {
    const box = had ? this.boxes.get(had) : null;
    if (!box || !box.isConnected) return;
    box.focus();
    if (start !== null && end !== null) box.setSelectionRange(start, end);
  }

  /** Which answer box has the focus (to restore after a redraw). */
  focused(): { which: string | null; start: number | null; end: number | null } {
    const active = document.activeElement;
    for (const [id, box] of this.boxes) if (box === active) return { which: id, start: box.selectionStart, end: box.selectionEnd };
    return { which: null, start: null, end: null };
  }

  // ---- actions -------------------------------------------------------------

  /** Put an open question away, with what was written for it. */
  private close(op: { op: "skip" | "remove"; id: string }): Promise<void> {
    this.boxes.delete(op.id);
    this.setDraft(op.id, "");
    return this.change(op);
  }

  private sent(text: string): boolean {
    if (this.host.send(text)) {
      this.problem = "";
      return true;
    }
    this.problem = "No conversation is running in this window to send the answer to. Start or resume one, then reply again.";
    this.host.redraw();
    return false;
  }

  private async reply(q: Question): Promise<void> {
    const answer = this.written(q.id);
    if (!answer) return;
    if (!this.sent(`Answer to ${q.id} (QUESTIONS tab): "${quoted(q.text)}"\n${answer}`)) return;
    this.boxes.delete(q.id);
    this.setDraft(q.id, "");
    await this.change({ op: "answer", id: q.id, answer });
    // On to the next one.
    const next = this.items().find((o) => o.status === "open");
    if (next) requestAnimationFrame(() => this.boxes.get(next.id)?.focus());
  }

  private async replyAll(): Promise<void> {
    const ready = this.items()
      .filter((q) => q.status === "open")
      .map((q) => ({ q, answer: this.written(q.id) }))
      .filter((r) => r.answer);
    if (!ready.length) return;
    // One answer goes as a single reply; several go together in one message.
    const text =
      ready.length === 1
        ? `Answer to ${ready[0].q.id} (QUESTIONS tab): "${quoted(ready[0].q.text)}"\n${ready[0].answer}`
        : ["Answers from the QUESTIONS tab:", ...ready.map((r) => `${r.q.id}: "${quoted(r.q.text)}"\n${r.answer}`)].join("\n\n");
    if (!this.sent(text)) return;
    for (const r of ready) {
      this.boxes.delete(r.q.id);
      this.setDraft(r.q.id, "");
      await this.change({ op: "answer", id: r.q.id, answer: r.answer });
    }
  }
}
