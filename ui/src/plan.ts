import type { Backend, Plan, PlanDoc, PlanOp, PlanStep } from "./backend";
import { type MenuEntry, showMenu } from "./menu";
import { chevron, glyph } from "./icons";

export interface PlanHost {
  backend: Backend;
  /** Type text into the focused terminal's prompt. */
  insert(text: string): void;
  /** The list needs drawing again. */
  redraw(): void;
}

const keyOf = (path: string) => path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

const STATUS_TEXT: Record<PlanStep["status"], string> = { todo: "To do", doing: "In progress", done: "Done" };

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

const doneCount = (p: Plan) => p.items.filter((s) => s.status === "done").length;
const finished = (p: Plan) => p.items.length > 0 && doneCount(p) === p.items.length;

/**
 * The PLAN tab of the operator panel: the project's plans and their steps,
 * added by Claude (through the app's MCP tools) or by hand, ticked off as
 * the work gets done.
 */
export class PlanView {
  private cwd = "";
  private doc: PlanDoc | { error: string } | null = null;
  private loading = false;
  /** Plans folded by hand (finished ones fold on their own unless opened). */
  private folded = new Set<string>();
  private opened = new Set<string>();
  /** Plan that new steps typed below go to. */
  private target: string | null = null;
  /** Step or plan being renamed in place. */
  private editing: string | null = null;
  private input: HTMLInputElement;
  private editBox: HTMLInputElement;
  /** Steps that just changed, flashed once. */
  private flash = new Set<string>();

