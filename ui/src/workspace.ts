import { Pane, type PaneHost } from "./pane";

type Direction = "row" | "col";

interface Leaf {
  kind: "leaf";
  pane: Pane;
  parent: Split | null;
}
interface Split {
  kind: "split";
  dir: Direction;
  a: Node;
  b: Node;
  ratio: number;
  el: HTMLElement;
  parent: Split | null;
}
type Node = Leaf | Split;

/** A saved arrangement of terminals: folders, conversations and split sizes. */
export type Layout =
  | { cwd: string; resume: string | null }
  | { dir: Direction; ratio: number; a: Layout; b: Layout };

const elementOf = (node: Node) => (node.kind === "leaf" ? node.pane.el : node.el);

/**
 * The area holding the terminals. Terminals are arranged as a tree of
 * splits: any terminal can be split right or down, as often as you like,
 * and the dividers can be dragged.
 */
export class Workspace {
  /** Running terminals with no place on screen: closed, or left while working. */
  private readonly away = new Set<Pane>();

  /** Is this one running out of sight? */
  isAway(pane: Pane): boolean {
    return this.away.has(pane);
  }

  /** Drop the ones out of sight whose session has ended by itself. */
  sweep(): void {
    const gone = [...this.away].filter((p) => !p.isRunning && !p.starting);
    if (!gone.length) return;
    for (const pane of gone) {
      this.away.delete(pane);
      this.retire(pane);
    }
    this.onPanes();
  }

  readonly panes: Pane[] = [];
  active!: Pane;
  /** There is a start page: closing the last conversation goes back to it. */
  startPage = false;

  /** The only terminal has nothing in it yet: the start page lies over it. */
  get blank(): boolean {
    return this.panes.length - this.away.size === 1 && !!this.active?.blank;
  }

  private leaves = new Map<Pane, Leaf>();

  constructor(
    private container: HTMLElement,
    private host: Omit<PaneHost, "focus" | "shortcut">,
    private onActive: (pane: Pane) => void,
    private onPanes: () => void,
  ) {}

  private create(cwd: string, resume: string | null = null): Leaf {
    const pane = new Pane(
      {
        ...this.host,
        focus: (p) => this.focus(p),
        shortcut: (p, which) => {
          if (which === "close") this.close(p);
          else if (which === "work") p.toggleWork();
          else if (which === "split-right" || which === "split-down") this.split(p, which === "split-right" ? "row" : "col");
          else this.host.appShortcut(which);
        },
      },
      cwd,
      resume,
    );
    const leaf: Leaf = { kind: "leaf", pane, parent: null };
    this.leaves.set(pane, leaf);
    this.panes.push(pane);
    return leaf;
  }

  /** Open the first terminal. `blank`: it waits for the start page to start it. */
  open(cwd: string, resume: string | null = null, blank = false): Pane {
    const leaf = this.create(cwd, resume);
    leaf.pane.blank = blank;

    this.container.append(leaf.pane.el);
    this.focus(leaf.pane);
    this.onPanes();
    return leaf.pane;
  }

  /**
   * Start a session in another terminal: a new conversation in `cwd`, or
   * an old one reopened with `resume`. The focused terminal is split along
   * its longer side.
   */
  openSession(cwd: string, resume: string | null = null, pick?: { model: string; effort: string }): Pane {
    const pane = this.active;
    const box = pane.el.getBoundingClientRect();
    return this.split(pane, box.width >= box.height * 1.4 ? "row" : "col", cwd, resume, pick);
  }

  split(pane: Pane, dir: Direction, cwd = pane.cwd, resume: string | null = null, pick?: { model: string; effort: string }): Pane {
    // A terminal still waiting is used as it is, not split.
    if (pane.blank) {
      if (pick) pane.prefer(pick);
      pane.begin(cwd, resume);
      this.onPanes();
      this.focus(pane);
      return pane;
    }
    const leaf = this.leaves.get(pane)!;
    const fresh = this.create(cwd, resume);

    const el = document.createElement("div");
    el.className = `split ${dir}`;
    const divider = document.createElement("div");
    divider.className = "divider";

    const split: Split = { kind: "split", dir, a: leaf, b: fresh, ratio: 0.5, el, parent: leaf.parent };
    el.style.flex = pane.el.style.flex; // take over the share the terminal had
    pane.el.replaceWith(el);
    el.append(pane.el, divider, fresh.pane.el);
    this.replaceChild(leaf.parent, leaf, split);
    leaf.parent = split;
    fresh.parent = split;
    this.applyRatio(split);
    this.makeDraggable(split, divider);

    this.onPanes();
    if (pick) fresh.pane.prefer(pick);
    void fresh.pane.start();
    this.focus(fresh.pane);
    return fresh.pane;
  }

  /**
   * Show a past conversation: the terminal that has it already, else a new
   * one in the focused terminal's place. `transcript` is its file, shown
   * while Claude starts.
   */
  openConversation(cwd: string, id: string, transcript: string): void {
    const open = this.panes.find((p) => !p.blank && p.conversation === id);
    if (open) return this.focus(open);
    const pane = this.active;
    if (pane.blank) return this.openSession(cwd, id).expect(transcript);
    const next = this.create(cwd, id).pane;
    this.swap(pane, next);
    void next.start();
    next.expect(transcript);
    this.focus(next);
    this.onPanes();
  }

  /** `next` takes the place of `pane`, which leaves the screen. */
  private swap(pane: Pane, next: Pane): void {
    const leaf = this.leaves.get(pane)!;
    this.leaves.delete(pane);
    leaf.pane = next;
    this.leaves.set(next, leaf);
    this.away.delete(next);
    next.el.style.flex = pane.el.style.flex;
    pane.el.replaceWith(next.el);
    this.retire(pane);
  }

