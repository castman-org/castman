import { isValidRoomId, PAIR_CODE_RE, WS_CLOSE_CODE } from "@castman/shared";

export const ROOM_STORAGE_KEY = "castman_room_id";
export const PAIRING_GRANT_STORAGE_KEY = "castman_pair_ticket";
export const TAB_CLIENT_ID_STORAGE_KEY = "castman_tab_id";
export const BROWSER_ID_STORAGE_KEY = "castman_browser_id";
export const BROWSER_LABEL_STORAGE_KEY = "castman_browser_label";

export const PAIRING_EXPIRY_SAFETY_MS = 15_000;
export const SIGNALING_FAILURES_BEFORE_PROBE = 3;
export const INTERNAL_ERROR_FAILURES_BEFORE_PROBE = 2;
export const MAX_AUTO_ROOM_REGENERATIONS = 1;
export const MAX_SIGNALING_RECONNECT_ATTEMPTS = 4;

export interface CachedPairingGrant {
  code: string;
  roomId: string;
  status: "pending" | "approved" | "expired";
  expiresAt: number;
}

export interface InitialRoomResolution {
  roomId: string | null;
  source: "url" | "storage" | "none";
  invalidUrlRoom: boolean;
  corruptedStoredRoom: boolean;
}

export type SignalingCloseRecoveryAction =
  | "ignore"
  | "occupied"
  | "superseded"
  | "pairing_revoked"
  | "regenerate_room"
  | "probe_room_health"
  | "reconnect";

export type RoomHealthProbeStatus =
  | "healthy"
  | "invalid_room"
  | "room_unrecoverable"
  | "unauthorized"
  | "network_error";

export type RoomHealthProbeDecision =
  | "regenerate_room"
  | "require_passcode"
  | "keep_room";

export type PairingStartErrorDecision =
  | "regenerate_room"
  | "require_passcode"
  | "keep_room";

const FATAL_ROOM_ERROR_CODES = new Set([
  "INVALID_ROOM_ID",
  "ROOM_UNRECOVERABLE",
  "ROOM_CORRUPTED",
]);

/**
 * Resolves which room the web client should join on page open/refresh.
 * Priority: valid `?room=` URL param > valid persisted `localStorage` room > generate fresh room.
 */
export function resolveInitialRoom(params: {
  urlRoom: string | null | undefined;
  storedRoom: string | null | undefined;
}): InitialRoomResolution {
  const rawUrl = typeof params.urlRoom === "string" ? params.urlRoom.trim() : "";
  const rawStored =
    typeof params.storedRoom === "string" ? params.storedRoom.trim() : "";

  let invalidUrlRoom = false;
  if (rawUrl.length > 0) {
    if (isValidRoomId(rawUrl)) {
      return {
        roomId: rawUrl,
        source: "url",
        invalidUrlRoom: false,
        corruptedStoredRoom: false,
      };
    }
    invalidUrlRoom = true;
  }

  if (rawStored.length > 0) {
    if (isValidRoomId(rawStored)) {
      return {
        roomId: rawStored,
        source: "storage",
        invalidUrlRoom,
        corruptedStoredRoom: false,
      };
    }
    return {
      roomId: null,
      source: "none",
      invalidUrlRoom,
      corruptedStoredRoom: true,
    };
  }

  return {
    roomId: null,
    source: "none",
    invalidUrlRoom,
    corruptedStoredRoom: false,
  };
}

/**
 * Reuses a cached 6-digit pairing grant across fast page refreshes when it belongs
 * to the exact same room, is still pending, and has enough TTL remaining.
 */
export function canReuseCachedPairingGrant(
  grant: CachedPairingGrant | null | undefined,
  roomId: string,
  nowMs: number,
): grant is CachedPairingGrant {
  if (!grant) return false;
  if (grant.roomId !== roomId) return false;
  if (grant.status !== "pending") return false;
  if (!PAIR_CODE_RE.test(grant.code)) return false;
  if (!Number.isFinite(grant.expiresAt)) return false;
  return grant.expiresAt - nowMs > PAIRING_EXPIRY_SAFETY_MS;
}

/**
 * Keeps a stable per-tab `clientId` in `sessionStorage` so refreshing the same tab
 * cleanly triggers `sameClientReconnect` in SignalingRoom instead of hitting `4001 web_occupied`,
 * while separate tabs/devices still receive distinct client IDs.
 */
export function getOrCreateTabClientId(
  storage: Pick<Storage, "getItem" | "setItem"> | null | undefined,
  generateId: () => string,
): string {
  if (storage) {
    try {
      const existing = storage.getItem(TAB_CLIENT_ID_STORAGE_KEY)?.trim();
      if (existing && existing.length >= 8 && existing.length <= 64) {
        return existing;
      }
    } catch {
      // ignore restricted storage
    }
  }
  const fresh = generateId();
  if (storage) {
    try {
      storage.setItem(TAB_CLIENT_ID_STORAGE_KEY, fresh);
    } catch {
      // ignore storage quota/privacy errors
    }
  }
  return fresh;
}

export function getOrCreateBrowserId(
  storage: Pick<Storage, "getItem" | "setItem"> | null | undefined,
  generateId: () => string,
): string {
  if (storage) {
    try {
      const existing = storage.getItem(BROWSER_ID_STORAGE_KEY)?.trim();
      if (existing && existing.length >= 6 && existing.length <= 64) {
        return existing;
      }
    } catch {
      // ignore restricted storage
    }
  }
  const fresh = generateId();
  if (storage) {
    try {
      storage.setItem(BROWSER_ID_STORAGE_KEY, fresh);
    } catch {
      // ignore storage quota/privacy errors
    }
  }
  return fresh;
}

