import assert from "node:assert/strict";
import test from "node:test";
import { WS_CLOSE_CODE } from "@castman/shared";
import {
  BROWSER_ID_STORAGE_KEY,
  BROWSER_LABEL_STORAGE_KEY,
  canReuseCachedPairingGrant,
  detectBrowserKind,
  defaultBrowserLabel,
  evaluatePairingStartError,
  evaluateRoomHealthProbeResult,
  evaluateSignalingCloseRecovery,
  getOrCreateBrowserId,
  getOrCreateTabClientId,
  INTERNAL_ERROR_FAILURES_BEFORE_PROBE,
  isFatalRoomCloseCode,
  isFatalRoomErrorCode,
  loadBrowserLabel,
  MAX_SIGNALING_RECONNECT_ATTEMPTS,
  PAIRING_EXPIRY_SAFETY_MS,
  PAIRING_GRANT_STORAGE_KEY,
  resolveInitialRoom,
  ROOM_STORAGE_KEY,
  saveBrowserLabel,
  shouldStopSignalingAutoReconnect,
  SIGNALING_FAILURES_BEFORE_PROBE,
  TAB_CLIENT_ID_STORAGE_KEY,
} from "../src/core/roomPolicy.ts";

test("roomPolicy uses castman native storage keys", () => {
  assert.equal(ROOM_STORAGE_KEY, "castman_room_id");
  assert.equal(PAIRING_GRANT_STORAGE_KEY, "castman_pair_ticket");
  assert.equal(TAB_CLIENT_ID_STORAGE_KEY, "castman_tab_id");
});

test("resolveInitialRoom generates only on first open and reuses stored room on refresh", () => {
  // First open: neither URL param nor stored room
  assert.deepEqual(
    resolveInitialRoom({ urlRoom: null, storedRoom: null }),
    {
      roomId: null,
      source: "none",
      invalidUrlRoom: false,
      corruptedStoredRoom: false,
    },
  );

  // Subsequent refresh: reuses valid persisted room
  assert.deepEqual(
    resolveInitialRoom({ urlRoom: null, storedRoom: "room_1234abcd5678ef90" }),
    {
      roomId: "room_1234abcd5678ef90",
      source: "storage",
      invalidUrlRoom: false,
      corruptedStoredRoom: false,
    },
  );

  // Explicit URL bookmark takes precedence over stored room
  assert.deepEqual(
    resolveInitialRoom({
      urlRoom: "mycar2026",
      storedRoom: "room_1234abcd5678ef90",
    }),
    {
      roomId: "mycar2026",
      source: "url",
      invalidUrlRoom: false,
      corruptedStoredRoom: false,
    },
  );
});

test("resolveInitialRoom falls back from invalid URL room and flags corrupted stored room", () => {
  assert.deepEqual(
    resolveInitialRoom({ urlRoom: "x!", storedRoom: "room_valid_1234" }),
    {
      roomId: "room_valid_1234",
      source: "storage",
      invalidUrlRoom: true,
      corruptedStoredRoom: false,
    },
  );

  assert.deepEqual(
    resolveInitialRoom({ urlRoom: null, storedRoom: "bad room!!" }),
    {
      roomId: null,
      source: "none",
      invalidUrlRoom: false,
      corruptedStoredRoom: true,
    },
  );
});

test("canReuseCachedPairingGrant reuses only pending, matching-room, non-expiring grants", () => {
  const now = 1_000_000;
  const baseGrant = {
    code: "AB23CD",
    roomId: "room_abc12345",
    status: "pending" as const,
    expiresAt: now + PAIRING_EXPIRY_SAFETY_MS + 5_000,
  };

  assert.equal(canReuseCachedPairingGrant(baseGrant, "room_abc12345", now), true);
  assert.equal(canReuseCachedPairingGrant(baseGrant, "room_other", now), false);
  assert.equal(
    canReuseCachedPairingGrant(
      { ...baseGrant, status: "approved" },
      "room_abc12345",
      now,
    ),
    false,
  );
  assert.equal(
    canReuseCachedPairingGrant(
      { ...baseGrant, expiresAt: now + PAIRING_EXPIRY_SAFETY_MS },
      "room_abc12345",
      now,
    ),
    false,
  );
  assert.equal(
    canReuseCachedPairingGrant(
      { ...baseGrant, code: "short" },
      "room_abc12345",
      now,
    ),
    false,
  );
});

