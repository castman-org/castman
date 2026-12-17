import type {
  NetworkMismatchPayload,
  TransportPath,
} from "@castman/shared";

export const LAN_DISCONNECTED_REBUILD_DELAY_MS = 12_000;
export const FAILED_REBUILD_DELAY_MS = 2_000;
export const UNRECOVERABLE_DISCONNECTED_MS = 30_000;
export const UNRECOVERABLE_FAILED_OFFLINE_MS = 5_000;
export const MAX_CONSECUTIVE_REBUILDS = 3;
export const MAX_INITIAL_CONNECT_RETRIES = 2;
export const REBUILD_TIMEOUT_MS = 18_000;
export const HOTSPOT_CONNECT_WATCHDOG_MS = 10_000;

export type DataPlaneIssueSeverity =
  | "disconnected"
  | "failed"
  | "channel_closed";

export type RecoveryDecision =
  | { kind: "rebuild"; delayMs: number }
  | { kind: "wait_local_recovery"; fatalAfterMs: number; waitForSignaling: boolean }
  | { kind: "fatal"; reason: string };

export type InitialConnectFailureDecision =
  | {
      kind: "retry";
      delayMs: number;
      attempt: number;
      maxAttempts: number;
      reason: string;
    }
  | { kind: "stop"; reason: string };

export interface NetworkMismatchGuidance {
  title: string;
  detail: string;
  actionHint: string;
}

export function isRetryableNetworkMismatch(reason: string): boolean {
  return reason === "lan_blocked";
}

export function evaluateInitialConnectFailure(params: {
  canRenegotiate: boolean;
  initialRetryAttempts: number;
  maxInitialRetries?: number;
  fastRerollAttempts?: number;
  mismatchReason?: string | null;
  fallbackDetail?: string;
}): InitialConnectFailureDecision {
  const maxRetries = params.maxInitialRetries ?? MAX_INITIAL_CONNECT_RETRIES;
  const mismatchReason = params.mismatchReason ?? null;

  if (mismatchReason && !isRetryableNetworkMismatch(mismatchReason)) {
    return {
      kind: "stop",
      reason: params.fallbackDetail || mismatchReason,
    };
  }
  if (!params.canRenegotiate) {
    return {
      kind: "stop",
      reason: "信令通道或手机未就绪，已停止后台自动重试",
    };
  }
  if ((params.fastRerollAttempts ?? 0) > 0) {
    return {
      kind: "stop",
      reason: params.fallbackDetail || "自动重协商仍未联通，已停止后台重试",
    };
  }
  if (params.initialRetryAttempts >= maxRetries) {
    return {
      kind: "stop",
      reason: params.fallbackDetail || "多次自动重试连接仍失败，已停止后台重试",
    };
  }
  const nextAttempt = params.initialRetryAttempts + 1;
  return {
    kind: "retry",
    delayMs: nextAttempt === 1 ? 1_200 : 2_000,
    attempt: nextAttempt,
    maxAttempts: maxRetries,
    reason: mismatchReason || "connect_failed",
  };
}

/**
 * Signaling `peer.offline` must NEVER tear down an established car-hotspot LAN WebRTC
 * data plane (direct hotspot traffic continues even when cellular/cloud signaling drops).
 */
export function shouldIgnoreSignalingPeerOffline(params: {
  inCastView: boolean;
  dataPlaneSessionActive: boolean;
}): boolean {
  return params.inCastView && params.dataPlaneSessionActive;
}

export function isLanDirectPath(transportPath: TransportPath): boolean {
  return (
    transportPath === "lan-udp" ||
    transportPath === "lan-tcp" ||
    transportPath === "lan-prflx"
  );
}

