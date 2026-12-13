import type { SignalingMessage } from "@niocast/shared";

export type PhonePresenceState = "offline" | "checking" | "online" | "unresponsive";

const RESPONSE_MS = 10_000;

/** A room can still list a half-open phone socket. Only a relayed phone message
 * confirms the peer. Worker responses (including pong) never renew this clock. */
export class PhonePresence {
  state: PhonePresenceState = "offline";
  private lastContact: number | null = null;
  private lastProbe: number | null = null;
  private expiresAt: number | null = null;

  reset(listed = false): void {
    this.state = listed ? "checking" : "offline";
    this.lastContact = null;
    this.lastProbe = null;
    this.expiresAt = null;
  }

  observe(msg: SignalingMessage, now: number): boolean {
    if (msg.type === "session.joined") {
      this.reset(msg.peers.some((peer) => peer.role === "phone"));
    } else if (msg.type === "peer.online" || msg.type === "peer.offline") {
      if (msg.role !== "phone") return false;
      this.reset(msg.type === "peer.online");
    } else if (
      this.state !== "offline" &&
      (msg.type === "command" || msg.type === "offer" ||
        msg.type === "answer" || msg.type === "candidate") &&
      msg.role === "phone"
    ) {
      this.state = "online";
      this.lastContact = now;
      this.lastProbe = null;
      this.expiresAt = null;
    } else {
      return false;
    }
    return true;
  }

  /** Absolute deadlines also cover a late callback after the tab was hidden. */
  poll(now: number, lanActive: boolean): { probe: boolean; delayMs: number | null } {
    if (this.state === "offline") return { probe: false, delayMs: null };
    const interval = lanActive ? 45_000 : 15_000;
    const due = this.lastContact === null ? now : this.lastContact + interval;
    // Switching back to standby can advance the next probe. Give that probe
    // time to return instead of applying a shorter timeout retroactively.
    if (this.expiresAt === null || (this.lastProbe === null && now < due)) {
      this.expiresAt = due + RESPONSE_MS;
    }
    if (now >= this.expiresAt) this.state = "unresponsive";
    const nextProbe = this.lastProbe === null ? due : this.lastProbe + interval;
    const probe = now >= nextProbe;
    if (probe) {
      this.lastProbe = now;
      this.expiresAt = Math.min(this.expiresAt, now + RESPONSE_MS);
    }
    const retry = probe ? now + interval : nextProbe;
    const next = this.state === "unresponsive" ? retry : Math.min(this.expiresAt, retry);
    return { probe, delayMs: Math.ceil(next - now) };
  }
}
