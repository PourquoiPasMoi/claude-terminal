/**
 * The app's own right-click menu, used instead of the WebView's one.
 */

export interface MenuItem {
  label: string;
  /** Shortcut shown on the right, for reference only. */
  hint?: string;
  /** Tooltip. */
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  /** Shown with a tick, for the current choice in a list. */
  checked?: boolean;
  /** Leave the menu open after the action (to pick in several lists). */
  stay?: boolean;
  /**
   * Ask before acting: the first click swaps the label for this text and
   * keeps the menu open, the second click runs the action.
   */
  confirm?: string;
  action(): void;
}

/** "-" draws a line; `{ heading }` titles the items under it. */
export type MenuEntry = MenuItem | "-" | { heading: string };

let current: HTMLElement | null = null;
/** The button the open menu was opened from, if any. */
let opener: HTMLElement | null = null;

export function closeMenu(): void {
  current?.remove();
  current = null;
  opener = null;
}

/** Show `entries` at the pointer position of `event`. */
export function showMenu(event: MouseEvent, entries: MenuEntry[]): void {
  event.preventDefault();
  event.stopPropagation();
  open(entries, event.clientX, event.clientY);
}

/** Show `entries` under `anchor` (a button that opens a menu). */
export function showMenuBelow(anchor: HTMLElement, entries: MenuEntry[]): void {
  const r = anchor.getBoundingClientRect();
  open(entries, r.left, r.bottom + 2, anchor);
}

export function menuOpenFrom(anchor: HTMLElement): boolean {
  return current !== null && opener === anchor;
}

function open(entries: MenuEntry[], px: number, py: number, from: HTMLElement | null = null): void {
  closeMenu();
  if (!entries.length) return;
  opener = from;

  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  menu.setAttribute("role", "menu");
  if (entries.some((e) => typeof e === "object" && "label" in e && e.checked !== undefined)) {
    menu.classList.add("has-checks");
  }

  for (const entry of entries) {
    if (entry === "-") {
      const line = document.createElement("hr");
      menu.append(line);
      continue;
    }
    if ("heading" in entry) {
      const title = document.createElement("div");
      title.className = "ctx-heading";
      title.textContent = entry.heading;
      menu.append(title);
      continue;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.className = `${entry.danger ? "danger" : ""}${entry.checked ? " checked" : ""}`;
    if (entry.checked !== undefined) b.setAttribute("role", "menuitemradio");
    if (entry.checked) b.setAttribute("aria-checked", "true");
    b.disabled = Boolean(entry.disabled);
    if (entry.title) b.title = entry.title;
    const label = document.createElement("span");
    label.textContent = entry.label;
    b.append(label);
    if (entry.hint) {
      const hint = document.createElement("kbd");
      hint.textContent = entry.hint;
      b.append(hint);
    }
    let armed = false;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (entry.confirm && !armed) {
        armed = true;
        label.textContent = entry.confirm;
        b.classList.add("armed");
        return;
      }
      if (!entry.stay) closeMenu();
      entry.action();
    });
    menu.append(b);
  }

  document.body.append(menu);
  current = menu;

  // Keep it inside the window.
  const { innerWidth: w, innerHeight: h } = window;
  const rect = menu.getBoundingClientRect();
  const x = Math.min(px, w - rect.width - 4);
  const y = py + rect.height > h - 4 ? Math.max(4, py - rect.height) : py;
  menu.style.left = `${Math.max(4, x)}px`;
  menu.style.top = `${y}px`;
  (menu.querySelector("button:not(:disabled)") as HTMLElement | null)?.focus({ preventScroll: true });
}

// Close on any click elsewhere, Escape, scrolling, resizing or losing focus.
window.addEventListener(
  "pointerdown",
  (event) => {
    const target = event.target as Node;
    // The opener's own click toggles the menu, so leave that to it.
    if (current && !current.contains(target) && !opener?.contains(target)) closeMenu();
  },
  true,
);
window.addEventListener(
  "keydown",
  (event) => {
    if (!current) return;
    if (event.key === "Escape") {
      // Only close the menu, not the settings page or viewer under it.
      event.preventDefault();
      event.stopImmediatePropagation();
      closeMenu();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = [...current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "ArrowDown" ? at + 1 : at - 1;
      items[(next + items.length) % items.length]?.focus();
    }
  },
  true,
);
window.addEventListener("blur", closeMenu);
window.addEventListener("resize", closeMenu);
window.addEventListener("wheel", (event) => {
  if (current && !current.contains(event.target as Node)) closeMenu();
}, true);