/**
 * Pure state-transition policy for hotspot LAN WebRTC data-plane issues.
 *
 * Core guarantee:
 * - While cloud signaling is offline, NEVER destroy a transiently `disconnected`
 *   PeerConnection just to call `session.negotiate` (which cannot succeed offline).
 *   Allow hotspot ICE to self-heal locally and only exit once genuinely unrecoverable.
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
      reason: "热点直连数据通道多次恢复失败，已退出投屏",
    };
  }

  if (params.severity === "disconnected") {
    if (params.canRenegotiate) {
      return { kind: "rebuild", delayMs: LAN_DISCONNECTED_REBUILD_DELAY_MS };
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

export interface SignalingBadgeDescriptor {
  dotClass: "online" | "connecting" | "warn" | "error";
  label: string;
  title: string;
}

export function formatSignalingBadgeState(
  state: "disconnected" | "connecting" | "connected" | "reconnecting",
): SignalingBadgeDescriptor {
  switch (state) {
    case "connected":
      return {
        dotClass: "online",
        label: "信令在线",
        title: "云端信令已连接（点击查看链路诊断）",
      };
    case "connecting":
      return {
        dotClass: "connecting",
        label: "信令连接中",
        title: "正在连接云端信令服务器（点击查看链路诊断）",
      };
    case "reconnecting":
      return {
        dotClass: "warn",
        label: "信令重连中",
        title: "云端信令断开，正在后台自动重连（点击查看链路诊断）",
      };
    case "disconnected":
    default:
      return {
        dotClass: "error",
        label: "信令离线",
        title: "云端信令未连接（点击查看链路诊断）",
      };
  }
}

export function formatCastStatusText(params: {
  connectionState: RTCPeerConnectionState | "idle";
  transportPath: TransportPath;
  signalingConnected: boolean;
  phoneOnline: boolean;
}): { indicator: "online" | "connecting" | "error"; text: string } {
  const signalingHealthy = params.signalingConnected && params.phoneOnline;

  if (params.connectionState === "connected") {
    if (params.transportPath === "lan-tcp") {
      return {
        indicator: "online",
        text: signalingHealthy
          ? "热点 LAN TCP 直连投屏中"
          : "热点 LAN TCP 直连中（信令离线）",
      };
    }
    if (isLanDirectPath(params.transportPath)) {
      return {
        indicator: "online",
        text: signalingHealthy
          ? "热点 LAN 直连投屏中"
          : "热点 LAN 直连投屏中（信令离线）",
      };
    }
    return {
      indicator: "online",
      text: signalingHealthy ? "热点直连投屏中" : "热点直连运行中（信令重连中）",
    };
  }

  if (params.connectionState === "disconnected") {
    if (!signalingHealthy) {
      return {
        indicator: "connecting",
        text: "热点 LAN 波动，等待本地自愈…",
      };
    }
    return {
      indicator: "error",
      text: "热点 LAN 连接波动，正在等待恢复…",
    };
  }

  if (
    params.connectionState === "failed" ||
    params.connectionState === "closed"
  ) {
    return {
      indicator: "error",
      text: signalingHealthy
        ? "热点数据连接中断，正在尝试重建…"
        : "热点数据连接中断，等待恢复…",
    };
  }

  return {
    indicator: "connecting",
    text: "正在建立热点 LAN 直连…",
  };
}

/**
 * Formats actionable Chinese troubleshooting copy for `network.mismatch` events
 * or 10-second hotspot connection watchdog expirations.
 */
export function formatNetworkMismatchGuidance(
  payload: NetworkMismatchPayload,
): NetworkMismatchGuidance {
  const ipSuffix =
    payload.phoneWifiIp || payload.carHostIp
      ? `（手机 ${payload.phoneWifiIp ?? "未获取"} / 车机 ${payload.carHostIp ?? "未知"}）`
      : "";

  switch (payload.reason) {
    case "no_wifi":
      return {
        title: "手机未连接车机 Wi-Fi 热点",
        detail: `本方案采用纯局域网直连，检测到手机当前未连接 Wi-Fi 热点${ipSuffix}。`,
        actionHint: "请在手机系统设置中连接当前车机的 5 GHz Wi-Fi 热点后重新点击「开始投屏」。",
      };
    case "subnet_mismatch":
      return {
        title: "手机与车机不在同一局域网网段",
        detail: `检测到手机与车机处于不同子网${ipSuffix}，无法建立本地直连。`,
        actionHint: "请确认手机连的是当前车机热点（而非家庭/公司 Wi-Fi 或另一台热点），再点击「重新协商直连」。",
      };
    case "mdns_masked":
      return {
        title: "车机浏览器隐藏了本地 IP（mDNS）",
        detail: `浏览器仅上报了 .local 匿名地址${ipSuffix}，导致直连握手超时。`,
        actionHint: "请点击「授权局域网直连」允许麦克风权限（仅用于解除本地 IP 隐藏，不录音），系统会自动重新协商。",
      };
    case "lan_blocked":
    default:
      return {
        title: "车机热点局域网直连受阻",
        detail:
          payload.detail ||
          `10 秒内未能建立热点 UDP/TCP 直连${ipSuffix}，可能被热点防火墙、VPN 或 AP 隔离拦截。`,
        actionHint:
          "若手机开启了 VPN，请允许访问局域网或将 castman 加入 VPN 分流的直连名单。确认手机连上车机热点后，点击「重新协商直连」。",
      };
  }
}
