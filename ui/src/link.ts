import type { Backend, LinkEvent, Peer } from "./backend";
import { Dialog } from "./dialog";

/** How long an invite code can be used (the backend closes it then). */
const INVITE_MINUTES = 10;
const CLOSE_AFTER = 5000;

/**
 * Connecting two computers, as the person sees it.
 *
 * On the same network: CONNECT on one computer makes both show the same
 * six digits; pressing THEY MATCH on both connects them. Somewhere else:
 * one computer shows a one-time invite code, the other types it.
 */
export class LinkFlows {
  /** The dialog for the connection being confirmed, by computer id. */
  private pairing: { id: string; name: string; dialog: Dialog } | null = null;
  private inviting: Dialog | null = null;
  /** Requests this computer made and then cancelled before the digits came. */
  private cancelled = new Set<string>();

  constructor(
    private backend: Backend,
    private changed: () => void,
  ) {
    backend.onLink((event) => this.on(event));
  }

  private on(event: LinkEvent): void {
    if (event.type === "changed") return this.changed();
    if (event.type === "pair") return this.showDigits(event);
    if (event.type === "pair-done") return this.pairDone(event);
    this.inviteDone(event);
  }

  // ---- same network -------------------------------------------------------------------

  /** CONNECT on a computer heard on this network. */
  connect(peer: Peer): void {
    this.pairing?.dialog.close();
    const dialog = new Dialog(`CONNECT TO ${peer.name.toUpperCase()}`);
    dialog.text(`Asking ${peer.name}…`);
    dialog.button("CANCEL", "", () => {
      this.cancelled.add(peer.id);
      dialog.close();
    });
    this.cancelled.delete(peer.id);
    this.track(peer.id, peer.name, dialog);
    // The outcome arrives as an event, for both computers alike.
    void this.backend.linkPair(peer.id).catch(() => {});
  }

  private track(id: string, name: string, dialog: Dialog): void {
    const entry = { id, name, dialog };
    this.pairing = entry;
    dialog.onClose = () => {
      if (this.pairing !== entry) return;
      this.pairing = null;
      void this.backend.linkPairAnswer(id, false).catch(() => {});
    };
  }

  private showDigits(event: Extract<LinkEvent, { type: "pair" }>): void {
    const name = event.name || "A computer";
    if (!event.incoming && this.cancelled.delete(event.id)) {
      void this.backend.linkPairAnswer(event.id, false).catch(() => {});
      return;
    }
    let dialog = this.pairing?.id === event.id ? this.pairing.dialog : null;
    if (!dialog) {
      this.pairing?.dialog.close();
      dialog = new Dialog("");
      this.track(event.id, name, dialog);
    }
    dialog.clear();
    dialog.title(event.incoming ? `${name.toUpperCase()} WANTS TO CONNECT` : `CONNECT TO ${name.toUpperCase()}`);
    const system = event.os ? ` (${event.os})` : "";
    dialog.text(
      event.incoming
        ? `${name}${system}${event.nearby === false ? "" : ", on your network,"} is asking to connect to this computer. Connected computers can read each other's conversations and project files, so only accept a computer that is yours.`
        : `${name}${system} is showing a code too.`,
    );
    dialog.code(event.code);
    const hint = dialog.text(`If ${name} shows the same code, press THEY MATCH on both computers. If it shows another code, or none, cancel.`);
    const match = dialog.button("THEY MATCH", "primary");
    const cancel = dialog.button(event.incoming ? "REFUSE" : "CANCEL", "", () => dialog.close());
    match.addEventListener("click", () => {
      match.disabled = true;
      cancel.textContent = "CANCEL";
      hint.textContent = `Waiting for THEY MATCH on ${name}…`;
      void this.backend.linkPairAnswer(event.id, true).catch(() => {});
    });
    if (event.incoming) void this.backend.attention("Claude Terminal", `${name} wants to connect to this computer`, true, true).catch(() => {});
  }

