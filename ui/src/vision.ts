import type { Backend, VisionCall, VisionItem } from "./backend";

/**
 * The VISION tab: every image Claude has looked at in the focused terminal's
 * conversation (screenshots, image files it read, images you pasted), shown
 * as holograms in the theme's colour. Click one to see it full size.
 */
export interface VisionHost {
  backend: Backend;
  /** Show an image full size in the viewer. */
  open(src: string, title: string): void;
  /** The list needs drawing again (only when the tab is on screen). */
  redraw(): void;
  /** A new image arrived while another tab is on screen. */
  arrived(count: number): void;
}

interface Store {
  offset: number;
  items: VisionItem[];
  calls: Map<string, VisionCall>;
  seen: Set<string>;
}

const MAX_ITEMS = 40;

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour12: false });
}

/** "computer_screenshot" / "mcp__chrome__take_screenshot" -> a short label. */
function label(item: VisionItem, call: VisionCall | undefined): string {
  if (item.kind === "pasted") return "YOU SHARED";
  const name = (call?.name ?? "").toLowerCase();
  if (name === "read") return "READ IMAGE";
  if (/screenshot|screen|capture|snap/.test(name)) return "SCREENSHOT";
  if (/zoom/.test(name)) return "ZOOMED IN";
  if (/browser|chrome|page|navigate/.test(name)) return "BROWSER VIEW";
  return "SAW";
}

export class VisionView {
  private stores = new Map<string, Store>();
  private path: string | null = null;
  private busy = false;
  /** Newest image ids that should play the "materialise" effect once. */
  private fresh = new Set<string>();

  constructor(private host: VisionHost) {}

  /** Follow a conversation file (the focused terminal's). */
  setTranscript(path: string | null): void {
    this.path = path;
  }

  get count(): number {
    return this.path ? (this.stores.get(this.path)?.items.length ?? 0) : 0;
  }

  /** Read new images from the conversation file. */
  async poll(visible: boolean): Promise<void> {
    const path = this.path;
    if (!path || this.busy) return;
    this.busy = true;
    try {
      let store = this.stores.get(path);
      const first = !store;
      if (!store) {
        store = { offset: 0, items: [], calls: new Map(), seen: new Set() };
        this.stores.set(path, store);
      }
      const chunk = await this.host.backend.visionSince(path, store.offset);
      store.offset = chunk.offset;
      for (const call of chunk.calls) store.calls.set(call.id, call);
      let added = 0;
      for (const item of chunk.items) {
        if (store.seen.has(item.uuid)) continue;
        store.seen.add(item.uuid);
        store.items.unshift(item);
        if (!first) this.fresh.add(item.uuid);
        added++;
      }
      store.items.length = Math.min(store.items.length, MAX_ITEMS);
      if (added && path === this.path) {
        if (visible) this.host.redraw();
        else if (!first) this.host.arrived(added);
      }
    } catch {
      /* no file yet */
    } finally {
      this.busy = false;
    }
  }

  render(): HTMLElement[] {
    const store = this.path ? this.stores.get(this.path) : undefined;
    const head = document.createElement("li");
    head.className = "heading";
    const title = document.createElement("span");
    title.textContent = `WHAT CLAUDE SEES  ${store?.items.length ?? 0}`;
    head.append(title);
    if (!store || !store.items.length) {
      const empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent =
        "Nothing yet. Screenshots Claude takes, image files it reads and images you paste show up here.";
      return [head, empty];
    }
    const cards = store.items.map((item) => {
      const call = store.calls.get(item.toolId);
      const li = document.createElement("li");
      li.className = `holo${this.fresh.has(item.uuid) ? " fresh" : ""}`;
      this.fresh.delete(item.uuid);
      const frame = document.createElement("button");
      frame.type = "button";
      frame.className = "holo-frame";
      const target = call?.target ? call.target.replace(/\\/g, "/").split("/").slice(-2).join("/") : "";
      const what = `${label(item, call)}${target ? `  ${target}` : ""}`;
      frame.title = `${what}\n${when(item.time)}\nClick to see it full size`;
      const img = document.createElement("img");
      img.src = item.data;
      img.alt = what;
      img.decoding = "async";
      const scan = document.createElement("i");
      scan.className = "holo-scan";
      frame.append(img, scan);
      for (const corner of ["tl", "tr", "bl", "br"]) {
        const c = document.createElement("b");
        c.className = `holo-c ${corner}`;
        frame.append(c);
      }
      frame.addEventListener("click", () => this.host.open(item.data, what));
      const caption = document.createElement("div");
      caption.className = "holo-cap";
      const kind = document.createElement("b");
      kind.textContent = label(item, call);
      const name = document.createElement("span");
      name.textContent = target || (call?.name ?? "");
      const time = document.createElement("time");
      time.textContent = when(item.time);
      caption.append(kind, name, time);
      li.append(frame, caption);
      return li;
    });
    return [head, ...cards];
  }
}
