/**
 * The start page: what Studio and Noir open on, and go back to when the last
 * conversation is closed. Type to start a conversation in a chosen project,
 * or pick a recent one up again from the history button. It lies over a terminal that has not been
 * started yet, so nothing runs until something is chosen here.
 */

import "./startpage.css";
import type { Backend, DroppedPath, SessionInfo } from "./backend";
import { fileIcon } from "./complete";
import { filesToItems, sizeLabel } from "./filedrop";
import { atRef, commandOf, marks, route } from "./refs";
import { TypingFx } from "./scramble";
import { Typeahead } from "./typeahead";
import { mountAvatar, type Avatar } from "./character";
import { chevron, glyph } from "./icons";
import { closeEffort, effortName, openEffort } from "./effortslider";
import { launchEffort, launchModel, MODELS } from "./launch";
import { closeMenu, menuOpenFrom, showMenuBelow, type MenuEntry } from "./menu";
import { pref, setPref } from "./prefs";
import type { Theme } from "./theme";
import { ago } from "./sidebar";
import { chatsHome, folderName, isChat } from "./chats";

export type OnStart = "start" | "last";

export const onStart = (): OnStart => (pref("onStart") === "last" ? "last" : "start");

/** The "On start" choice in Settings > General. */
export function wireStartSetting(): void {
  const box = document.getElementById("set-on-start");
  if (!box) return;
  const choices: [OnStart, string, string][] = [
    ["start", "START PAGE", "Open on a new page: pick a project, or a recent conversation"],
    ["last", "LAST CONVERSATION", "Reopen the terminals and conversations you had"],
  ];
  const draw = () => {
    const now = onStart();
    document.body.classList.toggle("on-start-page", now === "start");
    box.replaceChildren(
      ...choices.map(([id, label, title]) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip";
        chip.textContent = label;
        chip.title = title;
        chip.setAttribute("aria-pressed", String(id === now));
        chip.addEventListener("click", () => {
          setPref("onStart", id);
          draw();
        });
        return chip;
      }),
    );
  };
  draw();
}

export interface StartHost {
  /** The colours of the figure above the greeting. */
  theme(): Theme;
  /** The folder last worked in: chosen already. */
  lastFolder(): string;
  /** Project folders, the last one worked in first. */
  projects(): Promise<string[]>;
  sessions(cwd: string): Promise<SessionInfo[]>;
  pickFolder(start: string): Promise<string | null>;
  /** For the "/" and "@" lists and for attached files. */
  backend: Backend;
  /** A local picture as a data: URL, null when it cannot be read. */
  imageData(path: string): Promise<string | null>;
  /** Keep an attached picture as a file; its path goes with the message. */
  saveImage(bytes: Uint8Array, extension: string): Promise<string>;
  /** `pick`: the model and effort chosen on the page, if any were. */
  send(cwd: string, text: string, pick?: Pick): void;
  resume(cwd: string, session: SessionInfo): void;
  /** The page was left without starting anything. */
  closed(): void;
}

export interface Pick {
  model: string;
  effort: string;
}

/** Something attached to the first message. */
interface Attached {
  path: string;
  /** The preview of a picture: a blob URL of ours, or a data URL. */
  url: string;
  image: boolean;
  dir: boolean;
  size: number;
}

const PICTURE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** Recent conversations in the history menu, and how many projects are asked for them. */
const RECENT = 8;
const ASKED = 6;
/** Project chips beside "No project" and "Choose folder". */
const CHIPS = 4;

const title = (id: string, none: string) => (id ? id.charAt(0).toUpperCase() + id.slice(1) : none);

const SVG = "http://www.w3.org/2000/svg";

/** The stroke drawn by hand under the greeting's last word. */
function swoosh(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 140 24");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "sp-swoosh");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", "M6 14 Q 70 23, 134 11");
  svg.append(path);
  return svg;
}

const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}

export class StartPage {
  private readonly el = make("section", "start-page");
  private readonly stage = make("div", "sp-stage");
  private readonly hello = make("h1", "sp-hello");
  private readonly input = make("textarea", "sp-input");
  private readonly files = make("div", "sp-files");
  private readonly model = make("button", "sp-model");
  private readonly send = make("button", "sp-send");
  private readonly history = make("button", "sp-tool");
  private readonly note = make("p", "sp-note");
  private readonly chips = make("div", "sp-chips");
  private readonly browse = make("input", "");
  /** Only there when conversations are waiting behind the page. */
  private readonly leave = make("button", "sp-close");
  private avatar: Avatar | null = null;
  private folders: string[] = [];
  private folder = "";
  /** The folder was chosen on this page, so it stays. */
  private picked = false;
  private found: { cwd: string; session: SessionInfo }[] = [];
  private pick: Pick = { model: "", effort: "" };
  private picking = false;
  private attached: Attached[] = [];
  private readonly box = make("div", "sp-box");
  private fx!: TypingFx;
  private ahead!: Typeahead;
  private loads = 0;

