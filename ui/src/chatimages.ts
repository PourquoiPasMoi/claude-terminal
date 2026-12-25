/**
 * Pictures shown in the conversation: a framed preview of a local image,
 * loaded once it is near the screen, and the quiet placeholder that stands
 * in its place while one is being made.
 */

import { glyph } from "./icons";

export interface ShotHost {
  openFile(path: string): void;
  imageData(path: string): Promise<string | null>;
  openPath(path: string): Promise<void>;
  revealPath(path: string): Promise<void>;
}

const EXT = "(?:png|jpe?g|gif|webp)";
/** An absolute image path: in a code span or quotes (spaces allowed), or bare. */
const PATHS = new RegExp(
  "[`\"]((?:[A-Za-z]:[\\\\/]|/)[^`\"\\n<>|?*]+?\\." + EXT + ")[`\"]" +
    "|(?<![\\w/\\\\:.`\"-])((?:[A-Za-z]:[\\\\/]|/)[^\\s\"'`<>|?*()\\[\\]]+?\\." + EXT + ")(?=$|[\\s\"'`<>(),;:!\\]]|\\.(?:\\s|$))",
  "gi",
);

/** The local image files a text names, each once. */
export function imagePaths(text: string): string[] {
  const found = new Map<string, string>();
  for (const m of text.matchAll(PATHS)) {
    const path = m[1] ?? m[2];
    // "//host/x.png" is the end of a web address, not a file here.
    if (path.startsWith("//")) continue;
    found.set(keyOf(path), path);
  }
  return [...found.values()];
}

export const keyOf = (path: string) => path.replace(/\\/g, "/").toLowerCase();

const nameOf = (path: string) => path.replace(/\\/g, "/").split("/").pop() || path;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Who asks for a frame: a run that made the picture, a reply that names it, or older history. */
export type ShotFrom = "run" | "text" | "older";

export class Shots {
  /** The frame each file is shown in; a file is shown once. */
  private frames = new Map<string, HTMLElement>();
  private waiting = new WeakMap<Element, () => void>();
  private watcher: IntersectionObserver;

  /** `settled` is called after a picture changes the height of the conversation. */
  constructor(
    private host: ShotHost,
    root: HTMLElement,
    private settled: () => void,
  ) {
    this.watcher = new IntersectionObserver(
      (seen) => {
        for (const entry of seen) {
          if (!entry.isIntersecting) continue;
          this.watcher.unobserve(entry.target);
          this.waiting.get(entry.target)?.();
          this.waiting.delete(entry.target);
        }
      },
      { root, rootMargin: "400px 0px" },
    );
  }

  /** Another conversation. */
  reset(): void {
    this.frames.clear();
    this.watcher.disconnect();
  }

  /**
   * Take `path` for a new frame. A run keeps its pictures; otherwise the
   * newest mention gets the frame. False when it stays where it is.
   */
  private claim(path: string, from: ShotFrom): boolean {
    const held = this.frames.get(keyOf(path));
    if (!held?.isConnected) return true;
    if (from === "older" || (from === "text" && held.dataset.run !== undefined)) return false;
    held.remove();
    return true;
  }

  private keep(figure: HTMLElement, path: string, from: ShotFrom): void {
    figure.dataset.path = keyOf(path);
    if (from === "run") figure.dataset.run = "";
    this.frames.set(keyOf(path), figure);
  }

  /**
   * The frame for one image, or none when the file is shown already. It stays
   * out of sight until the file is read, and goes away when there is nothing
   * to show (no such file, or too big).
   */
  frame(path: string, from: ShotFrom): HTMLElement | null {
    if (!this.claim(path, from)) return null;
    const figure = el("figure", "ch-shot pending");
    this.keep(figure, path, from);
    this.waiting.set(figure, () => void this.load(figure, path));
    this.watcher.observe(figure);
    return figure;
  }

  /** A run's picture arrived: it takes the placeholder's place. */
  fill(placeholder: HTMLElement, path: string): void {
    this.claim(path, "run");
    this.keep(placeholder, path, "run");
    void this.load(placeholder, path);
  }

  /** Stands where a picture is being made. */
  placeholder(): HTMLElement {
    const figure = el("figure", "ch-shot making");
    const screen = el("div", "ch-shot-screen");
    screen.setAttribute("role", "img");
    screen.setAttribute("aria-label", "Generating the image");
    screen.append(el("span", "ch-shot-grain"), el("span", "ch-shot-note", "Generating image"));
    figure.append(screen);
    return figure;
  }

  /** Put the picture in its frame; a placeholder cross-fades into it. */
  private async load(figure: HTMLElement, path: string): Promise<void> {
    const data = await this.host.imageData(path).catch(() => null);
    const drop = () => figure.remove();
    if (!data) return drop();
    const image = el("img");
    image.alt = nameOf(path);
    image.decoding = "async";
    image.src = data;
    try {
      await image.decode();
    } catch {
      return drop();
    }

    const view = el("button", "ch-shot-view");
    view.type = "button";
    view.title = `${path}\nView larger`;
    view.setAttribute("aria-label", `View ${nameOf(path)}`);
    view.addEventListener("click", () => this.host.openFile(path));
    view.append(image);

    const bar = el("figcaption", "ch-shot-bar");
    bar.append(el("span", "ch-shot-name", nameOf(path)));
    const action = (label: string, icon: string, run: () => Promise<unknown>) => {
      const button = el("button", "ch-shot-btn");
      button.type = "button";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.append(glyph(icon, 14));
      button.addEventListener("click", () => {
        void run().catch(() => (button.title = `${label}: that did not work`));
      });
      bar.append(button);
      return button;
    };
    action("Open", "external", () => this.host.openPath(path));
    action("Show in folder", "folder", () => this.host.revealPath(path));
    const copy = action("Copy path", "copy", async () => {
      await navigator.clipboard.writeText(path);
      copy.replaceChildren(glyph("check", 14));
      window.setTimeout(() => copy.replaceChildren(glyph("copy", 14)), 1400);
    });

    const making = figure.querySelector<HTMLElement>(".ch-shot-screen");
    figure.classList.remove("pending", "making");
    figure.classList.add("loaded");
    if (making) {
      // The placeholder stays underneath while the picture fades in over it.
      view.append(making);
      window.setTimeout(() => making.remove(), 450);
    }
    figure.replaceChildren(view, bar);
    this.settled();
  }
}
