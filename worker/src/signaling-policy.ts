import type { PeerRole } from "@niocast/shared";

export interface RoomPeerMeta {
  role: PeerRole;
  clientId?: string;
}

/**
 * Determines whether a connecting web client is the exact same browser session
 * reconnecting after a network drop (so its own half-open stale socket should
 * be silently replaced instead of rejecting with `4001 web_occupied`).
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
 * Only emit `peerLeft` to the opposite role when NO other socket of the closing
 * socket's role remains connected in the room. This prevents stale-socket
 * teardown during seamless reconnects from triggering spurious `peerLeft` events.
 */
export function shouldNotifyPeerLeft(
  closingRole: PeerRole,
  remainingPeers: ReadonlyArray<RoomPeerMeta | null>,
): boolean {
  return !remainingPeers.some((att) => att?.role === closingRole);
}
