import type { Backend, GitFile, GitStatus } from "./backend";
import { showMenu } from "./menu";
import { glyph } from "./icons";

export interface GitHost {
  backend: Backend;
  /** Show a diff in the viewer. */
  showDiff(title: string, path: string, text: string, meta: string): void;
  /** Open the file itself in the viewer. */
  openFile(path: string, rel: string): void;
  /** The list needs drawing again. */
  redraw(): void;
}

const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** What a file's status letters mean, as a short tag and a sentence. */
function describe(file: GitFile): { tag: string; text: string; kind: "untracked" | "added" | "tracked" } {
  const { index, work } = file;
  if (index === "?") return { tag: "NEW", text: "New file, not tracked by git yet", kind: "untracked" };
  if (index === "U" || work === "U" || (index === "A" && work === "A") || (index === "D" && work === "D"))
    return { tag: "CONFLICT", text: "Merge conflict", kind: "tracked" };
  if (index === "A") return { tag: "ADDED", text: "New file, staged", kind: "added" };
  if (index === "R") return { tag: "RENAMED", text: `Renamed from ${file.orig ?? "?"}`, kind: "tracked" };
  if (index === "D" || work === "D") return { tag: "DELETED", text: "Deleted", kind: "tracked" };
  return { tag: "EDIT", text: index !== " " && work !== " " ? "Changed (partly staged)" : "Changed", kind: "tracked" };
}

/**
 * The GIT tab of the operator panel: branch, changed files with their
 * diffs, commit selected files, and throw changes away.
 */
export class GitView {
  private status: GitStatus | { error: string } | null = null;
  private cwd = "";
  private busy = false;
  private loading = false;
  private note = "";
  private noteError = false;
  /** Files left out of the next commit (by path). Everything else is in. */
  private skipped = new Set<string>();
  private message: HTMLInputElement;
  private timer = 0;