export function defaultBrowserLabel(userAgent = "", browserId = ""): string {
  const name = detectBrowserLabel(userAgent);
  return browserId ? name.replace(/ 浏览器$/, "") + " · " + browserId.slice(-4).toUpperCase() : name;
}

export function detectBrowserKind(ua: string) {
  if (/NioBrowser|\bNIO\b|Banyan|Cedar/i.test(ua)) return "nio";
  if (/Tesla/i.test(ua)) return "tesla";
  if (/\bBYD\b|DiLink/i.test(ua)) return "byd";
  if (/CarBrowser|AutoBrowser|Automotive|CarOS|HeadUnit|Android Auto\b/i.test(ua)) return "car";
  if (/Edg(?:e|A|iOS)?\//i.test(ua)) return "edge";
  if (/Firefox\/|FxiOS\//i.test(ua)) return "firefox";
  if (/Chrome\/|CriOS\//i.test(ua)) return "chrome";
  if (/Safari\//i.test(ua)) return "safari";
  return "browser";
}

function detectBrowserLabel(ua: string): string {
  return {
    nio: "蔚来车机", tesla: "Tesla 车机", byd: "比亚迪车机", car: "智能座舱",
    edge: "Edge 浏览器", chrome: "Chrome 浏览器", firefox: "Firefox 浏览器",
    safari: "Safari 浏览器", browser: "浏览器",
  }[detectBrowserKind(ua)];
}

export function loadBrowserLabel(
  storage: Pick<Storage, "getItem"> | null | undefined,
  userAgent = "",
  browserId = "",
): string {
  if (storage) {
    try {
      const saved = storage.getItem(BROWSER_LABEL_STORAGE_KEY)?.trim();
      if (saved && saved.length > 0) {
        return saved.slice(0, 64);
      }
    } catch {
      // ignore
    }
  }
  return defaultBrowserLabel(userAgent, browserId);
}

export function saveBrowserLabel(
  storage: Pick<Storage, "setItem" | "removeItem"> | null | undefined,
  label: string,
): string {
  const clean = label.trim().slice(0, 64);
  if (storage) {
    try {
      if (clean) {
        storage.setItem(BROWSER_LABEL_STORAGE_KEY, clean);
      } else {
        storage.removeItem(BROWSER_LABEL_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }
  return clean;
}

export function isFatalRoomCloseCode(code: number): boolean {
  return (
    code === WS_CLOSE_CODE.ROOM_UNRECOVERABLE ||
    code === 1008 ||
    code === 1003
  );
}

export function isFatalRoomErrorCode(code: string | undefined): boolean {
  return typeof code === "string" && FATAL_ROOM_ERROR_CODES.has(code);
}

/**
 * Decides how to react when the signaling WebSocket closes.
 * Never rotates a room during active casting, on occupancy/takeover, or on transient drops.
 */
export function evaluateSignalingCloseRecovery(params: {
  code: number;
  openedBeforeClose: boolean;
  consecutiveFailedOpens: number;
  inActiveCast: boolean;
}): SignalingCloseRecoveryAction {
  if (params.code === WS_CLOSE_CODE.REPLACED_BY_SELF) {
    return "ignore";
  }
  if (params.code === WS_CLOSE_CODE.OCCUPIED) {
    return "occupied";
  }
  if (params.code === WS_CLOSE_CODE.SUPERSEDED) {
    return "superseded";
  }
  if (params.code === WS_CLOSE_CODE.PAIRING_REVOKED) {
    return "pairing_revoked";
  }
  if (params.inActiveCast) {
    return "reconnect";
  }
  if (isFatalRoomCloseCode(params.code)) {
    return "regenerate_room";
  }
  if (
    params.code === 1011 &&
    params.consecutiveFailedOpens >= INTERNAL_ERROR_FAILURES_BEFORE_PROBE
  ) {
    return "probe_room_health";
  }
  if (
    !params.openedBeforeClose &&
    params.consecutiveFailedOpens >= SIGNALING_FAILURES_BEFORE_PROBE
  ) {
    return "probe_room_health";
  }
  return "reconnect";
}

/**
 * Evaluates `/api/room/:roomId/health` + `/api/health` results to distinguish
 * an unrecoverable room Durable Object error from a network outage, blocked WSS, or bad passcode.
 */
export function evaluateRoomHealthProbeResult(params: {
  roomProbeStatus: RoomHealthProbeStatus;
  serviceHealthy: boolean;
}): RoomHealthProbeDecision {
  if (params.roomProbeStatus === "invalid_room") {
    return "regenerate_room";
  }
  if (params.roomProbeStatus === "unauthorized") {
    return "require_passcode";
  }
  if (
    params.roomProbeStatus === "room_unrecoverable" &&
    params.serviceHealthy
  ) {
    return "regenerate_room";
  }
  return "keep_room";
}

export function evaluatePairingStartError(params: {
  status?: number;
  code?: string;
}): PairingStartErrorDecision {
  if (params.status === 401 || params.code === "INVALID_PASSCODE") {
    return "require_passcode";
  }
  if (params.status === 400 && params.code === "INVALID_ROOM_ID") {
    return "regenerate_room";
  }
  return "keep_room";
}

/**
 * Stops idle signaling auto-reconnect loops after bounded consecutive failed opens
 * so the page shows a clear error prompt instead of spinning forever offline.
 */
export function shouldStopSignalingAutoReconnect(params: {
  consecutiveFailedOpens: number;
  inActiveCast: boolean;
}): boolean {
  return (
    !params.inActiveCast &&
    params.consecutiveFailedOpens >= MAX_SIGNALING_RECONNECT_ATTEMPTS
  );
}
