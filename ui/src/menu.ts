/**
 * The app's own right-click menu, used instead of the WebView's one.
 */

export interface MenuItem {
  label: string;
  /** Shortcut shown on the right, for reference only. */
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
  /**
   * Ask before acting: the first click swaps the label for this text and
   * keeps the menu open, the second click runs the action.
   */
  confirm?: string;
  action(): void;
}

export type MenuEntry = MenuItem | "-";

let current: HTMLElement | null = null;

export function closeMenu(): void {
  current?.remove();
  current = null;
}

/** Show `entries` at the pointer position of `event`. */
export function showMenu(event: MouseEvent, entries: MenuEntry[]): void {
  event.preventDefault();
  event.stopPropagation();
  closeMenu();
  if (!entries.length) return;

  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  menu.setAttribute("role", "menu");

  for (const entry of entries) {
    if (entry === "-") {
      const line = document.createElement("hr");
      menu.append(line);
      continue;
    }
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.className = entry.danger ? "danger" : "";
    b.disabled = Boolean(entry.disabled);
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
      closeMenu();
      entry.action();
    });
    menu.append(b);
  }

  document.body.append(menu);
  current = menu;

  // Keep it inside the window.
  const { innerWidth: w, innerHeight: h } = window;
  const rect = menu.getBoundingClientRect();
  const x = Math.min(event.clientX, w - rect.width - 4);
  const y = event.clientY + rect.height > h - 4 ? Math.max(4, event.clientY - rect.height) : event.clientY;
  menu.style.left = `${Math.max(4, x)}px`;
  menu.style.top = `${y}px`;
  (menu.querySelector("button:not(:disabled)") as HTMLElement | null)?.focus({ preventScroll: true });
}

// Close on any click elsewhere, Escape, scrolling, resizing or losing focus.
window.addEventListener(
  "pointerdown",
  (event) => {
    if (current && !current.contains(event.target as Node)) closeMenu();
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
