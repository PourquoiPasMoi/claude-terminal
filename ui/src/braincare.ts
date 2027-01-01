/**
 * Looking after the memory: what is never learned from, taking a note out of
 * it, and keeping its pictures in the page's own colours.
 */
import type { Backend, BrainNode, LearnPrivate } from "./backend";
import { Dialog } from "./dialog";
import { glyph } from "./icons";

export const said = (err: unknown) => String(err).replace(/^Error: /, "");
const key = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** The private list, one copy for the whole page. */
export class PrivateList {
  projects: string[] = [];
  sessions: string[] = [];
  /** Why it could not be read; nothing is learned until it can. */
  problem = "";
  readonly watchers = new Set<() => void>();

  constructor(private backend: Backend) {
    this.take(backend.learnPrivate()).catch((err) => {
      this.problem = said(err);
      this.tell();
    });
  }

  /** The folder on the list that keeps this one private, "" when none does. */
  project(cwd: string): string {
    const own = key(cwd);
    return (own && this.projects.find((p) => own === key(p) || own.startsWith(`${key(p)}/`))) || "";
  }

  session(id: string): boolean {
    return this.sessions.includes(id);
  }

  setProject(cwd: string, on: boolean): Promise<void> {
    return this.take(this.backend.learnPrivateSet({ project: on ? cwd : this.project(cwd) || cwd }, on));
  }

  setSession(id: string, on: boolean): Promise<void> {
    return this.take(this.backend.learnPrivateSet({ session: id }, on));
  }

  private async take(asked: Promise<LearnPrivate>): Promise<void> {
    const list = await asked;
    this.projects = list.projects;
    this.sessions = list.sessions;
    this.problem = "";
    this.tell();
  }

  private tell(): void {
    for (const watcher of this.watchers) watcher();
  }
}

// ---- deleting ------------------------------------------------------------------------

/** INDEX.md and the brief are the memory's own. */
export const deletable = (node: BrainNode) => node.kind !== "index" && !/^brief\.md$/i.test(node.id);

/** Ask, delete, and give back what to say about it. */
export function askDelete(backend: Backend, node: BrainNode, forGood: boolean, done: (text: string) => void): void {
  const dialog = new Dialog(forGood ? "Delete for good?" : "Delete this note?", "bn-dialog");
  const body = (text: string) => dialog.text(text);
  if (forGood) {
    body(`"${node.title}" is erased, with its kept versions and what the journal says about it, here and on your other computers.`);
    body("This cannot be undone.");
  } else {
    body(`"${node.title}" leaves the brain here and on your other computers. It is kept in the history for 30 days.`);
  }
  const problem = body("");
  problem.hidden = true;
  const run = async () => {
    dialog.lock(true);
    try {
      let text = "Deleted. It is kept in the history for 30 days.";
      if (forGood) {
        const gone = await backend.brainPurge(node.id);
        const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
        text = `Deleted for good, with ${count(gone.historyRemoved, "kept version", "kept versions")} and ${count(gone.journalLinesBlanked, "journal entry", "journal entries")}.`;
      } else await backend.brainDelete(node.id);
      dialog.close();
      done(text);
    } catch (err) {
      dialog.lock(false);
      problem.hidden = false;
      problem.textContent = `It was not deleted. ${said(err)}`;
    }
  };
  if (forGood) {
    dialog.check("I know it cannot be brought back", false, (on) => (go.disabled = !on));
  }
  const go = dialog.button(forGood ? "Delete for good" : "Delete note", forGood ? "" : "primary", () => void run());
  go.disabled = forGood;
  const keep = dialog.button("Keep it", "", () => dialog.close());
  if (forGood) keep.focus();
}

// ---- pictures in the text ----------------------------------------------------------------

const PICTURE = /[\p{Emoji_Presentation}\u{1F000}-\u{1FAFF}\u{E0020}-\u{E007F}]|\p{Extended_Pictographic}\uFE0F|[\uFE0F\u200D\u20E3]/gu;

/** A name without its pictures: they come in colours of their own. */
export function plain(text: string): string {
  return text.replace(PICTURE, "").replace(/\s{2,}/g, " ").trim();
}

/** In a note's own text the pictures stay, in grey. */
export function greyPictures(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n.nodeValue ?? "").search(PICTURE) >= 0) found.push(n as Text);
  for (const node of found) {
    const parts = document.createDocumentFragment();
    let at = 0;
    const text = node.data;
    for (const run of text.matchAll(new RegExp(`(?:${PICTURE.source})+`, "gu"))) {
      const span = document.createElement("span");
      span.className = "bn-picture";
      span.textContent = run[0];
      parts.append(text.slice(at, run.index), span);
      at = run.index + run[0].length;
    }
    parts.append(text.slice(at));
    node.replaceWith(parts);
  }
}

// ---- parts of the side panels ---------------------------------------------------------------

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

export function button(text: string, icon: string, run: () => void): HTMLButtonElement {
  const b = el("button", "bn-button bn-framed");
  b.type = "button";
  if (icon) b.append(glyph(icon, 14));
  b.append(el("span", "", text));
  b.addEventListener("click", run);
  return b;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** 3,140,000 -> "3.1 million"; 412,345 -> "412,000". */
export function tokens(n: number): string {
  if (n >= 999_500) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} million`;
  return (n >= 10_000 ? Math.round(n / 1000) * 1000 : Math.round(n)).toLocaleString();
}

/** "lessons/old-printer.md" -> "old printer" */
export const nameOfNote = (id: string) => (id.split("/").pop() ?? id).replace(/\.md$/, "").replace(/-/g, " ");
