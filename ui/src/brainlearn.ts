/**
 * The Learn side of the Brain page: learning everything there is, whether new
 * conversations are learned from and with which model, the vault, what stays
 * private, and what in the notes should not be plain to read.
 */
import type { PrivacyFinding } from "./backend";
import { Duplicates, LearnAll, type LearnAllHost } from "./brainall";
import { button, count, el, said } from "./braincare";
import { shortTitle } from "./brainlabels";
import { agoText } from "./brainnote";
import { glyph } from "./icons";
import { MODELS } from "./launch";
import { brainOn, learnOn, type PastRun } from "./network";
import { setPref } from "./prefs";

export interface LearnPanelHost extends LearnAllHost {
  close(): void;
  /** Where the shared memory is turned on. */
  openSettings(): void;
  openVault(): void;
  /** Once the vault is open, at once if it is; `reason` says what it is for. */
  withVault(reason: string, run: () => void): void;
  /** These notes change, but do not go. */
  changing(ids: string[]): void;
  /** Any other file of the memory. */
  openFile(id: string): void;
  /** What is known of a conversation: its title when it is on this computer, and its project. */
  conversation(id: string): Promise<{ title: string; project: string }>;
}

const FOUND: Record<PrivacyFinding["type"], string> = { password: "Password", key: "Key", card: "Card number", account: "Bank account", money: "Money", personal: "Personal detail" };
const nameOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

const modelName = (id: string) => {
  const known = MODELS.find(([m]) => m === id)?.[1];
  return known ? known[0] + known.slice(1).toLowerCase() : id;
};

/** "Learning, 12 of 240" while a run goes; what the button in the bar says. */
export function learnLabel(past: PastRun | null): string {
  if (!past?.on) return "Learn";
  return past.total ? `Learning, ${past.done} of ${past.total}` : "Learning";
}

export class LearnPanel {
  readonly root = el("aside", "bn-panel bn-learn");
  private state = el("p", "bn-state");
  private toggle = el("input", "switch");
  private models = el("div", "bn-choice");
  private all: LearnAll;
  private same: Duplicates;
  private vaultText = el("p", "bn-state");
  private vaultButton = button("", "lock", () => this.host.openVault());
  /** Lines being moved into the vault: how far that is, or what went wrong. */
  private moving = "";
  private moved = "";
  private needs = el("div", "bn-needs");
  private gone = false;
  private kept = el("div", "bn-kept");
  private check = button("Check notes for sensitive content", "search", () => void this.scan());
  private checked = el("div", "bn-checked");
  private findings: PrivacyFinding[] | null = null;

  constructor(private host: LearnPanelHost) {
    this.root.setAttribute("aria-label", "Learn");
    this.root.hidden = true;
    this.all = new LearnAll(host);
    this.same = new Duplicates(host);

    const head = el("div", "bn-head");
    const top = el("div", "bn-head-top");
    const close = el("button", "bn-icon");
    close.type = "button";
    close.title = "Close (Esc)";
    close.setAttribute("aria-label", "Close");
    close.append(glyph("close", 14));
    close.addEventListener("click", () => host.close());
    top.append(el("h2", "", "Learn"), close);
    head.append(top);

    this.toggle.type = "checkbox";
    this.toggle.id = "bn-learn-on";
    this.toggle.addEventListener("change", () => {
      setPref("netLearn", this.toggle.checked ? "1" : "0");
      this.draw();
    });
    const label = el("label", "", "Learn from new conversations");
    label.htmlFor = this.toggle.id;
    const on = el("div", "bn-row");
    on.append(label, this.toggle);
    const model = el("div", "bn-row");
    const which = el("span", "", "Model");
    which.id = "bn-learn-model";
    this.models.setAttribute("role", "radiogroup");
    this.models.setAttribute("aria-labelledby", which.id);
    model.append(which, this.models);
    this.needs.append(
      el("p", "bn-state", "Learning writes to the shared memory, which is off on this computer."),
      button("Open the memory settings", "settings", () => host.openSettings()),
    );
    const now = el("section");
    now.append(on, this.state, this.needs, model);
    const section = (title: string, ...parts: HTMLElement[]) => {
      const s = el("section");
      s.append(el("h3", "", title), ...parts);
      return s;
    };
    const body = el("div", "bn-panel-body");
    body.append(
      now,
      section("Learn everything", this.all.root),
      section("Vault", this.vaultText, this.vaultButton),
      section("Private", this.kept),
      section("Sensitive content", this.check, this.checked),
      section("Duplicates", this.same.root),
    );
    this.root.append(head, body);

    const draw = () => this.draw();
    host.network.watchers.add(draw);
    const list = host.private;
    list.watchers.add(draw);
    host.vault.watchers.add(draw);
    this.destroy = () => {
      this.gone = true;
      this.all.destroy();
      host.network.watchers.delete(draw);
      list.watchers.delete(draw);
      host.vault.watchers.delete(draw);
    };
    void this.fillModels();
  }