  /** Off the screen: it runs on while something in it goes on, else it ends. */
  private retire(pane: Pane): void {
    if (pane.keeps) {
      pane.setActive(false);
      pane.el.remove();
      this.away.add(pane);
      return;
    }
    this.panes.splice(this.panes.indexOf(pane), 1);
    void pane.dispose();
  }

  /** Take a terminal off the screen; a working one carries on out of sight. */
  close(pane: Pane): void {
    if (this.away.has(pane)) return;
    // There is always one on screen; with a start page, an empty one.
    if (this.panes.length - this.away.size <= 1) return this.clear(pane);
    const leaf = this.leaves.get(pane)!;
    const parent = leaf.parent!;
    const sibling = parent.a === leaf ? parent.b : parent.a;

    const siblingEl = elementOf(sibling);
    parent.el.replaceWith(siblingEl);
    siblingEl.style.flex = parent.el.style.flex;
    this.replaceChild(parent.parent, parent, sibling);
    sibling.parent = parent.parent;
    if (sibling.parent) this.applyRatio(sibling.parent);

    this.leaves.delete(pane);
    const wasActive = this.active === pane;
    this.retire(pane);
    if (wasActive) this.focus(this.firstPane(sibling));
    this.onPanes();
  }

  /** Close the last conversation on screen: the start page takes over. */
  private clear(pane: Pane): void {
    if (!this.startPage || pane.blank) return;
    const fresh = this.create(pane.cwd).pane;
    fresh.blank = true;
    this.swap(pane, fresh);
    this.focus(fresh);
    this.onPanes();
  }

  /** The current arrangement, for saving. */
  snapshot(): Layout {
    let node: Node = this.leaves.get(this.active)!;
    while (node.parent) node = node.parent;
    const save = (n: Node): Layout =>
      n.kind === "leaf"
        ? { cwd: n.pane.cwd, resume: n.pane.conversation }
        : { dir: n.dir, ratio: Math.round(n.ratio * 1000) / 1000, a: save(n.a), b: save(n.b) };
    return save(node);
  }

  /**
   * Replace every terminal with a saved arrangement. With `resume`, each
   * terminal reopens the conversation it had when the layout was saved.
   */
  async load(layout: Layout, resume: boolean): Promise<void> {
    const old = [...this.panes];
    this.panes.length = 0;
    this.leaves.clear();
    this.away.clear();
    const build = (l: Layout, parent: Split | null): Node => {
      if ("cwd" in l) {
        const leaf = this.create(l.cwd, resume ? l.resume : null);
        leaf.parent = parent;
        return leaf;
      }
      const el = document.createElement("div");
      el.className = `split ${l.dir}`;
      const divider = document.createElement("div");
      divider.className = "divider";
      const split: Split = { kind: "split", dir: l.dir, a: null!, b: null!, ratio: l.ratio || 0.5, el, parent };
      split.a = build(l.a, split);
      split.b = build(l.b, split);
      el.append(elementOf(split.a), divider, elementOf(split.b));
      this.applyRatio(split);
      this.makeDraggable(split, divider);
      return split;
    };
    const root = build(layout, null);
    await Promise.all(old.map((p) => p.dispose()));
    this.container.replaceChildren(elementOf(root));
    this.onPanes();
    for (const pane of this.panes) void pane.start();
    this.focus(this.firstPane(root));
  }

  focus(pane: Pane): void {
    // One running out of sight comes back into the focused terminal's place.
    const back = this.away.has(pane);
    if (back) this.swap(this.active, pane);
    if (this.active !== pane) {
      this.active = pane;
      for (const p of this.panes) p.setActive(p === pane);
      this.onActive(pane);
    }
    pane.focus();
    if (back) {
      this.onPanes();
      pane.returned();
    }
  }

  /** The terminal under a point of the window, if any. */
  paneAt(x: number, y: number): Pane | null {
    const hit = document.elementFromPoint(x, y)?.closest(".pane");
    return this.panes.find((p) => p.el === hit) ?? null;
  }

  private firstPane(node: Node): Pane {
    return node.kind === "leaf" ? node.pane : this.firstPane(node.a);
  }

  private replaceChild(parent: Split | null, old: Node, next: Node): void {
    if (!parent) return; // the node is now the root: the DOM already reflects it
    if (parent.a === old) parent.a = next;
    else parent.b = next;
  }

  private applyRatio(split: Split): void {
    elementOf(split.a).style.flex = `${split.ratio} 1 0`;
    elementOf(split.b).style.flex = `${1 - split.ratio} 1 0`;
  }

  private makeDraggable(split: Split, divider: HTMLElement): void {
    divider.addEventListener("pointerdown", (down) => {
      down.preventDefault();
      divider.setPointerCapture(down.pointerId);
      document.body.classList.add("dragging");
      const move = (event: PointerEvent) => {
        const box = split.el.getBoundingClientRect();
        const share =
          split.dir === "row" ? (event.clientX - box.left) / box.width : (event.clientY - box.top) / box.height;
        split.ratio = Math.min(0.85, Math.max(0.15, share));
        this.applyRatio(split);
      };
      const up = () => {
        document.body.classList.remove("dragging");
        divider.removeEventListener("pointermove", move);
        divider.removeEventListener("pointerup", up);
        divider.removeEventListener("pointercancel", up);
      };
      divider.addEventListener("pointermove", move);
      divider.addEventListener("pointerup", up);
      divider.addEventListener("pointercancel", up);
    });
  }
}
