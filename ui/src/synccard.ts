import { ago, type FileSyncMark } from "./syncmark";

/**
 * The card that opens from a project's sync mark: which computers keep the
 * project, how each stands, who worked on it last and who has to run the
 * sync, with the SYNC button at hand. Every name and every line in it comes
 * from another computer at some point, so it is only ever set as text.
 */
export interface SyncCardActions {
  sync(): void;
  backups(): void;
  apply(): void;
  /** The conflicts were read: clear them. */
  dismiss(): void;
}

let open: HTMLElement | null = null;

export function closeSyncCard(): void {
  open?.remove();
  open = null;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

/** Open the card under `anchor`. `progress`: what a running SYNC is doing, or null. */
export function showSyncCard(anchor: HTMLElement, title: string, mark: FileSyncMark, progress: string | null, actions: SyncCardActions): void {
  closeSyncCard();
  const card = el("div", `sync-card ${mark.state}`);
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", `Sync of ${title}`);
  card.append(el("b", "sync-card-title", title.toUpperCase()), el("p", "sync-card-state", progress ? `SYNCING… ${progress}` : mark.label));

  const list = el("ul", "sync-card-list");
  const here = el("li", "ok");
  here.append(el("span", "sync-dot"), el("span", "sync-who", mark.on[0] ?? "This computer"), el("span", "sync-what", "this computer"));
  list.append(here);
  for (const line of mark.lines) {
    const li = el("li", line.state);
    li.append(el("span", "sync-dot"), el("span", "sync-who", line.name), el("span", "sync-what", line.text));
    list.append(li);
  }
  card.append(list);
  // Why it asks for a look.
  for (const why of mark.why) card.append(el("p", `sync-card-why ${why.kind}`, why.text));
  if (mark.last) card.append(el("p", "sync-card-note", `Worked on last: ${mark.last.here ? "this computer" : mark.last.name}, ${ago(mark.last.at)}.`));
  if (mark.needs.length) card.append(el("p", "sync-card-note need", `Needs to run the sync: ${mark.needs.join(", ")}.`));

  const row = el("div", "sync-card-actions");
  const go = el("button", "primary", progress ? "SYNCING…" : "SYNC NOW");
  go.type = "button";
  go.disabled = progress !== null;
  go.addEventListener("click", () => {
    closeSyncCard();
    actions.sync();
  });
  row.append(go);
  if (mark.held) {
    const apply = el("button", "", "APPLY DELETIONS");
    apply.type = "button";
    apply.addEventListener("click", () => {
      closeSyncCard();
      actions.apply();
    });
    row.append(apply);
  }
  if (mark.why.some((w) => w.kind === "conflict")) {
    const dismiss = el("button", "", "DISMISS");
    dismiss.type = "button";
    dismiss.title = "I have read this: stop showing the conflict (both versions stay in the backups)";
    dismiss.addEventListener("click", () => {
      closeSyncCard();
      actions.dismiss();
    });
    row.append(dismiss);
  }
  const backups = el("button", "", "BACKUPS");
  backups.type = "button";
  backups.addEventListener("click", () => {
    closeSyncCard();
    actions.backups();
  });
  row.append(backups);
  card.append(row);

  document.body.append(card);
  open = card;
  const r = anchor.getBoundingClientRect();
  const box = card.getBoundingClientRect();
  const x = Math.min(r.left, window.innerWidth - box.width - 8);
  const y = r.bottom + 4 + box.height > window.innerHeight - 8 ? Math.max(8, r.top - box.height - 4) : r.bottom + 4;
  card.style.left = `${Math.max(8, x)}px`;
  card.style.top = `${y}px`;
  go.focus({ preventScroll: true });
}

window.addEventListener(
  "pointerdown",
  (event) => {
    if (open && !open.contains(event.target as Node) && !(event.target as HTMLElement).closest?.(".proj-sync")) closeSyncCard();
  },
  true,
);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeSyncCard();
});
window.addEventListener("blur", closeSyncCard);
window.addEventListener("resize", closeSyncCard);
