import type { Backend, CommandInfo, UpdateInfo } from "./backend";
import { GROUPS, MODEL_SWITCHES, type BuiltIn } from "./commands";
import { EFFORTS, launchEffort, launchFocus, launchLatest, launchMode, launchModel, MODELS, MODES, setLaunch } from "./launch";

export interface SettingsHost {
  /** Type a command into the focused terminal. False if it isn't running. */
  run(command: string): boolean;
  /** Project folder of the focused terminal. */
  cwd(): string;
}

function chip(label: string, title: string, pressed: boolean, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "chip";
  b.textContent = label;
  b.title = title;
  b.setAttribute("aria-pressed", String(pressed));
  b.addEventListener("click", onClick);
  return b;
}

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not persisted */
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The settings page: app version and updates. It opens over the terminals,
 * like the file viewer. Updates come from GitHub Releases and install in
 * place, so there is no need to uninstall first.
 */
export class Settings {
  private root = el("settings");
  private openButton = el("btn-settings");
  private versionEl = el("set-version");
  private statusEl = el("set-update-status");
  private notesEl = el("set-update-notes");
  private checkButton = el<HTMLButtonElement>("set-check");
  private installButton = el<HTMLButtonElement>("set-install");
  private bar = el("set-progress");
  private fill = el("set-progress-fill");
  private autoBox = el<HTMLInputElement>("set-auto");

  private cmdStatus = el("set-cmd-status");
  private customEl = el("set-custom");

  private update: UpdateInfo | null = null;
  private busy = false;
  /** When GitHub was last asked, so an old answer is not shown as current. */
  private checkedAt = 0;

