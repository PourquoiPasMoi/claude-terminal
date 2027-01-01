/**
 * Learning everything: what it would take is counted first (joining the other
 * computers, then each source), one button starts it, and afterwards it says
 * what came of it. Also finding notes about the same thing on their own.
 */
import type { Backend, BrainEvent, BrainNode, Consolidated, ExportPart, JoinStatus, LearnPlan, LearnSource, LearnStage, SourceEstimate } from "./backend";
import { button, count, el, nameOfNote, type PrivateList, said, tokens } from "./braincare";
import type { VaultState } from "./brainvault";
import { filesToItems } from "./filedrop";
import { glyph } from "./icons";
import { brainOn, type Network, type PastRun } from "./network";

export interface LearnAllHost {
  backend: Backend;
  network: Network;
  private: PrivateList;
  vault: VaultState;
  find(id: string): BrainNode | undefined;
  openNote(id: string, line: number): void;
}

/** In the order they are shown. What subagents did costs a lot for what it gives: off until it is asked for. */
const SOURCES: [LearnSource, string, string][] = [
  ["memory", "Built-in memory", "project"],
  ["docs", "Project documents", "project"],
  ["codex", "Codex sessions", "session"],
  ["subagents", "Subagent work", "conversation"],
];

/** What the account's data export holds, as it is listed once it was chosen. */
const EXPORTED: Record<ExportPart["kind"], string> = {
  chats: "Chats",
  projects: "Projects",
  memories: "What Claude remembers",
  cloud: "Work in the cloud",
  pages: "Pages and artifacts",
  profile: "Preferences",
};

function partText(p: ExportPart): string {
  if (!p.new) return `Nothing new in ${p.found.toLocaleString()}`;
  const many = p.new < p.found ? `${p.new.toLocaleString()} of ${p.found.toLocaleString()}` : p.new.toLocaleString();
  return `${many}, about ${tokens(p.digestChars * 0.4)} tokens`;
}

const STAGES: Record<LearnStage, string> = {
  "": "Starting",
  join: "Joining the other computers",
  learn: "Learning from your conversations",
  sources: "Learning from the other sources",
  reconcile: "Putting two versions of a note together",
  consolidate: "Removing duplicates",
  done: "Finished",
};

/** What joining does to each computer, or did. */
function joinText(c: JoinStatus["computers"][number]): string {
  if (c.problem) return `Not reached now. It joins when it is. ${c.problem}`;
  if (c.older) return "Has an older version of the app. It joins once it is updated.";
  const parts = [c.onlyThere && `${count(c.onlyThere, "note")} ${c.onlyThere === 1 ? "comes" : "come"} here`, c.onlyHere && `${count(c.onlyHere, "note")} ${c.onlyHere === 1 ? "goes" : "go"} there`, c.differ && `${count(c.differ, "note")} with changes on both ${c.differ === 1 ? "is" : "are"} merged`].filter(Boolean);
  return parts.length ? `${parts.join(", ")}.` : "Joined, both have the same notes.";
}

/** What a run did, from the journal. */
function resultOf(events: BrainEvent[], since: number): { added: number; merged: number; protected: number; removed: number } {
  const added = new Set<string>();
  const kept = new Set<string>();
  const out = { added: 0, merged: 0, protected: 0, removed: 0 };
  for (const e of events) {
    if (e.time < since) continue;
    if (e.kind === "merge" && e.changes.length) out.merged++;
    if (e.kind === "delete" && e.by === "merged") out.removed++;
    for (const c of e.changes) {
      if (e.kind === "recall") continue;
      if (c.protected) kept.add(c.note);
      else if (c.op === "new") added.add(c.note);
    }
  }
  return { ...out, added: added.size, protected: kept.size };
}

export class LearnAll {
  readonly root = el("div", "bn-past");
  private shows = "";
  private gone = false;
  /** What the plan was counted with. */
  private counted = "";
  private off = new Set<LearnSource>(["subagents"]);
  private chats: { path: string; name: string; estimate: SourceEstimate } | null = null;
  private drawRun: (past: PastRun) => void = () => {};
  private drawChoice: () => void = () => {};

  constructor(private host: LearnAllHost) {}

  destroy(): void {
    this.gone = true;
  }

