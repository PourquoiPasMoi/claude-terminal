/**
 * What the brain would like to remember about you. Nothing of it is in the
 * memory before you accept it, because a review also reads what strangers wrote.
 */
import type { Backend, BrainNode, PendingLine } from "./backend";
import { button, el, nameOfNote, said } from "./braincare";
import { agoText } from "./brainnote";
import { glyph } from "./icons";

export interface PendingHost {
  backend: Backend;
  find(id: string): BrainNode | undefined;
  openNote(id: string): void;
  close(): void;
  /** What waits has changed. */
  changed(): void;
  /** A line was answered. */
  settled(text: string): void;
}

export class PendingPanel {
  readonly root = el("aside", "bn-panel bn-learn");
  list: PendingLine[] = [];
  private body = el("div", "bn-panel-body");
  private gone = false;
  /** Why an answer did not go through, and for which line. */
  private trouble = { id: "", text: "" };

  constructor(private host: PendingHost) {
    const title = "The brain wants to remember this about you";
    this.root.setAttribute("aria-label", title);
    this.root.hidden = true;
    const head = el("div", "bn-head");
    const top = el("div", "bn-head-top");
    const x = el("button", "bn-icon");
    x.type = "button";
    x.title = "Close (Esc)";
    x.setAttribute("aria-label", "Close");
    x.append(glyph("close", 14));
    x.addEventListener("click", () => host.close());
    top.append(el("h2", "", title), x);
    head.append(top);
    this.root.append(head, this.body);
  }

  async refresh(): Promise<void> {
    const list = await this.host.backend.brainPending().catch((err) => (console.error("what waits to be remembered", err), this.list));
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
    intro.append(el("p", "bn-state", this.list.length ? "Every later conversation goes by what you accept here. Discard what you did not say or do not want." : "Nothing is waiting."));
    const there = this.list.filter((l) => l.there);
    const whole = el("section");
    if (there.length > 1) {
      // A computer that is new here brings a whole note at once.
      const all = button(`Accept all ${there.length.toLocaleString()}`, "check", () => void this.acceptAll(all, there));
      const why = el("p", "bn-state bn-problem", this.trouble.id === "all" ? this.trouble.text : "");
      why.setAttribute("role", "alert");
      why.hidden = !why.textContent;
      const acts = el("div", "bn-acts");
      acts.append(all);
      whole.append(el("p", "bn-state", "These came from another of your computers. Read them first: they can be accepted one by one, or all at once."), why, acts);
    }
    this.body.replaceChildren(intro, ...this.list.filter((l) => !l.there).map((line) => this.line(line)), ...(there.length > 1 ? [whole] : []), ...there.map((line) => this.line(line)));
  }

  private async acceptAll(pressed: HTMLButtonElement, lines: PendingLine[]): Promise<void> {
    pressed.disabled = true;
    this.trouble = { id: "", text: "" };
    let done = 0;
    try {
      for (const line of lines) {
        await this.host.backend.brainPendingResolve(line.id, true);
        done++;
      }
      this.host.settled("Accepted.");
    } catch (err) {
      this.trouble = { id: "all", text: `${done ? `${done.toLocaleString()} of ${lines.length.toLocaleString()} accepted, then it stopped.` : "That did not work."} ${said(err)}` };
    }
    await this.refresh();
    if (!this.gone) this.draw();
  }

  private line(line: PendingLine): HTMLElement {
    const box = el("section");
    const node = this.host.find(line.note);
    const when = line.time ? `, ${agoText(line.time)}` : "";
    const from = el("p", "bn-state", line.there ? `Another of your computers ${line.there} this about you${when}. It is ${line.there === "added" ? "in" : "no longer in"} ` : `${line.project ? `From ${line.project}, ` : ""}${agoText(line.time)}. Goes in `);
    const title = node?.title ?? nameOfNote(line.note);
    if (node) {
      const b = el("button", "bn-path", title);
      b.type = "button";
      b.title = line.note;
      b.addEventListener("click", () => this.host.openNote(line.note));
      from.append(b);
    } else from.append(title);
    from.append(".");
    const why = el("p", "bn-state bn-problem", this.trouble.id === line.id ? this.trouble.text : "");
    why.setAttribute("role", "alert");
    why.hidden = !why.textContent;
    const answer = async (accept: boolean) => {
      for (const b of acts.querySelectorAll("button")) b.disabled = true;
      this.trouble = { id: "", text: "" };
      try {
        await this.host.backend.brainPendingResolve(line.id, accept);
        this.host.settled(line.there ? (accept ? "Accepted." : line.there === "added" ? "Discarded. It was taken out of the note." : "Discarded. It is back in the note.") : accept ? "Remembered." : "Discarded. It is not proposed again.");
        await this.refresh();
      } catch (err) {
        await this.refresh();
        if (this.gone) return;
        if (!this.list.some((l) => l.id === line.id)) return this.host.settled("This was decided already.");
        this.trouble = { id: line.id, text: `That did not work. ${said(err)}` };
        this.draw();
      }
    };
    const acts = el("div", "bn-acts");
    acts.append(button("Accept", "check", () => void answer(true)), button("Discard", "", () => void answer(false)));
    box.append(el("p", "bn-pending", line.text.replace(/^[-*]\s+/, "")));
    if (line.why) box.append(el("p", "bn-state", `Why: ${line.why}`));
    box.append(from, why, acts);
    return box;
  }
}
