import type { Backend, VoiceChoice, VoiceProgress, VoiceStatus } from "./backend";
import { pref, setPref, watchPrefs } from "./prefs";
import { listenLanguage, orbView, VOICE_DEFAULT_ID, VOICE_DEFAULT_NAME, voice, voiceId, voiceName, voiceVolume } from "./voice";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Settings > Voice: set up Voicebox, pick the voice, and try it. */
export class VoiceSettings {
  private status: VoiceStatus | null = null;
  private busy = false;
  private voices: VoiceChoice[] = [];

  private state = el("set-voice-state");
  private detail = el("set-voice-detail");
  private message = el("set-voice-status");
  private note = el("set-voice-msg");
  private bar = el("set-voice-progress");
  private fill = el("set-voice-fill");
  private confirm = el("set-voice-confirm");
  private check = el<HTMLButtonElement>("set-voice-check");
  private start = el<HTMLButtonElement>("set-voice-start");
  private setup = el<HTMLButtonElement>("set-voice-setup");
  private install = el<HTMLButtonElement>("set-voice-install");
  private nameBox = el<HTMLInputElement>("set-voice-name");
  private picker = el<HTMLSelectElement>("set-voice-id");

  constructor(private backend: Backend) {
    const on = el<HTMLInputElement>("set-voice-on");
    on.checked = pref("voiceOn") === "1";
    on.addEventListener("change", () => {
      setPref("voiceOn", on.checked ? "1" : "0");
      this.note.textContent = "";
      // Switching it on brings Voicebox up if it is installed but not running.
      if (on.checked && this.status?.installed && !this.status.running) void this.launch();
    });

    this.nameBox.value = voiceName();
    this.nameBox.addEventListener("change", () => {
      const name = this.nameBox.value.trim() || VOICE_DEFAULT_NAME;
      this.nameBox.value = name;
      setPref("voiceName", name);
      void this.applyProfile();
    });

    this.picker.addEventListener("change", () => {
      setPref("voiceId", this.picker.value);
      void this.applyProfile();
    });

    const range = el<HTMLInputElement>("set-voice-vol");
    const label = range.nextElementSibling as HTMLElement;
    const drawVolume = () => {
      const v = Math.round(voiceVolume() * 100);
      range.value = String(v);
      label.textContent = `${v}%`;
      range.style.setProperty("--fill", `${v}%`);
    };
    range.addEventListener("input", () => {
      setPref("voiceVolume", String(Number(range.value) / 100));
      drawVolume();
    });
    drawVolume();

    el("set-voice-test").addEventListener("click", () => void this.test());

    const lang = el<HTMLSelectElement>("set-listen-lang");
    lang.value = listenLanguage();
    if (lang.value !== listenLanguage()) lang.value = "en";
    lang.addEventListener("change", () => setPref("listenLanguage", lang.value));

    const orb = el<HTMLInputElement>("set-voice-orb");
    orb.checked = orbView();
    orb.addEventListener("change", () => setPref("voiceView", orb.checked ? "orb" : "chat"));
    watchPrefs((key) => {
      if (key === "voiceView") orb.checked = orbView();
    });

    this.check.addEventListener("click", () => void this.refresh());
    this.start.addEventListener("click", () => void this.launch());
    this.setup.addEventListener("click", () => void this.run(false));
    this.install.addEventListener("click", () => void this.ask());
    el("set-voice-confirm-no").addEventListener("click", () => (this.confirm.hidden = true));
    el("set-voice-confirm-yes").addEventListener("click", () => {
      this.confirm.hidden = true;
      void this.run(true);
    });
    void this.refresh();
  }

  /** Look at Voicebox again (the page opens, or a step finished). */
  async refresh(): Promise<void> {
    if (this.busy) return;
    this.state.textContent = "Checking…";
    let s: VoiceStatus;
    try {
      s = await this.backend.voiceStatus();
    } catch (err) {
      this.status = null;
      this.state.textContent = "Could not check Voicebox";
      this.detail.textContent = String(err);
      return;
    }
    this.status = s;
    const ready = (name: string) => s.models.find((m) => m.name === name)?.downloaded === true;
    const modelsReady = ready("kokoro") && ready("whisper-base");
    const profileReady = s.profiles.some((p) => p.toLowerCase() === voiceName().toLowerCase());
    this.install.hidden = true;
    this.start.hidden = true;
    this.setup.hidden = true;
    if (!s.installed) {
      this.state.textContent = "Voicebox is not installed";
      this.detail.textContent = s.canInstall
        ? "Download & activate installs it, gets the two small models and makes the voice. You will be asked before anything is downloaded."
        : "Install Voicebox from voicebox.sh and start it, then press CHECK AGAIN.";
      this.install.hidden = !s.canInstall;
    } else if (!s.running) {
      this.state.textContent = "Voicebox is installed but not running";
      this.detail.textContent = "Start it to hear Claude's replies. It also starts by itself when a reply is spoken.";
      this.start.hidden = false;
    } else if (!modelsReady || !profileReady) {
      this.state.textContent = "Voicebox is running; the small voice is not set up";
      const missing = [!ready("kokoro") && "Kokoro", !ready("whisper-base") && "Whisper Base", !profileReady && `a voice called ${voiceName()}`].filter(Boolean);
      this.detail.textContent = `Missing: ${missing.join(", ")}.`;
      this.setup.hidden = false;
    } else {
      this.state.textContent = "Ready";
      this.detail.textContent = `Voicebox is running with the Kokoro and Whisper Base models. The voice is called ${voiceName()}.`;
    }
    this.picker.disabled = !s.running;
    if (s.running) await this.loadVoices();
    else this.drawVoices();
  }

