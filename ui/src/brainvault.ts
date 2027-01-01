/**
 * The vault of the memory: notes kept encrypted, which a passphrase opens.
 * Its panel on the Brain page (make it, open it, lock it), and moving notes
 * into it and out of it.
 */
import type { Backend, BrainNode, VaultStatus } from "./backend";
import { said } from "./braincare";
import { Dialog } from "./dialog";
import { glyph } from "./icons";

const SHORTEST = 8;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

/** How the vault stands, one copy for the whole page. */
export class VaultState {
  status: VaultStatus | null = null;
  problem = "";
  readonly watchers = new Set<() => void>();

  constructor(private backend: Backend) {
    void this.refresh();
  }

  get exists(): boolean {
    return !!this.status?.exists;
  }

  get open(): boolean {
    return !!this.status?.unlocked;
  }

  refresh(): Promise<void> {
    return this.take(this.backend.vaultStatus()).catch((err) => {
      this.problem = said(err);
      this.tell();
    });
  }

  create(passphrase: string): Promise<void> {
    return this.take(this.backend.vaultCreate(passphrase));
  }

  unlock(passphrase: string): Promise<void> {
    return this.take(this.backend.vaultUnlock(passphrase));
  }

  lock(): Promise<void> {
    return this.take(this.backend.vaultLock());
  }

  change(old: string, next: string): Promise<void> {
    return this.take(this.backend.vaultChangePassphrase(old, next));
  }

  private async take(asked: Promise<VaultStatus>): Promise<void> {
    const status = await asked;
    const same = !this.problem && JSON.stringify(status) === JSON.stringify(this.status);
    this.status = status;
    this.problem = "";
    if (!same) this.tell();
  }

  private tell(): void {
    for (const watcher of [...this.watchers]) watcher();
  }
}

// ---- passphrases ---------------------------------------------------------------------------

/** A form of passphrases and one button. `ready` says what is still wrong with them, "" when nothing is. */
function passForm(labels: string[], go: string, run: (values: string[]) => Promise<void>, ready: (values: string[]) => string, other?: HTMLElement): HTMLFormElement {
  const form = el("form", "bn-pass");
  form.autocomplete = "off";
  const fields = labels.map((label, i) => {
    const row = el("label");
    const input = el("input", "bn-field-in");
    input.type = "password";
    input.autocomplete = labels.length > 1 && i ? "new-password" : "off";
    input.spellcheck = false;
    row.append(el("span", "", label), input);
    form.append(row);
    return input;
  });
  const why = el("p", "bn-state bn-problem");
  why.hidden = true;
  why.setAttribute("role", "status");
  const send = el("button", "bn-button bn-framed", go);
  send.type = "submit";
  const acts = el("div", "bn-acts");
  acts.append(send);
  if (other) acts.append(other);
  form.append(why, acts);
  const values = () => fields.map((f) => f.value);
  const say = (text: string) => {
    why.textContent = text;
    why.hidden = !text;
  };
  const draw = () => (send.disabled = fields.some((f) => !f.value));
  form.addEventListener("input", () => {
    say("");
    draw();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const wrong = ready(values());
    if (wrong) return say(wrong);
    send.disabled = true;
    for (const f of fields) f.disabled = true;
    run(values())
      .then(() => fields.forEach((f) => (f.value = "")))
      .catch((err) => say(said(err)))
      .finally(() => {
        for (const f of fields) f.disabled = false;
        draw();
        if (form.isConnected && !why.hidden) fields[0].select();
      });
  });
  draw();
  return form;
}

/** Of the new passphrase and its second writing. */
function fits(one: string, two: string): string {
  if ([...one].length < SHORTEST) return `Use at least ${SHORTEST} characters.`;
  return one === two ? "" : "The two are not the same.";
}

export function unlockForm(vault: VaultState): HTMLFormElement {
  return passForm(["Passphrase"], "Unlock", ([pass]) => vault.unlock(pass), () => "");
}

/** Keys that came from another computer and cannot be told to be the user's own yet. */
function waiting(n: number): string {
  return `The vault of another computer came in with ${n === 1 ? "a passphrase" : `${n} passphrases`} this one does not know. Enter ${n === 1 ? "it" : "them one by one"} here, and its notes are joined with these.`;
}

// ---- the panel -------------------------------------------------------------------------------

export class VaultPanel {
  readonly root = el("aside", "bn-panel bn-learn");
  private body = el("section");
  private reason = el("p", "bn-state bn-problem");
  private shows = "";
  private changing = false;
  private said = "";
  private draw = () => this.fill();

  constructor(
    private vault: VaultState,
    close: () => void,
  ) {
    this.root.setAttribute("aria-label", "Vault");
    this.root.hidden = true;
    const head = el("div", "bn-head");
    const top = el("div", "bn-head-top");
    const x = el("button", "bn-icon");
    x.type = "button";
    x.title = "Close (Esc)";
    x.setAttribute("aria-label", "Close");
    x.append(glyph("close", 14));
    x.addEventListener("click", close);
    top.append(el("h2", "", "Vault"), x);
    head.append(top);
    const body = el("div", "bn-panel-body");
    body.append(this.body);
    this.root.append(head, body);
    vault.watchers.add(this.draw);
  }

  /** `reason`: what it is opened for, when something else has to wait for it. */
  show(reason = ""): void {
    const fresh = this.root.hidden;
    this.root.hidden = false;
    this.reason.textContent = reason;
    this.reason.hidden = !reason;
    if (fresh) {
      this.shows = this.said = "";
      this.changing = false;
    }
    this.fill();
    void this.vault.refresh();
    if (fresh) this.body.querySelector("input")?.focus({ preventScroll: true });
  }

  hide(): void {
    this.root.hidden = true;
    // Nothing that was typed stays behind.
    this.body.replaceChildren();
  }