  private pairDone(event: Extract<LinkEvent, { type: "pair-done" }>): void {
    const current = this.pairing?.id === event.id ? this.pairing : null;
    // A request that ended before anything was shown here needs no dialog.
    if (!current) return;
    this.pairing = null;
    const { dialog, name } = current;
    dialog.onClose = () => {};
    dialog.clear();
    if (event.ok) {
      dialog.title("CONNECTED");
      dialog.text(`${event.name || name} is now one of your computers. The conversations of the projects you have on both stay in step from here on.`);
      window.setTimeout(() => dialog.close(), CLOSE_AFTER);
    } else {
      dialog.title("NOT CONNECTED");
      dialog.text(event.reason || "Nothing was connected.");
    }
    dialog.button("CLOSE", "primary", () => dialog.close());
    this.changed();
  }

  // ---- anywhere: an invite code ---------------------------------------------------------

  /** Show a one-time code for a computer that is not on this network. */
  async invite(): Promise<void> {
    this.inviting?.close();
    const dialog = new Dialog("INVITE A COMPUTER");
    this.inviting = dialog;
    const status = dialog.text("Making a code…");
    const close = dialog.button("CANCEL", "", () => dialog.close());
    dialog.onClose = () => {
      if (this.inviting === dialog) this.inviting = null;
      void this.backend.linkInviteStop().catch(() => {});
    };
    try {
      const code = await this.backend.linkInviteStart();
      if (!dialog.open) return;
      dialog.clear();
      dialog.text("On the other computer, open Settings > Network, press ENTER A CODE and type:");
      dialog.code(code);
      dialog.text(
        `It works once, for ${INVITE_MINUTES} minutes, from anywhere with an internet connection. Whoever types it gets connected to this computer, so give it to nobody else.`,
      );
      const copy = dialog.button("COPY", "primary", () => {
        void navigator.clipboard.writeText(code).then(() => (copy.textContent = "COPIED"));
      });
      dialog.button("CANCEL", "", () => dialog.close());
    } catch (err) {
      status.textContent = String(err);
      close.textContent = "CLOSE";
    }
  }

  private inviteDone(event: Extract<LinkEvent, { type: "invite" }>): void {
    const dialog = this.inviting;
    if (!dialog) return;
    this.inviting = null;
    dialog.onClose = () => {};
    dialog.clear();
    if (event.state === "used") {
      dialog.title("CONNECTED");
      dialog.text(`${event.name || "The other computer"} is now one of your computers.`);
      window.setTimeout(() => dialog.close(), CLOSE_AFTER);
    } else {
      dialog.title("THE CODE RAN OUT");
      dialog.text("Nobody used it in time. Make a new one when the other computer is ready.");
    }
    dialog.button("CLOSE", "primary", () => dialog.close());
    this.changed();
  }

  /** Type the code another computer is showing. */
  join(): void {
    const dialog = new Dialog("ENTER AN INVITE CODE");
    dialog.text("On the computer you want to connect, open Settings > Network and press INVITE A COMPUTER. Type the code it shows:");
    const field = dialog.input("XXXX-XXXX-XXXX", "Invite code");
    const status = dialog.text("");
    status.setAttribute("role", "status");
    const go = dialog.button("CONNECT", "primary");
    const cancel = dialog.button("CANCEL", "", () => dialog.close());
    const submit = async () => {
      if (go.disabled || !field.value.trim()) return;
      go.disabled = true;
      field.disabled = true;
      status.textContent = "Looking for that computer… this can take up to half a minute.";
      try {
        const name = await this.backend.linkInviteJoin(field.value);
        if (!dialog.open) return;
        dialog.clear();
        dialog.title("CONNECTED");
        dialog.text(`${name || "The other computer"} is now one of your computers.`);
        dialog.button("CLOSE", "primary", () => dialog.close());
        window.setTimeout(() => dialog.close(), CLOSE_AFTER);
        this.changed();
      } catch (err) {
        status.textContent = String(err);
        go.disabled = false;
        field.disabled = false;
        cancel.textContent = "CLOSE";
        field.focus();
      }
    };
    go.addEventListener("click", () => void submit());
    field.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void submit();
    });
  }
}
