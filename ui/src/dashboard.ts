import type { Backend, HistoryRow, PeerUsage, PlanUsage, ProjectStat, SessionInfo, SessionStat } from "./backend";
import { modelLabel } from "./launch";
import { showMenu } from "./menu";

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

/** Days shown; 0 = everything Claude has recorded. */
const RANGES: [number, string][] = [
  [7, "7D"],
  [30, "30D"],
  [90, "90D"],
  [0, "ALL"],
];

/** "3h 20m", "45m". */
function duration(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 100) return mins % 60 ? `${h}h ${mins % 60}m` : `${h}h`;
  return `${h}h`;
}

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

/** A project's row, with the other computers it was also worked on. */
type Project = ProjectStat & { computers?: string[] };

/**
 * Add what the other connected computers recorded. Projects are matched by
 * folder name (the same project sits at a different path on a Mac), and a
 * conversation both computers have (a synced project) counts once.
 */
function combine(
  rows: HistoryRow[],
  stats: ProjectStat[],
  peers: PeerUsage[],
  since: string,
): { rows: HistoryRow[]; stats: Project[] } {
  if (!peers.length) return { rows, stats };
  const seen = new Set<string>();
  const byName = new Map<string, Project>();
  const out: Project[] = stats.map((p) => ({ ...p, sessions: [...p.sessions] }));
  for (const p of out) {
    for (const s of p.sessions) seen.add(s.id);
    if (!byName.has(nameOf(p.cwd).toLowerCase())) byName.set(nameOf(p.cwd).toLowerCase(), p);
  }
  const allRows = [...rows];
  for (const peer of peers) {
    const fresh = new Set<string>();
    const place = new Map<string, string>();
    for (const remote of peer.stats) {
      const added = remote.sessions.filter((s) => !seen.has(s.id));
      for (const s of added) fresh.add(s.id);
      const name = nameOf(remote.cwd).toLowerCase();
      let target = byName.get(name);
      place.set(keyOf(remote.cwd), target ? target.cwd : remote.cwd);
      if (!added.length) continue;
      if (!target) {
        target = { ...remote, exists: false, cost: 0, output: 0, active: 0, first: 0, last: 0, desktop: 0, sessions: [], computers: [] };
        out.push(target);
        byName.set(name, target);
        place.set(keyOf(remote.cwd), remote.cwd);
      }
      if (!target.computers?.includes(peer.name)) target.computers = [...(target.computers ?? []), peer.name];
      for (const s of added) {
        target.sessions.push(s);
        target.cost += s.cost;
        target.output += s.output;
        target.active += s.active;
        target.first = target.first ? Math.min(target.first, s.first) : s.first;
        target.last = Math.max(target.last, s.last);
        if (s.source === "desktop") target.desktop++;
      }
    }
    for (const r of peer.rows) {
      if (!fresh.has(r.session) || r.hour < since) continue;
      allRows.push({ cwd: place.get(keyOf(r.cwd)) ?? r.cwd, hour: r.hour, model: r.model, cost: r.cost, output: r.output });
    }
    for (const id of fresh) seen.add(id);
  }
  out.sort((a, b) => b.last - a.last);
  return { rows: allRows, stats: out };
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
  /** The other computers whose figures are counted in. */
  private peers: PeerUsage[] = [];
  private peersAt = 0;

  constructor(private host: DashboardHost) {
    try {
      const saved = localStorage.getItem("dashDays");
      this.days = saved !== null && RANGES.some(([d]) => String(d) === saved) ? Number(saved) : 30;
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
      b.title = days ? `Last ${days} days` : "Everything Claude has recorded";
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
    this.host.show(id, title, this.days ? `last ${this.days} days` : "all time", body, tools, cwd);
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
    const since = this.days ? new Date(Date.now() - (this.days + 1) * 86_400_000).toISOString().slice(0, 13) : "";
    const folders = cwd ? [cwd] : this.host.projects();
    const [localRows, plan, localStats, sessions, peers] = await Promise.all([
      backend.usageHistory(since).catch(() => [] as HistoryRow[]),
      backend.planUsage().catch(() => null as PlanUsage | null),
      backend.projectStats().catch(() => [] as ProjectStat[]),
      Promise.all(
        folders.map((f) =>
          backend
            .listSessions(f)
            .then((list) => list.map((s) => ({ cwd: f, session: s })))
            .catch(() => []),
        ),
      ).then((lists) => lists.flat()),
      // The other computers are asked again at most every 2 minutes.
      Date.now() - this.peersAt < 120_000
        ? Promise.resolve(this.peers)
        : backend.usagePeers().then((list) => {
            this.peersAt = Date.now();
            return list;
          }).catch(() => this.peers),
    ]);
    if (!this.host.showing(id)) return;
    const { rows, stats } = combine(localRows, localStats, peers, since);
    this.peers = peers;
    const mine = cwd ? rows.filter((r) => keyOf(r.cwd) === keyOf(cwd)) : rows;
    const scroller = body.parentElement;
    const scroll = scroller?.scrollTop ?? 0;
    const projects = cwd ? stats.filter((p) => keyOf(p.cwd) === keyOf(cwd)) : stats;
    body.replaceChildren(...this.render(mine, plan, sessions, cwd, projects));
    if (scroller) scroller.scrollTop = scroll;
  }

  private render(
    rows: HistoryRow[],
    plan: PlanUsage | null,
    sessions: { cwd: string; session: SessionInfo }[],
    cwd: string | null,
    projects: Project[],
  ): HTMLElement[] {
    const perSession = new Map<string, SessionStat>();
    for (const p of projects) for (const s of p.sessions) perSession.set(s.id, s);
    // Days in local time, oldest first. "All" starts at the first recorded hour.
    let span = this.days;
    if (!span) {
      const first = rows.reduce((min, r) => (r.hour < min ? r.hour : min), "9999");
      const firstMs = first === "9999" ? Date.now() : new Date(`${first}:00:00Z`).getTime();
      span = Math.min(730, Math.max(7, Math.ceil((Date.now() - firstMs) / 86_400_000) + 1));
    }
    const days: { key: string; date: Date; cost: number; output: number; top: Map<string, number> }[] = [];
    const index = new Map<string, number>();
    const today = new Date();
    for (let i = span - 1; i >= 0; i--) {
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
    const active = days.filter((d) => d.cost > 0).length;
    const todayCost = days[days.length - 1].cost;

    const out: HTMLElement[] = [];

    // ---- which computers are counted
    const counted = this.peers.filter((p) => p.stats.length);
    if (counted.length) {
      const note = node("p", "dash-note dash-computers");
      const parts = counted.map((p) => (p.online ? p.name : `${p.name} (as of ${ago(p.at)})`));
      note.textContent = `All your computers: this one, ${parts.join(", ")}`;
      note.title = "Connected computers send their figures. A computer that is away counts with the last figures it sent.";
      out.push(note);
    }

    // ---- headline figures
    const tiles = node("div", "dash-tiles");
    const tile = (label: string, value: string, hint: string) => {
      const t = node("div", "dash-tile");
      t.append(node("span", "", label), node("b", "", value), node("small", "", hint));
      tiles.append(t);
    };
    const range = this.days ? `last ${this.days} days` : "all time";
    tile("COST", money(total), range);
    tile("TODAY", money(todayCost), active ? `${money(total / active)} on an active day` : "no usage yet");
    // Time worked: conversations active in the period (their whole working time).
    const inRange = projects.flatMap((p) => p.sessions).filter((s) => s.last >= start);
    const worked = inRange.reduce((n, s) => n + s.active, 0);
    tile("TIME WORKED", duration(worked), `${inRange.length} conversations · ${range}`);
    tile("OUTPUT", tokens(output), "tokens written by Claude");
    const allCost = projects.reduce((n, p) => n + p.cost, 0);
    const allTime = projects.reduce((n, p) => n + p.active, 0);
    const allSessions = projects.reduce((n, p) => n + p.sessions.length, 0);
    const fromApp = projects.reduce((n, p) => n + p.desktop, 0);
    tile(
      "ALL TIME",
      money(allCost),
      `${duration(allTime)} · ${allSessions} conversations${fromApp ? ` · ${fromApp} from the Claude app` : ""}`,
    );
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
    // ---- every project, all time: cost, time worked, conversations
    if (!cwd && projects.length) {
      const card = node("section", "dash-card wide");
      card.append(node("h3", "", `ALL PROJECTS · ALL TIME  ${projects.length}`));
      const head = node("div", "dash-proj head");
      for (const label of ["PROJECT", "COST", "TIME WORKED", "CONVERSATIONS", "LAST USED"]) head.append(node("span", "", label));
      card.append(head);
      const maxCost = Math.max(...projects.map((p) => p.cost), 0.0001);
      for (const p of [...projects].sort((a, b) => b.cost - a.cost)) {
        const row = node("button", `dash-proj${p.exists ? "" : " gone"}`);
        row.type = "button";
        row.title = `${p.cwd}${p.exists ? "" : "\n(folder no longer exists)"}\nFirst used ${new Date(p.first).toLocaleDateString()}\nClick for this project's dashboard`;
        const name = node("span", "name");
        const bar = node("i");
        bar.style.width = `${(p.cost / maxCost) * 100}%`;
        name.append(node("b", "", nameOf(p.cwd)), bar);
        if (p.computers?.length) {
          const where = node("small", "dash-where", p.exists ? `+ ${p.computers.join(", ")}` : p.computers.join(", "));
          name.querySelector("b")?.append(where);
        }
        row.append(
          name,
          node("span", "", money(p.cost)),
          node("span", "", duration(p.active)),
          node("span", "", `${p.sessions.length}${p.desktop ? ` · ${p.desktop} app` : ""}`),
          node("span", "", ago(p.last)),
        );
        if (p.exists) row.addEventListener("click", () => void this.open(p.cwd));
        if (!p.exists && p.computers?.length) row.classList.add("elsewhere");
        card.append(row);
      }
      out.push(card);
    }
    if (cwd && projects[0]) {
      const p = projects[0];
      const card = node("section", "dash-card");
      card.append(node("h3", "", "THIS PROJECT · ALL TIME"));
      const facts: [string, string][] = [
        ["Cost", money(p.cost)],
        ["Time worked", duration(p.active)],
        ["Conversations", String(p.sessions.length)],
        ["From the Claude app", String(p.desktop)],
        ["Output tokens", tokens(p.output)],
        ["First used", new Date(p.first).toLocaleDateString()],
      ];
      for (const [label, value] of facts) {
        const row = node("div", "dash-fact");
        row.append(node("span", "", label), node("b", "", value));
        card.append(row);
      }
      out.push(card);
    }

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
    const latest = [...sessions].sort((a, b) => b.session.modified - a.session.modified).slice(0, cwd ? 30 : 12);
    if (!latest.length) list.append(node("p", "dash-note", "No conversations yet."));
    for (const { cwd: folder, session } of latest) {
      const stat = perSession.get(session.id);
      const b = node("button", "dash-sess");
      b.type = "button";
      b.title =
        `${session.title}\n${folder}\n` +
        (session.source === "desktop" ? "Started in the Claude app\n" : "") +
        "Click to open";
      const title = node("b", "", session.title);
      if (session.source === "desktop") title.prepend(node("em", "sess-tag", "APP"));
      b.append(
        title,
        node("span", "", cwd ? `${session.prompts} prompts` : nameOf(folder)),
        node("span", "num", stat ? duration(stat.active) : ""),
        node("span", "num", stat ? money(stat.cost) : ""),
        node("small", "", ago(session.modified)),
      );
      b.addEventListener("click", () => this.host.resume(folder, session));
      b.addEventListener("contextmenu", (event) =>
        showMenu(event, [
          { label: "Open", action: () => this.host.resume(folder, session) },
          { label: "Preview", action: () => this.host.preview(folder, session) },
        ]),
      );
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
    const bars = node("div", `dash-bars${days.length > 120 ? " dense" : ""}`);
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