test("getOrCreateTabClientId persists stable clientId across same-tab refreshes", () => {
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };

  let seq = 0;
  const gen = () => `tab-client-id-${++seq}`;

  const first = getOrCreateTabClientId(mockStorage, gen);
  const afterRefresh = getOrCreateTabClientId(mockStorage, gen);

  assert.equal(first, "tab-client-id-1");
  assert.equal(afterRefresh, first);
  assert.equal(map.get(TAB_CLIENT_ID_STORAGE_KEY), first);

  // Handles restricted/throwing storage without crashing
  const brokenStorage = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  assert.equal(getOrCreateTabClientId(brokenStorage, gen), "tab-client-id-2");
});

test("evaluateSignalingCloseRecovery preserves room on transient drops and active cast, escalates fatal errors", () => {
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: WS_CLOSE_CODE.REPLACED_BY_SELF,
      openedBeforeClose: false,
      consecutiveFailedOpens: 0,
      inActiveCast: false,
    }),
    "ignore",
  );
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: WS_CLOSE_CODE.OCCUPIED,
      openedBeforeClose: false,
      consecutiveFailedOpens: 5,
      inActiveCast: false,
    }),
    "occupied",
  );
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: WS_CLOSE_CODE.SUPERSEDED,
      openedBeforeClose: true,
      consecutiveFailedOpens: 0,
      inActiveCast: true,
    }),
    "superseded",
  );

  // Fatal room close codes trigger regeneration when idle, but NEVER disturb active casting
  assert.equal(isFatalRoomCloseCode(WS_CLOSE_CODE.ROOM_UNRECOVERABLE), true);
  assert.equal(isFatalRoomCloseCode(1008), true);
  assert.equal(isFatalRoomCloseCode(1006), false);
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: WS_CLOSE_CODE.ROOM_UNRECOVERABLE,
      openedBeforeClose: false,
      consecutiveFailedOpens: 1,
      inActiveCast: false,
    }),
    "regenerate_room",
  );
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: WS_CLOSE_CODE.ROOM_UNRECOVERABLE,
      openedBeforeClose: false,
      consecutiveFailedOpens: 1,
      inActiveCast: true,
    }),
    "reconnect",
  );

  // Transient 1006 drop after an open connection or single failure stays in reconnect
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: 1006,
      openedBeforeClose: true,
      consecutiveFailedOpens: 0,
      inActiveCast: false,
    }),
    "reconnect",
  );
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: 1006,
      openedBeforeClose: false,
      consecutiveFailedOpens: SIGNALING_FAILURES_BEFORE_PROBE - 1,
      inActiveCast: false,
    }),
    "reconnect",
  );

  // Repeated failed handshakes or repeated 1011 internal errors trigger health probe
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: 1006,
      openedBeforeClose: false,
      consecutiveFailedOpens: SIGNALING_FAILURES_BEFORE_PROBE,
      inActiveCast: false,
    }),
    "probe_room_health",
  );
  assert.equal(
    evaluateSignalingCloseRecovery({
      code: 1011,
      openedBeforeClose: true,
      consecutiveFailedOpens: INTERNAL_ERROR_FAILURES_BEFORE_PROBE,
      inActiveCast: false,
    }),
    "probe_room_health",
  );
});

test("evaluateRoomHealthProbeResult regenerates only on genuine room failures, never on outages or bad passcode", () => {
  assert.equal(
    evaluateRoomHealthProbeResult({
      roomProbeStatus: "invalid_room",
      serviceHealthy: true,
    }),
    "regenerate_room",
  );
  assert.equal(
    evaluateRoomHealthProbeResult({
      roomProbeStatus: "room_unrecoverable",
      serviceHealthy: true,
    }),
    "regenerate_room",
  );
  // If entire service is unhealthy too, keep the room instead of blindly rotating
  assert.equal(
    evaluateRoomHealthProbeResult({
      roomProbeStatus: "room_unrecoverable",
      serviceHealthy: false,
    }),
    "keep_room",
  );
  // If room DO is healthy (e.g. proxy blocks WSS), keep the user's paired room
  assert.equal(
    evaluateRoomHealthProbeResult({
      roomProbeStatus: "healthy",
      serviceHealthy: true,
    }),
    "keep_room",
  );
  assert.equal(
    evaluateRoomHealthProbeResult({
      roomProbeStatus: "network_error",
      serviceHealthy: false,
    }),
    "keep_room",
  );
  assert.equal(
    evaluateRoomHealthProbeResult({
      roomProbeStatus: "unauthorized",
      serviceHealthy: true,
    }),
    "require_passcode",
  );
});