  constructor(
    into: HTMLElement,
    /** What the page lies over: out of reach while it is shown. */
    private behind: HTMLElement,
    private host: StartHost,
  ) {
    this.el.hidden = true;
    this.el.setAttribute("aria-label", "New conversation");

    this.input.rows = 1;
    this.input.placeholder = "How can I help you today?";
    this.input.spellcheck = false;
    this.input.setAttribute("aria-label", "First message");
    this.input.addEventListener("input", () => this.grow());
    this.input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      this.submit();
    });
    this.input.addEventListener("paste", (event) => {
      const images = [...(event.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (!images.length) return;
      event.preventDefault();
      void this.attach(images);
    });

    this.browse.type = "file";
    this.browse.multiple = true;
    this.browse.hidden = true;
    this.browse.addEventListener("change", () => {
      const files = [...(this.browse.files ?? [])];
      void this.attach(files.filter((f) => f.type.startsWith("image/")));
      void filesToItems(this.host.backend, files.filter((f) => !f.type.startsWith("image/"))).then((items) => this.take(items));
      this.browse.value = "";
    });

    const tool = (button: HTMLButtonElement, icon: string, label: string) => {
      button.type = "button";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.append(glyph(icon, 17));
    };
    const attach = make("button", "sp-tool");
    tool(attach, "plus", "Attach files");
    attach.addEventListener("click", () => this.browse.click());
    tool(this.history, "history", "Recent conversations");
    this.history.setAttribute("aria-haspopup", "menu");
    this.history.addEventListener("click", () => this.openHistory());

    this.model.type = "button";
    this.model.title = "Model and thinking for this conversation";
    this.model.setAttribute("aria-haspopup", "menu");
    this.model.addEventListener("click", (event) => this.openModels(event));

    this.send.type = "button";
    this.send.title = "Start the conversation (Enter)";
    this.send.setAttribute("aria-label", "Start the conversation");
    this.send.append(glyph("up", 16));
    this.send.addEventListener("click", () => this.submit());

    const bar = make("div", "sp-bar");
    const space = make("span", "sp-space");
    bar.append(attach, this.history, space, this.model, this.send);
    const box = this.box;
    this.files.hidden = true;
    const field = make("div", "sp-field");
    field.append(this.input);
    box.append(this.files, field, bar, this.browse);
    this.fx = new TypingFx(
      this.input,
      () => "",
      (text) => this.ahead?.decor(text) ?? { marks: marks(text), ghost: "" },
      false,
    );
    this.ahead = new Typeahead(
      this.input,
      box,
      { backend: this.host.backend, cwd: () => this.folder, chooseFiles: () => this.browse.click() },
      () => this.fx.refresh(),
    );
    // A click on the box's empty parts goes to the text.
    box.addEventListener("mousedown", (event) => {
      if (event.target !== box && event.target !== bar && event.target !== space) return;
      event.preventDefault();
      this.input.focus();
    });

    this.chips.setAttribute("role", "radiogroup");
    this.chips.setAttribute("aria-label", "Project for the new conversation");

    const column = make("div", "sp-col");
    column.append(this.stage, this.hello, box, this.note, this.chips);

    this.leave.type = "button";
    this.leave.hidden = true;
    this.leave.title = "Back to your conversations (Esc)";
    this.leave.setAttribute("aria-label", "Back to your conversations");
    this.leave.append(glyph("close", 14));
    this.leave.addEventListener("click", () => this.dismiss());
    this.el.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || this.leave.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      this.dismiss();
    });
    this.el.append(this.leave, column);
    into.append(this.el);
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  show(on: boolean): void {
    if (on === this.isOpen) return;
    this.el.hidden = !on;
    this.behind.inert = on;
    if (!on) {
      this.picked = false;
      this.picking = false;
      closeEffort();
      this.leave.hidden = true;
      this.avatar?.dispose();
      this.avatar = null;
      this.stage.replaceChildren();
      return;
    }
    const hour = new Date().getHours();
    const when = hour >= 5 && hour < 12 ? "morning" : hour >= 12 && hour < 18 ? "afternoon" : "evening";
    const last = make("span", "sp-last", when);
    last.append(swoosh());
    this.hello.replaceChildren("Good ", last);
    this.mount();
    this.pick = { model: launchModel(), effort: launchEffort() };
    this.drawModel();
    void this.refresh();
    this.focus();
  }

  focus(): void {
    requestAnimationFrame(() => this.input.focus());
  }

  /** Over conversations that stay as they are (the new conversation button). */
  open(): void {
    if (this.isOpen) return this.focus();
    this.show(true);
    this.leave.hidden = false;
  }

  /** Put away the page opened with open(); the one a new window shows stays. */
  dismiss(): void {
    if (!this.isOpen || this.leave.hidden) return;
    this.show(false);
    this.host.closed();
  }

  /** Add text to the message being written (a saved prompt). */
  insert(text: string): void {
    this.input.setRangeText(text, this.input.selectionStart, this.input.selectionEnd, "end");
    this.fx.reset();
    this.grow();
    this.focus();
  }

  submit(): void {
    const text = this.input.value.trim();
    if ((!text && !this.attached.length) || !this.folder) return this.focus();
    // "/model" and "/effort" alone are this page's own controls.
    const command = commandOf(text);
    const where = command ? route(command) : "send";
    if (where === "model" || where === "effort") {
      this.input.value = "";
      this.fx.reset();
      this.grow();
      if (where === "model") this.model.click();
      else this.openEffortPanel();
      return;
    }
    const refs = this.attached.map((a) => (a.image ? (/\s/.test(a.path) ? `"${a.path}"` : a.path) : atRef(a.path, this.folder, a.dir)));
    const pick = this.picking ? { ...this.pick } : undefined;
    this.input.value = "";
    this.ahead.close();
    this.fx.reset();
    this.clearFiles();
    this.grow();
    // A command has to lead the message.
    const parts = command ? [text, ...refs] : [...refs, text];
    this.host.send(this.folder, parts.filter(Boolean).join(" "), pick);
  }

  /** Where a dropped file lands, and the box it is shown in. */
  get dropBox(): HTMLElement {
    return this.box;
  }

  /** A web address dropped on the page. */
  drop(text: string): void {
    this.insert(text);
  }

  /** Attach files and folders that have a path. */
  take(items: DroppedPath[]): void {
    for (const item of items) {
      if (this.attached.some((a) => a.path === item.path)) continue;
      const file: Attached = { path: item.path, url: "", image: !item.dir && PICTURE.test(item.path), dir: item.dir, size: item.size };
      this.attached.push(file);
      if (file.image) {
        void this.host.imageData(item.path).then((url) => {
          if (!url || !this.attached.includes(file)) return;
          file.url = url;
          this.drawFiles();
        });
      }
    }
    this.drawFiles();
    this.focus();
  }

  /** The app's figure, live, to play with. */
  private mount(): void {
    const canvas = make("canvas", "sp-avatar");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "Claude. Click to play.");
    this.stage.replaceChildren(canvas);
    this.avatar = mountAvatar(canvas, { width: 192, height: 152, theme: this.host.theme() });
  }

  private grow(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(220, this.input.scrollHeight)}px`;
    this.send.classList.toggle("ready", this.input.value.trim().length > 0 || this.attached.length > 0);
  }

  private async attach(images: File[]): Promise<void> {
    for (const file of images) {
      if (!file.type.startsWith("image/")) continue;
      try {
        const extension = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace("+xml", "");
        const path = await this.host.saveImage(new Uint8Array(await file.arrayBuffer()), extension);
        this.attached.push({ path, url: URL.createObjectURL(file), image: true, dir: false, size: file.size });
      } catch (err) {
        console.error("attach image", err);
      }
    }
    this.drawFiles();
    this.focus();
  }

  private drawFiles(): void {
    this.files.hidden = !this.attached.length;
    this.files.replaceChildren(
      ...this.attached.map((file) => {
        const name = file.path.split(/[\\/]/).filter(Boolean).pop() ?? file.path;
        const item = make("span", file.image ? "sp-file" : "sp-file sp-doc");
        if (file.image) {
          const picture = document.createElement("img");
          if (file.url) picture.src = file.url;
          picture.alt = name;
          item.append(picture);
        } else {
          item.append(glyph(fileIcon(name, file.dir), 16), make("span", "sp-doc-name", name), make("small", "", file.dir ? "Folder" : sizeLabel(file.size)));
        }
        item.title = file.path;
        const remove = make("button", "");
        remove.type = "button";
        remove.title = "Take it off";
        remove.setAttribute("aria-label", `Remove ${name}`);
        remove.append(glyph("close", 10));
        remove.addEventListener("click", () => {
          URL.revokeObjectURL(file.url);
          this.attached = this.attached.filter((a) => a !== file);
          this.drawFiles();
          this.focus();
        });
        item.append(remove);
        return item;
      }),
    );
    this.grow();
  }

  private clearFiles(): void {
    for (const file of this.attached) URL.revokeObjectURL(file.url);
    this.attached = [];
    this.drawFiles();
  }

  private drawModel(): void {
    const { model, effort } = this.pick;
    this.model.replaceChildren(
      make("span", "", title(model, "Default")),
      make("i", "", "/"),
      make("span", "pick-effort", title(effort, "Auto")),
      chevron(true, 12),
    );
  }

  private openEffortPanel(): void {
    const usual = launchEffort();
    openEffort(this.model, {
      value: this.pick.effort,
      recommended: usual,
      caption: usual ? "Your default" : "Recommended",
      note: "Higher effort lets Claude think longer before answering, so replies take more time and usage. Auto leaves it to Claude Code. Used for the conversation you start here.",
      onCommit: (id) => {
        this.pick = { ...this.pick, effort: id };
        this.picking = true;
        this.drawModel();
      },
    });
  }

  private openModels(event: Event): void {
    if ((event.target as Element).closest(".pick-effort")) {
      closeMenu();
      return this.openEffortPanel();
    }
    closeEffort();
    if (menuOpenFrom(this.model)) return closeMenu();
    const set = (what: keyof Pick, id: string) => {
      this.pick = { ...this.pick, [what]: id };
      this.picking = true;
      this.drawModel();
      this.focus();
    };
    showMenuBelow(this.model, [
      { heading: "Model" },
      ...MODELS.map(([id]) => ({ label: title(id, "Default"), checked: this.pick.model === id, action: () => set("model", id) })),
      "-",
      { label: "Thinking effort…", hint: effortName(this.pick.effort), action: () => this.openEffortPanel() },
    ]);
  }

  private openHistory(): void {
    if (menuOpenFrom(this.history)) return closeMenu();
    const entries: MenuEntry[] = this.found.map(({ cwd, session }) => ({
      label: session.title.length > 46 ? `${session.title.slice(0, 45)}…` : session.title,
      hint: `${folderName(cwd)} · ${ago(session.modified)}`,
      action: () => this.host.resume(cwd, session),
    }));
    showMenuBelow(this.history, entries.length ? [{ heading: "Recent" }, ...entries] : [{ label: "No conversations yet", disabled: true, action: () => {} }]);
  }

  private choose(folder: string): void {
    this.folder = folder;
    this.note.textContent = isChat(folder)
      ? "A chat that is not attached to a project."
      : folder
        ? `Claude starts in ${folder}`
        : "Choose a project to start in.";
    this.drawChips();
  }

  private drawChips(): void {
    const chat = chatsHome();
    const recent = this.folders.filter((path) => !isChat(path)).slice(0, CHIPS);
    // The chosen project is always among them.
    if (this.folder && !isChat(this.folder) && !recent.some((path) => same(path, this.folder))) {
      recent.splice(CHIPS - 1, 1, this.folder);
    }
    const chip = (path: string, label: string, icon: string) => {
      const b = make("button", "sp-chip");
      b.type = "button";
      const on = same(path, this.folder);
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(on));
      b.title = isChat(path) ? "A chat that is not attached to a project" : path;
      b.append(glyph(on ? "check" : icon, 14), make("span", "", label));
      b.addEventListener("click", () => {
        this.picked = true;
        this.choose(path);
        this.focus();
      });
      return b;
    };
    const other = make("button", "sp-chip sp-other");
    other.type = "button";
    other.append(glyph("folder", 14), make("span", "", "Choose folder"));
    other.addEventListener("click", () => void this.pickFolder());
    this.chips.replaceChildren(
      ...(chat ? [chip(chat, "No project", "chat")] : []),
      ...recent.map((path) => chip(path, folderName(path), "folder")),
      other,
    );
  }

  private async pickFolder(): Promise<void> {
    const path = await this.host.pickFolder(isChat(this.folder) ? (this.folders[0] ?? "") : this.folder);
    if (!path) return;
    this.picked = true;
    this.choose(path);
    this.focus();
  }

  private async refresh(): Promise<void> {
    const mine = ++this.loads;
    if (!this.picked) this.choose(this.host.lastFolder());
    const folders = await this.host.projects().catch(() => [] as string[]);
    if (mine !== this.loads) return;
    this.folders = folders;
    this.choose(this.folder || folders[0] || chatsHome());

    const asked = folders.slice(0, ASKED);
    if (chatsHome()) asked.push(chatsHome());
    const lists = await Promise.all(
      asked.map((cwd) =>
        this.host
          .sessions(cwd)
          .then((list) => list.slice(0, RECENT).map((session) => ({ cwd, session })))
          .catch(() => []),
      ),
    );
    if (mine !== this.loads) return;
    const seen = new Set<string>();
    this.found = lists
      .flat()
      .sort((a, b) => b.session.modified - a.session.modified)
      .filter((r) => !seen.has(r.session.id) && seen.add(r.session.id))
      .slice(0, RECENT);
  }
}
