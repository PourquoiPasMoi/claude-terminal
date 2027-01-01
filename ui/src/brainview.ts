/**
 * The Brain page: every note of the memory as a cell inside a brain of fine
 * dots. Turn it, go into it, click a note to read it and see how it was
 * learned, or take it back in time and watch it grow.
 */
import "./brainview.css";
import type { Backend, BrainActivity, BrainEvent, BrainGraph, BrainNode, SessionInfo } from "./backend";
import { BrainEngine, type Spot } from "./brainengine";
import { BrainLabels, type Box } from "./brainlabels";
import { askDelete, count, plain, PrivateList } from "./braincare";
import { HeldPanel } from "./brainheld";
import { PendingPanel } from "./brainpending";
import { learnLabel, LearnPanel } from "./brainlearn";
import { agoText, NotePanel } from "./brainnote";
import { bornAt, LOBES } from "./brainshape";
import { BrainTime } from "./braintime";
import { askProtect, askUnprotect, VaultPanel, VaultState } from "./brainvault";
import { glyph } from "./icons";
import type { Network } from "./network";
import { pref, setPref, watchPrefs } from "./prefs";

export interface BrainPageHost {
  backend: Backend;
  network(): Network;
  /** Put the page on screen (in the viewer). */
  show(title: string, body: HTMLElement): void;
  close(): void;
  setMeta(text: string): void;
  /** The page came or went. */
  changed(open: boolean): void;
  openFile(path: string): void;
  openConversation(cwd: string, session: SessionInfo): void;
  /** Where learning is turned on. */
  openSettings(): void;
  /** Colour of the dots and of what is picked, "#rrggbb". */
  colours(): { tint: string; accent: string };
}

const DAY = 86_400_000;
/** What was learned this long ago has lost most of its brightness. */
const FADES = 38 * DAY;
const EVENTS = 5000;
const RESULTS = 8;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

