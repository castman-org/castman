import type { TransportPath } from "@niocast/shared";

export const LAN_DISCONNECTED_REBUILD_DELAY_MS = 12_000;
export const PUBLIC_DISCONNECTED_REBUILD_DELAY_MS = 6_000;
export const FAILED_REBUILD_DELAY_MS = 2_000;
export const UNRECOVERABLE_DISCONNECTED_MS = 30_000;
export const UNRECOVERABLE_FAILED_OFFLINE_MS = 5_000;
export const MAX_CONSECUTIVE_REBUILDS = 3;
export const REBUILD_TIMEOUT_MS = 18_000;

export type DataPlaneIssueSeverity =
  | "disconnected"
  | "failed"
  | "channel_closed";

export type RecoveryDecision =
  | { kind: "rebuild"; delayMs: number }
  | { kind: "wait_local_recovery"; fatalAfterMs: number; waitForSignaling: boolean }
  | { kind: "fatal"; reason: string };

/**
 * Signaling `peerLeft` must NEVER tear down an established WebRTC data plane
 * (especially LAN direct connections that do not traverse the public internet).
 */
export function shouldIgnoreSignalingPeerLeft(params: {
  inCastView: boolean;
  dataPlaneSessionActive: boolean;
}): boolean {
  return params.inCastView && params.dataPlaneSessionActive;
}

/**
 * Pure state-transition policy for WebRTC data-plane issues.
 *
 * Core guarantee for LAN direct:
 * - While public signaling is offline, NEVER destroy a transiently `disconnected`
 *   PeerConnection just to call `startOffer` (which would fail without signaling).
 *   Let ICE self-heal locally on LAN and only declare fatal disconnect once the
 *   data plane is genuinely unrecoverable.
 */
export function evaluateDataPlaneRecovery(params: {
  severity: DataPlaneIssueSeverity;
  transportPath: TransportPath;
  canRenegotiate: boolean;
  rebuildAttempts: number;
  maxRebuilds?: number;
}): RecoveryDecision {
  const maxRebuilds = params.maxRebuilds ?? MAX_CONSECUTIVE_REBUILDS;

  if (params.rebuildAttempts >= maxRebuilds) {
    return {
      kind: "fatal",
      reason: "投屏数据连接多次恢复失败，已退出投屏",
    };
  }

  if (params.severity === "disconnected") {
    if (params.canRenegotiate) {
      const delayMs =
        params.transportPath === "host"
          ? LAN_DISCONNECTED_REBUILD_DELAY_MS
          : PUBLIC_DISCONNECTED_REBUILD_DELAY_MS;
      return { kind: "rebuild", delayMs };
    }
    return {
      kind: "wait_local_recovery",
      fatalAfterMs: UNRECOVERABLE_DISCONNECTED_MS,
      waitForSignaling: true,
    };
  }

  // Hard failure (`failed` / `closed` / DataChannel unexpectedly closed)
  if (params.canRenegotiate) {
    return { kind: "rebuild", delayMs: FAILED_REBUILD_DELAY_MS };
  }

  return {
    kind: "wait_local_recovery",
    fatalAfterMs: UNRECOVERABLE_FAILED_OFFLINE_MS,
    waitForSignaling: true,
  };
}

export function formatCastStatusText(params: {
  connectionState: RTCPeerConnectionState | "idle";
  transportPath: TransportPath;
  signalingConnected: boolean;
  phoneOnline: boolean;
}): { indicator: "online" | "connecting" | "error"; text: string } {
  const isLan = params.transportPath === "host";
  const signalingHealthy = params.signalingConnected && params.phoneOnline;

  if (params.connectionState === "connected") {
    if (isLan) {
      return {
        indicator: "online",
        text: signalingHealthy ? "LAN 直连投屏中" : "LAN 直连投屏中（公网离线）",
      };
    }
    return {
      indicator: "online",
      text: signalingHealthy
        ? "公网/局域网投屏中"
        : "投屏运行中（信令重连中）",
    };
  }

  if (params.connectionState === "disconnected") {
    if (isLan && !signalingHealthy) {
      return {
        indicator: "connecting",
        text: "LAN 网络波动，等待本地自愈…",
      };
    }
    return {
      indicator: "error",
      text: isLan
        ? "LAN 连接波动，正在等待恢复…"
        : "网络波动，正在尝试恢复连接…",
    };
  }

  if (
    params.connectionState === "failed" ||
    params.connectionState === "closed"
  ) {
    return {
      indicator: "error",
      text: signalingHealthy
        ? "数据连接中断，正在尝试重建…"
        : "数据连接中断，等待恢复…",
    };
  }

  return {
    indicator: "connecting",
    text: "正在建立 WebRTC 连接…",
  };
}
