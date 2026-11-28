import type { Backend, HookEvent } from "./backend";
import type { Pane } from "./pane";
import { notifyDone, notifyNeeds, notifySound } from "./prefs";

const nameOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/**
 * Tell the user when a terminal needs them or is done, while the window is
 * in the background: a Windows notification and a flashing taskbar button.
 */
export class Notifier {
  private last = new WeakMap<Pane, number>();

  constructor(private backend: Backend) {}

  handle(pane: Pane, event: HookEvent): void {
    if (this.backend.demo || document.hasFocus()) return;
    const detail = (event.detail ?? "").trim();
    let title = "";
    let body = "";
    const project = nameOf(pane.cwd);
    if (event.event === "PermissionRequest" || event.event === "Notification") {
      // "Waiting for your input" comes a minute after a reply: Stop covered it.
      if (event.event === "Notification" && /waiting for your input/i.test(detail)) return;
      if (!notifyNeeds()) return;
      title = `${project}: Claude needs you`;
      body =
        event.event === "PermissionRequest"
          ? `Asks to use ${event.tool ?? "a tool"}${detail ? `: ${detail}` : ""}`
          : detail || "Claude is waiting for an answer.";
    } else if (event.event === "Stop") {
      if (!notifyDone()) return;
      title = `${project}: Claude is done`;
      body = "The reply is finished. Your turn.";
    } else {
      return;
    }
    // A permission prompt can arrive as two events: show one.
    const now = Date.now();
    if (now - (this.last.get(pane) ?? 0) < 4000) return;
    this.last.set(pane, now);
    this.backend.attention(title, body, true, notifySound()).catch((err) => console.error("notify", err));
  }
}