/** A heading may hold a picture, in colours of its own, and a note with a comment nobody is meant to read. */
function tidy(node: BrainNode): BrainNode {
  const title = plain(node.title).replace(/`/g, "");
  return { ...node, title: title || node.title, summary: node.summary.startsWith("<!--") ? "" : plain(node.summary) };
}

/** How well a note answers a search; 0 when it does not. */
function score(node: BrainNode, words: string[]): number {
  const title = node.title.toLowerCase();
  const id = node.id.toLowerCase();
  const summary = node.summary.toLowerCase();
  let sum = 0;
  for (const word of words) {
    if (title.startsWith(word)) sum += 6;
    else if (title.includes(word)) sum += 4;
    else if (id.includes(word)) sum += 3;
    else if (summary.includes(word)) sum += 1;
    else return 0;
  }
  return sum;
}

type Beside = "" | "learn" | "vault" | "held" | "pending";

/** One opening of the page; it is taken apart when the page goes. */
class Page {
  readonly root = el("div", "bn");
  private stage = el("div", "bn-stage");
  private search = el("input", "bn-search");
  private results = el("div", "bn-results");
  private kinds = el("div", "bn-kinds");
  private tip = el("div", "bn-tip");
  private empty = el("div", "bn-empty");
  private hint = el("p", "bn-hint", "Drag to turn, scroll to go in, right-drag to move");
  private engine: BrainEngine;
  private labels: BrainLabels;
  private panel: NotePanel;
  private learn: LearnPanel;
  private vaultPanel: VaultPanel;
  private held: HeldPanel;
  private heldButton = el("button", "bn-button bn-held-btn");
  private waiting: PendingPanel;
  private waitingButton = el("button", "bn-button bn-held-btn");
  /** The panels at the right: a note, learning, the vault, or deletions that wait. */
  private side = el("div", "bn-side");
  private learnButton = el("button", "bn-button bn-learn-btn");
  private vaultButton = el("button", "bn-button bn-vault-btn");
  /** What stands there when no note does. */
  private beside: Beside = "";
  private readonly vault: VaultState;
  /** Whether the vault was open when the memory was last read. */
  private wasOpen = false;
  /** What waits for the vault to be opened. */
  private pending: (() => void) | null = null;
  /** Notes that a deletion in the journal speaks of but that stay, and until when that counts. */
  private staying = new Map<string, number>();
  private time: BrainTime;
  private divider = el("div", "bn-divider");

  /** What just happened, in one line at the bottom. */
  private news = el("p", "bn-hint");
  private newsAt = 0;
  private readonly mine: PrivateList;
  private events: BrainEvent[] = [];
  /** Deleted, and fading out until the memory is read again. */
  private leaving = new Set<string>();

  private graph: BrainGraph | null = null;
  private nodes: BrainNode[] = [];
  private index = new Map<string, number>();
  private near: number[][] = [];
  /** When each note was learned into, read or changed, oldest first. */
  private touches: number[][] = [];
  private only = new Set<string>();
  private words: string[] = [];
  private scores: number[] = [];
  private found: number[] = [];
  private at = 0;
  private hover = -1;
  private picked = -1;
  /** The day shown; null is now. */
  private day: number | null = null;
  private sessions = new Map<string, Promise<SessionInfo[]>>();
  private tipAt = { x: 0, y: 0 };
  private pointer = { x: 0, y: 0, over: false };
  private reloadAt = 0;
  /** Notes that changed since the memory was last read. */
  private changed = new Set<string>();
  private gone = false;
  private readonly unbind = new AbortController();

  constructor(
    private host: BrainPageHost,
    private remember: (id: string) => void,
  ) {
    this.root.tabIndex = -1;
    const bar = el("div", "bn-bar");
    const field = el("div", "bn-field");
    this.search.type = "search";
    this.search.placeholder = "Search the notes";
    this.search.spellcheck = false;
    this.search.autocomplete = "off";
    this.search.setAttribute("aria-label", "Search the notes");
    this.results.setAttribute("role", "listbox");
    this.results.hidden = true;
    field.append(glyph("search", 14), this.search, this.results);
    this.kinds.setAttribute("role", "group");
    this.kinds.setAttribute("aria-label", "Show only");
    const reset = el("button", "bn-button bn-reset");
    reset.type = "button";
    reset.title = "Back to the whole brain (0)";
    reset.append(glyph("undo", 14), "Reset view");
    reset.addEventListener("click", () => this.reset());
    this.learnButton.type = "button";
    this.learnButton.title = "Learn everything there is, and what is learned from new conversations";
    this.learnButton.append(glyph("book", 14), el("span", "", "Learn"));
    this.learnButton.addEventListener("click", () => this.showLearning(this.beside !== "learn"));
    this.vaultButton.type = "button";
    this.vaultButton.append(glyph("lock", 14), el("span", "", "Vault"));
    this.vaultButton.addEventListener("click", () => this.showBeside(this.beside === "vault" ? "" : "vault"));
    this.heldButton.type = "button";
    this.heldButton.hidden = true;
    this.heldButton.title = "Notes deleted on another computer: remove them here too, or keep them";
    this.heldButton.append(glyph("trash", 14), el("span"));
    this.heldButton.addEventListener("click", () => this.showBeside(this.beside === "held" ? "" : "held"));
    this.waitingButton.type = "button";
    this.waitingButton.hidden = true;
    this.waitingButton.title = "What the brain wants to remember about you: accept or discard it";
    this.waitingButton.append(glyph("user", 14), el("span"));
    this.waitingButton.addEventListener("click", () => this.showBeside(this.beside === "pending" ? "" : "pending"));
    bar.append(field, this.kinds, el("span", "bn-gap"), this.waitingButton, this.heldButton, this.learnButton, this.vaultButton, reset);

    this.tip.hidden = true;
    this.hint.hidden = pref("brainHint") === "0";
    this.empty.hidden = true;
    this.stage.tabIndex = 0;
    this.stage.setAttribute("role", "application");
    this.stage.setAttribute("aria-label", "The brain. Arrow keys turn it, plus and minus zoom, 0 shows all of it. Use the search to reach a note.");

    this.news.hidden = true;
    this.news.setAttribute("role", "status");
    this.mine = new PrivateList(host.backend);
    this.vault = new VaultState(host.backend);
    const middle = el("div", "bn-middle");
    this.panel = new NotePanel({
      backend: host.backend,
      dir: () => this.graph?.dir ?? "",
      find: (id) => this.find(id),
      linked: (id) => {
        const i = this.index.get(id) ?? -1;
        return (this.near[i] ?? []).map((n) => this.nodes[n]);
      },
      select: (id, fly) => this.select(this.index.get(id) ?? -1, fly),
      close: () => this.select(-1),
      openFile: (path) => host.openFile(path),
      conversation: (event) => this.conversation(event),
      openConversation: (event, session) => host.openConversation(event.cwd, session),
      private: this.mine,
      beside: (node) =>
        node.kind === "index"
          ? this.events.filter((e) => e.kind === "delete" || e.refused?.length)
          : this.events.filter((e) => e.refused?.some((r) => r.note === node.id)),
      remove: (node, forGood) =>
        askDelete(host.backend, node, forGood, (text) => {
          this.say(text);
          this.vanish(node.id);
        }),
      vault: this.vault,
      protect: (node, on) => this.protect(node, on),
      openProtected: (node) =>
        this.withVault(`To read what is protected of "${node.title}", open the vault first.`, () => {
          const own = this.near[this.index.get(node.id) ?? -1]?.find((n) => this.nodes[n].kind === "protected");
          if (own !== undefined) this.select(own, true);
          else this.say("What the vault holds of it is not on this computer yet.");
        }),
    });
    this.vaultPanel = new VaultPanel(this.vault, () => this.showBeside(""));
    this.waiting = new PendingPanel({
      backend: host.backend,
      find: (id) => this.nodes[this.index.get(id) ?? -1],
      openNote: (id) => this.select(this.index.get(id) ?? -1, true),
      close: () => this.showBeside(""),
      changed: () => {
        const many = this.waiting.list.length;
        this.waitingButton.hidden = !many;
        this.waitingButton.lastElementChild!.textContent = `${count(many, "thing")} about you`;
        if (!many && this.beside === "pending") this.showBeside("");
      },
      settled: (text) => this.say(text),
    });
    this.held = new HeldPanel({
      backend: host.backend,
      find: (id) => this.nodes[this.index.get(id) ?? -1],
      openNote: (id) => this.select(this.index.get(id) ?? -1, true),
      close: () => this.showBeside(""),
      changed: () => {
        const many = this.held.list.reduce((n, h) => n + h.notes.length, 0);
        this.heldButton.hidden = !many;
        this.heldButton.lastElementChild!.textContent = `${count(many, "deletion")} to check`;
        if (!many && this.beside === "held") this.showBeside("");
      },
      settled: (text, gone) => {
        this.say(text);
        for (const id of gone) this.vanish(id);
      },
    });
    this.divider.title = "Drag to resize";
    const network = host.network();
    this.learn = new LearnPanel({
      backend: host.backend,
      network,
      close: () => this.showLearning(false),
      openSettings: () => host.openSettings(),
      private: this.mine,
      find: (id) => this.nodes[this.index.get(id) ?? -1],
      openNote: (id, line) => this.select(this.index.get(id) ?? -1, true, line),
      openFile: (id) => host.openFile(`${(this.graph?.dir ?? "").replace(/\\/g, "/").replace(/\/+$/, "")}/${id}`),
      conversation: async (id) => {
        const event = this.events.find((e) => e.session === id);
        return { title: (event && (await this.conversation(event))?.title) ?? "", project: event?.project ?? "" };
      },
      vault: this.vault,
      openVault: () => this.showBeside("vault"),
      withVault: (reason, run) =>
        this.withVault(reason, () => {
          this.showLearning(true);
          run();
        }),
      changing: (ids) => {
        for (const id of ids) this.staying.set(id, Date.now() + 300_000);
      },
    });
    const label = () => {
      this.learnButton.lastElementChild!.textContent = learnLabel(network.past);
      this.learnButton.setAttribute("aria-pressed", String(this.beside === "learn"));
    };
    network.watchers.add(label);
    this.unbind.signal.addEventListener("abort", () => network.watchers.delete(label));
    label();
    this.vault.watchers.add(() => this.vaultMoved());
    this.vaultMoved();
    this.side.append(this.panel.root, this.learn.root, this.vaultPanel.root, this.held.root, this.waiting.root);
    this.side.hidden = this.divider.hidden = true;
    middle.append(this.stage, this.divider, this.side);
    this.time = new BrainTime((day) => this.travel(day));
    this.root.append(bar, middle, this.time.root);

    this.engine = new BrainEngine(this.stage, (dt) => this.drawn(dt));
    this.labels = new BrainLabels(this.stage);
    this.stage.append(this.tip, this.empty, this.hint, this.news);
    this.wire();
    this.resizable();
  }

  // ---- data ----------------------------------------------------------------------------

  /** Called once the page is in the document: sizes and colours are known then. */
  async start(pick: string): Promise<void> {
    this.restyle();
    this.engine.home();
    await this.load();
    if (this.gone) return;
    const i = this.index.get(pick);
    if (i !== undefined) this.select(i);
  }

  restyle(): void {
    const { tint, accent } = this.host.colours();
    this.root.style.setProperty("--bn-accent", accent);
    this.labels.restyle(this.root);
    this.engine.setColours(tint, accent);
  }

  motionChanged(): void {
    this.engine.recheck();
  }

  private async load(): Promise<void> {
    const { backend } = this.host;
    const [graph, events] = await Promise.all([
      backend.brainGraph().catch((err) => (console.error("brain", err), null)),
      backend.brainHistory(null, EVENTS).catch((err) => (console.error("brain history", err), [] as BrainEvent[])),
    ]);
    if (this.gone) return;
    this.events = events;
    this.leaving.clear();
    void this.vault.refresh();
    void this.held.refresh();
    void this.waiting.refresh();
    const held = this.picked >= 0 ? this.nodes[this.picked].id : "";
    this.graph = graph;
    this.nodes = (graph?.nodes ?? []).map(tidy);
    this.index = new Map(this.nodes.map((n, i) => [n.id, i]));
    this.near = this.nodes.map(() => []);
    for (const { from, to } of graph?.links ?? []) {
      const a = this.index.get(from);
      const b = this.index.get(to);
      if (a === undefined || b === undefined || a === b || this.near[a].includes(b)) continue;
      this.near[a].push(b);
      this.near[b].push(a);
    }
    this.touches = this.nodes.map((n) => [bornAt(n), n.modified, n.lastLearned ?? 0]);
    for (const event of events) {
      for (const change of event.changes) this.touches[this.index.get(change.note) ?? -1]?.push(event.time);
    }
    for (const list of this.touches) list.sort((a, b) => a - b);

    this.hover = -1;
    this.picked = this.index.get(held) ?? -1;
    this.labels.clear();
    this.engine.setNotes(this.nodes, graph?.links ?? []);
    this.time.setMarks([...this.nodes.map(bornAt), ...events.filter((e) => e.kind === "learn" || e.kind === "write").map((e) => e.time)]);
    this.fillKinds();
    this.filter();
    this.fillMeta();
    this.fillEmpty();
    if (held && this.picked < 0) this.select(-1);
    this.learn.notesChanged();
    this.held.draw();
    this.waiting.draw();
  }

  // ---- the vault -------------------------------------------------------------------------

  private vaultMoved(): void {
    const { open, exists, status } = this.vault;
    const say = exists && !open ? "Vault locked" : "Vault";
    this.vaultButton.lastElementChild!.textContent = say;
    this.vaultButton.title = !exists ? "Keep passwords, money and personal matters encrypted" : `The vault is ${open ? "open" : "locked"}, with ${status!.notes.toLocaleString()} protected ${status!.notes === 1 ? "note" : "notes"}`;
    if (!status || open === this.wasOpen) return;
    this.wasOpen = open;
    const held = this.picked >= 0 ? this.nodes[this.picked] : null;
    // Locked: what was read from it goes from the screen at once.
    if (held?.kind === "protected" && !open) {
      this.nodes[this.picked] = { ...held, title: "Protected note", summary: "" };
      this.panel.show(this.nodes[this.picked], true);
    }
    void this.load().then(() => {
      if (this.gone) return;
      if (this.picked >= 0) this.panel.show(this.nodes[this.picked], true);
      const run = this.pending;
      this.pending = null;
      if (open) run?.();
    });
  }

  private withVault(reason: string, run: () => void): void {
    if (this.vault.open) return run();
    this.showBeside("vault", reason);
    this.pending = run;
  }

  private protect(node: BrainNode, on: boolean): void {
    this.withVault(on ? `To protect "${node.title}", open the vault first.` : "To remove the protection, unlock the vault first.", () => {
      // Its name is only known since the vault is open.
      const now = this.find(node.id) ?? node;
      const done = (id: string) => {
        this.say(on ? "Protected. The plain copies are being erased on every computer." : "It is a plain note again.");
        void this.vault.refresh();
        void this.load().then(() => {
          if (!this.gone) this.select(this.index.get(id) ?? -1, true);
        });
      };
      if (on) return askProtect(this.host.backend, now, done);
      const into = this.near[this.index.get(now.id) ?? -1]?.[0];
      askUnprotect(this.host.backend, now, into === undefined ? "" : this.nodes[into].title, done);
    });
  }

  /** A note was deleted: its cell fades where it stands. */
  private vanish(id: string): void {
    const i = this.index.get(id);
    if (i === undefined || this.leaving.has(id)) return;
    this.leaving.add(id);
    if (i === this.hover) this.setHover(-1);
    if (i === this.picked) this.select(-1);
    else this.look();
    this.reloadSoon();
  }

  /** Say what just happened, for a few seconds. */
  private say(text: string): void {
    this.used();
    this.news.textContent = text;
    this.news.hidden = false;
    window.clearTimeout(this.newsAt);
    this.newsAt = window.setTimeout(() => (this.news.hidden = true), 7000);
  }

  private find(name: string): BrainNode | undefined {
    const exact = this.index.get(name);
    if (exact !== undefined) return this.nodes[exact];
    // "[[name]]": a note's file name, without its folder.
    const tail = `/${name.toLowerCase().replace(/\.md$/, "")}.md`;
    return this.nodes.find((n) => `/${n.id.toLowerCase()}`.endsWith(tail));
  }

  private fillMeta(): void {
    if (!this.nodes.length) return this.host.setMeta("");
    const say = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
    const lessons = this.nodes.filter((n) => n.kind === "lesson").length;
    const stats = this.graph!.stats;
    const parts = [say(this.nodes.length, "note", "notes"), say(lessons, "lesson", "lessons")];
    if (stats.conversations) parts.push(`learned from ${say(stats.conversations, "conversation", "conversations")}`);
    // Newest first. Reading a note again or deleting one is not learning.
    const last = this.events.find((e) => e.kind === "learn" || e.kind === "write")?.time;
    if (last) parts.push(`last learned ${agoText(last)}`);
    this.host.setMeta(parts.join(", "));
  }

  private fillEmpty(): void {
    this.empty.hidden = this.nodes.length > 0;
    this.root.classList.toggle("none", !this.nodes.length);
    if (this.nodes.length) return;
    this.hint.hidden = true;
    const go = el("button", "bn-button");
    go.type = "button";
    go.append(glyph("book", 14), "Set up learning");
    go.addEventListener("click", () => this.showLearning(true));
    this.empty.replaceChildren(
      el("b", "", "Nothing learned yet"),
      el("p", "", "Each project, lesson and preference that is learned from your conversations becomes a cell in here. Turn on learning to start."),
      go,
    );
  }

  private fillKinds(): void {
    const present = LOBES.filter((l) => this.nodes.some((n) => n.kind === l.kind));
    for (const kind of this.only) if (!present.some((l) => l.kind === kind)) this.only.delete(kind);
    this.kinds.hidden = present.length < 2;
    this.kinds.replaceChildren(
      ...present.map((lobe) => {
        const b = el("button", "bn-kind-btn", lobe.name);
        b.type = "button";
        b.title = `Show only: ${lobe.name.toLowerCase()}`;
        b.append(el("span", "bn-n", String(this.nodes.filter((n) => n.kind === lobe.kind).length)));
        b.setAttribute("aria-pressed", String(this.only.has(lobe.kind)));
        b.addEventListener("click", () => {
          if (!this.only.delete(lobe.kind)) this.only.add(lobe.kind);
          b.setAttribute("aria-pressed", String(this.only.has(lobe.kind)));
          this.filter();
        });
        return b;
      }),
    );
  }

  private conversation(event: BrainEvent): Promise<SessionInfo | null> {
    if (!event.cwd || !event.session) return Promise.resolve(null);
    let list = this.sessions.get(event.cwd);
    if (!list) this.sessions.set(event.cwd, (list = this.host.backend.listSessions(event.cwd).catch(() => [])));
    return list.then((all) => all.find((s) => s.id === event.session) ?? null);
  }

  /** Something was learned or read just now. */
  activity(id: string, kind: BrainActivity["kind"]): void {
    if (kind === "held") return void this.held.refresh();
    if (kind === "pending") return void this.waiting.refresh();
    if (kind === "delete" && (this.staying.get(id) ?? 0) < Date.now()) return this.vanish(id);
    const i = this.index.get(id);
    if (i !== undefined) {
      this.touches[i].push(Date.now());
      if (this.day === null) {
        this.engine.pulse(i);
        this.look();
      }
    }
    if (kind === "recall") return;
    this.reloadSoon(id);
  }

  /** Read the memory again once things have gone quiet, and the open note if it changed. */
  private reloadSoon(id = ""): void {
    this.changed.add(id);
    window.clearTimeout(this.reloadAt);
    this.reloadAt = window.setTimeout(() => {
      void this.load().then(() => {
        const open = this.picked >= 0 && this.changed.has(this.nodes[this.picked].id);
        this.changed.clear();
        if (this.gone || !open) return;
        this.panel.show(this.nodes[this.picked], true);
      });
    }, 1500);
  }

  // ---- what is shown -------------------------------------------------------------------

  private there(i: number): boolean {
    return !this.leaving.has(this.nodes[i].id) && (this.day === null || bornAt(this.nodes[i]) <= this.day);
  }

  private matches(i: number): boolean {
    return (!this.only.size || this.only.has(this.nodes[i].kind)) && (!this.words.length || this.scores[i] > 0);
  }

  /** When something last happened to each note, at the day shown. */
  private lasts(): number[] {
    const now = this.day ?? Date.now();
    return this.touches.map((list) => {
      for (let k = list.length - 1; k >= 0; k--) if (list[k] <= now) return list[k];
      return 0;
    });
  }

  /**
   * Bright when something happened to it lately, dim when it was long ago.
   * When nearly all of it is new (the day your past was learned), the newest
   * still stand out from the rest.
   */
  private lights(): number[] {
    const now = this.day ?? Date.now();
    const lasts = this.lasts();
    const fresh = lasts.map((last) => Math.exp(-Math.max(0, now - last) / FADES));
    const many = this.nodes.length;
    // With only a few notes, none should be hard to see.
    const few = many <= 12;
    const least = few ? 0.6 : 0.16;
    const shown = fresh.filter((_, i) => this.there(i));
    const mean = shown.reduce((sum, f) => sum + f, 0) / Math.max(1, shown.length);
    const bunched = few ? 0 : Math.min(1, Math.max(0, (mean - 0.4) / 0.4));
    const order = [...lasts].sort((a, b) => a - b);
    const place = new Map(order.map((last, i) => [last, (i + 1) / many]));
    return this.nodes.map((n, i) => {
      const used = Math.min(0.15, n.recalled * 0.03);
      const back = 1 - bunched * 0.8 * (1 - (place.get(lasts[i]) ?? 1) ** 3);
      return Math.min(1, least + used + (1 - least) * fresh[i] * back);
    });
  }

  private look(): void {
    const beside = new Set(this.picked >= 0 ? this.near[this.picked] : []);
    const searching = this.words.length > 0;
    const lights = this.lights();
    this.engine.setLooks(
      (i) => ({
        light: lights[i],
        match: this.matches(i) || i === this.picked,
        there: this.there(i),
        picked: i === this.picked || i === this.hover ? 1 : beside.has(i) || (searching && this.scores[i] > 0 && this.matches(i)) ? 0.5 : 0,
      }),
      this.picked >= 0 || this.only.size > 0 || searching,
    );
    this.labels.refresh();
  }

  private filter(): void {
    this.words = this.search.value.toLowerCase().split(/\s+/).filter(Boolean);
    this.scores = this.nodes.map((n) => (this.words.length ? score(n, this.words) : 0));
    this.found = this.words.length
      ? this.nodes
          .map((_, i) => i)
          .filter((i) => this.matches(i))
          .sort((a, b) => this.scores[b] - this.scores[a] || this.nodes[a].title.localeCompare(this.nodes[b].title))
      : [];
    this.at = 0;
    this.fillResults();
    this.look();
  }

  private fillResults(): void {
    this.results.hidden = !this.words.length || document.activeElement !== this.search;
    if (this.results.hidden) return;
    if (!this.found.length) {
      this.results.replaceChildren(el("p", "bn-quiet", "No note matches that."));
      return;
    }
    const rows: HTMLElement[] = this.found.slice(0, RESULTS).map((i, k) => {
      const row = el("button", "bn-result", this.nodes[i].title);
      if (this.nodes[i].kind === "protected") row.prepend(glyph("lock", 12));
      row.type = "button";
      row.tabIndex = -1;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(k === this.at));
      row.append(el("span", "bn-kind", LOBES.find((l) => l.kind === this.nodes[i].kind)?.name ?? ""));
      // Before the field loses focus and the list goes.
      row.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        this.choose(i);
      });
      return row;
    });
    if (this.found.length > RESULTS) rows.push(el("p", "bn-quiet", `and ${this.found.length - RESULTS} more, lit in the brain`));
    this.results.replaceChildren(...rows);
  }

  private choose(i: number): void {
    // Found: the rest of the brain comes back around it.
    this.search.value = "";
    this.filter();
    this.select(i, true);
    this.stage.focus({ preventScroll: true });
  }

  /** Open a note (-1 closes it); `fly` also goes there, `line` shows that line of it. */
  select(i: number, fly = false, line = 0): void {
    const node = this.nodes[i];
    this.picked = node ? i : -1;
    this.remember(node?.id ?? "");
    if (node) {
      // A note from after the day shown: come back to now.
      if (!this.there(i)) this.day = null;
      this.beside = "";
      this.panel.show(node, false, line);
      this.used();
    } else this.panel.hide();
    this.sides();
    this.hold();
    this.look();
    if (node && fly) this.engine.flyTo(i);
  }

  /** Learning takes the place of the note at the right. */
  showLearning(on: boolean): void {
    this.showBeside(on ? "learn" : "");
  }

  private showBeside(what: Beside, reason = ""): void {
    if (what && this.picked >= 0) this.select(-1);
    this.beside = what;
    this.sides(reason);
  }

  private sides(reason = ""): void {
    const { beside } = this;
    this.side.hidden = this.divider.hidden = this.picked < 0 && !beside;
    this.learnButton.setAttribute("aria-pressed", String(beside === "learn"));
    this.vaultButton.setAttribute("aria-pressed", String(beside === "vault"));
    if (beside === "learn") this.learn.show();
    else this.learn.hide();
    this.heldButton.setAttribute("aria-pressed", String(beside === "held"));
    if (beside === "held") this.held.show();
    else this.held.hide();
    this.waitingButton.setAttribute("aria-pressed", String(beside === "pending"));
    if (beside === "pending") this.waiting.show();
    else this.waiting.hide();
    if (beside === "vault") this.vaultPanel.show(reason);
    else {
      this.vaultPanel.hide();
      // Turned away from: what waited for it is dropped. Once it is open, it runs after this.
      if (!this.vault.open) this.pending = null;
    }
  }

  private reset(): void {
    this.engine.reset();
    this.stage.focus({ preventScroll: true });
  }

  private travel(day: number | null): void {
    const before = this.day ?? Infinity;
    this.day = day;
    const now = day ?? Infinity;
    // Going forward, what is passed lights up as it did that day.
    if (now > before && now - before < 12 * DAY) {
      for (let i = 0; i < this.nodes.length; i++) {
        if (this.touches[i].some((t) => t > before && t <= now)) this.engine.pulse(i, bornAt(this.nodes[i]) > before);
      }
    }
    this.look();
  }

  // ---- over the picture ----------------------------------------------------------------

  private drawn(dt: number): void {
    // The engine draws once while it is being made.
    if (!this.labels) return;
    this.placeTip();
    this.labels.draw(
      this.engine,
      {
        nodes: this.nodes,
        weight: (i) => {
          if (!this.there(i)) return 0;
          if (i === this.picked) return 4;
          if (i === this.hover) return 0;
          if (!this.matches(i)) return 0;
          if (this.picked >= 0 && this.near[this.picked].includes(i) && this.near[this.picked].length <= 14) return 2;
          if (this.words.length && this.found.length <= 20) return 2;
          return 1;
        },
        count: (kind) => this.nodes.reduce((n, node, i) => n + (node.kind === kind && this.there(i) && this.matches(i) ? 1 : 0), 0),
      },
      dt,
      this.taken(),
    );
  }

  /** Where a name would lie under something else: the tip, the hint. */
  private taken(): Box[] {
    const boxes: Box[] = [];
    if (!this.tip.hidden) {
      const { x, y } = this.tipAt;
      boxes.push([x, y, x + this.tip.offsetWidth, y + this.tip.offsetHeight]);
    }
    for (const line of [this.hint, this.news]) {
      if (line.hidden) continue;
      const { offsetLeft: x, offsetTop: y } = line;
      boxes.push([x, y, x + line.offsetWidth, y + line.offsetHeight]);
    }
    return boxes;
  }

  private placeTip(): void {
    const i = this.hover;
    this.tip.hidden = i < 0 || i === this.picked;
    if (this.tip.hidden) return;
    const spot: Spot = this.engine.projectNote(i, { x: 0, y: 0, unit: 0, depth: 0 });
    const wide = this.tip.offsetWidth;
    const w = this.stage.clientWidth;
    const x = Math.min(w - wide - 8, Math.max(8, spot.x - wide / 2));
    const body = Math.max(8, this.engine.bodyOf(i, spot.unit));
    const above = spot.y - body - 12 - this.tip.offsetHeight;
    this.tipAt = { x: Math.round(x), y: Math.round(above > 4 ? above : spot.y + body + 12) };
    this.tip.style.transform = `translate(${this.tipAt.x}px, ${this.tipAt.y}px)`;
  }

  private setHover(i: number): void {
    if (i === this.hover) return;
    this.hover = i;
    this.stage.classList.toggle("over", i >= 0);
    if (i >= 0) {
      const n = this.nodes[i];
      const name = el("b", "", n.title);
      if (n.kind === "protected") name.prepend(glyph("lock", 12));
      this.tip.replaceChildren(name, el("span", "", `${LOBES.find((l) => l.kind === n.kind)?.name ?? "Note"}, ${agoText(this.touches[i][this.touches[i].length - 1])}`));
    }
    this.hold();
    this.look();
  }

  private hold(): void {
    this.engine.holdStill = this.hover >= 0 || this.picked >= 0;
  }

  // ---- hands ---------------------------------------------------------------------------

  private used(): void {
    if (this.hint.hidden) return;
    this.hint.hidden = true;
    setPref("brainHint", "0");
  }

  private wire(): void {
    const on = { signal: this.unbind.signal };
    const { stage } = this;
    const place = (event: MouseEvent) => {
      const box = stage.getBoundingClientRect();
      this.pointer = { x: event.clientX - box.left, y: event.clientY - box.top, over: true };
      return this.pointer;
    };
    const inside = (event: Event) => (event.target as Element).closest?.(".bn-empty") !== null;

    // Click twice to fly to a note. The first click opens the panel, which
    // moves the picture: the second counts for what the first one hit, even
    // when the panel now lies under it.
    let last = { i: -1, x: 0, y: 0, at: -1e9 };
    this.root.addEventListener(
      "pointerdown",
      (event) => {
        const again = last.i >= 0 && event.button === 0 && event.timeStamp - last.at < 450 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 8;
        if (!again) return;
        event.preventDefault();
        event.stopPropagation();
        const stop = (e: Event) => (e.preventDefault(), e.stopPropagation());
        this.root.addEventListener("click", stop, { capture: true, once: true });
        setTimeout(() => this.root.removeEventListener("click", stop, true), 600);
        this.select(last.i, true);
        last.i = -1;
      },
      { capture: true, signal: this.unbind.signal },
    );

    stage.addEventListener(
      "pointerdown",
      (event) => {
        if (inside(event) || event.button > 2) return;
        event.preventDefault();
        stage.focus({ preventScroll: true });
        stage.setPointerCapture(event.pointerId);
        const slide = event.button !== 0 || event.shiftKey;
        const from = { x: event.clientX, y: event.clientY };
        let x = from.x;
        let y = from.y;
        let dragged = false;
        const move = (e: PointerEvent) => {
          if (!dragged && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 4) return;
          if (!dragged) {
            dragged = true;
            this.setHover(-1);
            stage.classList.add("dragging");
          }
          if (slide) this.engine.pan(e.clientX - x, e.clientY - y);
          else this.engine.orbit(e.clientX - x, e.clientY - y);
          x = e.clientX;
          y = e.clientY;
        };
        const up = (e: PointerEvent) => {
          stage.removeEventListener("pointermove", move);
          stage.removeEventListener("pointerup", up);
          stage.removeEventListener("pointercancel", up);
          stage.classList.remove("dragging");
          if (dragged) this.used();
          else if (e.type === "pointerup" && event.button === 0) {
            const p = place(e);
            const hit = this.engine.pick(p.x, p.y);
            last = { i: hit, x: e.clientX, y: e.clientY, at: e.timeStamp };
            if (hit !== this.picked) this.select(hit);
          }
        };
        stage.addEventListener("pointermove", move);
        stage.addEventListener("pointerup", up);
        stage.addEventListener("pointercancel", up);
      },
      on,
    );
    stage.addEventListener(
      "pointermove",
      (event) => {
        const p = place(event);
        if (event.buttons || event.pointerType === "touch") return;
        this.setHover(inside(event) ? -1 : this.engine.pick(p.x, p.y));
      },
      on,
    );
    stage.addEventListener("pointerleave", () => this.setHover(-1), on);
    stage.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const p = place(event);
        const lines = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 400 : 1;
        // Pinching on a touchpad arrives as small steps with Ctrl.
        const by = Math.exp(-Math.max(-240, Math.min(240, event.deltaY * lines)) * (event.ctrlKey ? 0.01 : 0.0016));
        this.engine.zoom(by, p.x, p.y, by > 1 ? this.engine.pick(p.x, p.y) : -1);
        this.setHover(-1);
        this.used();
      },
      { passive: false, signal: this.unbind.signal },
    );
    stage.addEventListener("contextmenu", (event) => (event.preventDefault(), event.stopPropagation()), on);

    this.search.addEventListener("input", () => this.filter(), on);
    this.search.addEventListener("focus", () => this.fillResults(), on);
    this.search.addEventListener("blur", () => (this.results.hidden = true), on);
    this.search.addEventListener(
      "keydown",
      (event) => {
        const many = Math.min(RESULTS, this.found.length);
        if (event.key === "Enter" && many) {
          event.preventDefault();
          this.choose(this.found[this.at]);
        } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && many) {
          event.preventDefault();
          this.at = (this.at + (event.key === "ArrowDown" ? 1 : many - 1)) % many;
          this.fillResults();
        }
      },
      on,
    );

    this.root.addEventListener("keydown", (event) => this.key(event), on);
  }

  private key(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, [role='radio']")) return;
    // In the panel the arrows scroll the text.
    const free = !target.closest(".bn-panel");
    const slide = event.shiftKey;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const way = arrows[event.key];
    if (way && free) {
      if (slide) this.engine.pan(way[0] * -50, way[1] * -50);
      else this.engine.orbit(way[0] * 32, way[1] * 32);
    } else if (event.key === "+" || event.key === "=") this.engine.zoom(1.25);
    else if (event.key === "-" || event.key === "_") this.engine.zoom(0.8);
    else if (event.key === "0" || (event.key === "Home" && free)) this.engine.reset();
    else if (event.key === "/") this.search.focus();
    else return;
    event.preventDefault();
    this.used();
  }

  /** Esc steps back once: the search, then the note. False when nothing was open. */
  escape(): boolean {
    if (this.search.value) {
      this.search.value = "";
      this.filter();
      return true;
    }
    if (document.activeElement === this.search) {
      this.stage.focus({ preventScroll: true });
      return true;
    }
    if (this.beside) this.showBeside("");
    else if (this.picked < 0) return false;
    else this.select(-1);
    this.stage.focus({ preventScroll: true });
    return true;
  }

  private resizable(): void {
    const panel = this.side;
    const apply = (width: number) => {
      const most = Math.max(300, this.root.clientWidth * 0.62 || 900);
      const w = Math.round(Math.min(most, Math.max(300, width)));
      panel.style.width = `${w}px`;
      return w;
    };
    const saved = Number(pref("brainPanel"));
    if (saved) apply(saved);
    this.divider.addEventListener("dblclick", () => {
      panel.style.width = "";
      setPref("brainPanel", "");
    });
    this.divider.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      this.divider.setPointerCapture(event.pointerId);
      const start = panel.getBoundingClientRect().width;
      let width = start;
      const move = (e: PointerEvent) => (width = apply(start + event.clientX - e.clientX));
      const up = () => {
        this.divider.removeEventListener("pointermove", move);
        this.divider.removeEventListener("pointerup", up);
        this.divider.removeEventListener("pointercancel", up);
        setPref("brainPanel", String(width));
      };
      this.divider.addEventListener("pointermove", move);
      this.divider.addEventListener("pointerup", up);
      this.divider.addEventListener("pointercancel", up);
    });
  }

  focus(): void {
    this.stage.focus({ preventScroll: true });
  }

  stats(): ReturnType<BrainEngine["stats"]> {
    return this.engine.stats();
  }

  destroy(): void {
    this.gone = true;
    window.clearTimeout(this.reloadAt);
    window.clearTimeout(this.newsAt);
    this.unbind.abort();
    this.learn.destroy();
    this.vaultPanel.destroy();
    this.held.destroy();
    this.waiting.destroy();
    this.time.destroy();
    this.engine.destroy();
  }
}

/** Opens and closes the page; there is one of these for the whole app. */
export class Brain {
  private page: Page | null = null;
  /** The note that was open when the page was left, to come back to. */
  private last = "";

  constructor(private host: BrainPageHost) {
    host.backend.onBrainActivity((a) => this.page?.activity(a.note, a.kind));
    watchPrefs((key) => {
      // After the listeners that apply the theme.
      if (key === "theme") window.setTimeout(() => this.page?.restyle(), 0);
      if (key === "chatFx") this.page?.motionChanged();
    });
    // Before the viewer's own Esc, which closes the whole page.
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape" || !this.page || document.querySelector(".confirm-shade, .ctx-menu")) return;
        const over = document.activeElement?.closest("#settings, #palette, dialog, [role='dialog']");
        if (over || !this.page.escape()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      true,
    );
  }

  get isOpen(): boolean {
    return this.page !== null;
  }

  toggle(): void {
    if (this.page) this.host.close();
    else this.open();
  }

  /** Open the page at learning. */
  openLearning(): void {
    this.open();
    this.page?.showLearning(true);
  }

  open(note = ""): void {
    if (this.page) return;
    const page = new Page(this.host, (id) => (this.last = id));
    const pick = note || this.last;
    this.page = page;
    this.host.show("Brain", page.root);
    this.host.changed(true);
    // Whatever takes the page off the screen (closing, a file, a conversation) ends it.
    const holder = page.root.parentElement;
    if (holder) {
      const watch = new MutationObserver(() => {
        if (page.root.isConnected) return;
        watch.disconnect();
        const last = this.last;
        page.destroy();
        this.page = null;
        this.last = last;
        this.host.changed(false);
      });
      watch.observe(holder, { childList: true });
    }
    page.focus();
    void page.start(pick).catch((err) => console.error("brain", err));
  }

  stats(): ReturnType<Page["stats"]> | null {
    return this.page?.stats() ?? null;
  }
}
