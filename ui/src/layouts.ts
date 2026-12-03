import type { HudState } from "./hudlayout";
import { showMenu } from "./menu";
import type { OperatorState } from "./operator";
import { prefJson, setPrefJson } from "./prefs";
import { countPanes, type Layout } from "./workspace";

export interface LayoutsHost {
  /** The current arrangement of terminals. */
  snapshot(): Layout;
  /** Replace the terminals with a saved arrangement. */
  load(layout: Layout, resume: boolean): void;
  /** Is Claude working in any terminal right now? */
  busy(): boolean;
  /** The panels around the terminals (widths, shown or not, the right panel's tabs and split). */
  panels(): PanelState;
  /** Put saved panels back. */
  setPanels(state: PanelState): void;
}

/** The app's panels as saved with a layout. */
export interface PanelState {
  side: boolean;
  hud: boolean;
  sideWidth: number | null;
  hudWidth: number | null;
  hudPanel: HudState;
  /** Claude floating over the app, and where (older saves have none). */
  operator?: OperatorState;
}

interface Saved {
  name: string;
  layout: Layout;
  saved: number;
  /** Older saves have no panels: only the terminals come back. */
  panels?: PanelState;
}

const nameOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

function folders(layout: Layout): string[] {
  return "cwd" in layout ? [layout.cwd] : [...folders(layout.a), ...folders(layout.b)];
}

/**
 * Saved layouts, at the bottom of the sessions panel: a set of terminals
 * with their folders, conversations and split sizes, reopened in one click.
 */
export class Layouts {
  readonly el: HTMLElement;
  private list: HTMLElement;
  private items: Saved[] = prefJson<Saved[]>("layouts", []).filter((s) => s && s.layout && s.name);
  private open = prefJson<boolean>("layoutsOpen", true);
  /** Index being renamed, or -1 for a new one being named. */
  private editing: number | null = null;

  constructor(private host: LayoutsHost) {
    this.el = document.createElement("section");
    this.el.className = "layouts";
    this.list = document.createElement("ol");
    this.render();
  }

  private save(): void {
    setPrefJson("layouts", this.items);
  }

  render(): void {
    const head = document.createElement("div");
    head.className = "layouts-head";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "layouts-title";
    toggle.textContent = `${this.open ? "▾" : "▸"} LAYOUTS ${this.items.length ? this.items.length : ""}`;
    toggle.title = "Saved sets of terminals";
    toggle.addEventListener("click", () => {
      this.open = !this.open;
      setPrefJson("layoutsOpen", this.open);
      this.render();
    });
    const add = document.createElement("button");
    add.type = "button";
    add.className = "side-add";
    add.textContent = "+ SAVE";
    add.title = "Save the terminals you have open now (folders, conversations, split sizes)";
    add.addEventListener("click", () => {
      this.open = true;
      this.editing = -1;
      this.render();
    });
    head.append(toggle, add);

    const rows: HTMLElement[] = [];
    if (this.open) {
      if (this.editing === -1) rows.push(this.nameRow(`Layout ${this.items.length + 1}`, (name) => this.add(name)));
      this.items.forEach((item, i) => {
        if (this.editing === i) {
          rows.push(this.nameRow(item.name, (name) => this.rename(i, name)));
          return;
        }
        rows.push(this.row(item, i));
      });
      if (!this.items.length && this.editing === null) {
        const note = document.createElement("li");
        note.className = "sess-note";
        note.textContent = document.body.classList.contains("skin-studio") ? "Arrange your terminals, then press Save" : "Arrange your terminals, then press + SAVE.";
        rows.push(note);
      }
    }
    this.list.className = "layouts-list";
    this.list.replaceChildren(...rows);
    this.el.replaceChildren(head, this.list);
    (this.list.querySelector("input") as HTMLInputElement | null)?.focus();
  }

  private row(item: Saved, i: number): HTMLElement {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "layout";
    const count = countPanes(item.layout);
    const where = [...new Set(folders(item.layout).map(nameOf))].join(", ");
    b.title =
      `${item.name}\n${count} terminal${count === 1 ? "" : "s"}: ${where}\n` +
      (item.panels ? "With its panels (sizes, tabs).\n" : "") +
      "Click to open and resume its conversations. Right-click for more.";
    const name = document.createElement("b");
    name.textContent = item.name;
    const meta = document.createElement("span");
    meta.textContent = `${count}×`;
    b.append(name, meta);
    let armed = 0;
    const open = (resume: boolean) => {
      // Replacing terminals where Claude is busy needs a second click.
      if (this.host.busy() && !armed) {
        name.textContent = "Claude is working - click again";
        b.classList.add("armed");
        armed = window.setTimeout(() => {
          armed = 0;
          name.textContent = item.name;
          b.classList.remove("armed");
        }, 3000);
        return;
      }
      window.clearTimeout(armed);
      this.host.load(item.layout, resume);
      if (item.panels) this.host.setPanels(item.panels);
    };
    b.addEventListener("click", () => open(true));
    b.addEventListener("contextmenu", (event) =>
      showMenu(event, [
        { label: "Open and resume conversations", action: () => open(true) },
        { label: "Open with new sessions", action: () => open(false) },
        "-",
        {
          label: "Replace with current terminals",
          action: () => {
            this.items[i] = { ...item, layout: this.host.snapshot(), panels: this.host.panels(), saved: Date.now() };
            this.save();
            this.render();
          },
        },
        {
          label: "Rename",
          action: () => {
            this.editing = i;
            this.render();
          },
        },
        "-",
        {
          label: "Delete",
          danger: true,
          confirm: "Click again to delete",
          action: () => {
            this.items.splice(i, 1);
            this.save();
            this.render();
          },
        },
      ]),
    );
    li.append(b);
    return li;
  }

  private nameRow(value: string, done: (name: string) => void): HTMLElement {
    const li = document.createElement("li");
    li.className = "layout-edit";
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.spellcheck = false;
    input.maxLength = 60;
    let finished = false;
    const finish = (keep: boolean) => {
      if (finished) return;
      finished = true;
      this.editing = null;
      if (keep && input.value.trim()) done(input.value.trim());
      else this.render();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") finish(true);
      else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    queueMicrotask(() => input.select());
    li.append(input);
    return li;
  }

  private add(name: string): void {
    this.items.unshift({ name, layout: this.host.snapshot(), panels: this.host.panels(), saved: Date.now() });
    this.save();
    this.render();
  }

  private rename(i: number, name: string): void {
    if (this.items[i]) this.items[i].name = name;
    this.save();
    this.render();
  }
}
