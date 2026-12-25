/** A small themed dialog (no browser pop-ups). */
export class Dialog {
  private shade: HTMLElement;
  private box: HTMLElement;
  private row: HTMLElement;
  private body: HTMLElement;
  private heading: HTMLElement;
  /** Called when the dialog goes away, however it was closed. */
  onClose: () => void = () => {};

  constructor(title: string, className = "") {
    this.shade = document.createElement("div");
    this.shade.className = "confirm-shade";
    this.box = document.createElement("div");
    this.box.className = `confirm-box net-dialog ${className}`.trim();
    this.box.setAttribute("role", "dialog");
    this.box.setAttribute("aria-modal", "true");
    this.heading = document.createElement("b");
    this.heading.textContent = title;
    this.body = document.createElement("div");
    this.row = document.createElement("div");
    this.row.className = "confirm-actions";
    this.box.append(this.heading, this.body, this.row);
    this.shade.append(this.box);
    this.shade.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.box.classList.contains("locked")) this.close();
    });
    document.body.append(this.shade);
  }

  get open(): boolean {
    return this.shade.isConnected;
  }

  title(text: string): void {
    this.heading.textContent = text;
  }

  text(content: string): HTMLElement {
    const p = document.createElement("p");
    p.textContent = content;
    this.body.append(p);
    return p;
  }

  /** A code to read on one computer and compare or type on another. */
  code(value: string): HTMLElement {
    const el = document.createElement("output");
    el.className = "net-code";
    el.textContent = value;
    this.body.append(el);
    return el;
  }

  input(placeholder: string, label: string): HTMLInputElement {
    const field = document.createElement("input");
    field.type = "text";
    field.className = "set-input net-code-input";
    field.placeholder = placeholder;
    field.spellcheck = false;
    field.autocomplete = "off";
    field.setAttribute("aria-label", label);
    this.body.append(field);
    queueMicrotask(() => field.focus());
    return field;
  }

  check(label: string, on: boolean, change: (v: boolean) => void): HTMLInputElement {
    const l = document.createElement("label");
    l.className = "set-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = on;
    box.addEventListener("change", () => change(box.checked));
    l.append(box, ` ${label}`);
    this.body.append(l);
    return box;
  }

  button(label: string, kind: string, click?: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    if (kind) b.className = kind;
    b.textContent = label;
    if (click) b.addEventListener("click", click);
    this.row.append(b);
    if (kind === "primary") queueMicrotask(() => b.focus());
    return b;
  }

  /** Content the helpers above do not make. */
  add(el: HTMLElement): void {
    this.body.append(el);
  }

  /** While something runs that must not be interrupted: Escape does nothing. */
  lock(on: boolean): void {
    this.box.classList.toggle("locked", on);
    for (const el of this.box.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")) el.disabled = on;
  }

  /** Start over with new content, keeping the dialog on screen. */
  clear(): void {
    this.body.replaceChildren();
    this.row.replaceChildren();
  }

  close(): void {
    if (!this.open) return;
    this.shade.remove();
    this.onClose();
  }
}