  /** Something it depends on changed. */
  draw(): void {
    if (this.gone) return;
    const { past } = this.host.network;
    if (past) {
      if (this.shows !== "run") this.buildRun();
      return this.drawRun(past);
    }
    if (!brainOn()) {
      this.shows = "off";
      return this.root.replaceChildren(el("p", "bn-state", "Once the shared memory is on, this shows what there is to learn on this computer and what it would take."));
    }
    // What was kept out before, or what the vault can take now, has to be counted again.
    const waiting = ["plan", "failed"].includes(this.shows);
    if ((waiting && this.stale()) || !["loading", "plan", "failed"].includes(this.shows)) void this.load();
    else this.drawChoice();
  }

  private basis(): { projects: string[]; sessions: string; vault: boolean } {
    const { projects, sessions } = this.host.private;
    return { projects: [...projects], sessions: sessions.join(), vault: this.host.vault.open };
  }

  private stale(): boolean {
    const was = JSON.parse(this.counted || "null") as ReturnType<LearnAll["basis"]> | null;
    const now = this.basis();
    return !was || was.vault !== now.vault || was.sessions !== now.sessions || was.projects.some((p) => !now.projects.includes(p));
  }

  // ---- what it would take ------------------------------------------------------------------

  private async load(): Promise<void> {
    this.shows = "loading";
    this.drawChoice = () => {};
    this.counted = JSON.stringify(this.basis());
    this.root.replaceChildren(el("p", "bn-state", "Meeting your other computers and looking through what there is on this one. The first time can take a minute or two, and no model is asked."));
    try {
      const { backend } = this.host;
      const plan = await backend.learnEverythingPlan(SOURCES.map(([source]) => source));
      if (this.chats) this.chats.estimate = await backend.learnImportExport(this.chats.path, false).catch(() => this.chats!.estimate);
      if (this.gone || this.shows !== "loading") return;
      this.buildPlan(plan);
    } catch (err) {
      if (this.gone || this.shows !== "loading") return;
      this.shows = "failed";
      this.root.replaceChildren(
        el("p", "bn-state", `It could not be counted. ${said(err)}`),
        button("Try again", "refresh", () => void this.load()),
      );
      return;
    }
    // Changed while it was being counted.
    if (this.stale()) void this.load();
  }

  /** The other computers, and what joining them comes to. */
  private joining(join: JoinStatus): HTMLElement[] {
    const out: HTMLElement[] = [];
    if (join.computers.length) {
      const list = el("dl", "bn-facts bn-join");
      for (const c of join.computers) list.append(el("dt", "", c.computer), el("dd", "", joinText(c)));
      out.push(list);
    } else out.push(el("p", "bn-state", "No other computer is connected, so there is nothing to join."));
    if (join.protectedWaiting) out.push(el("p", "bn-state", `${count(join.protectedWaiting, "protected note")} changed on two computers and ${join.protectedWaiting === 1 ? "waits" : "wait"} for the vault to be unlocked.`));
    return out;
  }

