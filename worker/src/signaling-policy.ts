import type { PeerRole, SignalingMessage } from "@niocast/shared";

export interface RoomPeerMeta {
  role: PeerRole;
  clientId?: string;
}

export type RelayableSignalingMessage = Extract<
  SignalingMessage,
  { type: "offer" | "answer" | "candidate" | "command" }
>;

/**
 * Determines whether a connecting web client is the exact same browser session
 * reconnecting after a network drop (so its own half-open stale socket should
 * be silently replaced instead of rejecting with `4001 host_occupied`).
 */
export function isSameClientReconnect(
  role: PeerRole,
  incomingClientId: string,
  existingSameRole: ReadonlyArray<RoomPeerMeta | null>,
): boolean {
  if (role !== "web" || !incomingClientId || existingSameRole.length === 0) {
    return false;
  }
  return existingSameRole.every(
    (att) => att !== null && att.clientId === incomingClientId,
  );
}

/**
 * Only emit `peer.offline` to the opposite role when NO other socket of the closing
 * socket's role remains connected in the room. This prevents stale-socket
 * teardown during seamless reconnects from triggering spurious `peer.offline` events.
 */
export function shouldNotifyPeerOffline(
  closingRole: PeerRole,
  remainingPeers: ReadonlyArray<RoomPeerMeta | null>,
): boolean {
  return !remainingPeers.some((att) => att?.role === closingRole);
}

/**
 * Identifies signaling messages that the Durable Object room relays directly
 * from one peer role to the opposite peer role.
 */
export function isRelayableSignalingMessage(
  msg: { type?: unknown } | null | undefined,
): msg is RelayableSignalingMessage {
  return (
    msg !== null &&
    msg !== undefined &&
    (msg.type === "offer" ||
      msg.type === "answer" ||
      msg.type === "candidate" ||
      msg.type === "command")
  );
}