  private async loadVoices(): Promise<void> {
    if (!this.voices.length) {
      try {
        this.voices = await this.backend.voiceVoices();
      } catch {
        /* the picker keeps the current voice */
      }
    }
    this.drawVoices();
  }

  private drawVoices(): void {
    const now = voiceId();
    const list = this.voices.length ? this.voices : [{ id: now, name: now, gender: "", language: "" }];
    const order = (v: VoiceChoice) => (v.language === "en" ? 0 : 1);
    const sorted = [...list].sort((a, b) => order(a) - order(b) || a.language.localeCompare(b.language) || a.id.localeCompare(b.id));
    this.picker.replaceChildren(
      ...sorted.map((v) => {
        const o = document.createElement("option");
        o.value = v.id;
        const accent = v.id.startsWith("b") && v.language === "en" ? "British" : v.language === "en" ? "American" : v.language.toUpperCase();
        o.textContent = v.gender ? `${v.name}  ·  ${accent} ${v.gender}` : v.name;
        return o;
      }),
    );
    this.picker.value = now;
    if (this.picker.value !== now && sorted.length) this.picker.value = sorted[0].id;
  }

  /** Make Voicebox's profile match the name and voice chosen here. */
  private async applyProfile(): Promise<void> {
    this.note.textContent = "";
    if (!this.status?.running) return;
    try {
      await this.backend.voiceApply(voiceName(), voiceId());
      this.message.textContent = "";
      await this.refresh();
    } catch (err) {
      this.note.textContent = String(err);
    }
  }

  private async launch(): Promise<void> {
    this.message.textContent = "Starting Voicebox…";
    try {
      const up = await this.backend.voiceLaunch();
      this.message.textContent = up ? "" : "Voicebox did not answer in time. Open it yourself, then press CHECK AGAIN.";
    } catch (err) {
      this.message.textContent = String(err);
    }
    await this.refresh();
  }

  /** Show what the download is, and wait for a yes. */
  private async ask(): Promise<void> {
    this.message.textContent = "";
    try {
      const info = await this.backend.voiceInstallInfo();
      el("set-voice-confirm-title").textContent = `Download ${megabytes(info.size)}?`;
      el("set-voice-confirm-text").textContent =
        `Voicebox ${info.version} (${info.name}) from github.com/jamiepine/voicebox. Windows asks for permission to install it. ` +
        "Afterwards the two small models download too (a few hundred MB more). On a metered connection, check this first.";
      this.confirm.hidden = false;
    } catch (err) {
      this.message.textContent = String(err);
    }
  }

  private lock(on: boolean): void {
    this.busy = on;
    for (const b of [this.check, this.start, this.setup, this.install]) b.disabled = on;
  }

  private progress(p: VoiceProgress): void {
    this.bar.hidden = false;
    if (p.stage === "download" && p.total > 0) {
      this.fill.style.width = `${Math.min(100, (p.received / p.total) * 100)}%`;
      this.message.textContent = `Downloading Voicebox  ${megabytes(p.received)} of ${megabytes(p.total)}`;
      return;
    }
    this.fill.style.width = "100%";
    this.message.textContent = p.note || (p.stage === "install" ? "Installing…" : p.stage === "done" ? "Done" : "Working…");
  }

  /** Install Voicebox (when `download`) and set up the small voice. */
  private async run(download: boolean): Promise<void> {
    this.lock(true);
    this.note.textContent = "";
    this.fill.style.width = "0";
    this.bar.hidden = false;
    const name = voiceName();
    const choice = voiceId() || VOICE_DEFAULT_ID;
    try {
      if (download) await this.backend.voiceInstall(name, choice, (p) => this.progress(p));
      else await this.backend.voiceSetup(name, choice, (p) => this.progress(p));
      this.message.textContent = "Ready. Press TEST to hear it.";
    } catch (err) {
      this.message.textContent = String(err);
    } finally {
      this.bar.hidden = true;
      this.lock(false);
    }
    await this.refresh();
  }

  private async test(): Promise<void> {
    const v = voice();
    if (!v) return;
    this.note.textContent = "";
    await v.test(`Hello, I'm ${voiceName()}. This is how I sound.`);
    if (v.lastError) this.note.textContent = v.lastError;
  }
}