  private buildPlan(plan: LearnPlan): void {
    this.shows = "plan";
    const { backend, network, private: kept } = this.host;
    const all = plan.conversations;
    const list = all.perProject;
    /** Those that may be read. */
    const open = () => list.map((_, i) => i).filter((i) => !kept.project(list[i].cwd));
    const chosen = new Set(open());
    // The notes that go along with every call, apart from the conversations themselves.
    const along = all.calls ? Math.max(0, all.inputTokensLikely - all.digestChars * 0.4) / all.calls : 0;
    const chores = plan.reconcile + plan.consolidate;
    const choreTokens = Math.max(0, plan.inputTokensLikely - all.inputTokensLikely - plan.sources.reduce((n, s) => n + s.inputTokensLikely, 0));

    const why = el("p", "bn-state bn-problem");
    why.hidden = true;
    const problem = (text: string) => {
      why.hidden = false;
      why.textContent = text;
    };

    const line = (name: string, box: HTMLInputElement | null) => {
      const row = el(box ? "label" : "div", "bn-source");
      const words = el("span", "bn-source-words");
      const more = el("span", "bn-sum");
      const calls = el("span", "bn-num");
      words.append(el("span", "bn-pick-name", name), more);
      row.append(box ?? el("span"), words, calls);
      return { row, more, calls };
    };
    const tick = (change: (on: boolean) => void) => {
      const box = el("input");
      box.type = "checkbox";
      box.addEventListener("change", () => {
        change(box.checked);
        draw();
      });
      return box;
    };

    // This computer's conversations, project by project when wanted.
    const everything = tick((on) => {
      for (const i of open()) on ? chosen.add(i) : chosen.delete(i);
    });
    const talks = line("Conversations on this computer", everything);
    const names = new Map<string, number>();
    for (const p of list) names.set(p.project, (names.get(p.project) ?? 0) + 1);
    const boxes = list.map((p, i) => {
      const box = tick((on) => void (on ? chosen.add(i) : chosen.delete(i)));
      const row = el("label", "bn-pick");
      row.title = p.cwd;
      const name = el("span", "bn-pick-name", p.project || p.cwd);
      // Two folders of the same name: say where each one is.
      if ((names.get(p.project) ?? 0) > 1) name.append(el("span", "bn-n", p.cwd.replace(/\\/g, "/").split("/").slice(-2, -1)[0] ?? ""));
      const lock = el("button", "bn-icon bn-lock");
      lock.type = "button";
      lock.append(glyph("lock", 14));
      lock.addEventListener("click", (event) => {
        event.preventDefault();
        const on = !kept.project(p.cwd);
        lock.disabled = true;
        // The rows are drawn when the list has changed; a project that may be read again is chosen again.
        if (on) chosen.delete(i);
        else chosen.add(i);
        kept
          .setProject(p.cwd, on)
          .catch((err) => problem(`That was not saved. ${said(err)}`))
          .finally(() => {
            lock.disabled = false;
            draw();
          });
      });
      row.append(box, name, el("span", "bn-num", p.conversations.toLocaleString()), el("span", "bn-num", p.calls.toLocaleString()), lock);
      return { box, row, lock };
    });
    const header = el("div", "bn-pick bn-pick-all");
    header.append(el("span"), el("span", "", "Project"), el("span", "bn-num", "conversations"), el("span", "bn-num", "calls"), el("span"));
    const projects = el("div", "bn-picks");
    projects.hidden = true;
    projects.append(header, ...boxes.map((b) => b.row));
    const { automated, empty } = all.skipped;
    const left = [automated && `${count(automated, "run")} started by a program`, empty && `${count(empty, "conversation")} with nothing in ${empty === 1 ? "it" : "them"}`].filter(Boolean);
    if (left.length) projects.append(el("p", "bn-state bn-left", `Left out: ${left.join(", and ")}.`));
    const which = el("button", "bn-more", "Choose projects");
    which.type = "button";
    which.setAttribute("aria-expanded", "false");
    which.addEventListener("click", () => {
      projects.hidden = !projects.hidden;
      which.setAttribute("aria-expanded", String(!projects.hidden));
      which.textContent = projects.hidden ? "Choose projects" : "Hide the projects";
    });
    const choose = el("div", "bn-source-more");
    choose.append(which);
    choose.hidden = !list.length;

    // The other sources.
    const others = SOURCES.map(([source, name, item]) => {
      const estimate = plan.sources.find((s) => s.source === source);
      const box = tick((on) => void (on ? this.off.delete(source) : this.off.add(source)));
      return { source, item, estimate, box, ...line(name, box) };
    }).filter((o) => o.estimate);

    // The account's own chats, out of its data export.
    const chatBox = tick((on) => void (on ? this.off.delete("chats") : this.off.add("chats")));
    const chats = line("Chats from the Claude app", chatBox);
    const from = el("p", "bn-sum", "On claude.ai, open Settings, then Privacy, then Export data. The links come by email. Put the files in one folder and choose that folder.");
    const held = el("dl", "bn-facts bn-export");
    const leftOut = el("p", "bn-sum", "Your account details, billing, payments and sign-in records are left out. They are never read.");
    const folder = button("", "folder", () => void chooseFolder());
    const zip = button("Choose a zip", "file", () => {
      const input = el("input");
      input.type = "file";
      input.accept = ".zip";
      input.addEventListener("change", () => {
        const file = input.files?.[0];
        if (file) void take(file.name, async () => (await filesToItems(backend, [file], problem))[0]?.path);
      });
      input.click();
    });
    let reading = false;
    const take = async (name: string, find: () => Promise<string | undefined>) => {
      why.hidden = true;
      reading = true;
      draw();
      try {
        const path = await find();
        if (path) {
          this.chats = { path, name, estimate: await backend.learnImportExport(path, false) };
          this.off.delete("chats");
        }
      } catch (err) {
        problem(`${name} could not be read. ${said(err)}`);
      }
      reading = false;
      draw();
    };
    const chooseFolder = async () => {
      const path = await backend.pickFolder("", "Choose the folder with your Claude export").catch((err) => void problem(`The folder could not be chosen. ${said(err)}`));
      if (path) await take(path.split(/[\\/]/).filter(Boolean).pop() ?? path, async () => path);
    };
    const ways = el("div", "bn-acts");
    ways.append(folder, zip);
    const fetch = el("div", "bn-source-more");
    fetch.append(from, held, leftOut, ways);

    const last = line("Merging and duplicates", null);
    last.more.textContent = [plan.reconcile && `${count(plan.reconcile, "note")} with two versions`, plan.consolidate && `${count(plan.consolidate, "group")} that may be one note`].filter(Boolean).join(", ");
    last.calls.textContent = count(chores, "call");
    last.row.hidden = !chores;

    const cap = el("input", "bn-cap");
    cap.type = "number";
    cap.min = "1";
    cap.step = "1";
    cap.placeholder = "no limit";
    cap.id = "bn-learn-cap";
    cap.addEventListener("input", () => draw());
    const limit = el("div", "bn-row");
    const capLabel = el("label", "", "Stop after this many calls");
    capLabel.htmlFor = cap.id;
    limit.append(capLabel, cap);

    const go = button("", "play", () => {
      const s = sums();
      const file = s.chats ? this.chats?.path : undefined;
      const some = chosen.size === open().length ? [] : [...chosen].map((i) => list[i].cwd);
      const sources = [...s.sources, ...(file ? (["chats"] as const) : [])];
      go.disabled = true;
      // With no project chosen, only the chats are read.
      const start = s.none ? () => backend.learnImportExport(file!, true) : () => backend.learnEverything(sources, file, some, s.most);
      void network.startPast(start).catch((err) => {
        problem(`It did not start. ${said(err)}`);
        draw();
      });
    });
    go.classList.add("bn-go");

    const sums = () => {
      const none = list.length > 0 && !chosen.size;
      const of = [...chosen].map((i) => list[i]);
      const add = (key: "conversations" | "digestChars" | "calls") => of.reduce((n, p) => n + p[key], 0);
      const on = none ? [] : others.filter((o) => o.estimate!.calls && !this.off.has(o.source));
      const extra = on.map((o) => o.estimate!);
      const withChats = !!this.chats?.estimate.calls && !this.off.has("chats");
      if (withChats) extra.push(this.chats!.estimate);
      const own = { talks: add("conversations"), calls: add("calls"), tokens: add("digestChars") * 0.4 + along * add("calls") };
      const wanted = Math.floor(Number(cap.value));
      const most = !none && wanted > 0 ? wanted : 0;
      const learned = own.calls + extra.reduce((n, s) => n + s.calls, 0);
      const made = none && !withChats ? 0 : learned + chores;
      const input = own.tokens + extra.reduce((n, s) => n + s.inputTokensLikely, 0) + choreTokens;
      const planned = most ? Math.min(most, made) : made;
      return { none, own, sources: on.map((o) => o.source), chats: withChats, most, made, planned, input: made ? (input * planned) / made : 0, part: on.length > 0 && chosen.size < open().length };
    };
    const draw = () => {
      const may = new Set(open());
      for (const i of chosen) if (!may.has(i)) chosen.delete(i);
      const s = sums();
      everything.checked = may.size > 0 && chosen.size === may.size;
      everything.indeterminate = chosen.size > 0 && chosen.size < may.size;
      everything.disabled = !may.size;
      talks.more.textContent = !list.length ? "All of them were read." : chosen.size ? `${s.own.talks.toLocaleString()} in ${count(chosen.size, "project")}, about ${tokens(s.own.tokens)} tokens` : "None chosen";
      talks.calls.textContent = chosen.size ? count(s.own.calls, "call") : "";
      talks.row.classList.toggle("none", !may.size);
      boxes.forEach((b, i) => {
        const shut = !may.has(i);
        b.box.checked = chosen.has(i);
        b.box.disabled = shut;
        b.row.classList.toggle("private", shut);
        b.lock.setAttribute("aria-pressed", String(shut));
        b.lock.title = shut ? "Private, never read. Click to allow it again" : "Keep private: never read it";
        b.lock.setAttribute("aria-label", `Keep ${list[i].project || list[i].cwd} private`);
      });
      for (const o of others) {
        const e = o.estimate!;
        o.box.disabled = !e.calls || s.none;
        o.box.checked = !o.box.disabled && !this.off.has(o.source);
        o.row.classList.toggle("none", o.box.disabled);
        o.more.textContent = e.problem || (e.calls ? (s.none ? "Goes with the projects chosen above" : `${count(e.items, o.item)}, about ${tokens(e.inputTokensLikely)} tokens`) : "Nothing new");
        o.calls.textContent = e.calls ? count(e.calls, "call") : "";
      }
      const c = this.chats;
      chatBox.disabled = !c?.estimate.calls;
      chatBox.checked = s.chats;
      chats.row.classList.toggle("none", chatBox.disabled);
      chats.more.textContent = c ? (c.estimate.calls ? `From ${c.name}, about ${tokens(c.estimate.inputTokensLikely)} tokens` : `Nothing new in ${c.name}`) : "Needs the export of your account";
      chats.calls.textContent = c?.estimate.calls ? count(c.estimate.calls, "call") : "";
      from.hidden = !!c;
      held.hidden = !c;
      held.replaceChildren(...(c?.estimate.parts ?? []).flatMap((p) => [el("dt", "", EXPORTED[p.kind]), el("dd", "", partText(p))]));
      folder.disabled = zip.disabled = reading;
      folder.lastElementChild!.textContent = reading ? "Reading it" : c ? "Choose another folder" : "Choose the folder";

      limit.hidden = s.none || s.made < 2;
      go.disabled = !s.planned;
      const calls = s.planned < s.made ? `${s.planned.toLocaleString()} of ${count(s.made, "call")}` : count(s.planned, "call");
      go.lastElementChild!.textContent = s.planned ? `Start ${s.part ? "at most " : ""}${calls}, about ${tokens(s.input)} tokens` : s.none ? "Choose something to start" : "Nothing left to learn here";
    };
    this.drawChoice = draw;

    // Stays in sight while you choose.
    const start = el("div", "bn-start");
    start.append(go, why);
    const rows = el("div", "bn-sources");
    rows.append(talks.row, choose, projects, ...others.map((o) => o.row), chats.row, fetch, last.row);
    this.root.replaceChildren(
      el("p", "bn-state", "Joins the memories of your computers, reads once what was never read on this one, and puts together what is there twice. It runs in the background and counts towards your Claude plan. Pause whenever you like: what was learned stays."),
      ...this.joining(plan.join),
      rows,
      limit,
      start,
    );
    draw();
  }

