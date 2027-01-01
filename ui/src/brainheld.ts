/**
 * Many notes deleted at once on another computer are not removed here until
 * you say so. What waits, and the two answers to it.
 */
import type { Backend, BrainNode, HeldDeletion } from "./backend";
import { button, count, el, nameOfNote, said } from "./braincare";
import { agoText } from "./brainnote";
import { Dialog } from "./dialog";
import { glyph } from "./icons";

/** Titles shown before "Show all". */
const FIRST = 10;

export interface HeldHost {
  backend: Backend;
  find(id: string): BrainNode | undefined;
  openNote(id: string): void;
  close(): void;
  /** What waits has changed. */
  changed(): void;
  /** A batch was answered: these notes go, or (none) stay. */
  settled(text: string, gone: string[]): void;
}

export class HeldPanel {
  readonly root = el("aside", "bn-panel bn-learn");
  list: HeldDeletion[] = [];
  private body = el("div", "bn-panel-body");
  /** Batches whose titles are all shown. */
  private whole = new Set<string>();
  private gone = false;
  /** Why an answer did not go through, and for which batch. */
  private trouble = { id: "", text: "" };

  constructor(private host: HeldHost) {
    this.root.setAttribute("aria-label", "Deleted on another computer");
    this.root.hidden = true;
    const head = el("div", "bn-head");
    const top = el("div", "bn-head-top");
    const x = el("button", "bn-icon");
    x.type = "button";
    x.title = "Close (Esc)";
    x.setAttribute("aria-label", "Close");
    x.append(glyph("close", 14));
    x.addEventListener("click", () => host.close());
    top.append(el("h2", "", "Deleted on another computer"), x);
    head.append(top);
    this.root.append(head, this.body);
  }

  async refresh(): Promise<void> {
    const list = await this.host.backend.brainHeld().catch((err) => (console.error("held deletions", err), this.list));
    if (this.gone) return;
    const same = JSON.stringify(list) === JSON.stringify(this.list);
    this.list = list;
    if (same) return;
    this.draw();
    this.host.changed();
  }

  destroy(): void {
    this.gone = true;
  }

  show(): void {
    this.root.hidden = false;
    this.trouble = { id: "", text: "" };
    this.draw();
  }

  hide(): void {
    this.root.hidden = true;
  }

  draw(): void {
    if (this.root.hidden) return;
    const intro = el("section");
    intro.append(el("p", "bn-state", this.list.length ? "Many notes were deleted there at once. To be safe, nothing was removed here yet. If you keep them, your other computers get them back." : "Nothing is waiting."));
    this.body.replaceChildren(intro, ...this.list.map((batch) => this.batch(batch)));
  }

  private batch(batch: HeldDeletion): HTMLElement {
    const many = batch.notes.length;
    const forGood = batch.kind === "purge";
    const box = el("section");
    const notes = el("div", "bn-held");
    const shown = this.whole.has(batch.id) || many <= FIRST + 2 ? batch.notes : batch.notes.slice(0, FIRST);
    for (const id of shown) {
      const node = this.host.find(id);
      const title = node?.title ?? nameOfNote(id);
      if (!node) {
        notes.append(el("span", "bn-held-note", title));
        continue;
      }
      const b = el("button", "bn-path bn-held-note", title);
      b.type = "button";
      b.title = id;
      b.addEventListener("click", () => this.host.openNote(id));
      notes.append(b);
    }
    if (shown.length < many) {
      const more = el("button", "bn-more", `Show all ${many.toLocaleString()}`);
      more.type = "button";
      more.addEventListener("click", () => {
        this.whole.add(batch.id);
        this.draw();
      });
      notes.append(more);
    }
    const why = el("p", "bn-state bn-problem", this.trouble.id === batch.id ? this.trouble.text : "");
    why.setAttribute("role", "alert");
    why.hidden = !why.textContent;
    const answer = async (apply: boolean) => {
      for (const b of acts.querySelectorAll("button")) b.disabled = true;
      this.trouble = { id: "", text: "" };
      try {
        await this.host.backend.brainHeldResolve(batch.id, apply, batch.digest);
        this.host.settled(apply ? `${count(many, "note")} removed.` : `${count(many, "note")} kept.`, apply ? batch.notes : []);
        await this.refresh();
      } catch (err) {
        // It may no longer be what was listed: read it again and say so.
        await this.refresh();
        if (this.gone) return;
        const now = this.list.find((h) => h.id === batch.id);
        if (!now) return this.host.settled("This was decided already.", []);
        this.trouble = { id: batch.id, text: now.digest !== batch.digest ? "This list changed, look at it again." : `That did not work. ${said(err)}` };
        this.draw();
      }
    };
    const acts = el("div", "bn-acts");
    acts.append(
      button("Remove these notes", "trash", () => (forGood ? this.sure(many, () => void answer(true)) : void answer(true))),
      button("Keep them", "", () => void answer(false)),
    );
    box.append(
      el("h3", "", `${batch.from} deleted ${count(many, "note")}${forGood ? " for good" : ""}`),
      el("p", "bn-state", `${agoText(batch.time).replace(/^./, (c) => c.toUpperCase())}. ${forGood ? "Removing them here erases their kept versions and what the journal says about them too. They cannot be brought back." : "Removed here, they stay in the history for 30 days."}`),
      notes,
      why,
      acts,
    );
    return box;
  }

  private sure(many: number, run: () => void): void {
    const dialog = new Dialog("Remove them for good?", "bn-dialog");
    dialog.text(`${count(many, "note")} ${many === 1 ? "is" : "are"} erased from this computer, with every kept version. This cannot be undone.`);
    dialog.button("Remove for good", "", () => {
      dialog.close();
      run();
    });
    dialog.button("Cancel", "", () => dialog.close()).focus();
  }
}
