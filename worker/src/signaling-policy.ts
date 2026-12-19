import type { PeerRole, RoomPairingState, SignalingMessage } from "@castman/shared";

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

export type PhonePairingCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: "unpaired" | "epoch_mismatch" | "phone_mismatch";
    };

export function parsePairEpochParam(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * Validates whether a connecting phone WebSocket may enter the signaling room.
 * - Backward compatible: legacy clients without `pairEpoch` or uninitialized
 *   rooms with `roomPairEpoch === 0` are permitted.
 * - Epoch-aware phone clients must match the room's active paired state & epoch
 *   (and `pairedPhoneId` if both are present), otherwise they are rejected
 *   with `WS_CLOSE_CODE.PAIRING_REVOKED (4005)`.
 */
export function evaluatePhonePairingAccess(params: {
  roomPaired: boolean;
  roomPairEpoch: number;
  roomPairedPhoneId?: string | null;
  clientPairEpoch: number | null;
  clientPhoneId?: string | null;
}): PhonePairingCheckResult {
  if (params.clientPairEpoch === null || params.roomPairEpoch <= 0) {
    return { allowed: true };
  }
  if (!params.roomPaired) {
    return { allowed: false, reason: "unpaired" };
  }
  if (params.clientPairEpoch !== params.roomPairEpoch) {
    return { allowed: false, reason: "epoch_mismatch" };
  }
  const expectedPhoneId = params.roomPairedPhoneId?.trim() || "";
  const actualPhoneId = params.clientPhoneId?.trim() || "";
  if (expectedPhoneId && actualPhoneId && expectedPhoneId !== actualPhoneId) {
    return { allowed: false, reason: "phone_mismatch" };
  }
  return { allowed: true };
}

export const PENDING_CAST_TTL_MS = 120_000;
export const SOCKET_IDLE_TIMEOUT_MS = 90_000;
export const MIN_ALARM_DELAY_MS = 5_000;

export interface SocketActivityMeta {
  lastSeenAt?: number;
  connectedAt?: number;
}

export function getSocketLastSeenAt(
  att: SocketActivityMeta | null | undefined,
  fallbackNow?: number,
): number | null {
  if (typeof att?.lastSeenAt === "number" && Number.isFinite(att.lastSeenAt)) {
    return att.lastSeenAt;
  }
  if (
    typeof att?.connectedAt === "number" &&
    Number.isFinite(att.connectedAt)
  ) {
    return att.connectedAt;
  }
  return typeof fallbackNow === "number" && Number.isFinite(fallbackNow)
    ? fallbackNow
    : null;
}

export function isSocketIdleExpired(
  att: SocketActivityMeta | null | undefined,
  nowMs = Date.now(),
  idleTimeoutMs = SOCKET_IDLE_TIMEOUT_MS,
): boolean {
  const lastSeenAt = getSocketLastSeenAt(att);
  if (lastSeenAt === null) return false;
  return nowMs - lastSeenAt >= idleTimeoutMs;
}

export function computeNextIdleAlarmAt(
  metas: ReadonlyArray<SocketActivityMeta | null | undefined>,
  nowMs = Date.now(),
  idleTimeoutMs = SOCKET_IDLE_TIMEOUT_MS,
  minDelayMs = MIN_ALARM_DELAY_MS,
): number | null {
  let earliestLastSeenAt: number | null = null;
  for (const att of metas) {
    const lastSeen = getSocketLastSeenAt(att);
    if (lastSeen === null) continue;
    if (earliestLastSeenAt === null || lastSeen < earliestLastSeenAt) {
      earliestLastSeenAt = lastSeen;
    }
  }
  if (earliestLastSeenAt === null) return null;
  return Math.max(nowMs + minDelayMs, earliestLastSeenAt + idleTimeoutMs);
}

export function parseProbeCapableParam(raw: string | null): boolean {
  return raw === "1" || raw === "true";
}

export function isPendingCastActive(
  expiresAt: number | null | undefined,
  nowMs = Date.now(),
): boolean {
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > nowMs;
}

export function computePendingCastWindow(
  nowMs = Date.now(),
  ttlMs = PENDING_CAST_TTL_MS,
): { requestedAt: number; expiresAt: number } {
  const safeTtl = Math.max(10_000, Math.min(ttlMs, 10 * 60_000));
  return {
    requestedAt: nowMs,
    expiresAt: nowMs + safeTtl,
  };
}

export function labelDecision(current: number, edit: unknown, now: number) {
  if (typeof edit !== "number" || !Number.isSafeInteger(edit) || edit <= 0 || edit > now + 300_000) {
    return "invalid";
  }
  return edit > current ? "accept" : "restore";
}

export function canWatchWake(
  state: RoomPairingState,
  phoneId: string | undefined,
  browserId: string | undefined,
  epoch: number | null | undefined,
): boolean {
  return state.paired && !!phoneId && !!browserId && state.pairEpoch > 0 &&
    state.pairedPhoneId === phoneId && state.browserId === browserId && state.pairEpoch === epoch;
}
