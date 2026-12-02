import type { Backend, Notice, NoticeSpec } from "./backend";
import { ago } from "./syncmark";

/**
 * The notification centre: a bell in the title bar with the number of
 * entries not read yet, and a list of dated entries (newest first) kept
 * across restarts by the backend. Anything can post to it with `post`;
 * clicking an entry goes to what it is about.
 */
export interface NoticeHost {
  backend: Backend;
  /** Go to what an entry is about (a project, the SYNC of one, Settings). */
  open(notice: Notice): void;
}

/** What the action button of an entry says. */
const ACTIONS: Record<string, string> = { project: "OPEN", sync: "SYNC NOW", apply: "APPLY", settings: "SETTINGS" };

/** A small word for the kind of entry. */
const KINDS: Record<string, string> = {
  "sync-done": "SYNCED",
  "needs-sync": "NEEDS SYNC",
  "newer-work": "NEWER WORK",
  conflict: "CONFLICT",
  held: "WAITING",
  failed: "PROBLEM",
  online: "CONNECTED",
  offline: "OFFLINE",
};

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

export class NoticeCenter {
  private items: Notice[] = [];
  private readonly bell = document.getElementById("btn-bell") as HTMLButtonElement;
  private readonly count = document.getElementById("bell-n") as HTMLElement;
  private panel: HTMLElement | null = null;

  constructor(private host: NoticeHost) {
    this.bell.addEventListener("click", () => (this.panel ? this.close() : this.openPanel()));
    host.backend.onNoticesChanged(() => void this.load());
    window.addEventListener(
      "pointerdown",
      (event) => {
        const target = event.target as Node;
        if (this.panel && !this.panel.contains(target) && !this.bell.contains(target)) this.close();
      },
      true,
    );
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.panel) this.close();
    });
    void this.load();
  }

  /** Add an entry; others (not only sync) can use this. */
  post(spec: NoticeSpec): void {
    void this.host.backend.noticesPost(spec).catch(() => {});
  }

  get unread(): number {
    return this.items.filter((n) => !n.read).length;
  }

  private async load(): Promise<void> {
    try {
      this.items = await this.host.backend.noticesList();
    } catch {
      return;
    }
    this.drawBell();
    if (this.panel) this.drawPanel();
  }

  private drawBell(): void {
    const n = this.unread;
    this.count.hidden = n === 0;
    this.count.textContent = n > 99 ? "99+" : String(n);
    this.bell.classList.toggle("has-news", n > 0);
    this.bell.title = n ? `Notifications: ${n} not read yet` : "Notifications";
    this.bell.setAttribute("aria-label", this.bell.title);
  }

  private openPanel(): void {
    this.panel = el("div", "notices");
    this.panel.setAttribute("role", "dialog");
    this.panel.setAttribute("aria-label", "Notifications");
    document.body.append(this.panel);
    this.bell.setAttribute("aria-expanded", "true");
    void this.load();
    this.drawPanel();
  }

  private close(): void {
    this.panel?.remove();
    this.panel = null;
    this.bell.setAttribute("aria-expanded", "false");
  }

  private drawPanel(): void {
    const panel = this.panel;
    if (!panel) return;
    const head = el("div", "notices-head");
    head.append(el("b", "", "NOTIFICATIONS"));
    const buttons = el("span", "notices-tools");
    const tool = (label: string, title: string, run: () => void, disabled: boolean) => {
      const b = el("button", "", label);
      b.type = "button";
      b.title = title;
      b.disabled = disabled;
      b.addEventListener("click", run);
      buttons.append(b);
    };
    tool("MARK ALL READ", "Mark every entry as read", () => void this.host.backend.noticesRead([]), this.unread === 0);
    tool("CLEAR", "Remove every entry", () => void this.host.backend.noticesClear(), this.items.length === 0);
    head.append(buttons);

    const list = el("ol", "notices-list");
    if (!this.items.length) list.append(el("li", "notices-empty", "Nothing yet. Syncs, conflicts and computers coming and going show up here."));
    for (const n of this.items) list.append(this.row(n));
    panel.replaceChildren(head, list);
  }

  private row(n: Notice): HTMLElement {
    const li = el("li", `notice${n.read ? "" : " unread"} ${n.kind.replace(/[^a-z-]/g, "")}`);
    const main = el("button", "notice-main");
    main.type = "button";
    const top = el("span", "notice-top");
    top.append(el("i", "notice-kind", KINDS[n.kind] ?? n.kind.toUpperCase()), el("time", "notice-when", ago(n.at)));
    (top.lastChild as HTMLElement).title = new Date(n.at).toLocaleString();
    main.append(top, el("b", "notice-title", n.title));
    if (n.body) main.append(el("span", "notice-body", n.body));
    main.addEventListener("click", () => this.act(n));
    li.append(main);
    const label = ACTIONS[n.action];
    if (label) {
      const go = el("button", "notice-go", label);
      go.type = "button";
      go.addEventListener("click", () => this.act(n));
      li.append(go);
    }
    return li;
  }

  private act(n: Notice): void {
    void this.host.backend.noticesRead([n.id]);
    this.close();
    if (n.action) this.host.open(n);
  }
}
