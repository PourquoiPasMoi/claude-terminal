import { glyphHTML, hasGlyph } from "./icons";
import "github-markdown-css/github-markdown-dark.css";
import "./repo.css";
import type { Backend, GhEntry, GhRepo, LocalEntry, LocalOverview } from "./backend";

/**
 * The LOCAL and GITHUB views of a terminal pane: the project's repository
 * laid out like its page on github.com. Local reads the working copy with
 * git; GitHub reads the real repository with the account that owns it.
 * Both share one layout, so the two are easy to compare.
 */

export type RepoMode = "local" | "github";

export interface RepoHost {
  backend: Backend;
  /** Open a file of the working copy in the viewer. */
  openFile(path: string): void;
  /** Show text (a file as it is on GitHub) in the viewer. */
  showText(title: string, path: string, text: string, meta: string): void;
}

type Row = {
  name: string;
  path: string;
  kind: string;
  message: string;
  /** ms since 1970, 0 = unknown */
  when: number;
  state?: string;
  full?: string;
};

const LIVE_MS = 60_000;
const BUSY_MS = 15_000;

const LANG_COLORS: Record<string, string> = {
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Rust: "#dea584",
  CSS: "#563d7c",
  HTML: "#e34c26",
  Python: "#3572A5",
  Shell: "#89e051",
  PowerShell: "#012456",
  Swift: "#F05138",
  Go: "#00ADD8",
  "C#": "#178600",
  "C++": "#f34b7d",
  C: "#555555",
  Java: "#b07219",
  Kotlin: "#A97BFF",
  Vue: "#41b883",
  SCSS: "#c6538c",
  Dart: "#00B4AB",
  Ruby: "#701516",
  PHP: "#4F5D95",
  NSIS: "#cccccc",
  Dockerfile: "#384d54",
  MDX: "#fcb32c",
  GLSL: "#5686a5",
};

