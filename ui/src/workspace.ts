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

const elementOf = (node: Node) => (node.kind === "leaf" ? node.pane.el : node.el);

/**
 * The area holding the terminals. Terminals are arranged as a tree of
 * splits: any terminal can be split right or down, as often as you like,
 * and the dividers can be dragged.
 */
export class Workspace {
  readonly panes: Pane[] = [];
  active!: Pane;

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
          if (which === "close") void this.close(p);
          else if (which === "work") p.toggleWork();
          else this.split(p, which === "split-right" ? "row" : "col");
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

  /** Open the first terminal. */
  open(cwd: string, resume: string | null = null): Pane {
    const leaf = this.create(cwd, resume);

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
  openSession(cwd: string, resume: string | null = null): Pane {
    const pane = this.active;
    const box = pane.el.getBoundingClientRect();
    return this.split(pane, box.width >= box.height * 1.4 ? "row" : "col", cwd, resume);
  }

  split(pane: Pane, dir: Direction, cwd = pane.cwd, resume: string | null = null): Pane {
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
    void fresh.pane.start();
    this.focus(fresh.pane);
    return fresh.pane;
  }

  async close(pane: Pane): Promise<void> {
    if (this.panes.length <= 1) return; // always keep one terminal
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
    this.panes.splice(this.panes.indexOf(pane), 1);
    if (this.active === pane) this.focus(this.firstPane(sibling));
    this.onPanes();
    await pane.dispose();
  }

  focus(pane: Pane): void {
    if (this.active !== pane) {
      this.active = pane;
      for (const p of this.panes) p.setActive(p === pane);
      this.onActive(pane);
    }
    pane.focus();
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