  // ---- while it runs, and what came of it ------------------------------------------------------

  private buildRun(): void {
    this.shows = "run";
    this.drawChoice = () => {};
    const top = el("div", "bn-run-top");
    const title = el("b", "bn-run-title");
    const how = el("span", "bn-num");
    top.append(title, how);
    const bar = el("div", "bn-progress");
    const fill = el("i");
    bar.setAttribute("role", "progressbar");
    bar.append(fill);
    const facts = el("dl", "bn-facts bn-sums");
    const fact = (name: string) => {
      const dt = el("dt", "", name);
      const dd = el("dd");
      facts.append(dt, dd);
      return (text: string) => {
        dt.hidden = dd.hidden = !text;
        dd.textContent = text;
      };
    };
    const project = fact("Just read");
    const used = fact("Used so far");
    const results = [fact("Notes added"), fact("Merged"), fact("Protected"), fact("Duplicates")];
    for (const r of results) r("");
    const last = el("p", "bn-said");
    const { network, backend } = this.host;
    const hold = button("", "", () => void network.holdPast(network.past?.on ?? false).catch((err) => {
      last.hidden = false;
      last.textContent = said(err);
    }));
    const again = button("", "", () => {
      this.shows = "";
      network.clearPast();
    });
    const acts = el("div", "bn-acts");
    acts.append(hold, again);
    this.root.replaceChildren(top, bar, facts, last, acts);

    let told = false;
    const tell = async (since: number) => {
      const events = await backend.brainHistory(null, 20_000).catch(() => null);
      if (!events || this.gone) return;
      const r = resultOf(events, since);
      results[0](r.added.toLocaleString());
      results[1](count(r.merged, "note"));
      results[2](count(r.protected, "note"));
      results[3](`${r.removed.toLocaleString()} removed`);
    };
    this.drawRun = (p) => {
      const over = !p.on && p.stage === "done";
      title.textContent = over || p.on ? STAGES[p.stage] : "Paused";
      how.textContent = p.total ? (over ? count(p.done, "call") : `${p.done.toLocaleString()} of ${count(p.total, "call")}`) : p.stage === "join" || !p.stage ? "" : "counting the calls";
      fill.style.width = `${over ? 100 : p.total ? Math.min(100, (p.done / p.total) * 100) : 0}%`;
      bar.setAttribute("aria-valuemax", String(p.total || 1));
      bar.setAttribute("aria-valuenow", String(p.done));
      bar.setAttribute("aria-valuetext", title.textContent);
      project(over ? "" : p.project);
      used(p.input ? `${tokens(p.input)} tokens in, ${tokens(p.output)} out` : "");
      last.hidden = !p.said || (over && !p.failed);
      last.classList.toggle("bn-problem", p.failed);
      last.textContent = p.said;
      hold.hidden = over;
      hold.replaceChildren(glyph(p.on ? "pause" : "play", 14), el("span", "", p.on ? "Pause" : "Resume"));
      again.hidden = p.on;
      again.lastElementChild!.textContent = over ? "See what is left" : "Choose again";
      if (over && p.since && !told) {
        told = true;
        void tell(p.since);
      }
    };
  }
}