const SVG = {
  folder: '<svg viewBox="0 0 16 16"><path d="M1.75 2.5h4l1.5 1.5h7a.75.75 0 0 1 .75.75v8.5a.75.75 0 0 1-.75.75H1.75A.75.75 0 0 1 1 13.25V3.25a.75.75 0 0 1 .75-.75z"/></svg>',
  file: '<svg viewBox="0 0 16 16"><path class="line" d="M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3"/></svg>',
  branch:
    '<svg viewBox="0 0 16 16"><path class="line" d="M4.5 3v10M4.5 9c0-2 7-1 7-4.5M4.5 3a1.5 1.5 0 1 0 0 .01M11.5 4.5a1.5 1.5 0 1 0 0 .01M4.5 13a1.5 1.5 0 1 0 0 .01"/></svg>',
  tag: '<svg viewBox="0 0 16 16"><path class="line" d="M1.75 1.75h5.5l7 7-5.5 5.5-7-7zM5 5h.01"/></svg>',
  history: '<svg viewBox="0 0 16 16"><path class="line" d="M1.75 8a6.25 6.25 0 1 0 1.8-4.4M1.5 2v3h3M8 4.5V8l2.5 1.5"/></svg>',
  star: '<svg viewBox="0 0 16 16"><path class="line" d="M8 1.5l1.9 4 4.35.5-3.2 3 .85 4.3L8 11.2l-3.9 2.1.85-4.3-3.2-3 4.35-.5z"/></svg>',
  fork: '<svg viewBox="0 0 16 16"><path class="line" d="M4.5 3.5v2c0 1.5 7 1.5 7 0v-2M8 7v5.5M4.5 2a1.5 1.5 0 1 0 0 .01M11.5 2a1.5 1.5 0 1 0 0 .01M8 13.5a1.5 1.5 0 1 0 0 .01"/></svg>',
  eye: '<svg viewBox="0 0 16 16"><path class="line" d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5zM8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>',
  book: '<svg viewBox="0 0 16 16"><path class="line" d="M1.75 2.5h4a2.25 2.25 0 0 1 2.25 2.25v9a1.5 1.5 0 0 0-1.5-1.5h-4.75zM14.25 2.5h-4A2.25 2.25 0 0 0 8 4.75v9a1.5 1.5 0 0 1 1.5-1.5h4.75z"/></svg>',
  link: '<svg viewBox="0 0 16 16"><path class="line" d="M7 9a3 3 0 0 0 4.2 0l2.3-2.3a3 3 0 0 0-4.2-4.2L8.5 3.3M9 7a3 3 0 0 0-4.2 0L2.5 9.3a3 3 0 0 0 4.2 4.2l.8-.8"/></svg>',
  up: '<svg viewBox="0 0 16 16"><path class="line" d="M8 13V3M4 7l4-4 4 4"/></svg>',
  down: '<svg viewBox="0 0 16 16"><path class="line" d="M8 3v10M4 9l4 4 4-4"/></svg>',
  refresh: '<svg viewBox="0 0 16 16"><path class="line" d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M12 1.5v3h-3"/></svg>',
  external: '<svg viewBox="0 0 16 16"><path class="line" d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5v4H2.5V4h4"/></svg>',
  play: '<svg viewBox="0 0 16 16"><path class="line" d="M8 1.75a6.25 6.25 0 1 0 0 12.5 6.25 6.25 0 0 0 0-12.5zM6.5 5.5v5l4-2.5z"/></svg>',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function svg(name: keyof typeof SVG): HTMLElement {
  const i = el("i", "repo-ico");
  const key = name === "folder" ? "local" : name;
  i.innerHTML = hasGlyph(key) ? glyphHTML(key, 16) : SVG[name];
  return i;
}

/** "3 minutes ago", "last week", "on 4 Nov" – the way GitHub says it. */
export function ago(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "1 minute ago" : `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "yesterday";
  if (d < 7) return `${d} days ago`;
  if (d < 14) return "last week";
  if (d < 31) return `${Math.round(d / 7)} weeks ago`;
  if (d < 60) return "last month";
  if (d < 365) return `${Math.round(d / 30)} months ago`;
  return new Date(ms).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0);
const firstLine = (text: string) => text.split("\n")[0];
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Keep only harmless markup from rendered markdown (GitHub's own output is already clean). */
function clean(html: string): DocumentFragment {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, iframe, object, embed, form, link, meta, base").forEach((n) => n.remove());
  doc.querySelectorAll("*").forEach((n) => {
    for (const attr of [...n.attributes]) {
      const value = attr.value.trim().toLowerCase();
      if (attr.name.startsWith("on") || ((attr.name === "href" || attr.name === "src") && value.startsWith("javascript:"))) {
        n.removeAttribute(attr.name);
      }
    }
  });
  const frag = document.createDocumentFragment();
  frag.append(...doc.body.childNodes);
  return frag;
}

export class RepoView {
  readonly el: HTMLElement;
  private mode: RepoMode = "local";
  private cwd = "";
  private path = "";
  private gh: GhRepo | null = null;
  private ghError = "";
  private local: LocalOverview | null = null;
  private localError = "";
  private rows: Row[] | null = null;
  private rowsError = "";
  private readme: { html: string; source: "github" | "local" } | null = null;
  /** In the GitHub view: show the local README instead of the published one. */
  private readmeLocal = false;
  private loading = false;
  private timer = 0;
  private stamp = "";
  private shown = false;

  constructor(private host: RepoHost) {
    this.el = el("div", "repo-page");
    this.el.tabIndex = -1;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.shown) this.schedule(500);
    });
  }

  /** Show the view of `cwd` in `mode`. */
  open(cwd: string, mode: RepoMode): void {
    const moved = cwd !== this.cwd;
    if (moved) {
      this.cwd = cwd;
      this.gh = null;
      this.local = null;
      this.ghError = "";
      this.localError = "";
      this.path = "";
    }
    if (moved || mode !== this.mode) {
      this.mode = mode;
      this.rows = null;
      this.readme = null;
      this.path = moved ? "" : this.path;
    }
    this.shown = true;
    this.draw();
    void this.load(true);
  }

  hide(): void {
    this.shown = false;
    window.clearTimeout(this.timer);
  }

  private schedule(ms: number): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.load(false), ms);
  }

  /** Read everything again; draw only when something changed. */
  private async load(full: boolean, again = false): Promise<void> {
    if (!this.shown || this.loading) return;
    if (document.hidden && !full) {
      this.schedule(LIVE_MS);
      return;
    }
    const { backend } = this.host;
    const cwd = this.cwd;
    const mode = this.mode;
    const path = this.path;
    this.loading = true;
    this.el.classList.add("repo-loading");
    try {
      const jobs: Promise<unknown>[] = [];
      // The GitHub side is wanted by both views (Local compares against it).
      jobs.push(
        backend.githubRepo(cwd, again).then(
          (r) => {
            this.gh = r;
            this.ghError = "";
          },
          (e) => {
            this.gh = null;
            this.ghError = String(e);
          },
        ),
      );
      jobs.push(
        backend.gitOverview(cwd).then(
          (o) => {
            this.local = o;
            this.localError = "";
          },
          (e) => {
            this.local = null;
            this.localError = String(e);
          },
        ),
      );
      jobs.push(
        (mode === "github"
          ? backend.githubTree(cwd, path).then((list) => list.map(fromGh))
          : backend.gitTree(cwd, path).then((list) => list.map(fromLocal))
        ).then(
          (rows) => {
            this.rows = rows;
            this.rowsError = "";
          },
          (e) => {
            this.rows = [];
            this.rowsError = String(e);
          },
        ),
      );
      await Promise.all(jobs);
      if (cwd !== this.cwd || mode !== this.mode || path !== this.path) return;
      await this.loadReadme(full);
    } finally {
      this.loading = false;
      this.el.classList.remove("repo-loading");
    }
    const stamp = JSON.stringify([this.gh, this.ghError, this.local, this.localError, this.rows, this.rowsError, this.readme?.html.length]);
    if (stamp !== this.stamp || full) {
      this.stamp = stamp;
      this.draw();
    }
    const busy = this.gh?.runs.some((r) => r.status !== "completed");
    this.schedule(busy ? BUSY_MS : LIVE_MS);
  }

  private async loadReadme(full: boolean): Promise<void> {
    const { backend } = this.host;
    const wantLocal = this.mode === "local" || this.readmeLocal || !this.gh;
    if (!full && this.readme && this.readme.source === (wantLocal ? "local" : "github") && !wantLocal) {
      // The published README: its ETag makes asking again cheap.
    }
    try {
      if (!wantLocal) {
        const html = await backend.githubReadme(this.cwd);
        this.readme = { html, source: "github" };
        return;
      }
      const file = this.local?.readme;
      if (!file) {
        this.readme = { html: "", source: "local" };
        return;
      }
      const view = await backend.readFile(file);
      const text = view.kind === "text" ? view.text : "";
      let html: string;
      try {
        html = await backend.githubRender(this.cwd, text);
      } catch {
        // Offline: the plain text, still readable.
        const pre = el("pre");
        pre.textContent = text;
        html = pre.outerHTML;
      }
      this.readme = { html, source: "local" };
    } catch (e) {
      this.readme = { html: `<p>${String(e).replace(/</g, "&lt;")}</p>`, source: wantLocal ? "local" : "github" };
    }
  }

  // ---- drawing --------------------------------------------------------------------------

  private draw(): void {
    const scroll = this.el.scrollTop;
    const page = el("div", "repo-wrap");
    page.append(this.header());
    const grid = el("div", "repo-grid");
    const main = el("div", "repo-main");
    const side = el("aside", "repo-side");
    main.append(this.branchBar(), this.files(), this.readmeCard());
    if (this.mode === "github") this.githubSide(side);
    else this.localSide(side);
    grid.append(main, side);
    page.append(grid);
    this.el.replaceChildren(page);
    this.el.scrollTop = scroll;
  }

  private header(): HTMLElement {
    const head = el("header", "repo-head");
    const title = el("div", "repo-title");
    const gh = this.gh;
    const local = this.local;
    if (gh?.ownerAvatar) {
      const img = el("img", "repo-avatar");
      img.src = gh.ownerAvatar;
      img.alt = "";
      title.append(img);
    }
    const name = el("span", "repo-name");
    if (gh) {
      const owner = el("span", "repo-owner", `${gh.owner} / `);
      name.append(owner, el("b", "", gh.name));
    } else {
      name.append(el("b", "", local?.name ?? this.cwd.split(/[\\/]/).pop() ?? ""));
    }
    title.append(name);
    if (this.mode === "github" && gh) {
      title.append(el("span", "repo-pill", gh.repo.private ? "Private" : "Public"));
      if (gh.repo.archived) title.append(el("span", "repo-pill warn", "Archived"));
    } else if (this.mode === "local") {
      title.append(el("span", "repo-pill", "On this computer"));
    }
    head.append(title);

    const right = el("div", "repo-head-right");
    // Which account this repository belongs to.
    if (gh) {
      const acct = el("span", "repo-account");
      acct.title = gh.account ? `Read with the GitHub account ${gh.account}` : "Read without signing in (public repository)";
      acct.append(svg("link"), document.createTextNode(gh.account ?? "not signed in"));
      right.append(acct);
    } else if (this.ghError === "local-only") {
      right.append(el("span", "repo-account none", "Not on GitHub"));
    } else if (this.ghError) {
      const bad = el("span", "repo-account none", "GitHub unavailable");
      bad.title = this.ghError;
      right.append(bad);
    }
    if (gh && this.mode === "github") {
      const stat = (icon: keyof typeof SVG, label: string, n: number) => {
        const s = el("span", "repo-stat");
        s.append(svg(icon), document.createTextNode(label), el("b", "", String(n)));
        return s;
      };
      right.append(
        stat("eye", "Watch", gh.repo.subscribers_count),
        stat("fork", "Fork", gh.repo.forks_count),
        stat("star", "Star", gh.repo.stargazers_count),
      );
    }
    const again = el("button", "repo-btn icon");
    again.type = "button";
    again.title = "Read again";
    again.append(svg("refresh"));
    again.addEventListener("click", () => void this.load(true, true));
    right.append(again);
    if (gh) {
      const web = el("button", "repo-btn");
      web.type = "button";
      web.append(svg("external"), document.createTextNode("Open on GitHub"));
      web.addEventListener("click", () => void this.host.backend.openUrl(gh.repo.html_url));
      right.append(web);
    }
    head.append(right);
    return head;
  }

  private branchBar(): HTMLElement {
    const bar = el("div", "repo-bar");
    const gh = this.gh;
    const local = this.local;
    const branch = el("span", "repo-branch");
    branch.append(svg("branch"), document.createTextNode(this.mode === "github" ? (gh?.repo.default_branch ?? "") : (local?.branch ?? "")));
    bar.append(branch);
    const counts = this.mode === "github" ? gh?.counts : local;
    if (counts) {
      const meta = (icon: keyof typeof SVG, n: number, one: string) => {
        const m = el("span", "repo-meta");
        m.append(svg(icon), el("b", "", n.toLocaleString()), document.createTextNode(` ${n === 1 ? one : `${one}es`.replace("Tages", "Tags").replace("Branches", "Branches")}`));
        return m;
      };
      const b = meta("branch", counts.branches, "Branch");
      const t = el("span", "repo-meta");
      t.append(svg("tag"), el("b", "", counts.tags.toLocaleString()), document.createTextNode(counts.tags === 1 ? " Tag" : " Tags"));
      bar.append(b, t);
    }
    if (this.path) {
      const crumbs = el("span", "repo-crumbs");
      const parts = this.path.split("/");
      const root = el("button", "repo-crumb", gh?.name ?? local?.name ?? "root");
      root.type = "button";
      root.addEventListener("click", () => this.go(""));
      crumbs.append(root);
      parts.forEach((part, i) => {
        crumbs.append(document.createTextNode(" / "));
        const at = parts.slice(0, i + 1).join("/");
        const c = el("button", "repo-crumb", part);
        c.type = "button";
        if (i === parts.length - 1) c.disabled = true;
        else c.addEventListener("click", () => this.go(at));
        crumbs.append(c);
      });
      bar.append(crumbs);
    }
    if (this.mode === "local" && local) {
      const sync = el("span", "repo-sync");
      if (!local.upstream) sync.textContent = "Not pushed anywhere yet";
      else if (!local.ahead && !local.behind) sync.textContent = "Up to date with GitHub";
      else {
        if (local.ahead) {
          const a = el("span", "repo-ahead");
          a.append(svg("up"), document.createTextNode(`${local.ahead} to push`));
          sync.append(a);
        }
        if (local.behind) {
          const b = el("span", "repo-behind");
          b.append(svg("down"), document.createTextNode(`${local.behind} to pull`));
          sync.append(b);
        }
      }
      sync.title = local.upstream ? `Compared with ${local.upstream} (as of the last fetch)` : "";
      bar.append(sync);
    }
    return bar;
  }

  private go(path: string): void {
    this.path = path;
    this.rows = null;
    this.draw();
    void this.load(true);
  }

  private files(): HTMLElement {
    const box = el("section", "repo-files");
    // The latest commit, on top of the list as on GitHub.
    const top = el("div", "repo-commit");
    const gh = this.gh;
    const local = this.local;
    if (this.mode === "github" && gh?.latest) {
      const c = gh.latest;
      if (c.avatar) {
        const img = el("img", "repo-avatar sm");
        img.src = c.avatar;
        img.alt = "";
        top.append(img);
      }
      top.append(el("b", "", c.author ?? ""), el("span", "repo-commit-msg", firstLine(c.message)));
      const right = el("span", "repo-commit-right");
      right.append(el("code", "", c.sha.slice(0, 7)), document.createTextNode(` · ${ago(time(c.date))}`));
      const hist = el("span", "repo-meta");
      hist.append(svg("history"), el("b", "", gh.counts.commits.toLocaleString()), document.createTextNode(" Commits"));
      right.append(hist);
      top.append(right);
      top.addEventListener("click", () => void this.host.backend.openUrl(c.url));
      top.classList.add("link");
    } else if (this.mode === "local" && local?.recent[0]) {
      const c = local.recent[0];
      top.append(el("b", "", c.author), el("span", "repo-commit-msg", c.message));
      const right = el("span", "repo-commit-right");
      right.append(el("code", "", c.sha), document.createTextNode(` · ${ago(c.date * 1000)}`));
      const hist = el("span", "repo-meta");
      hist.append(svg("history"), el("b", "", local.commits.toLocaleString()), document.createTextNode(" Commits"));
      right.append(hist);
      top.append(right);
    } else {
      top.append(el("span", "repo-dim", this.loading || !this.rows ? "Reading…" : ""));
    }
    box.append(top);

    if (this.path) {
      const up = el("button", "repo-row up");
      up.type = "button";
      up.append(svg("folder"), el("span", "repo-row-name", ".."));
      up.addEventListener("click", () => this.go(this.path.split("/").slice(0, -1).join("/")));
      box.append(up);
    }
    if (!this.rows) {
      box.append(el("div", "repo-empty", "Reading…"));
      return box;
    }
    if (this.rowsError) {
      box.append(el("div", "repo-empty", this.explain(this.rowsError)));
      return box;
    }
    if (!this.rows.length) box.append(el("div", "repo-empty", "This folder is empty."));
    for (const row of this.rows) {
      const r = el("button", `repo-row${row.kind === "dir" ? " dir" : ""}`);
      r.type = "button";
      const name = el("span", "repo-row-name", row.name);
      r.append(svg(row.kind === "dir" ? "folder" : "file"), name);
      if (row.state) {
        const tag = el("span", `repo-state ${row.state}`, row.state === "new" ? "new" : "changed");
        tag.title = row.state === "new" ? "Not committed yet" : "Has changes that are not committed";
        name.append(tag);
      }
      r.append(el("span", "repo-row-msg", row.message), el("span", "repo-row-when", ago(row.when)));
      r.addEventListener("click", () => this.openRow(row));
      box.append(r);
    }
    return box;
  }

  private openRow(row: Row): void {
    if (row.kind === "dir") {
      this.go(row.path);
      return;
    }
    if (this.mode === "local") {
      if (row.full) this.host.openFile(row.full);
      return;
    }
    const gh = this.gh;
    void this.host.backend.githubFile(this.cwd, row.path).then(
      (text) => this.host.showText(row.name, row.path, text, `On GitHub · ${gh?.repo.full_name ?? ""} · ${gh?.repo.default_branch ?? ""}`),
      (e) => this.host.showText(row.name, row.path, String(e), "GitHub"),
    );
  }

  private readmeCard(): HTMLElement {
    const card = el("section", "repo-readme");
    const head = el("div", "repo-readme-head");
    const label = el("span", "repo-readme-tab");
    label.append(svg("book"), document.createTextNode("README"));
    head.append(label);
    if (this.mode === "github" && this.gh) {
      const seg = el("div", "repo-seg");
      const make = (text: string, local: boolean, tip: string) => {
        const b = el("button", "", text);
        b.type = "button";
        b.title = tip;
        b.setAttribute("aria-pressed", String(this.readmeLocal === local));
        b.addEventListener("click", () => {
          if (this.readmeLocal === local) return;
          this.readmeLocal = local;
          this.readme = null;
          this.draw();
          void this.loadReadme(true).then(() => this.draw());
        });
        return b;
      };
      seg.append(
        make("Published", false, "The README on GitHub now"),
        make("Your copy", true, "Your local README, drawn exactly as GitHub will show it once pushed"),
      );
      head.append(seg);
    } else if (this.mode === "local") {
      head.append(el("span", "repo-dim", "Drawn as GitHub shows it"));
    }
    card.append(head);
    const body = el("article", "markdown-body repo-md");
    if (!this.readme) {
      body.append(el("p", "repo-dim", "Reading…"));
    } else if (!this.readme.html) {
      body.append(el("p", "repo-dim", "No README yet. Ask Claude to write one."));
    } else {
      body.append(clean(this.readme.html));
      this.fixLinks(body, this.readme.source);
    }
    card.append(body);
    return card;
  }

  /** Images and links of the README: relative ones point into the repository. */
  private fixLinks(body: HTMLElement, source: "github" | "local"): void {
    const gh = this.gh;
    const branch = gh?.repo.default_branch ?? "main";
    const absolute = (url: string) => /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//") || url.startsWith("#");
    body.querySelectorAll<HTMLImageElement>("img[src]").forEach((img) => {
      const src = img.getAttribute("src") ?? "";
      if (absolute(src)) return;
      const rel = src.replace(/^\.?\//, "");
      if (source === "local" && this.local) {
        const full = `${this.local.root}/${rel}`;
        img.removeAttribute("src");
        void this.host.backend
          .readFile(full)
          .then((v) => {
            if (v.kind === "image") img.src = v.data;
          })
          .catch(() => {});
      } else if (gh) {
        img.src = `https://raw.githubusercontent.com/${gh.owner}/${gh.name}/${branch}/${rel}`;
      }
    });
    body.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
      const href = a.getAttribute("href") ?? "";
      a.addEventListener("click", (event) => {
        event.preventDefault();
        if (href.startsWith("#")) {
          const id = decodeURIComponent(href.slice(1));
          body.querySelector(`[id="user-content-${CSS.escape(id)}"], [id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth" });
          return;
        }
        let url = href;
        if (!absolute(href) && gh) url = `${gh.repo.html_url}/blob/${branch}/${href.replace(/^\.?\//, "")}`;
        if (url.startsWith("https://")) void this.host.backend.openUrl(url);
      });
    });
  }

  private card(title: string, extra?: HTMLElement): HTMLElement {
    const c = el("section", "repo-card");
    const h = el("h3", "", title);
    if (extra) h.append(extra);
    c.append(h);
    return c;
  }

  private githubSide(side: HTMLElement): void {
    const gh = this.gh;
    if (!gh) {
      const c = this.card("GitHub");
      c.append(el("p", "repo-dim", this.ghError ? this.explain(this.ghError) : "Reading…"));
      side.append(c);
      return;
    }
    const about = this.card("About");
    about.append(el("p", "repo-about", gh.repo.description || "No description."));
    if (gh.repo.homepage) {
      const link = el("button", "repo-link");
      link.type = "button";
      link.append(svg("link"), document.createTextNode(gh.repo.homepage.replace(/^https?:\/\//, "")));
      link.addEventListener("click", () => void this.host.backend.openUrl(gh.repo.homepage!));
      about.append(link);
    }
    if (gh.repo.topics?.length) {
      const topics = el("div", "repo-topics");
      for (const t of gh.repo.topics) topics.append(el("span", "repo-topic", t));
      about.append(topics);
    }
    const facts = el("ul", "repo-facts");
    const fact = (icon: keyof typeof SVG, text: string) => {
      const li = el("li");
      li.append(svg(icon), document.createTextNode(text));
      facts.append(li);
    };
    if (gh.repo.license) fact("book", gh.repo.license.name);
    fact("star", plural(gh.repo.stargazers_count, "star"));
    fact("eye", `${gh.repo.subscribers_count.toLocaleString()} watching`);
    fact("fork", plural(gh.repo.forks_count, "fork"));
    if (gh.repo.pushed_at) fact("history", `Last push ${ago(time(gh.repo.pushed_at))}`);
    about.append(facts);
    side.append(about);

    const rel = this.card("Releases", el("span", "repo-count", String(gh.counts.releases)));
    if (gh.release) {
      const r = gh.release;
      const row = el("button", "repo-release");
      row.type = "button";
      row.append(svg("tag"), el("b", "", r.name || r.tag_name), el("span", "repo-latest", r.prerelease ? "Pre-release" : "Latest"));
      row.append(el("small", "", ago(time(r.published_at))));
      row.addEventListener("click", () => void this.host.backend.openUrl(r.html_url));
      rel.append(row);
    } else rel.append(el("p", "repo-dim", "No releases published"));
    side.append(rel);

    if (gh.runs.length) {
      const runs = this.card("Actions");
      for (const run of gh.runs) {
        const row = el("button", "repo-run");
        row.type = "button";
        const state = run.status !== "completed" ? "running" : run.conclusion === "success" ? "ok" : run.conclusion === "cancelled" || run.conclusion === "skipped" ? "off" : "bad";
        const dot = el("i", `repo-run-dot ${state}`);
        dot.title = run.status !== "completed" ? run.status.replace("_", " ") : (run.conclusion ?? "");
        const text = el("span", "repo-run-text");
        text.append(el("b", "", run.title || run.name), el("small", "", `${run.name} · ${run.branch} · ${ago(time(run.updated))}`));
        row.append(dot, text);
        row.addEventListener("click", () => void this.host.backend.openUrl(run.url));
        runs.append(row);
      }
      side.append(runs);
    }

    const langs = Object.entries(gh.languages);
    if (langs.length) {
      const total = langs.reduce((n, [, v]) => n + v, 0) || 1;
      const card = this.card("Languages");
      const bar = el("div", "repo-langbar");
      const list = el("ul", "repo-langs");
      for (const [name, bytes] of langs) {
        const pct = (bytes / total) * 100;
        if (pct < 0.1) continue;
        const color = LANG_COLORS[name] ?? "#8b949e";
        const seg = el("span");
        seg.style.width = `${pct}%`;
        seg.style.background = color;
        seg.title = `${name} ${pct.toFixed(1)}%`;
        bar.append(seg);
        const li = el("li");
        const dot = el("i");
        dot.style.background = color;
        li.append(dot, el("b", "", name), el("span", "", `${pct.toFixed(1)}%`));
        list.append(li);
      }
      card.append(bar, list);
      side.append(card);
    }

    if (gh.contributors.length) {
      const card = this.card("Contributors", el("span", "repo-count", String(gh.contributors.length)));
      const list = el("div", "repo-people");
      for (const p of gh.contributors) {
        const b = el("button", "repo-person");
        b.type = "button";
        b.title = `${p.login} · ${plural(p.contributions, "commit")}`;
        const img = el("img", "repo-avatar");
        img.src = p.avatar_url;
        img.alt = p.login;
        b.append(img);
        if (gh.contributors.length === 1) b.append(el("span", "", p.login));
        b.addEventListener("click", () => void this.host.backend.openUrl(p.html_url));
        list.append(b);
      }
      card.append(list);
      side.append(card);
    }
  }

  private localSide(side: HTMLElement): void {
    const local = this.local;
    if (!local) {
      const c = this.card("This folder");
      c.append(el("p", "repo-dim", this.localError ? this.explain(this.localError) : "Reading…"));
      side.append(c);
      return;
    }
    const where = this.card("Where it lives");
    const facts = el("ul", "repo-facts");
    const fact = (icon: keyof typeof SVG, text: string, tip = "") => {
      const li = el("li");
      li.append(svg(icon), document.createTextNode(text));
      if (tip) li.title = tip;
      facts.append(li);
    };
    fact("folder", local.root, local.root);
    if (local.remote) fact("link", local.remote.replace(/^https?:\/\//, "").replace(/\.git$/, ""), local.remote);
    else fact("link", "No remote: only on this computer");
    if (this.gh) fact("eye", `GitHub account: ${this.gh.account ?? "not signed in"}`);
    fact("history", plural(local.changed, "file") + (local.changed ? " waiting to be committed" : " waiting · all committed"));
    where.append(facts);
    side.append(where);

    // Compare with GitHub.
    const cmp = this.card("Compared with GitHub");
    const gh = this.gh;
    if (!gh) {
      cmp.append(el("p", "repo-dim", this.ghError === "local-only" ? "This project is not on GitHub yet." : this.explain(this.ghError)));
    } else {
      const lines = el("ul", "repo-facts");
      const li = (text: string, cls = "") => lines.append(el("li", cls, text));
      li(local.ahead ? `${local.ahead} commit(s) here are not on GitHub yet` : "Every commit is on GitHub", local.ahead ? "warn" : "ok");
      li(local.behind ? `${local.behind} commit(s) on GitHub are not here` : "Nothing new on GitHub", local.behind ? "warn" : "ok");
      if (gh.latest) li(`GitHub's last commit: ${firstLine(gh.latest.message)} (${ago(time(gh.latest.date))})`);
      cmp.append(lines);
    }
    side.append(cmp);

    const recent = this.card("Recent commits");
    const list = el("ul", "repo-commits");
    for (const c of local.recent) {
      const li = el("li");
      li.append(el("code", c.unpushed ? "unpushed" : "", c.sha), el("span", "", c.message), el("small", "", ago(c.date * 1000)));
      if (c.unpushed) li.title = "Not pushed yet";
      list.append(li);
    }
    recent.append(list);
    side.append(recent);
  }

  private explain(error: string): string {
    if (error === "local-only") return "This project has no GitHub remote yet.";
    if (error === "not-a-repo") return "This folder is not a git repository.";
    return error;
  }
}

function fromGh(e: GhEntry): Row {
  return { name: e.name, path: e.path, kind: e.kind === "dir" ? "dir" : "file", message: firstLine(e.message), when: time(e.date) };
}

function fromLocal(e: LocalEntry): Row {
  return { name: e.name, path: e.path, kind: e.kind, message: e.message, when: e.date * 1000, state: e.state, full: e.full };
}
