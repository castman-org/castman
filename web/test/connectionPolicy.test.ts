import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDataPlaneRecovery,
  evaluateInitialConnectFailure,
  FAILED_REBUILD_DELAY_MS,
  formatCastStatusText,
  formatNetworkMismatchGuidance,
  formatSignalingBadgeState,
  HOTSPOT_CONNECT_WATCHDOG_MS,
  isLanDirectPath,
  isRetryableNetworkMismatch,
  LAN_DISCONNECTED_REBUILD_DELAY_MS,
  MAX_CONSECUTIVE_REBUILDS,
  MAX_INITIAL_CONNECT_RETRIES,
  shouldIgnoreSignalingPeerOffline,
  UNRECOVERABLE_DISCONNECTED_MS,
  UNRECOVERABLE_FAILED_OFFLINE_MS,
} from "../src/core/connectionPolicy.ts";

test("shouldIgnoreSignalingPeerOffline protects active hotspot WebRTC sessions from cloud signaling churn", () => {
  assert.equal(
    shouldIgnoreSignalingPeerOffline({
      inCastView: true,
      dataPlaneSessionActive: true,
    }),
    true,
  );
  assert.equal(
    shouldIgnoreSignalingPeerOffline({
      inCastView: false,
      dataPlaneSessionActive: true,
    }),
    false,
  );
  assert.equal(
    shouldIgnoreSignalingPeerOffline({
      inCastView: true,
      dataPlaneSessionActive: false,
    }),
    false,
  );
});

test("isLanDirectPath classifies hotspot LAN UDP/TCP/PRFLX paths", () => {
  assert.equal(isLanDirectPath("lan-udp"), true);
  assert.equal(isLanDirectPath("lan-tcp"), true);
  assert.equal(isLanDirectPath("lan-prflx"), true);
  assert.equal(isLanDirectPath("unknown"), false);
  assert.equal(HOTSPOT_CONNECT_WATCHDOG_MS, 10_000);
});

test("hotspot LAN disconnected while cloud signaling is offline waits for local ICE recovery instead of destroying PC", () => {
  const decision = evaluateDataPlaneRecovery({
    severity: "disconnected",
    transportPath: "lan-udp",
    canRenegotiate: false,
    rebuildAttempts: 0,
  });

  assert.deepEqual(decision, {
    kind: "wait_local_recovery",
    fatalAfterMs: UNRECOVERABLE_DISCONNECTED_MS,
    waitForSignaling: true,
  });
});

test("hotspot LAN disconnected with signaling online waits LAN grace window before rebuilding", () => {
  const udpDecision = evaluateDataPlaneRecovery({
    severity: "disconnected",
    transportPath: "lan-udp",
    canRenegotiate: true,
    rebuildAttempts: 0,
  });
  const tcpDecision = evaluateDataPlaneRecovery({
    severity: "disconnected",
    transportPath: "lan-tcp",
    canRenegotiate: true,
    rebuildAttempts: 0,
  });

  assert.deepEqual(udpDecision, {
    kind: "rebuild",
    delayMs: LAN_DISCONNECTED_REBUILD_DELAY_MS,
  });
  assert.deepEqual(tcpDecision, {
    kind: "rebuild",
    delayMs: LAN_DISCONNECTED_REBUILD_DELAY_MS,
  });
});