  constructor(private host: PlanHost) {
    this.input = document.createElement("input");
    this.input.type = "text";
    this.input.className = "plan-input";
    this.input.spellcheck = false;
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void this.addFromInput(e.shiftKey);
      } else if (e.key === "Escape") {
        this.input.value = "";
        this.input.blur();
      }
      e.stopPropagation();
    });
    this.editBox = document.createElement("input");
    this.editBox.type = "text";
    this.editBox.className = "plan-input plan-edit";
    this.editBox.spellcheck = false;
    this.editBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void this.finishEdit(true);
      } else if (e.key === "Escape") {
        void this.finishEdit(false);
      }
      e.stopPropagation();
    });
    // A redraw moves the box and may blur it for a moment: only a real blur ends the edit.
    this.editBox.addEventListener("blur", () =>
      window.setTimeout(() => {
        if (document.activeElement !== this.editBox) void this.finishEdit(true);
      }, 0),
    );
  }

  /** Read the plans of `cwd` again (or for the first time). */
  refresh(cwd: string): void {
    if (keyOf(cwd) !== keyOf(this.cwd)) {
      this.cwd = cwd;
      this.doc = null;
      this.target = null;
      this.editing = null;
      this.folded.clear();
      this.opened.clear();
    }
    void this.load();
  }

  /** Plans changed somewhere (Claude): reload if they are this project's. Returns true when they are. */
  changed(root: string): boolean {
    if (!this.cwd || keyOf(root) !== keyOf(this.cwd)) return false;
    const before = this.doc && !("error" in this.doc) ? this.doc : null;
    void this.load().then(() => {
      // Flash the steps whose status changed or that are new.
      const now = this.doc && !("error" in this.doc) ? this.doc : null;
      if (!now) return;
      const old = new Map((before?.plans ?? []).flatMap((p) => p.items.map((s) => [s.id, s.status])));
      for (const s of now.plans.flatMap((p) => p.items)) if (old.get(s.id) !== s.status) this.flash.add(s.id);
      this.host.redraw();
      window.setTimeout(() => this.flash.clear(), 1500);
    });
    return true;
  }

  private async load(): Promise<void> {
    const cwd = this.cwd;
    if (!cwd || this.loading) return;
    this.loading = true;
    try {
      const doc = await this.host.backend.planLoad(cwd);
      if (cwd === this.cwd) this.doc = doc;
    } catch (err) {
      if (cwd === this.cwd) this.doc = { error: String(err) };
    } finally {
      this.loading = false;
      this.host.redraw();
    }
  }

  private async change(op: PlanOp): Promise<void> {
    const cwd = this.cwd;
    try {
      const doc = await this.host.backend.planChange(cwd, op);
      if (cwd === this.cwd) this.doc = doc;
    } catch (err) {
      if (cwd === this.cwd) this.doc = { error: String(err) };
    }
    this.host.redraw();
  }

  /** Open steps over all plans, for the tab's badge. */
  get open(): number {
    if (!this.doc || "error" in this.doc) return 0;
    return this.doc.plans.reduce((n, p) => n + p.items.filter((s) => s.status !== "done").length, 0);
  }

  // ---- drawing -------------------------------------------------------------

  render(cwd: string): HTMLElement[] {
    if (keyOf(cwd) !== keyOf(this.cwd) || (!this.doc && !this.loading)) this.refresh(cwd);
    const doc = this.doc;
    if (!doc) return [li("empty", "Reading the plans…")];
    if ("error" in doc) return [this.heading(null), li("empty error", doc.error)];

    const items: HTMLElement[] = [this.heading(doc)];
    if (!doc.plans.length) {
      items.push(
        li(
          "empty plan-intro",
          "No plans yet. When Claude makes a plan for this project, it asks whether to add it here, then ticks the steps off as it finishes them. You can add your own below.",
        ),
      );
    }
    // Plans still going first (newest at the top), finished ones after.
    const going = doc.plans.filter((p) => !finished(p)).reverse();
    const over = doc.plans.filter(finished).reverse();
    for (const plan of going) items.push(...this.planRows(plan));
    if (over.length) {
      items.push(li("plan-group", `FINISHED · ${over.length}`));
      for (const plan of over) items.push(...this.planRows(plan));
    }
    items.push(this.addRow(doc));
    return items;
  }

  private heading(doc: PlanDoc | null): HTMLElement {
    const item = li("heading");
    const label = document.createElement("span");
    const steps = doc?.plans.flatMap((p) => p.items) ?? [];
    const done = steps.filter((s) => s.status === "done").length;
    label.textContent = steps.length ? `PLAN · ${done}/${steps.length} DONE` : "PLAN";
    item.append(label);
    item.append(
      button("", "+ PLAN", "Start a new plan (type its name below first, or rename it after)", () => void this.newPlan()),
    );
    return item;
  }

  private planRows(plan: Plan): HTMLElement[] {
    const total = plan.items.length;
    const done = doneCount(plan);
    const isFolded = this.folded.has(plan.id) || (finished(plan) && !this.opened.has(plan.id));
    const head = li(`plan-head${finished(plan) ? " finished" : ""}${this.target === plan.id ? " target" : ""}`);
    const fold = button("plan-fold", "", isFolded ? "Show the steps" : "Hide the steps", () => {
      if (isFolded) {
        this.folded.delete(plan.id);
        this.opened.add(plan.id);
      } else {
        this.folded.add(plan.id);
        this.opened.delete(plan.id);
      }
      this.host.redraw();
    });
    const title = document.createElement("b");
    title.className = "plan-title";
    title.title = `${plan.title}\n${plan.id} · started ${ago(plan.created)}\nDouble-click to rename, right-click for more`;
    if (this.editing === plan.id) {
      title.append(this.editBox);
    } else {
      title.textContent = plan.title;
      title.addEventListener("dblclick", () => this.startEdit(plan.id, plan.title));
    }
    const count = document.createElement("em");
    count.className = "plan-count";
    count.textContent = total ? `${done}/${total}` : "empty";
    const more = button("plan-more", "", "More", (e) => this.planMenu(e, plan));
    fold.append(chevron(!isFolded, 11));
    more.append(glyph("more", 14));
    const bar = document.createElement("i");
    bar.className = "plan-bar";
    bar.style.setProperty("--p", String(total ? done / total : 0));
    head.append(fold, title, count, more, bar);
    head.addEventListener("contextmenu", (e) => this.planMenu(e, plan));
    head.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("button, input")) return;
      this.target = plan.id;
      this.host.redraw();
    });
    const rows: HTMLElement[] = [head];
    if (!isFolded) for (const step of plan.items) rows.push(this.stepRow(plan, step));
    return rows;
  }

  private stepRow(plan: Plan, step: PlanStep): HTMLElement {
    const row = li(`plan-step ${step.status}${this.flash.has(step.id) ? " flash" : ""}`);
    const check = button(
      "plan-check",
      "",
      `${STATUS_TEXT[step.status]}. Click to mark it ${step.status === "done" ? "to do" : "done"}`,
      () => void this.change({ op: "set_status", id: step.id, status: step.status === "done" ? "todo" : "done" }),
    );
    check.setAttribute("aria-label", STATUS_TEXT[step.status]);
    if (step.status === "done") check.append(glyph("check", 11));
    const body = document.createElement("div");
    body.className = "plan-body";
    if (this.editing === step.id) {
      body.append(this.editBox);
    } else {
      const text = document.createElement("span");
      text.className = "plan-text";
      text.textContent = step.text;
      text.title = `${step.id} · ${STATUS_TEXT[step.status]}${step.by === "claude" ? " · added by Claude" : ""}${step.done ? ` · done ${ago(step.done)}` : ""}\nDouble-click to edit, right-click for more`;
      text.addEventListener("dblclick", () => this.startEdit(step.id, step.text));
      body.append(text);
      if (step.note) {
        const note = document.createElement("small");
        note.className = "plan-note";
        note.textContent = step.note;
        body.append(note);
      }
    }
    const id = document.createElement("i");
    id.className = "plan-id";
    id.textContent = step.status === "doing" ? "NOW" : step.id.slice(step.id.indexOf(".") + 1);
    row.append(check, body, id);
    row.addEventListener("contextmenu", (e) => this.stepMenu(e, plan, step));
    return row;
  }

  private addRow(doc: PlanDoc): HTMLElement {
    const row = li("plan-add");
    const open = doc.plans.filter((p) => !finished(p));
    const target = doc.plans.find((p) => p.id === this.target) ?? open[open.length - 1] ?? null;
    this.input.placeholder = target ? `Add a step to "${target.title}"` : "Name a new plan, then Enter";
    this.input.title = target
      ? "Enter adds a step to this plan (click another plan's title to pick it). Shift+Enter starts a new plan with this name."
      : "Enter starts a new plan with this name";
    row.append(this.input);
    return row;
  }

  /** Put the focus back in a box the redraw replaced. */
  restoreFocus(had: "input" | "edit" | null, start: number | null, end: number | null): void {
    const box = had === "input" ? this.input : had === "edit" ? this.editBox : null;
    if (!box || !box.isConnected) return;
    box.focus();
    box.setSelectionRange(start, end);
  }

  /** Which of this view's boxes has the focus (to restore after a redraw). */
  focused(): { which: "input" | "edit" | null; start: number | null; end: number | null } {
    const box = document.activeElement;
    if (box === this.input) return { which: "input", start: this.input.selectionStart, end: this.input.selectionEnd };
    if (box === this.editBox) return { which: "edit", start: this.editBox.selectionStart, end: this.editBox.selectionEnd };
    return { which: null, start: null, end: null };
  }

  // ---- actions -------------------------------------------------------------

  private async addFromInput(newPlan: boolean): Promise<void> {
    const text = this.input.value.trim();
    if (!text || !this.doc || "error" in this.doc) return;
    const open = this.doc.plans.filter((p) => !finished(p));
    const target = this.doc.plans.find((p) => p.id === this.target) ?? open[open.length - 1] ?? null;
    this.input.value = "";
    if (newPlan || !target) {
      await this.change({ op: "add_plan", title: text, steps: [] });
      this.targetNewest();
    } else {
      await this.change({ op: "add_steps", plan: target.id, steps: [text] });
    }
    this.input.focus();
  }

  private async newPlan(): Promise<void> {
    const text = this.input.value.trim();
    this.input.value = "";
    await this.change({ op: "add_plan", title: text || `Plan of ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`, steps: [] });
    this.targetNewest();
    this.input.focus();
  }

  private targetNewest(): void {
    if (!this.doc || "error" in this.doc) return;
    this.target = this.doc.plans[this.doc.plans.length - 1]?.id ?? null;
    this.host.redraw();
  }

  private startEdit(id: string, text: string): void {
    this.editing = id;
    this.editBox.value = text;
    this.host.redraw();
    requestAnimationFrame(() => {
      this.editBox.focus();
      this.editBox.select();
    });
  }

  private async finishEdit(keep: boolean): Promise<void> {
    const id = this.editing;
    if (!id) return;
    this.editing = null;
    const text = this.editBox.value.trim();
    if (keep && text) await this.change({ op: "edit", id, text });
    else this.host.redraw();
  }

  private planMenu(event: MouseEvent, plan: Plan): void {
    const open = plan.items.filter((s) => s.status !== "done");
    const entries: MenuEntry[] = [
      { heading: plan.title.length > 40 ? `${plan.title.slice(0, 40)}…` : plan.title },
      {
        label: "Add a step here",
        action: () => {
          this.target = plan.id;
          this.folded.delete(plan.id);
          this.host.redraw();
          requestAnimationFrame(() => this.input.focus());
        },
      },
      {
        label: "Ask Claude to carry on with this plan",
        disabled: !open.length,
        action: () => this.host.insert(`Carry on with plan ${plan.id} "${plan.title}" from the PLAN tab: the open steps are ${open.map((s) => s.id).join(", ")}.`),
      },
      "-",
      { label: "Rename", action: () => this.startEdit(plan.id, plan.title) },
      { label: "Mark every step done", disabled: !open.length, action: () => void this.change({ op: "set_status", id: plan.id, status: "done" }) },
      { label: "Mark every step to do", disabled: !plan.items.some((s) => s.status !== "todo"), action: () => void this.change({ op: "set_status", id: plan.id, status: "todo" }) },
      "-",
      { label: "Delete the plan", danger: true, confirm: "Click again to delete it", action: () => void this.change({ op: "remove", id: plan.id }) },
    ];
    showMenu(event, entries);
  }

  private stepMenu(event: MouseEvent, plan: Plan, step: PlanStep): void {
    const set = (status: PlanStep["status"]) => () => void this.change({ op: "set_status", id: step.id, status });
    showMenu(event, [
      { heading: `${step.id} · ${plan.title.length > 30 ? `${plan.title.slice(0, 30)}…` : plan.title}` },
      { label: "Ask Claude to do this", disabled: step.status === "done", action: () => this.host.insert(`Do step ${step.id} of the plan "${plan.title}" (PLAN tab): ${step.text}`) },
      "-",
      { label: "To do", checked: step.status === "todo", action: set("todo") },
      { label: "In progress", checked: step.status === "doing", action: set("doing") },
      { label: "Done", checked: step.status === "done", action: set("done") },
      "-",
      { label: "Edit", action: () => this.startEdit(step.id, step.text) },
      { label: "Remove", danger: true, action: () => void this.change({ op: "remove", id: step.id }) },
    ]);
  }
}