  constructor(
    private backend: Backend,
    private onClose: () => void,
    private host: SettingsHost,
  ) {
    this.renderLaunch();
    const latest = el<HTMLInputElement>("set-latest");
    latest.checked = launchLatest();
    latest.addEventListener("change", () => setLaunch("launchLatest", latest.checked ? "1" : "0"));
    const focus = el<HTMLInputElement>("set-focus");
    focus.checked = launchFocus();
    focus.addEventListener("change", () => setLaunch("launchFocus", focus.checked ? "1" : "0"));
    this.renderCommands();
    this.openButton.addEventListener("click", () => (this.isOpen ? this.close() : this.open()));
    el("settings-close").addEventListener("click", () => this.close());
    // Clicking the dimmed area around the panel closes it.
    this.root.addEventListener("pointerdown", (event) => {
      if (event.target === this.root) this.close();
    });
    this.checkButton.addEventListener("click", () => void this.check(true));
    this.installButton.addEventListener("click", () => void this.install());

    this.autoBox.checked = load("autoUpdate") !== "0";
    this.autoBox.addEventListener("change", () => save("autoUpdate", this.autoBox.checked ? "1" : "0"));

    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape" && this.isOpen) {
          event.preventDefault();
          event.stopPropagation();
          this.close();
        }
      },
      true,
    );

    void backend.appVersion().then((v) => (this.versionEl.textContent = v === "demo" ? "demo" : `v${v}`));

    // Look for an update a few seconds after start, then every hour.
    if (!backend.demo) {
      window.setTimeout(() => this.autoCheck(), 5000);
      window.setInterval(() => this.autoCheck(), 3600 * 1000);
    }
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.root.hidden = false;
    this.openButton.setAttribute("aria-pressed", "true");
    this.cmdStatus.textContent = "";
    void this.loadCustom();
    // Ask again unless the last answer is under a minute old.
    if (!this.busy && Date.now() - this.checkedAt > 60_000) void this.check(false);
  }

  // ---- new sessions ----------------------------------------------------

  private renderLaunch(): void {
    const models = el("set-model");
    const modes = el("set-mode");
    const efforts = el("set-effort");
    const modeHint = el("set-mode-hint");
    const draw = () => {
      const model = launchModel();
      const mode = launchMode();
      models.replaceChildren(
        ...MODELS.map(([id, label]) =>
          chip(label, id ? `Start new sessions with ${id}` : "Use the model Claude Code picks", id === model, () => {
            setLaunch("launchModel", id);
            draw();
          }),
        ),
      );
      const effort = launchEffort();
      efforts.replaceChildren(
        ...EFFORTS.map(([id, label, text]) =>
          chip(label, text, id === effort, () => {
            setLaunch("launchEffort", id);
            draw();
          }),
        ),
      );
      modes.replaceChildren(
        ...MODES.map(([id, label, text]) => {
          const b = chip(label, text, id === mode, () => {
            setLaunch("launchMode", id);
            draw();
          });
          if (id === "bypassPermissions") b.classList.add("risky");
          return b;
        }),
      );
      modeHint.textContent = MODES.find(([id]) => id === mode)?.[2] ?? "";
      modeHint.classList.toggle("warn", mode === "bypassPermissions");
    };
    draw();
  }

  // ---- slash commands --------------------------------------------------

  private renderCommands(): void {
    const quick = el("set-switch");
    quick.replaceChildren(
      ...MODEL_SWITCHES.map(([id, label]) => chip(label, `Run /model ${id} now`, false, () => this.run(`/model ${id}`))),
    );
    const root = el("set-commands");
    root.replaceChildren(
      ...GROUPS.map((group) => {
        const section = document.createElement("div");
        section.className = "cmd-group";
        const title = document.createElement("h3");
        title.textContent = group.title;
        const grid = document.createElement("div");
        grid.className = "cmd-grid";
        grid.append(...group.commands.map((c) => this.card(c)));
        section.append(title, grid);
        return section;
      }),
    );
  }

  private card(command: BuiltIn | CommandInfo): HTMLElement {
    const card = document.createElement("div");
    card.className = "cmd";
    const main = document.createElement("button");
    main.type = "button";
    main.className = "cmd-main";
    const name = document.createElement("b");
    name.textContent = `/${command.name}`;
    const text = document.createElement("span");
    text.textContent = command.description || "No description";
    main.append(name, text);
    if ("scope" in command) {
      const tag = document.createElement("i");
      tag.textContent = `${command.kind === "skill" ? "SKILL" : "COMMAND"} - ${command.scope.toUpperCase()}`;
      main.append(tag);
    }
    main.title = `Run /${command.name} in the focused terminal`;
    card.append(main);

    const arg = "arg" in command ? command.arg : undefined;
    if (arg === "folder") {
      main.addEventListener("click", async () => {
        const folder = await this.backend.pickFolder(this.host.cwd());
        if (folder) this.run(`/add-dir ${/\s/.test(folder) ? `"${folder}"` : folder}`);
      });
      main.title = "Choose a folder, then run /add-dir with it";
    } else if (arg === "text") {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "cmd-arg";
      input.placeholder = ("hint" in command && command.hint) || "";
      input.spellcheck = false;
      const go = () => this.run(`/${command.name}${input.value.trim() ? ` ${input.value.trim()}` : ""}`);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          go();
        }
      });
      main.addEventListener("click", go);
      card.append(input);
    } else {
      main.addEventListener("click", () => this.run(`/${command.name}`));
    }
    return card;
  }

  private async loadCustom(): Promise<void> {
    const section = this.customEl.closest(".cmd-group") as HTMLElement;
    try {
      const list = await this.backend.listCommands(this.host.cwd());
      section.hidden = !list.length;
      this.customEl.replaceChildren(...list.map((c) => this.card(c)));
    } catch (err) {
      console.error("list commands", err);
      section.hidden = true;
    }
  }

  private run(command: string): void {
    if (this.host.run(command)) {
      this.close();
    } else {
      this.cmdStatus.textContent = "The focused terminal has no running session. Press Enter in it to start one.";
    }
  }

  close(): void {
    if (!this.isOpen) return;
    this.root.hidden = true;
    this.openButton.setAttribute("aria-pressed", "false");
    this.onClose();
  }

  private autoCheck(): void {
    if (this.autoBox.checked && !this.busy) void this.check(false);
  }

  private async check(manual: boolean): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.checkButton.disabled = true;
    this.status("Checking for updates…");
    try {
      this.update = await this.backend.checkUpdate();
      this.checkedAt = Date.now();
      this.show();
    } catch (err) {
      // Silent background checks only report problems when the page is open.
      if (manual || this.isOpen) this.status(String(err), true);
      else this.status("");
    } finally {
      this.busy = false;
      this.checkButton.disabled = false;
    }
  }

  private show(): void {
    const update = this.update;
    this.openButton.classList.toggle("has-update", Boolean(update));
    this.installButton.hidden = !update;
    if (!update) {
      this.status("You have the latest version.");
      this.notesEl.hidden = true;
      return;
    }
    this.status(`Version ${update.version} is available (you have ${update.current}).`);
    this.notesEl.textContent = update.notes?.trim() || "";
    this.notesEl.hidden = !this.notesEl.textContent;
  }

  private async install(): Promise<void> {
    if (this.busy || !this.update) return;
    this.busy = true;
    this.checkButton.disabled = true;
    this.installButton.disabled = true;
    this.bar.hidden = false;
    this.fill.style.width = "0%";
    this.status("Downloading…");
    try {
      await this.backend.installUpdate((progress) => {
        if ("stage" in progress) {
          this.fill.style.width = "100%";
          this.status("Installing. The app will restart by itself…");
        } else if (progress.total) {
          const share = Math.min(1, progress.received / progress.total);
          this.fill.style.width = `${(share * 100).toFixed(1)}%`;
          this.status(`Downloading… ${megabytes(progress.received)} of ${megabytes(progress.total)}`);
        } else {
          this.status(`Downloading… ${megabytes(progress.received)}`);
        }
      });
    } catch (err) {
      this.status(String(err), true);
      this.bar.hidden = true;
      this.busy = false;
      this.checkButton.disabled = false;
      this.installButton.disabled = false;
    }
  }

  private status(text: string, error = false): void {
    this.statusEl.textContent = text;
    this.statusEl.classList.toggle("error", error);
  }
}
