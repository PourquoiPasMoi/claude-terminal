import type { Backend, UpdateInfo } from "./backend";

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

  private update: UpdateInfo | null = null;
  private busy = false;

  constructor(
    private backend: Backend,
    private onClose: () => void,
  ) {
    this.openButton.addEventListener("click", () => (this.isOpen ? this.close() : this.open()));
    el("settings-close").addEventListener("click", () => this.close());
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

    // Look for an update a few seconds after start, then every 6 hours.
    if (!backend.demo) {
      window.setTimeout(() => this.autoCheck(), 5000);
      window.setInterval(() => this.autoCheck(), 6 * 3600 * 1000);
    }
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  open(): void {
    this.root.hidden = false;
    this.openButton.setAttribute("aria-pressed", "true");
    if (!this.update && !this.busy && !this.statusEl.textContent) void this.check(false);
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