// ---- notes about the same thing ---------------------------------------------------------------------

export class Duplicates {
  readonly root = el("div", "bn-same");
  private found: Consolidated | null = null;
  private busy = false;
  private text = "";
  private done: string[] = [];

  constructor(private host: LearnAllHost) {}

  draw(): void {
    const { network, find, openNote } = this.host;
    const held = !!network.past?.on || !brainOn();
    const parts: HTMLElement[] = [];
    if (this.text) parts.push(el("p", "bn-state", this.text));
    if (this.done.length) {
      const list = el("ul", "bn-did");
      list.append(...this.done.map((line) => el("li", "", line)));
      parts.push(list);
    }
    const acts = el("div", "bn-acts");
    const f = this.found;
    if (network.merging) {
      const { done, total } = network.merging;
      parts.push(el("p", "bn-state", `Putting them together, ${done} of ${total}.`));
    } else if (f?.groups.length) {
      for (const g of f.groups) {
        const row = el("div", "bn-group");
        for (const id of g.notes) {
          const b = el("button", "bn-path", find(id)?.title ?? nameOfNote(id));
          b.type = "button";
          b.title = id;
          b.addEventListener("click", () => openNote(id, 0));
          row.append(b);
        }
        row.append(el("span", "bn-sum", g.why === "folder" ? "Both name the same project folder" : "They begin alike or have nearly the same name"));
        parts.push(row);
      }
      const go = button(`Merge with ${count(f.calls, "call")}, about ${tokens(f.inputTokensLikely)} tokens`, "", () => void this.merge(f.calls));
      go.disabled = held;
      acts.append(
        go,
        button("Leave them", "", () => {
          this.found = null;
          this.text = "";
          this.draw();
        }),
      );
    } else {
      const look = button(this.busy ? "Comparing the notes" : "Look for duplicates", "search", () => void this.look());
      look.disabled = this.busy || held;
      if (network.past?.on) look.title = "The run above looks for them too";
      acts.append(look);
    }
    this.root.replaceChildren(...parts, acts);
  }

  private async look(): Promise<void> {
    this.busy = true;
    this.text = "";
    this.done = [];
    this.draw();
    try {
      this.found = await this.host.backend.brainConsolidate(true);
      const n = this.found.groups.length;
      this.text = n ? `${count(n, "group")} of notes may be about the same thing. Each is read once: what is the same becomes one note, and what is not stays as it is.` : "No two notes look alike.";
    } catch (err) {
      this.text = `They could not be compared. ${said(err)}`;
    }
    this.busy = false;
    this.draw();
  }

  private async merge(calls: number): Promise<void> {
    this.text = "";
    try {
      const r = await this.host.network.mergeAlike(calls);
      this.found = null;
      this.done = r.done;
      this.text = r.changed ? `Done, with ${tokens(r.inputTokens + r.outputTokens)} tokens.` : "Nothing had to be merged.";
    } catch (err) {
      this.text = `That did not work. ${said(err)}`;
    }
    this.draw();
  }
}