  destroy(): void {
    this.vault.watchers.delete(this.draw);
  }

  private fill(): void {
    if (this.root.hidden) return;
    const { vault } = this;
    const s = vault.status;
    const shows = vault.problem ? `problem ${vault.problem}` : !s ? "loading" : !s.exists ? "none" : !s.unlocked ? `locked ${s.notes} ${s.pending}` : `open ${s.notes} ${s.unreadable} ${s.pending} ${s.passphrases} ${this.changing} ${this.said}`;
    if (shows === this.shows) return;
    this.shows = shows;
    const text = (t: string, cls = "bn-state") => el("p", cls, t);
    const notes = (n: number) => `${n.toLocaleString()} protected ${n === 1 ? "note" : "notes"}`;
    if (vault.problem) return this.body.replaceChildren(text(`The vault could not be read. ${vault.problem}`, "bn-state bn-problem"));
    if (!s) return this.body.replaceChildren();
    if (!s.exists) {
      this.body.replaceChildren(
        this.reason,
        text("Passwords, keys, money and personal matters go in here. They are kept encrypted in the memory folder and travel encrypted between your computers. Until there is a vault, private facts are skipped when something is learned."),
        text(s.warning),
        text("You need it once on each of your computers."),
        passForm(["Passphrase", "The same again"], "Create the vault", ([one]) => vault.create(one), ([one, two]) => fits(one, two)),
      );
      return;
    }
    if (!s.unlocked) {
      this.body.replaceChildren(
        this.reason,
        text(`${s.notes ? `${notes(s.notes)}, locked on this computer.` : "Locked on this computer."} Private facts are skipped until it is open. The passphrase is needed once, then it opens by itself here.`),
        ...(s.pending ? [text(waiting(s.pending))] : []),
        unlockForm(vault),
      );
      return;
    }
    const facts = el("dl", "bn-facts bn-sums");
    const fact = (name: string, value: string) => facts.append(el("dt", "", name), el("dd", "", value));
    fact("Protected", s.notes === 1 ? "1 note" : `${s.notes.toLocaleString()} notes`);
    fact("State", s.remembered ? "Open, and opens by itself on this computer" : "Open until the app is closed");
    const parts: HTMLElement[] = [this.reason, facts, text("While it is open, your sessions can read it and write to it without asking. Once locked, it takes the passphrase to open it on this computer.")];
    if (s.passphrases > 1) parts.push(text("The passphrase was changed on two computers at once. Both open the vault until you choose a new one.", "bn-state bn-problem"));
    if (s.unreadable) parts.push(text(`${notes(s.unreadable)} cannot be read yet: a vault made on another computer holds them. Its passphrase opens them as well.`));
    if (s.pending) parts.push(text(waiting(s.pending)));
    if ((s.unreadable || s.pending) && !this.changing) parts.push(unlockForm(vault));
    const done = (label: string, run: () => void) => {
      const b = el("button", "bn-button bn-framed", label);
      b.type = "button";
      b.addEventListener("click", run);
      return b;
    };
    if (this.said) parts.push(text(this.said));
    if (this.changing) {
      const turn = (on: boolean, word = "") => {
        this.changing = on;
        this.said = word;
        this.fill();
      };
      parts.push(
        text(s.warning),
        passForm(
          ["Passphrase now", "New passphrase", "The new one again"],
          "Change it",
          async ([old, one]) => {
            await vault.change(old, one);
            turn(false, "The passphrase was changed. Computers where the vault is open stay open.");
          },
          ([, one, two]) => fits(one, two),
          done("Cancel", () => turn(false)),
        ),
      );
    } else {
      const acts = el("div", "bn-acts");
      const lock = done("Lock the vault", () => {
        lock.disabled = true;
        vault.lock().catch((err) => {
          lock.disabled = false;
          this.said = said(err);
          void vault.refresh().then(() => this.fill());
          this.fill();
        });
      });
      lock.prepend(glyph("lock", 14));
      acts.append(
        lock,
        done("Change passphrase", () => {
          this.changing = true;
          this.said = "";
          this.fill();
          this.body.querySelector("input")?.focus();
        }),
      );
      parts.push(acts);
    }
    this.body.replaceChildren(...parts);
  }
}

// ---- notes in and out ----------------------------------------------------------------------------

function ask(title: string, texts: string[], go: string, run: () => Promise<void>): void {
  const dialog = new Dialog(title, "bn-dialog");
  for (const t of texts) dialog.text(t);
  const problem = dialog.text("");
  problem.hidden = true;
  const start = async () => {
    dialog.lock(true);
    try {
      await run();
      dialog.close();
    } catch (err) {
      dialog.lock(false);
      problem.hidden = false;
      problem.textContent = `That did not work. ${said(err)}`;
    }
  };
  dialog.button(go, "primary", () => void start());
  dialog.button("Cancel", "", () => dialog.close());
}

/** `done` gets the id the note has from then on. */
export function askProtect(backend: Backend, node: BrainNode, done: (id: string) => void): void {
  ask(
    "Protect this note?",
    [`"${node.title}" moves into the vault. Its plain file, the kept versions and what the journal says about it are erased, here and on your other computers.`],
    "Protect",
    async () => done(await backend.vaultProtect(node.id)),
  );
}

/** `into`: the plain note it is a part of, when there is one. */
export function askUnprotect(backend: Backend, node: BrainNode, into: string, done: (id: string) => void): void {
  ask(
    "Remove the protection?",
    [`"${node.title}" ${into ? `goes back into the plain note "${into}"` : "becomes a plain file in the memory folder again"}, here and on your other computers. Anyone who can open that folder can read it.`],
    "Remove protection",
    async () => done(await backend.vaultUnprotect(node.id)),
  );
}
