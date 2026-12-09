import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDataPlaneRecovery,
  FAILED_REBUILD_DELAY_MS,
  formatCastStatusText,
  LAN_DISCONNECTED_REBUILD_DELAY_MS,
  MAX_CONSECUTIVE_REBUILDS,
  PUBLIC_DISCONNECTED_REBUILD_DELAY_MS,
  shouldIgnoreSignalingPeerLeft,
  UNRECOVERABLE_DISCONNECTED_MS,
  UNRECOVERABLE_FAILED_OFFLINE_MS,
} from "../src/core/connectionPolicy.ts";

test("shouldIgnoreSignalingPeerLeft protects active WebRTC sessions from signaling churn", () => {
  assert.equal(
    shouldIgnoreSignalingPeerLeft({
      inCastView: true,
      dataPlaneSessionActive: true,
    }),
    true,
  );
  assert.equal(
    shouldIgnoreSignalingPeerLeft({
      inCastView: false,
      dataPlaneSessionActive: true,
    }),
    false,
  );
  assert.equal(
    shouldIgnoreSignalingPeerLeft({
      inCastView: true,
      dataPlaneSessionActive: false,
    }),
    false,
  );
});

test("LAN disconnected while public signaling is offline waits for local ICE recovery instead of destroying PC", () => {
  const decision = evaluateDataPlaneRecovery({
    severity: "disconnected",
    transportPath: "host",
    canRenegotiate: false,
    rebuildAttempts: 0,
  });

  assert.deepEqual(decision, {
    kind: "wait_local_recovery",
    fatalAfterMs: UNRECOVERABLE_DISCONNECTED_MS,
    waitForSignaling: true,
  });
});

test("LAN disconnected with signaling online waits longer than public path before rebuilding", () => {
  const lan = evaluateDataPlaneRecovery({
    severity: "disconnected",
    transportPath: "host",
    canRenegotiate: true,
    rebuildAttempts: 0,
  });
  const pub = evaluateDataPlaneRecovery({
    severity: "disconnected",
    transportPath: "relay",
    canRenegotiate: true,
    rebuildAttempts: 0,
  });

  assert.deepEqual(lan, {
    kind: "rebuild",
    delayMs: LAN_DISCONNECTED_REBUILD_DELAY_MS,
  });
  assert.deepEqual(pub, {
    kind: "rebuild",
    delayMs: PUBLIC_DISCONNECTED_REBUILD_DELAY_MS,
  });
  assert.ok(LAN_DISCONNECTED_REBUILD_DELAY_MS > PUBLIC_DISCONNECTED_REBUILD_DELAY_MS);
});

test("Hard failure rebuilds when signaling is online, waits briefly offline, and exits once retries are exhausted", () => {
  assert.deepEqual(
    evaluateDataPlaneRecovery({
      severity: "failed",
      transportPath: "host",
      canRenegotiate: true,
      rebuildAttempts: 0,
    }),
    { kind: "rebuild", delayMs: FAILED_REBUILD_DELAY_MS },
  );

  assert.deepEqual(
    evaluateDataPlaneRecovery({
      severity: "channel_closed",
      transportPath: "host",
      canRenegotiate: false,
      rebuildAttempts: 0,
    }),
    {
      kind: "wait_local_recovery",
      fatalAfterMs: UNRECOVERABLE_FAILED_OFFLINE_MS,
      waitForSignaling: true,
    },
  );

  const exhausted = evaluateDataPlaneRecovery({
    severity: "failed",
    transportPath: "host",
    canRenegotiate: true,
    rebuildAttempts: MAX_CONSECUTIVE_REBUILDS,
  });
  assert.equal(exhausted.kind, "fatal");
});

test("formatCastStatusText keeps LAN direct indicator green even when public signaling is offline", () => {
  const lanOffline = formatCastStatusText({
    connectionState: "connected",
    transportPath: "host",
    signalingConnected: false,
    phoneOnline: false,
  });
  assert.equal(lanOffline.indicator, "online");
  assert.match(lanOffline.text, /LAN 直连/);
  assert.match(lanOffline.text, /公网离线/);

  const lanOnline = formatCastStatusText({
    connectionState: "connected",
    transportPath: "host",
    signalingConnected: true,
    phoneOnline: true,
  });
  assert.equal(lanOnline.indicator, "online");
  assert.equal(lanOnline.text, "LAN 直连投屏中");
});
