import type { Backend, HistoryRow, PlanUsage, SessionInfo } from "./backend";
import { modelLabel } from "./launch";

export interface DashboardHost {
  backend: Backend;
  /** Project folders listed in the sessions panel. */
  projects(): string[];
  preview(cwd: string, session: SessionInfo): void;
  resume(cwd: string, session: SessionInfo): void;
  /** Put the dashboard on screen (in the viewer). */
  show(id: string, title: string, meta: string, body: HTMLElement, tools: HTMLElement[], path: string | null): void;
  /** Is this dashboard still the one on screen? */
  showing(id: string): boolean;
}

const RANGES: [number, string][] = [
  [7, "7D"],
  [30, "30D"],
  [90, "90D"],
];

const keyOf = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const nameOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path || "(unknown)";
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function money(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  return n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`;
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function resetText(iso: string | null): string {
  if (!iso) return "";
  const at = new Date(iso);
  const mins = Math.round((at.getTime() - Date.now()) / 60000);
  if (Number.isNaN(mins)) return "";
  if (mins <= 0) return "resets now";
  if (mins < 60) return `resets in ${mins}m`;
  if (mins < 24 * 60) return `resets in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `resets ${at.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}

/**
 * Usage at a glance: cost per day, totals, plan limits, where the money
 * went (projects and models) and the latest conversations. For every
 * project, or for one project folder.
 */
export class Dashboard {
  private days = 30;
  private current: { id: string; cwd: string | null; body: HTMLElement } | null = null;
  private refreshing = false;

  constructor(private host: DashboardHost) {
    try {
      this.days = Number(localStorage.getItem("dashDays")) || 30;
    } catch {
      /* default */
    }
  }

  /** Open the dashboard for one project folder, or all of them (null). */
  async open(cwd: string | null): Promise<void> {
    const id = `dash:${cwd ? keyOf(cwd) : "all"}`;
    const title = cwd ? `DASHBOARD  ${nameOf(cwd)}` : "DASHBOARD";
    const body = node("div", "dash");
    body.append(node("p", "dash-loading", "Reading your sessions…"));
    const tools = RANGES.map(([days, label]) => {
      const b = node("button", "dash-range", label);
      b.type = "button";
      b.title = `Last ${days} days`;
      b.setAttribute("aria-pressed", String(days === this.days));
      b.addEventListener("click", () => {
        this.days = days;
        try {
          localStorage.setItem("dashDays", String(days));
        } catch {
          /* not kept */
        }
        void this.open(cwd);
      });
      return b;
    });
    this.host.show(id, title, `last ${this.days} days`, body, tools, cwd);
    this.current = { id, cwd, body };
    await this.fill(id, cwd, body);
  }

  /** Re-read the figures of the dashboard on screen, keeping its scroll position. */
  async refresh(): Promise<void> {
    const shown = this.current;
    if (!shown || this.refreshing || !this.host.showing(shown.id)) return;
    this.refreshing = true;
    try {
      await this.fill(shown.id, shown.cwd, shown.body);
    } finally {
      this.refreshing = false;
    }
  }

  private async fill(id: string, cwd: string | null, body: HTMLElement): Promise<void> {
    const { backend } = this.host;
    const since = new Date(Date.now() - (this.days + 1) * 86_400_000).toISOString().slice(0, 13);
    const folders = cwd ? [cwd] : this.host.projects();
    const [rows, plan, sessions] = await Promise.all([
      backend.usageHistory(since).catch(() => [] as HistoryRow[]),
      backend.planUsage().catch(() => null as PlanUsage | null),
      Promise.all(
        folders.map((f) =>
          backend
            .listSessions(f)
            .then((list) => list.map((s) => ({ cwd: f, session: s })))
            .catch(() => []),
        ),
      ).then((lists) => lists.flat()),
    ]);
    if (!this.host.showing(id)) return;
    const mine = cwd ? rows.filter((r) => keyOf(r.cwd) === keyOf(cwd)) : rows;
    const scroller = body.parentElement;
    const scroll = scroller?.scrollTop ?? 0;
    body.replaceChildren(...this.render(mine, plan, sessions, cwd));
    if (scroller) scroller.scrollTop = scroll;
  }

  private render(
    rows: HistoryRow[],
    plan: PlanUsage | null,
    sessions: { cwd: string; session: SessionInfo }[],
    cwd: string | null,
  ): HTMLElement[] {
    // Days in local time, oldest first.
    const days: { key: string; date: Date; cost: number; output: number; top: Map<string, number> }[] = [];
    const index = new Map<string, number>();
    const today = new Date();
    for (let i = this.days - 1; i >= 0; i--) {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      index.set(dayKey(date), days.length);
      days.push({ key: dayKey(date), date, cost: 0, output: 0, top: new Map() });
    }
    const byProject = new Map<string, { cwd: string; cost: number; output: number }>();
    const byModel = new Map<string, { cost: number; output: number }>();
    let total = 0;
    let output = 0;
    for (const row of rows) {
      const at = new Date(`${row.hour}:00:00Z`);
      const i = index.get(dayKey(at));
      if (i === undefined) continue;
      const day = days[i];
      day.cost += row.cost;
      day.output += row.output;
      const label = cwd ? modelLabel(row.model) : nameOf(row.cwd);
      day.top.set(label, (day.top.get(label) ?? 0) + row.cost);
      total += row.cost;
      output += row.output;
      const p = byProject.get(keyOf(row.cwd)) ?? { cwd: row.cwd, cost: 0, output: 0 };
      p.cost += row.cost;
      p.output += row.output;
      byProject.set(keyOf(row.cwd), p);
      const m = byModel.get(modelLabel(row.model)) ?? { cost: 0, output: 0 };
      m.cost += row.cost;
      m.output += row.output;
      byModel.set(modelLabel(row.model), m);
    }
    const start = days[0].date.getTime();
    const recent = sessions.filter((s) => s.session.modified >= start);
    const active = days.filter((d) => d.cost > 0).length;
    const todayCost = days[days.length - 1].cost;

    const out: HTMLElement[] = [];

    // ---- headline figures
    const tiles = node("div", "dash-tiles");
    const tile = (label: string, value: string, hint: string) => {
      const t = node("div", "dash-tile");
      t.append(node("span", "", label), node("b", "", value), node("small", "", hint));
      tiles.append(t);
    };
    tile("COST", money(total), `last ${this.days} days`);
    tile("TODAY", money(todayCost), active ? `${money(total / active)} on an active day` : "no usage yet");
    tile("OUTPUT", tokens(output), "tokens written by Claude");
    const prompts = recent.reduce((n, s) => n + s.session.prompts, 0);
    tile("CONVERSATIONS", String(recent.length), `${prompts} prompts${cwd ? "" : " · projects in your list"}`);
    out.push(tiles);

    // ---- cost per day
    const chartBox = node("section", "dash-card wide");
    chartBox.append(node("h3", "", "COST PER DAY"));
    chartBox.append(this.chart(days));
    out.push(chartBox);

    // ---- plan limits
    if (plan?.limits.length) {
      const card = node("section", "dash-card");
      card.append(node("h3", "", `PLAN LIMITS${plan.plan ? ` · ${plan.plan.toUpperCase()}` : ""}`));
      for (const limit of plan.limits) {
        const row = node("div", `dash-bar${limit.warn || limit.used >= 80 ? " warn" : ""}`);
        const top = node("div", "row");
        top.append(node("span", "", limit.label), node("b", "", `${Math.round(limit.used)}%`));
        const bar = node("span", "bar");
        const fill = node("span");
        fill.style.width = `${Math.min(100, limit.used)}%`;
        bar.append(fill);
        row.append(top, bar, node("small", "", resetText(limit.resetsAt)));
        card.append(row);
      }
      if (plan.stale && plan.note) card.append(node("p", "dash-note", plan.note));
      out.push(card);
    }

    // ---- where it went
    const ranked = (title: string, entries: [string, number, string][]) => {
      const card = node("section", "dash-card");
      card.append(node("h3", "", title));
      if (!entries.length) card.append(node("p", "dash-note", "Nothing in this period."));
      const max = Math.max(...entries.map((e) => e[1]), 0.0001);
      for (const [label, cost, hint] of entries.slice(0, 8)) {
        const row = node("div", "dash-bar");
        row.title = hint;
        const top = node("div", "row");
        top.append(node("span", "", label), node("b", "", money(cost)));
        const bar = node("span", "bar");
        const fill = node("span");
        fill.style.width = `${(cost / max) * 100}%`;
        bar.append(fill);
        row.append(top, bar);
        card.append(row);
      }
      if (entries.length > 8) card.append(node("p", "dash-note", `and ${entries.length - 8} more`));
      return card;
    };
    if (!cwd) {
      out.push(
        ranked(
          "BY PROJECT",
          [...byProject.values()]
            .sort((a, b) => b.cost - a.cost)
            .map((p) => [nameOf(p.cwd), p.cost, `${p.cwd}\n${tokens(p.output)} output tokens`]),
        ),
      );
    }
    out.push(
      ranked(
        "BY MODEL",
        [...byModel.entries()]
          .sort((a, b) => b[1].cost - a[1].cost)
          .map(([m, v]) => [m, v.cost, `${tokens(v.output)} output tokens`]),
      ),
    );

    // ---- latest conversations
    const list = node("section", "dash-card wide");
    list.append(node("h3", "", cwd ? "CONVERSATIONS" : "LATEST CONVERSATIONS"));
    const latest = [...sessions].sort((a, b) => b.session.modified - a.session.modified).slice(0, cwd ? 12 : 10);
    if (!latest.length) list.append(node("p", "dash-note", "No conversations yet."));
    for (const { cwd: folder, session } of latest) {
      const b = node("button", "dash-sess");
      b.type = "button";
      b.title = `${session.title}\n${folder}\nClick to read, double-click to resume`;
      b.append(
        node("b", "", session.title),
        node("span", "", cwd ? `${session.prompts} prompts` : nameOf(folder)),
        node("small", "", ago(session.modified)),
      );
      b.addEventListener("click", () => this.host.preview(folder, session));
      b.addEventListener("dblclick", () => this.host.resume(folder, session));
      list.append(b);
    }
    out.push(list);

    const foot = node(
      "p",
      "dash-note foot",
      "Costs are estimates at public API prices, from the token counts Claude Code records. On a subscription plan they are not what you pay.",
    );
    out.push(foot);
    return out;
  }

  /** Bars per day with a hover readout; every bar is also listed in its title. */
  private chart(days: { date: Date; cost: number; output: number; top: Map<string, number> }[]): HTMLElement {
    const wrap = node("div", "dash-chart");
    const max = Math.max(...days.map((d) => d.cost), 0);
    // A round top value for the scale.
    const step = max <= 0 ? 1 : 10 ** Math.floor(Math.log10(max));
    const top = max <= 0 ? 1 : Math.ceil(max / step) * step;

    const axis = node("div", "dash-axis");
    axis.append(node("span", "", money(top)), node("span", "", money(top / 2)), node("span", "", "$0"));
    const plot = node("div", "dash-plot");
    for (const line of [0, 0.5]) {
      const g = node("i", "grid");
      g.style.top = `${line * 100}%`;
      plot.append(g);
    }
    const tip = node("div", "dash-tip");
    tip.hidden = true;
    const bars = node("div", "dash-bars");
    const label = (d: Date) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    days.forEach((day, i) => {
      const col = node("div", `dash-col${i === days.length - 1 ? " today" : ""}`);
      const bar = node("span");
      bar.style.height = day.cost > 0 ? `max(2px, ${(day.cost / top) * 100}%)` : "0";
      col.append(bar);
      const parts = [...day.top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      const text = `${day.date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}\n${money(day.cost)} · ${tokens(day.output)} output tokens`;
      col.setAttribute("aria-label", text.replace("\n", ", "));
      col.addEventListener("pointerenter", () => {
        tip.replaceChildren(
          node("b", "", day.date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })),
          node("span", "", `${money(day.cost)}  ·  ${tokens(day.output)} tokens`),
          ...parts.map(([name, cost]) => node("small", "", `${name}  ${money(cost)}`)),
        );
        tip.hidden = false;
        const box = plot.getBoundingClientRect();
        const c = col.getBoundingClientRect();
        const x = c.left - box.left + c.width / 2;
        tip.style.left = `${Math.min(Math.max(x, 70), box.width - 70)}px`;
      });
      bars.append(col);
    });
    bars.addEventListener("pointerleave", () => (tip.hidden = true));
    plot.append(bars, tip);

    const xs = node("div", "dash-x");
    const mid = days[Math.floor(days.length / 2)];
    xs.append(node("span", "", label(days[0].date)), node("span", "", label(mid.date)), node("span", "", "today"));

    const grid = node("div", "dash-chart-grid");
    grid.append(axis, plot, node("span"), xs);
    wrap.append(grid);
    if (max <= 0) wrap.append(node("p", "dash-note", "No usage recorded in this period."));
    return wrap;
  }
}