  constructor(private host: GitHost) {
    this.message = document.createElement("input");
    this.message.type = "text";
    this.message.className = "git-msg";
    this.message.placeholder = "Commit message";
    this.message.spellcheck = false;
    this.message.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || !event.shiftKey)) {
        event.preventDefault();
        void this.commit();
      }
    });
  }

  /** Re-read the repository of `cwd` after `delay` ms. */
  refresh(cwd: string, delay = 0): void {
    if (keyOf(cwd) !== keyOf(this.cwd)) {
      this.cwd = cwd;
      this.status = null;
      this.skipped.clear();
      this.note = "";
    }
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.load(), delay);
  }

  private async load(): Promise<void> {
    const cwd = this.cwd;
    if (!cwd || this.loading) return;
    this.loading = true;
    try {
      const status = await this.host.backend.gitStatus(cwd);
      if (cwd === this.cwd) this.status = status;
    } catch (err) {
      if (cwd === this.cwd) this.status = { error: String(err) };
    } finally {
      this.loading = false;
    }
    this.host.redraw();
  }

  /** List items for the panel. */
  render(cwd: string): HTMLElement[] {
    if (keyOf(cwd) !== keyOf(this.cwd) || !this.status) {
      if (keyOf(cwd) !== keyOf(this.cwd) || !this.loading) this.refresh(cwd);
      return [this.text("Reading git status…")];
    }
    const status = this.status;
    if ("error" in status) return [this.heading("GIT"), this.text(status.error)];
    if (!status.repo) {
      return [this.heading("GIT"), this.text("This folder is not a git repository. Ask Claude to set one up with git init.")];
    }

    const items: HTMLElement[] = [];
    const sync =
      (status.ahead ? `  ↑${status.ahead}` : "") + (status.behind ? `  ↓${status.behind}` : "");
    const head = this.heading(`BRANCH  ${status.branch || "(detached)"}${sync}`);
    head.title =
      `${status.root}\n` +
      (status.upstream
        ? `Tracks ${status.upstream}: ${status.ahead} commit(s) to push, ${status.behind} to pull`
        : "No upstream branch");
    const again = document.createElement("button");
    again.type = "button";
    again.textContent = this.loading ? "…" : "REFRESH";
    again.title = "Read the git status again";
    again.addEventListener("click", () => this.refresh(this.cwd));
    head.append(again);
    items.push(head);

    if (!status.files.length) {
      items.push(this.text("Nothing to commit. Everything matches the last commit."));
    } else {
      const picked = status.files.filter((f) => !this.skipped.has(f.path)).length;
      const all = this.heading(`CHANGES  ${status.files.length}`);
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.textContent = picked === status.files.length ? "NONE" : "ALL";
      toggle.title = "Pick all files or none for the commit";
      toggle.addEventListener("click", () => {
        if (picked === status.files.length) for (const f of status.files) this.skipped.add(f.path);
        else this.skipped.clear();
        this.host.redraw();
      });
      all.append(toggle);
      items.push(all);
      for (const file of status.files) items.push(this.fileRow(status, file));

      const box = document.createElement("li");
      box.className = "git-commit";
      const go = document.createElement("button");
      go.type = "button";
      go.textContent = this.busy ? "COMMITTING…" : `COMMIT ${picked}`;
      go.disabled = this.busy || picked === 0;
      go.title = "Commit the ticked files (Enter in the message box)";
      go.addEventListener("click", () => void this.commit());
      box.append(this.message, go);
      items.push(box);
    }
    if (this.note) {
      const li = this.text(this.note);
      li.classList.toggle("error", this.noteError);
      items.push(li);
    }
    return items;
  }

  /** Keep typing in the message box after a redraw. */
  restoreFocus(had: boolean, start: number | null, end: number | null): void {
    if (!had || !this.message.isConnected) return;
    this.message.focus();
    this.message.setSelectionRange(start, end);
  }

  get messageBox(): HTMLInputElement {
    return this.message;
  }

  private fileRow(status: GitStatus, file: GitFile): HTMLElement {
    const info = describe(file);
    const li = document.createElement("li");
    li.className = "git-file";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = !this.skipped.has(file.path);
    check.title = "Include in the commit";
    check.addEventListener("change", () => {
      if (check.checked) this.skipped.delete(file.path);
      else this.skipped.add(file.path);
      this.host.redraw();
    });
    const open = document.createElement("button");
    open.type = "button";
    open.className = "git-path";
    open.title = `${file.path}\n${info.text}\nClick to see the changes`;
    const tag = document.createElement("i");
    tag.textContent = info.tag;
    tag.className = info.tag.toLowerCase();
    const name = document.createElement("b");
    const slash = file.path.lastIndexOf("/");
    name.textContent = file.path.slice(slash + 1);
    const dir = document.createElement("span");
    dir.textContent = slash > 0 ? file.path.slice(0, slash) : "";
    open.append(tag, name, dir);
    open.addEventListener("click", () => void this.diff(status, file));

    const discard = document.createElement("button");
    discard.type = "button";
    discard.className = "git-discard";
    discard.append(glyph("undo", 12));
    discard.setAttribute("aria-label", "Discard");
    discard.title = info.kind === "untracked" ? "Delete this new file" : "Throw away the changes to this file";
    let armed = 0;
    discard.addEventListener("click", () => {
      if (!armed) {
        discard.textContent = "SURE?";
        discard.classList.add("armed");
        armed = window.setTimeout(() => {
          armed = 0;
          discard.replaceChildren(glyph("undo", 12));
          discard.classList.remove("armed");
        }, 3000);
        return;
      }
      window.clearTimeout(armed);
      void this.discard(status, file);
    });

    li.append(check, open, discard);
    li.addEventListener("contextmenu", (event) =>
      showMenu(event, [
        { label: "Show changes", action: () => void this.diff(status, file) },
        {
          label: "Open file",
          disabled: info.tag === "DELETED",
          action: () => this.host.openFile(file.full, file.path),
        },
        { label: "Show in Explorer", disabled: info.tag === "DELETED", action: () => void this.host.backend.revealFile(file.full) },
        { label: "Copy path", action: () => void navigator.clipboard.writeText(file.full).catch(() => {}) },
        "-",
        {
          label: info.kind === "untracked" ? "Delete file" : "Discard changes",
          danger: true,
          confirm: "Click again to throw them away",
          action: () => void this.discard(status, file),
        },
      ]),
    );
    return li;
  }

  private async diff(status: GitStatus, file: GitFile): Promise<void> {
    const info = describe(file);
    try {
      const text = await this.host.backend.gitDiff(status.root, file.path, info.kind === "untracked");
      const lines = text.split("\n");
      const added = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
      const removed = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
      this.host.showDiff(file.path, file.full, text, `${info.tag.toLowerCase()}  +${added} -${removed}`);
    } catch (err) {
      this.say(String(err), true);
    }
  }

  private async discard(status: GitStatus, file: GitFile): Promise<void> {
    try {
      await this.host.backend.gitDiscard(status.root, file.path, describe(file).kind);
      this.say(`Threw away the changes to ${file.path}.`);
    } catch (err) {
      this.say(String(err), true);
    }
    void this.load();
  }

  private async commit(): Promise<void> {
    const status = this.status;
    if (this.busy || !status || "error" in status || !status.repo) return;
    const message = this.message.value.trim();
    const files = status.files.filter((f) => !this.skipped.has(f.path));
    if (!message) {
      this.say("Write a commit message first.", true);
      this.message.focus();
      return;
    }
    if (!files.length) {
      this.say("Tick at least one file.", true);
      return;
    }
    const paths = files.flatMap((f) => (f.orig ? [f.path, f.orig] : [f.path]));
    this.busy = true;
    this.host.redraw();
    try {
      const result = await this.host.backend.gitCommit(status.root, message, paths);
      this.message.value = "";
      this.skipped.clear();
      this.say(result);
    } catch (err) {
      this.say(String(err), true);
    } finally {
      this.busy = false;
    }
    void this.load();
  }

  private say(text: string, error = false): void {
    this.note = text;
    this.noteError = error;
    this.host.redraw();
  }

  private heading(text: string): HTMLElement {
    const item = document.createElement("li");
    item.className = "heading";
    const label = document.createElement("span");
    label.textContent = text;
    item.append(label);
    return item;
  }

  private text(text: string): HTMLElement {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = text;
    return item;
  }
}