test("evaluatePairingStartError and isFatalRoomErrorCode classify room errors precisely", () => {
  assert.equal(
    evaluatePairingStartError({ status: 400, code: "INVALID_ROOM_ID" }),
    "regenerate_room",
  );
  assert.equal(
    evaluatePairingStartError({ status: 401, code: "INVALID_PASSCODE" }),
    "require_passcode",
  );
  assert.equal(
    evaluatePairingStartError({ status: 503 }),
    "keep_room",
  );
  assert.equal(evaluatePairingStartError({}), "keep_room");

  assert.equal(isFatalRoomErrorCode("INVALID_ROOM_ID"), true);
  assert.equal(isFatalRoomErrorCode("ROOM_UNRECOVERABLE"), true);
  assert.equal(isFatalRoomErrorCode("INVALID_JSON"), false);
  assert.equal(isFatalRoomErrorCode(undefined), false);
});

test("shouldStopSignalingAutoReconnect halts idle reconnect loops after bounded failures", () => {
  assert.equal(
    shouldStopSignalingAutoReconnect({
      consecutiveFailedOpens: MAX_SIGNALING_RECONNECT_ATTEMPTS - 1,
      inActiveCast: false,
    }),
    false,
  );
  assert.equal(
    shouldStopSignalingAutoReconnect({
      consecutiveFailedOpens: MAX_SIGNALING_RECONNECT_ATTEMPTS,
      inActiveCast: false,
    }),
    true,
  );
  assert.equal(
    shouldStopSignalingAutoReconnect({
      consecutiveFailedOpens: MAX_SIGNALING_RECONNECT_ATTEMPTS + 5,
      inActiveCast: true,
    }),
    false,
  );
});

test("browser identity helpers persist browserId/browserLabel and recover 4005 pairing_revoked", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  let n = 0;
  const bId1 = getOrCreateBrowserId(mockStorage, () => `browser-id-${++n}`);
  const bId2 = getOrCreateBrowserId(mockStorage, () => `browser-id-${++n}`);
  assert.equal(bId1, "browser-id-1");
  assert.equal(bId2, bId1);
  assert.equal(store.get(BROWSER_ID_STORAGE_KEY), "browser-id-1");

  assert.equal(loadBrowserLabel(null, "Chrome/123", "abcd7f3a"), "Chrome · 7F3A");
  assert.equal(defaultBrowserLabel("Mozilla/5.0 (NIO; Banyan)"), "蔚来车机");
  assert.equal(loadBrowserLabel(mockStorage, "Mozilla/5.0 (NIO)"), "蔚来车机");
  assert.equal(saveBrowserLabel(mockStorage, "  蔚来 ES8 主力车  "), "蔚来 ES8 主力车");
  assert.equal(store.get(BROWSER_LABEL_STORAGE_KEY), "蔚来 ES8 主力车");
  assert.equal(loadBrowserLabel(mockStorage, "Mozilla/5.0 (Chrome/)", "abcd7f3a"), "蔚来 ES8 主力车");

  assert.equal(
    evaluateSignalingCloseRecovery({
      code: WS_CLOSE_CODE.PAIRING_REVOKED,
      openedBeforeClose: true,
      consecutiveFailedOpens: 0,
      inActiveCast: true,
    }),
    "pairing_revoked",
  );
});

test("car and Edge identifiers take precedence over Chromium", () => {
  for (const [token, kind] of [["NioBrowser","nio"],["Tesla","tesla"],["DiLink","byd"],
    ["QtCarBrowser","car"],["Edg/123","edge"],["","chrome"]]) {
    assert.equal(detectBrowserKind("Chrome/123 Safari/555 " + token), kind);
  }
  assert.equal(detectBrowserKind(""), "browser");
});