test("Hard failure rebuilds when signaling is online, waits briefly offline, and exits once retries are exhausted", () => {
  assert.deepEqual(
    evaluateDataPlaneRecovery({
      severity: "failed",
      transportPath: "lan-udp",
      canRenegotiate: true,
      rebuildAttempts: 0,
    }),
    { kind: "rebuild", delayMs: FAILED_REBUILD_DELAY_MS },
  );

  assert.deepEqual(
    evaluateDataPlaneRecovery({
      severity: "channel_closed",
      transportPath: "lan-prflx",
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
    transportPath: "lan-udp",
    canRenegotiate: true,
    rebuildAttempts: MAX_CONSECUTIVE_REBUILDS,
  });
  assert.equal(exhausted.kind, "fatal");
});

test("formatCastStatusText renders hotspot-only LAN status across UDP/TCP/offline signaling states", () => {
  const lanOffline = formatCastStatusText({
    connectionState: "connected",
    transportPath: "lan-udp",
    signalingConnected: false,
    phoneOnline: false,
  });
  assert.equal(lanOffline.indicator, "online");
  assert.match(lanOffline.text, /热点 LAN 直连/);
  assert.match(lanOffline.text, /信令离线/);

  const lanOnline = formatCastStatusText({
    connectionState: "connected",
    transportPath: "lan-udp",
    signalingConnected: true,
    phoneOnline: true,
  });
  assert.equal(lanOnline.indicator, "online");
  assert.equal(lanOnline.text, "热点 LAN 直连投屏中");

  const lanTcp = formatCastStatusText({
    connectionState: "connected",
    transportPath: "lan-tcp",
    signalingConnected: true,
    phoneOnline: true,
  });
  assert.equal(lanTcp.indicator, "online");
  assert.match(lanTcp.text, /TCP/);
});

test("formatNetworkMismatchGuidance produces actionable Chinese copy for all 4 mismatch reasons", () => {
  const noWifi = formatNetworkMismatchGuidance({ reason: "no_wifi" });
  assert.match(noWifi.title, /未连接/);
  assert.match(noWifi.actionHint, /5 GHz/);

  const subnet = formatNetworkMismatchGuidance({
    reason: "subnet_mismatch",
    phoneWifiIp: "192.168.1.25",
    carHostIp: "192.168.43.1",
  });
  assert.match(subnet.title, /不在同一/);
  assert.match(subnet.detail, /不同子网/);
  assert.match(subnet.detail, /192\.168\.1\.25/);
  assert.match(subnet.detail, /192\.168\.43\.1/);

  const mdns = formatNetworkMismatchGuidance({ reason: "mdns_masked" });
  assert.match(mdns.title, /mDNS/);
  assert.match(mdns.actionHint, /授权局域网直连/);

  const blocked = formatNetworkMismatchGuidance({ reason: "lan_blocked" });
  assert.match(blocked.title, /受阻/);
  assert.match(blocked.actionHint, /允许访问局域网.*VPN 分流/);
});

test("isRetryableNetworkMismatch and evaluateInitialConnectFailure auto-retry bounded times before stopping", () => {
  assert.equal(isRetryableNetworkMismatch("lan_blocked"), true);
  assert.equal(isRetryableNetworkMismatch("no_wifi"), false);
  assert.equal(isRetryableNetworkMismatch("subnet_mismatch"), false);
  assert.equal(isRetryableNetworkMismatch("mdns_masked"), false);

  const retry1 = evaluateInitialConnectFailure({
    canRenegotiate: true,
    initialRetryAttempts: 0,
    mismatchReason: "lan_blocked",
  });
  assert.equal(retry1.kind, "retry");
  if (retry1.kind === "retry") {
    assert.equal(retry1.attempt, 1);
    assert.equal(retry1.maxAttempts, MAX_INITIAL_CONNECT_RETRIES);
  }

  const exhausted = evaluateInitialConnectFailure({
    canRenegotiate: true,
    initialRetryAttempts: MAX_INITIAL_CONNECT_RETRIES,
    mismatchReason: "lan_blocked",
  });
  assert.equal(exhausted.kind, "stop");

  const nonRetryable = evaluateInitialConnectFailure({
    canRenegotiate: true,
    initialRetryAttempts: 0,
    mismatchReason: "no_wifi",
    fallbackDetail: "手机未连 Wi-Fi",
  });
  assert.deepEqual(nonRetryable, { kind: "stop", reason: "手机未连 Wi-Fi" });

  const afterFastReroll = evaluateInitialConnectFailure({
    canRenegotiate: true,
    initialRetryAttempts: 0,
    fastRerollAttempts: 1,
    mismatchReason: "lan_blocked",
  });
  assert.equal(afterFastReroll.kind, "stop");

  const offline = evaluateInitialConnectFailure({
    canRenegotiate: false,
    initialRetryAttempts: 0,
    mismatchReason: "lan_blocked",
  });
  assert.equal(offline.kind, "stop");
});

test("formatSignalingBadgeState renders distinct topbar states across all signaling states", () => {
  assert.deepEqual(formatSignalingBadgeState("connected"), {
    dotClass: "online",
    label: "信令在线",
    title: "云端信令已连接（点击查看链路诊断）",
  });
  assert.deepEqual(formatSignalingBadgeState("connecting"), {
    dotClass: "connecting",
    label: "信令连接中",
    title: "正在连接云端信令服务器（点击查看链路诊断）",
  });
  assert.deepEqual(formatSignalingBadgeState("reconnecting"), {
    dotClass: "warn",
    label: "信令重连中",
    title: "云端信令断开，正在后台自动重连（点击查看链路诊断）",
  });
  assert.deepEqual(formatSignalingBadgeState("disconnected"), {
    dotClass: "error",
    label: "信令离线",
    title: "云端信令未连接（点击查看链路诊断）",
  });
});