  destroy: () => void;

  show(): void {
    this.root.hidden = false;
    this.draw();
    void this.host.vault.refresh();
  }

  hide(): void {
    this.root.hidden = true;
  }

  // ---- new conversations -----------------------------------------------------------------

  private async fillModels(to?: string): Promise<void> {
    const now = await this.host.backend.learnModel(to).catch((err) => (console.error("learn model", err), ""));
    if (this.gone || !now) return;
    // From the lightest up, and whatever else was set.
    const ids = MODELS.map(([id]) => id).filter(Boolean).reverse();
    if (!ids.includes(now)) ids.push(now);
    this.models.replaceChildren(
      ...ids.map((id) => {
        const b = el("button", "bn-kind-btn", modelName(id));
        b.type = "button";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(id === now));
        b.addEventListener("click", () => {
          if (id !== now) void this.fillModels(id);
        });
        return b;
      }),
    );
  }

  private draw(): void {
    if (this.gone || this.root.hidden) return;
    const { network } = this.host;
    const on = learnOn();
    this.toggle.checked = on;
    this.needs.hidden = brainOn();
    const last = network.learned;
    this.state.hidden = on && !brainOn();
    this.state.classList.toggle("bn-problem", on && !!last?.failed);
    this.state.textContent = !on
      ? "Off. New conversations are left alone."
      : last
        ? last.failed
          ? `The last review, ${agoText(last.at)}, did not work. ${last.said}`
          : `Last read ${agoText(last.at)}, in ${last.project}. ${last.said}${last.waiting ? ` ${last.waiting.toLocaleString()} more waiting.` : ""}`
        : "Each conversation is read once, about ten minutes after it goes quiet.";

    this.drawKept();
    this.drawFindings();
    this.drawVault();
    this.all.draw();
    this.same.draw();
  }

  private drawVault(): void {
    const { problem, status } = this.host.vault;
    const s = status;
    const many = s && count(s.notes, "protected note");
    this.vaultText.textContent = problem
      ? `The vault could not be read. ${problem}`
      : !s
        ? ""
        : !s.exists
          ? "Private facts are skipped until you create the vault: passwords, keys, money and personal matters. In it they are kept encrypted, and your sessions can still use them."
          : s.unlocked
            ? `Open, with ${many}. Private facts that are learned go in there.${s.pending || s.unreadable ? " A vault of another computer waits for its passphrase." : ""}`
            : `Locked on this computer, with ${many}. Private facts are skipped until you unlock it.`;
    this.vaultButton.hidden = !s;
    this.vaultButton.lastElementChild!.textContent = !s?.exists ? "Create the vault" : s.unlocked ? "Open the vault" : "Unlock the vault";
  }

  // ---- what stays out --------------------------------------------------------------------

  /** The projects and conversations that are never read, each with a way off the list. */
  private drawKept(): void {
    const list = this.host.private;
    if (list.problem) return this.kept.replaceChildren(el("p", "bn-state bn-problem", list.problem));
    const many = list.projects.length + list.sessions.length;
    const say = el(
      "p",
      "bn-state",
      many
        ? "These are never read, on any of your computers. What was learned from them before stays until you delete the note."
        : "Nothing is private yet. Use the lock beside a project under Choose projects, or the menu of an entry under How it was learned, and it is never read again.",
    );
    const row = (name: string, kind: string, tip: string, off: () => Promise<void>) => {
      const line = el("div", "bn-keep");
      const text = el("span", "bn-pick-name", name);
      const b = el("button", "bn-icon");
      b.type = "button";
      b.title = `Take ${name} off the private list`;
      b.setAttribute("aria-label", b.title);
      b.append(glyph("close", 12));
      b.addEventListener("click", () => {
        b.disabled = true;
        off().catch((err) => {
          b.disabled = false;
          say.textContent = `That was not saved. ${said(err)}`;
        });
      });
      line.title = tip;
      line.append(text, el("span", "bn-kind", kind), b);
      return { line, text };
    };
    const projects = list.projects.map((p) => row(nameOf(p), "Project", p, () => list.setProject(p, false)).line);
    const talks = list.sessions.map((id) => {
      const { line, text } = row(`Conversation ${id.slice(0, 8)}`, "Conversation", id, () => list.setSession(id, false));
      void this.host
        .conversation(id)
        .then(({ title, project }) => {
          if (title || project) text.textContent = title || `A conversation in ${project}`;
        })
        .catch((err) => console.error("brain conversation", err));
      return line;
    });
    this.kept.replaceChildren(say, ...projects, ...talks);
  }

  private async scan(): Promise<void> {
    const words = this.check.lastElementChild!;
    const text = words.textContent;
    this.check.disabled = true;
    words.textContent = "Checking the notes";
    try {
      this.findings = await this.host.backend.brainPrivacyScan();
      this.drawFindings();
    } catch (err) {
      this.findings = null;
      this.checked.replaceChildren(el("p", "bn-state bn-problem", `They could not be checked. ${said(err)}`));
    }
    this.check.disabled = false;
    words.textContent = text;
  }

  /** Where something was found and of what type; never what it says. */
  private drawFindings(): void {
    if (!this.findings) return;
    // A note that was deleted since is no longer a concern.
    const found = this.findings.filter((f) => !/^(?!journal\/).*\.md$/.test(f.note) || this.host.find(f.note));
    if (!found.length) return this.checked.replaceChildren(el("p", "bn-state", "Nothing in the notes looks like a password, a key, a card, a bank account, someone's money or a personal detail."));
    const { vault } = this.host;
    const rows = found.map((f) => {
      const note = this.host.find(f.note);
      const journal = /^journal\/(.+)\.jsonl$/.exec(f.note)?.[1];
      const row = el("div", "bn-found");
      const open = el("button", "bn-found-go");
      open.type = "button";
      open.title = f.note;
      open.append(el("span", "bn-pick-name", (note && shortTitle(note)) ?? (journal ? `Journal of ${journal}` : f.note)), el("span", "bn-kind", `${FOUND[f.type] ?? f.type}, line ${f.line.toLocaleString()}`));
      open.addEventListener("click", () => (note ? this.host.openNote(f.note, f.line) : this.host.openFile(f.note)));
      row.append(open);
      if (f.hash) {
        const b = button("Protect", "", () => this.protect([f]));
        b.title = "Move this line into the vault";
        b.disabled = !!this.moving;
        row.append(b);
      }
      return row;
    });
    const may = found.filter((f) => f.hash);
    const parts: HTMLElement[] = [el("p", "bn-state", `${count(found.length, "line")} to look at. What they say is not shown here.${may.length ? " Protecting a line moves it into the vault and erases it from the plain note and its kept versions, on every computer." : ""}`)];
    if (may.length < found.length) parts.push(el("p", "bn-state", "Lines of a journal cannot be moved. They are erased when the note they came from is protected or deleted for good."));
    if (this.moving || this.moved) parts.push(el("p", "bn-state bn-problem", this.moving || this.moved));
    if (may.length > 1) {
      const every = button(`Protect all ${may.length.toLocaleString()}`, "lock", () => this.protect(may));
      every.disabled = !!this.moving;
      const acts = el("div", "bn-acts");
      acts.append(every);
      parts.push(acts);
    }
    if (!vault.open && may.length) parts[0].append(vault.exists ? " The vault has to be unlocked for that." : " For that you need a vault.");
    this.checked.replaceChildren(...parts, ...rows);
  }

  /** Move only these lines into the vault, note by note, then check again: the lines have moved up. */
  private protect(lines: PrivacyFinding[]): void {
    this.host.withVault(lines.length > 1 ? `To protect these ${lines.length} lines, open the vault first.` : "To protect this line, open the vault first.", () => void this.move(lines));
  }

  private async move(lines: PrivacyFinding[]): Promise<void> {
    if (this.moving) return;
    const notes = [...new Set(lines.map((f) => f.note))];
    const failed: string[] = [];
    this.moved = "";
    this.host.changing(notes);
    for (const [i, note] of notes.entries()) {
      this.moving = notes.length > 1 ? `Moving them into the vault, note ${i + 1} of ${notes.length}.` : "Moving it into the vault.";
      this.drawFindings();
      const own = lines.filter((f) => f.note === note);
      try {
        await this.host.backend.vaultProtect(note, own.map((f) => f.line), own[0].hash ?? undefined);
      } catch (err) {
        const node = this.host.find(note);
        failed.push(`${node ? shortTitle(node) : note}: ${said(err)}`);
      }
    }
    this.moving = "";
    this.moved = failed.length ? `Not protected. ${failed.join(" ")}` : "";
    void this.host.vault.refresh();
    await this.scan();
  }

  /** The notes were read again. */
  notesChanged(): void {
    if (!this.root.hidden) this.drawFindings();
  }
}
