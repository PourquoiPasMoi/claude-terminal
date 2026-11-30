import type { Backend, Peer, SetupStep } from "./backend";
import { isMac } from "./platform";
import { prefJson, setPrefJson } from "./prefs";

/**
 * Project copies from another computer, run in the background: a small
 * panel in the corner shows the progress while the app stays usable. Each
 * copy is saved until it is finished, so after closing the app (or a
 * pause) it carries on from where it was: files already here are skipped.
 */
export interface CopyJob {
  id: string;
  /** The computer it comes from, by name (its network id changes on each start). */
  peerName: string;
  peerOs: string;
  project: string;
  target: string;
  git: boolean;
  /** A new project: added to the sessions panel when done. */
  fresh: boolean;
  /** When done, install the project's packages on this system. */
  prepare: boolean;
  paused?: boolean;
}

export interface TransferHost {
  backend: Backend;
  /** A paired computer by name, if it is on the network now. */
  peer(name: string): Peer | undefined;
  addProject(path: string): void;
  /** One sync round (the copied project's conversations). */
  pull(): Promise<unknown>;
  startWith(cwd: string, prompt: string): void;
}

const KEY = "netCopies";
const RETRY_AFTER = 60_000;
const nameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

function size(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(n / 1e3))} KB`;
}

type Phase = "waiting" | "listing" | "copying" | "paused" | "done" | "failed";

export class Transfers {
  private jobs: CopyJob[] = prefJson<CopyJob[]>(KEY, []);
  private running: CopyJob | null = null;
  private phase: Phase = "waiting";
  private line = "";
  private ratio = 0;
  /** The last finished copy, shown until closed. */
  private finished: { job: CopyJob; text: string; problems: string[] } | null = null;
  /** The project whose packages are being installed, and the step it is on. */
  private setting: { job: CopyJob; line: string; ratio: number } | null = null;
  private box: HTMLElement | null = null;
  /** After a failed try, when to try again (the other computer may be gone for a moment). */
  private retryAt = 0;

  constructor(private host: TransferHost) {
    this.host.backend.onNetProgress((p) => {
      if (!this.running || p.target !== this.running.target) return;
      this.phase = "copying";
      this.ratio = p.total ? p.done / p.total : 0;
      this.line =
        `${p.done.toLocaleString()} of ${p.total.toLocaleString()} files · ` +
        `${p.copied.toLocaleString()} copied (${size(p.bytes)}), ${p.skipped.toLocaleString()} already here`;
      this.draw();
    });
    this.host.backend.onSetupProgress((p) => {
      if (!this.setting || p.root !== this.setting.job.target) return;
      this.setting = { ...this.setting, line: `${p.label} · step ${p.step} of ${p.of}`, ratio: (p.step - 1) / p.of };
      this.draw();
    });
    window.setInterval(() => this.kick(), 3000);
    queueMicrotask(() => {
      this.kick();
      this.draw();
    });
  }

  /** Whether a copy of this folder is saved (running, waiting or paused). */
  has(target: string): boolean {
    return this.jobs.some((j) => j.target === target);
  }

  /** Queue a copy; it starts as soon as nothing else is copying. */
  add(job: Omit<CopyJob, "id">): void {
    this.jobs = [...this.jobs.filter((j) => j.target !== job.target), { ...job, id: crypto.randomUUID() }];
    this.save();
    this.finished = null;
    this.kick();
    this.draw();
  }

  private save(): void {
    setPrefJson(KEY, this.jobs);
  }

  private update(id: string, change: Partial<CopyJob>): void {
    this.jobs = this.jobs.map((j) => (j.id === id ? { ...j, ...change } : j));
    this.save();
  }

  private remove(id: string): void {
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.save();
  }

  /** Start the next copy whose computer is on the network. */
  kick(): void {
    if (this.running || Date.now() < this.retryAt) return;
    const next = this.jobs.find((j) => !j.paused && this.host.peer(j.peerName));
    if (next) {
      void this.run(next);
      return;
    }
    const waiting = this.jobs.find((j) => !j.paused);
    if (waiting && this.phase !== "waiting") {
      this.phase = "waiting";
      this.draw();
    }
  }

  private async run(job: CopyJob): Promise<void> {
    const peer = this.host.peer(job.peerName);
    if (!peer) return;
    this.running = job;
    this.phase = "listing";
    this.ratio = 0;
    this.retryAt = 0;
    this.line = `Listing the files on ${job.peerName}…`;
    this.draw();
    try {
      const r = await this.host.backend.netsyncGetProject(peer.id, job.project, job.target, job.git);
      if (r.stopped) {
        this.update(job.id, { paused: true });
      } else {
        this.remove(job.id);
        if (job.fresh) this.host.addProject(job.target);
        void this.host.pull();
        const problems = r.errors.length ? ` ${r.errors.length} could not be copied, for example ${r.errors[0]}` : "";
        const text = `${r.copied.toLocaleString()} file(s) copied (${size(r.bytes)}), ${r.skipped.toLocaleString()} already here.${problems}`;
        this.finished = { job, text, problems: [] };
        if (job.prepare) void this.setup(job, text);
      }
    } catch (err) {
      // The other computer left, or did not answer: tried again in a while.
      this.line = `${String(err)}. Trying again in a minute.`;
      this.phase = "failed";
      this.retryAt = Date.now() + RETRY_AFTER;
    } finally {
      this.running = null;
      this.draw();
      window.setTimeout(() => this.kick(), 500);
      if (this.retryAt) window.setTimeout(() => this.kick(), RETRY_AFTER + 100);
    }
  }

  /**
   * Install the project's packages here, from its own lock files. They were
   * left behind on purpose: thousands of files, often built for the other
   * system.
   */
  private async setup(job: CopyJob, copied: string): Promise<void> {
    let steps: SetupStep[] = [];
    try {
      const plan = await this.host.backend.projectSetupPlan(job.target);
      if (!plan.length) return;
      this.finished = null;
      this.setting = { job, line: plan[0], ratio: 0 };
      this.draw();
      steps = await this.host.backend.projectSetup(job.target);
    } catch (err) {
      steps = [{ label: "Installing the packages", ok: false, note: String(err) }];
    }
    this.setting = null;
    const done = steps.filter((s) => s.ok).map((s) => s.label);
    const problems = steps.filter((s) => !s.ok).map((s) => `${s.label}: ${s.note}`);
    const installed = done.length ? ` Installed here: ${done.join(", ")}.` : "";
    const failed = problems.length ? ` Could not run ${problems.join("; ")}.` : "";
    this.finished = { job, text: `${copied}${installed}${failed}`, problems };
    this.draw();
  }

  /** Claude finishes what the installers could not, or adapts the project to this system. */
  private prepare(job: CopyJob, problems: string[]): void {
    const from = job.peerOs || "another computer";
    const failed = problems.length ? ` These install steps failed here: ${problems.join("; ")}.` : "";
    this.host.startWith(
      job.target,
      `This project was just copied over from my other computer (${job.peerName}, ${from}), without its packages and build output. ` +
        `Make it work on this one (${isMac ? "macOS" : "Windows"}): install what is missing and fix anything that only works on ${from} ` +
        `(paths, scripts, config).${failed} Do not change what the project does, and tell me what you changed.`,
    );
  }

  private pause(): void {
    if (this.running) void this.host.backend.netsyncStopCopy(this.running.target);
  }

  private resume(job: CopyJob): void {
    this.update(job.id, { paused: false });
    this.phase = "waiting";
    this.kick();
    this.draw();
  }

  // ---- the corner panel ---------------------------------------------------------

  private draw(): void {
    if (!this.jobs.length && !this.finished && !this.setting) {
      this.box?.remove();
      this.box = null;
      return;
    }
    if (!this.box) {
      this.box = document.createElement("aside");
      this.box.className = "xfer";
      this.box.setAttribute("aria-live", "polite");
      document.body.append(this.box);
    }
    const rows: HTMLElement[] = [];
    if (this.setting) {
      const s = this.setting;
      rows.push(this.row(`SETTING UP ${nameOf(s.job.target).toUpperCase()}`, s.line, s.ratio, "", []));
    }
    if (this.finished) {
      const f = this.finished;
      const close = () => {
        this.finished = null;
        this.draw();
      };
      const ask: [string, () => void] = [
        f.problems.length ? "LET CLAUDE FINISH" : "ASK CLAUDE TO CHECK IT",
        () => {
          this.prepare(f.job, f.problems);
          close();
        },
      ];
      const title = f.problems.length ? `${nameOf(f.job.target).toUpperCase()} IS HERE, NOT QUITE READY` : `${nameOf(f.job.target).toUpperCase()} IS HERE`;
      rows.push(this.row(title, f.text, 1, f.problems.length ? "paused" : "done", [ask, ["CLOSE", close]]));
    }
    // The running copy first, then the others in order.
    const jobs = [...this.jobs].sort((a, b) => Number(b === this.running) - Number(a === this.running));
    for (const job of jobs) {
      const running = job === this.running;
      const cancel: [string, () => void] = [
        "CANCEL",
        () => {
          this.remove(job.id);
          this.draw();
        },
      ];
      if (running) {
        rows.push(this.row(`GETTING ${nameOf(job.target).toUpperCase()}`, this.line, this.ratio, "", [["PAUSE", () => this.pause()]]));
      } else if (job.paused) {
        rows.push(
          this.row(`PAUSED ${nameOf(job.target).toUpperCase()}`, `Carries on from where it stopped, from ${job.peerName}.`, null, "paused", [
            ["RESUME", () => this.resume(job)],
            cancel,
          ]),
        );
      } else {
        const why =
          this.phase === "failed" && !this.running
            ? this.line
            : this.running
              ? "Next, once the copy above is done."
              : `Waiting for ${job.peerName} to be reachable. It starts by itself.`;
        rows.push(this.row(`WAITING ${nameOf(job.target).toUpperCase()}`, why, null, "waiting", [cancel]));
      }
    }
    this.box.classList.toggle("done", !this.jobs.length && !this.setting);
    this.box.replaceChildren(...rows);
  }

  private row(title: string, text: string, ratio: number | null, kind: string, actions: [string, () => void][]): HTMLElement {
    const row = document.createElement("section");
    row.className = `xfer-row ${kind}`;
    const t = document.createElement("b");
    t.textContent = title;
    const p = document.createElement("p");
    p.textContent = text;
    row.append(t, p);
    if (ratio !== null) {
      const bar = document.createElement("div");
      bar.className = "xfer-bar";
      const fill = document.createElement("i");
      fill.style.transform = `scaleX(${ratio})`;
      bar.append(fill);
      row.append(bar);
    }
    const buttons = document.createElement("div");
    buttons.className = "xfer-actions";
    for (const [label, click] of actions) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", click);
      buttons.append(b);
    }
    row.append(buttons);
    return row;
  }
}
