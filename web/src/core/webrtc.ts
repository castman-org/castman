import {
  DATA_CHANNELS,
  NC_CMD,
  SlotFrameAssembler,
  STAGE_IDS,
  type ControlMessage,
  type NetworkMismatchPayload,
  type QualityPreset,
  type SignalingMessage,
  type StageId,
  type StreamSlotQualityTarget,
  type StreamTelemetryMessage,
  type TransportPath,
} from "@castman/shared";
import { OpusAudioPlayer, type AudioPlayerStats } from "./audioPlayer.ts";
import {
  evaluateDataPlaneRecovery,
  evaluateInitialConnectFailure,
  FAILED_REBUILD_DELAY_MS,
  HOTSPOT_CONNECT_WATCHDOG_MS,
  isLanDirectPath,
  LAN_DISCONNECTED_REBUILD_DELAY_MS,
  MAX_CONSECUTIVE_REBUILDS,
  REBUILD_TIMEOUT_MS,
  UNRECOVERABLE_DISCONNECTED_MS,
  UNRECOVERABLE_FAILED_OFFLINE_MS,
  type DataPlaneIssueSeverity,
} from "./connectionPolicy.ts";
import type { SignalingClient } from "./signaling.ts";
import type { PhonePresenceState } from "./phonePresence.ts";
import { getWebBuildInfo } from "./buildInfo.ts";
import { selectOfferProtocol, webProtocol, type SessionProtocol } from "./wireNegotiation.ts";
import { webDiagLog } from "./diagLog.ts";
import {
  HotspotAbrController,
  type PacingMode,
  type VideoDecoderMetrics,
} from "./videoDecoder.ts";

export interface ParsedIceCandidate {
  foundation: string;
  component: number;
  protocol: "udp" | "tcp" | string;
  priority: number;
  address: string;
  port: number;
  type: "host" | "srflx" | "prflx" | "relay" | string;
  tcpType?: "active" | "passive" | "so" | string;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LAST_CONNECTED_LOCAL_IP_KEY = "castman.lastLocalIp";
export const TCP_CANDIDATE_FALLBACK_DELAY_MS = 1_500;
export const NEGOTIATION_RECEIPT_TIMEOUT_MS = 6_000;
export const FAST_ICE_REROLL_MS = 2_800;
export const MAX_FAST_ICE_REROLLS = 6;
export const NIO_TARGET_UDP_PORT_MIN = 60_000;
export const NIO_TARGET_UDP_PORT_MAX = 60_050;
export const NIO_PREROLL_BATCH_SIZE = 8;
export const NIO_PREROLL_MAX_BATCHES = 50;
export const NIO_PREROLL_MAX_DURATION_MS = 2_800;
const NIO_PREROLL_PROBE_TIMEOUT_MS = 150;

export function isNioCarBrowser(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /NioBrowser/i.test(navigator.userAgent || "")
  );
}

export function isNioTargetUdpPort(port: number): boolean {
  return port >= NIO_TARGET_UDP_PORT_MIN && port <= NIO_TARGET_UDP_PORT_MAX;
}

function readLastConnectedLocalIp(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const val = window.localStorage?.getItem(LAST_CONNECTED_LOCAL_IP_KEY)?.trim();
    return val && isIpv4(val) ? val : null;
  } catch {
    return null;
  }
}

function writeLastConnectedLocalIp(ip: string): void {
  if (!isIpv4(ip)) return;
  try {
    if (typeof window === "undefined") return;
    window.localStorage?.setItem(LAST_CONNECTED_LOCAL_IP_KEY, ip);
  } catch {
    // ignore storage quota / private-mode errors
  }
}

/**
 * Ranks local host candidates so the known-working car interface and UDP candidates
 * are signaled first, minimizing ICE convergence time on multi-NIC car head units.
 * Lower rank = higher priority.
 */
export function rankLocalHostCandidate(
  candidateStr: string,
  preferredLocalIp: string | null,
  phoneWifiIp: string | null,
  prefixLength = 24,
): number {
  const parsed = parseIceCandidateLine(candidateStr);
  if (!parsed || parsed.type !== "host") return 99;
  const protoPenalty = parsed.protocol === "tcp" ? 10 : 0;
  if (parsed.protocol === "udp" && isIpv4(parsed.address) && isNioTargetUdpPort(parsed.port)) {
    return -1;
  }
  if (preferredLocalIp && parsed.address === preferredLocalIp) {
    return protoPenalty + 0;
  }
  if (phoneWifiIp && isSameIpv4Subnet(parsed.address, phoneWifiIp, prefixLength)) {
    return protoPenalty + 1;
  }
  if (isIpv4(parsed.address)) {
    return protoPenalty + 2;
  }
  return protoPenalty + 3;
}

/**
 * Structured RFC 5245/8445 SDP ICE candidate parser.
 */
export function parseIceCandidateLine(
  candidateStr: string,
): ParsedIceCandidate | null {
  if (!candidateStr || typeof candidateStr !== "string") return null;
  const trimmed = candidateStr.trim().replace(/^a=/i, "");
  if (!trimmed.toLowerCase().startsWith("candidate:")) return null;
  const body = trimmed.slice("candidate:".length).trim();
  const tokens = body.split(/\s+/);
  if (tokens.length < 8) return null;

  const foundation = tokens[0];
  const component = Number(tokens[1]);
  const protocol = tokens[2].toLowerCase();
  const priority = Number(tokens[3]);
  const address = tokens[4];
  const port = Number(tokens[5]);
  if (
    !foundation ||
    !Number.isFinite(component) ||
    !Number.isFinite(priority) ||
    !address ||
    !Number.isFinite(port)
  ) {
    return null;
  }

  let type = "";
  let tcpType: string | undefined;
  for (let i = 6; i + 1 < tokens.length; i += 2) {
    const key = tokens[i].toLowerCase();
    const val = tokens[i + 1].toLowerCase();
    if (key === "typ") {
      type = val;
    } else if (key === "tcptype") {
      tcpType = val;
    }
  }
  if (!type) return null;

  return {
    foundation,
    component,
    protocol,
    priority,
    address,
    port,
    type,
    tcpType,
  };
}

/**
 * Strict hotspot-only ICE candidate gate: allows ONLY `typ host` candidates
 * (blocks `srflx`, `relay`, `prflx`, and malformed lines).
 */
export function isAllowedHotspotHostCandidate(candidateStr: string): boolean {
  const parsed = parseIceCandidateLine(candidateStr);
  return parsed?.type === "host";
}

export function filterHotspotSdp(sdp: string): string {
  return sdp.split("\n").filter((line) =>
    !/^a=candidate:/i.test(line) || isAllowedHotspotHostCandidate(line)
  ).join("\n");
}

export function isMdnsLocalAddress(addr: string): boolean {
  return addr.trim().toLowerCase().endsWith(".local");
}

export function isIpv4(ip: string): boolean {
  const match = IPV4_RE.exec(ip.trim());
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255);
}

export function isSameIpv4Subnet(ipA: string, ipB: string, prefixLength = 24): boolean {
  if (!isIpv4(ipA) || !isIpv4(ipB)) return false;
  if (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > 32) return false;
  const toInt = (ip: string) => ip.trim().split(".").reduce((value, octet) =>
    (value << 8) | Number(octet), 0);
  const shift = 32 - prefixLength;
  return (toInt(ipA) >>> shift) === (toInt(ipB) >>> shift);
}

export interface ActiveSlotSnapshot {
  stageId: StageId;
  isFocused: boolean;
  droppedRecent: number;
  metrics: VideoDecoderMetrics;
}

export interface TransportDiagnostics {
  transportPath: TransportPath;
  protocol: string;
  tcpType: string;
  localAddr: string;
  remoteAddr: string;
  localHostSummary: string;
  mdnsUnmasked: boolean;
  rttMs: number;
  peakRttMs: number;
  actualRecvBps: number;
  targetBitrateBps: number;
  aggregateBitrateBps: number;
  maxFps: number;
  decodedFps: number;
  isHardwareAccelerated: boolean;
  pacingMode: PacingMode;
  videoBufferMs: number;
  audioStats: AudioPlayerStats;
  remoteTelemetry: StreamTelemetryMessage | null;
}

export interface WebRtcCallbacks {
  onVideoPacket: (
    slotIndex: number,
    h264Data: Uint8Array,
    ptsUs?: number,
    gap?: boolean,
    flags?: number,
  ) => void;
  onControlMessage: (msg: ControlMessage) => void;
  onDlnaChannel?: (channel: RTCDataChannel) => void;
  onProbeChannel?: (channel: RTCDataChannel) => boolean;
  onConnectionStateChange: (state: RTCPeerConnectionState) => void;
  onFatalDisconnect: (reason: string) => void;
  canRenegotiateViaSignaling: () => boolean;
  onChannelsReady: () => void;
  onDiagnostics: (diag: TransportDiagnostics) => void;
  getActiveSlotSnapshots: () => ActiveSlotSnapshot[];
  onRttUpdate?: (rttMs: number) => void;
  onLocalCandidatesChanged?: (summary: string) => void;
  onNetworkMismatch?: (payload: NetworkMismatchPayload) => void;
  onConnectRetry?: (info: {
    attempt: number;
    maxAttempts: number;
    reason: string;
  }) => void;
}

export interface UnmaskLocalIpResult {
  ok: boolean;
  state: "granted" | "denied" | "unsupported" | "error";
  error?: string;
}

/**
 * Hotspot-Only (Zero-TURN / Zero-STUN) WebRTC client:
 * - Constructs RTCPeerConnection with `iceServers: []` and filters strictly to `typ host`
 *   candidates (UDP + ICE-TCP passive) for <50 ms local gathering.
 * - Uses `nc.control` (reliable raw UTF-8 JSON), per-slot `nc.video.0..2` (`SlotFrameAssembler`
 *   over 16 B `"NV"` chunks), and `nc.audio` (`OpusAudioPlayer` over 12 B `"NA"` packets).
 * - Polls WebRTC stats every 1,000 ms to drive the car-hotspot AIMD ABR state machine.
 */
export class WebRtcManager {
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private videoChannels: Array<RTCDataChannel | null> = [null, null, null];
  private audioChannel: RTCDataChannel | null = null;
  private readonly assemblers: [SlotFrameAssembler, SlotFrameAssembler, SlotFrameAssembler] = [
    new SlotFrameAssembler({ slotIndex: 0 }),
    new SlotFrameAssembler({ slotIndex: 1 }),
    new SlotFrameAssembler({ slotIndex: 2 }),
  ];
  private readonly audioPlayer = new OpusAudioPlayer();
  private readonly abr = new HotspotAbrController();
  private readonly textDecoder = new TextDecoder();

  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private pendingLocalCandidates: RTCIceCandidate[] = [];
  private deferredTcpCandidates: RTCIceCandidate[] = [];
  private tcpFallbackTimer: number | null = null;
  private lastConnectedLocalIp: string | null = readLastConnectedLocalIp();
  private negotiation: { protocol?: SessionProtocol; id: string; offerReceived: boolean; numbered: boolean } | null = null;
  private remoteDescriptionSet = false;
  private answerSent = false;
  private channelsReadyEmitted = false;

  // Recovery & watchdog timers
  private iceRestartDebounceTimer: number | null = null;
  private unrecoverableTimer: number | null = null;
  private unrecoverableDeadline = 0;
  private rebuildTimeoutTimer: number | null = null;
  private connectWatchdogTimer: number | null = null;
  private firstFrameTimer: number | null = null;
  private fastRerollTimer: number | null = null;
  private fastRerollAttempts = 0;
  private initialConnectRetryTimer: number | null = null;
  private initialConnectRetryAttempts = 0;
  private receiptTimer: number | null = null;
  private receivedAck = false;
  private phoneReconnectedDuringNegotiation = false;

  get sessionProtocol(): SessionProtocol | null {
    return this.answerSent ? this.negotiation?.protocol ?? null : null;
  }

  supportsCapability(name: string): boolean {
    const protocol = this.sessionProtocol;
    // Preserve the existing v1 behavior for peers predating capability declarations.
    if (!protocol) return false;
    return protocol.legacyClient ? name === "lan_signal" || name === "notification_sync" :
      protocol.capabilities.includes(name);
  }

  acknowledgeNegotiation(id?: string): void {
    if (!id || this.negotiation?.id !== id || this.receivedAck) return;
    this.receivedAck = true;
    this.clearReceiptTimer();
    webDiagLog.info("SIG", "phone acknowledged negotiation", { negId: id.slice(0, 8) });
  }

  private clearReceiptTimer(): void {
    if (this.receiptTimer !== null) clearTimeout(this.receiptTimer);
    this.receiptTimer = null;
  }

  notifyPhonePresence(state: PhonePresenceState): void {
    if (this.hasEverConnected || this.isClosing) return;
    if (!this.negotiation && this.initialConnectRetryTimer === null) return;
    if (state === "offline" || state === "checking") {
      this.phoneReconnectedDuringNegotiation = true;
      return;
    }
    if (
      state === "online" &&
      this.phoneReconnectedDuringNegotiation &&
      !this.negotiation?.offerReceived
    ) {
      this.phoneReconnectedDuringNegotiation = false;
      this.clearReceiptTimer();
      if (this.initialConnectRetryTimer !== null) {
        clearTimeout(this.initialConnectRetryTimer);
        this.initialConnectRetryTimer = null;
      }
      webDiagLog.info("SIG", "phone back online during negotiation; re-sending session.negotiate", {
        negId: this.negotiation?.id.slice(0, 8) ?? "-",
      });
      if (this.callbacks.canRenegotiateViaSignaling()) {
        this.requestNegotiation(false, true);
      }
    }
  }

  isWaitingForOffer(): boolean {
    return !this.hasEverConnected && (this.initialConnectRetryTimer !== null ||
      (this.negotiation !== null && !this.negotiation.offerReceived));
  }

  // Transport & recovery state
  private activeTransportPath: TransportPath = "unknown";
  private lastEffectiveState: RTCPeerConnectionState | "idle" = "idle";
  private hasEverConnected = false;
  private hasRenderedFrameThisSession = false;
  private isClosing = false;
  private rebuildAttempts = 0;
  private pendingRebuildOnSignaling = false;
  private currentIssueSeverity: DataPlaneIssueSeverity | null = null;
  private disconnectedSince: number | null = null;

  // mDNS unmasking & host candidate tracking
  private localIpUnmasked = false;
  private localIpPermissionDenied = false;
  private unmaskInFlight: Promise<UnmaskLocalIpResult> | null = null;
  private localHostCandidates = new Set<string>();
  private localIpv4Candidates = new Set<string>();
  private remoteIpv4Candidates = new Set<string>();
  private phoneWifiConnected: boolean | null = null;
  private phoneWifiIp: string | null = null;
  private phoneWifiPrefixLength = 24;

  // 1 s AIMD & telemetry state
  private statsTimer: number | null = null;
  private qualityPreset: QualityPreset = "auto";
  private lastBitrateSentBps = 0;
  private lastFpsSent = 0;
  private lastSlotsSignature = "";
  private lastSlotTargets = new Map<StageId, StreamSlotQualityTarget>();
  private rttHistory: Array<{ ts: number; rttMs: number }> = [];
  private prevVideoBytesReceived = 0;
  private prevStatsTimestampMs = 0;
  private latestRemoteTelemetry: StreamTelemetryMessage | null = null;
  private prevSenderDaemonDrops = 0;
  private prevSenderSendDrops = 0;

  private readonly signaling: SignalingClient;
  private readonly callbacks: WebRtcCallbacks;

  constructor(signaling: SignalingClient, callbacks: WebRtcCallbacks) {
    this.signaling = signaling;
    this.callbacks = callbacks;
  }

  setQualityPreset(preset: QualityPreset): void {
    this.qualityPreset = preset;
    this.lastBitrateSentBps = 0;
    this.lastSlotsSignature = "";
    void this.pollStatsAndAdapt(true);
  }

  setPhoneWifiStatus(wifiConnected: boolean | null, wifiIp?: string, prefixLength = 24): void {
    this.phoneWifiConnected = wifiConnected;
    this.phoneWifiIp = wifiIp?.trim() || null;
    this.phoneWifiPrefixLength = prefixLength;
  }

  onRemoteTelemetry(msg: StreamTelemetryMessage): void {
    this.latestRemoteTelemetry = msg;
  }

  syncVideoBufferTargetMs(videoBufferMs: number): void {
    this.audioPlayer.setVideoBufferTargetMs(videoBufferMs);
  }

  notifyFocusChanged(): void {
    if (this.isTransportHealthy()) {
      void this.pollStatsAndAdapt(true);
    }
  }

  getCurrentSlotTarget(stageId: StageId): {
    targetBitrateBps: number;
    maxFps: number;
  } {
    const existing = this.lastSlotTargets.get(stageId);
    if (existing) {
      return {
        targetBitrateBps: existing.bitrateBps,
        maxFps: existing.maxFps,
      };
    }
    const state = this.abr.getCurrentState();
    return {
      targetBitrateBps: state.aggregateBitrateBps,
      maxFps: state.maxFps,
    };
  }

  private confirmAnswer(): void {
    const attempt = this.negotiation;
    if (!attempt?.protocol) return;
    this.answerSent = true;
    webDiagLog.info("PROTOCOL", "answer sent", { negId: attempt.id.slice(0, 8), ...attempt.protocol });
    this.checkChannelsReady();
  }

  private lanCapable = false;
  private lanAttempt: string | null = null;

  private sendSessionSignal(signal: Extract<SignalingMessage, { type: "command" | "answer" | "candidate" }>): boolean {
    if (this.lanAttempt && signal.negotiationId === this.lanAttempt) {
      if (this.sendControl({ cmd: NC_CMD.LAN_SIGNAL, signal })) return true;
      this.lanAttempt = null;
    }
    return this.signaling.send(signal);
  }

  requestNegotiation(iceRestart: boolean, recovering = false): boolean {
    if (!recovering) {
      this.fastRerollAttempts = 0;
      this.initialConnectRetryAttempts = 0;
      this.phoneReconnectedDuringNegotiation = false;
      if (this.initialConnectRetryTimer !== null) {
        clearTimeout(this.initialConnectRetryTimer);
        this.initialConnectRetryTimer = null;
      }
    }
    // Only reuse an already connected PeerConnection; never ICE-restart a PC that failed to connect
    // (NIO Browser Chrome 128 emits 0 local candidates on ICE restart of an unconnected PC).
    const reuse =
      iceRestart &&
      this.hasEverConnected &&
      this.pc !== null &&
      this.answerSent &&
      this.pc.signalingState === "stable";
    if (!reuse) this.close(!recovering);
    this.pendingRemoteCandidates = [];
    this.pendingLocalCandidates = [];
    this.clearDeferredTcpCandidates();
    this.remoteDescriptionSet = false;
    this.answerSent = false;
    const negotiation = { id: crypto.randomUUID(), offerReceived: false, numbered: false };
    this.negotiation = negotiation;
    this.receivedAck = false;
    this.phoneReconnectedDuringNegotiation = false;
    webDiagLog.info("RTC", "requestNegotiation", {
      negId: negotiation.id.slice(0, 8),
      iceRestart,
      reuse,
      recovering,
      lastLocalIp: this.lastConnectedLocalIp,
      phoneWifiIp: this.phoneWifiIp,
    });
    this.lanAttempt = reuse && this.lanCapable ? negotiation.id : null;
    if (!this.sendSessionSignal({
      type: "command",
      cmdType: "session.negotiate",
      negotiationId: negotiation.id,
      payload: {
        iceRestart: reuse, protocol: webProtocol, webVersion: getWebBuildInfo().version,
        webCommit: getWebBuildInfo().commit, webBuildTime: getWebBuildInfo().buildTime,
      },
    })) {
      return this.retryMissingOffer("协商请求发送失败");
    }
    if (this.lanAttempt) {
      // An open SCTP channel may already be unreachable. Rebuild via cloud with a fresh ID.
      window.setTimeout(() => {
        if (this.negotiation === negotiation && !negotiation.offerReceived &&
            this.callbacks.canRenegotiateViaSignaling()) this.requestNegotiation(false, true);
      }, 2500);
    }
    this.armConnectWatchdog();
    if (!reuse && !this.hasEverConnected) {
      this.receiptTimer = window.setTimeout(() => {
        this.receiptTimer = null;
        if (this.negotiation === negotiation && !negotiation.offerReceived && !this.receivedAck) {
          this.retryMissingOffer("未收到手机的投屏请求回执");
        }
      }, NEGOTIATION_RECEIPT_TIMEOUT_MS);
    }
    return true;
  }

  private retryMissingOffer(detail: string): boolean {
    const decision = evaluateInitialConnectFailure({
      canRenegotiate: this.callbacks.canRenegotiateViaSignaling() || this.signaling.isActive(),
      initialRetryAttempts: this.initialConnectRetryAttempts,
      fastRerollAttempts: this.fastRerollAttempts,
      fallbackDetail: detail,
    });
    webDiagLog.warn("SIG", detail, { attempt: this.initialConnectRetryAttempts, ack: this.receivedAck });
    if (decision.kind !== "retry" || this.hasEverConnected) {
      this.triggerFatalDisconnect(detail);
      return false;
    }
    this.scheduleInitialConnectRetry({ ...decision, reason: "signaling" });
    const phonePresence = this.signaling.getPhonePresenceState?.();
    const skipRepair =
      !this.signaling.isConnected?.() ||
      this.phoneReconnectedDuringNegotiation ||
      phonePresence === "checking";
    if (!skipRepair && (!this.receivedAck || decision.attempt > 1)) {
      this.signaling.repairSession("missing negotiation response");
    }
    return true;
  }

  acceptsNegotiationMessage(id: string | undefined): boolean {
    const attempt = this.negotiation;
    if (!attempt) return false;
    if (id === undefined) return !attempt.numbered; // Compatibility with older Android versions.
    if (attempt.id !== id) return false;
    attempt.numbered = true;
    return true;
  }

  onVideoFrameRendered(): void {
    this.hasRenderedFrameThisSession = true;
    this.cancelFirstFrameWatchdog();
  }

  armFirstFrameWatchdog(): void {
    if (this.hasRenderedFrameThisSession || this.firstFrameTimer !== null) {
      return;
    }
    this.firstFrameTimer = window.setTimeout(() => {
      this.firstFrameTimer = null;
      this.triggerFatalDisconnect("投屏通道已打开，但未收到可显示的首帧，请重试");
    }, HOTSPOT_CONNECT_WATCHDOG_MS);
  }

  cancelFirstFrameWatchdog(): void {
    if (this.firstFrameTimer === null) return;
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = null;
  }

  private armConnectWatchdog(): void {
    this.clearConnectWatchdog();
    this.connectWatchdogTimer = window.setTimeout(() => {
      this.connectWatchdogTimer = null;
      if (this.isClosing || (this.answerSent && this.isTransportHealthy())) return;
      void this.captureIceStatsSnapshot("connect_watchdog_10s");
      if (!this.negotiation?.offerReceived) {
        this.retryMissingOffer("手机尚未发出连接邀请，请检查手机端投屏服务状态");
        return;
      }
      if (this.isIceConnected()) {
        webDiagLog.error("RTC", "watchdog: ICE connected but DataChannel not open", {
          ctrl: this.controlChannel?.readyState,
          vid0: this.videoChannels[0]?.readyState,
        });
        const detail = "热点已连通，但投屏数据通道未在规定时间内打开，请重试";
        const decision = evaluateInitialConnectFailure({
          canRenegotiate: this.callbacks.canRenegotiateViaSignaling(),
          initialRetryAttempts: this.initialConnectRetryAttempts,
          fastRerollAttempts: this.fastRerollAttempts,
          fallbackDetail: detail,
        });
        if (decision.kind === "retry") {
          this.scheduleInitialConnectRetry(decision);
        } else {
          this.triggerFatalDisconnect(detail);
        }
        return;
      }
      const mismatch = this.diagnoseHotspotMismatch();
      webDiagLog.warn("RTC", "watchdog: hotspot mismatch", mismatch);
      const decision = evaluateInitialConnectFailure({
        canRenegotiate: this.callbacks.canRenegotiateViaSignaling(),
        initialRetryAttempts: this.initialConnectRetryAttempts,
        fastRerollAttempts: this.fastRerollAttempts,
        mismatchReason: mismatch.reason,
        fallbackDetail: mismatch.detail,
      });
      if (decision.kind === "retry") {
        this.scheduleInitialConnectRetry(decision);
      } else {
        this.abortInitialConnectWithMismatch(mismatch, true);
      }
    }, HOTSPOT_CONNECT_WATCHDOG_MS);
  }

  async handleSignal(
    msg: Extract<SignalingMessage, { type: "offer" | "answer" | "candidate" }>,
  ): Promise<void> {
    if (!this.acceptsNegotiationMessage(msg.negotiationId)) return;
    if (msg.type === "offer" && msg.sdp) {
      const attempt = this.negotiation!;
      if (attempt.offerReceived) return;
      const protocol = selectOfferProtocol(msg.protocol);
      if (!protocol || (msg.protocol !== undefined && msg.negotiationId !== attempt.id)) {
        webDiagLog.error("PROTOCOL", "incompatible offer", { negId: attempt.id.slice(0, 8) });
        this.sendSessionSignal({
          type: "command", cmdType: "session.unavailable", negotiationId: attempt.id,
          payload: { reason: "protocol_mismatch" },
        });
        this.triggerFatalDisconnect("通信协议不兼容，请刷新网页并更新手机 App 后重试");
        return;
      }
      attempt.protocol = protocol;
      attempt.offerReceived = true;
      this.clearReceiptTimer();
      const embeddedCands = msg.sdp.split("\n").filter((l) => /^a=candidate:/i.test(l)).length;
      webDiagLog.info("RTC", "offer received", {
        negId: attempt.id.slice(0, 8),
        sdpLen: msg.sdp.length,
        embeddedCands,
      });
      try {
        await this.handleOffer(msg.sdp);
      } catch (error) {
        if (this.negotiation !== attempt) return;
        console.warn("[WebRTC] Answer negotiation failed:", error);
        webDiagLog.error("RTC", "handleOffer failed", { err: String(error) });
        this.triggerFatalDisconnect("处理手机连接邀请失败，请重试");
      }
    } else if (msg.type === "candidate" && msg.candidate) {
      const parsed = parseIceCandidateLine(msg.candidate);
      if (!isAllowedHotspotHostCandidate(msg.candidate)) {
        webDiagLog.info("ICE", "drop remote non-host", {
          type: parsed?.type ?? "invalid",
          addr: parsed?.address ?? "-",
        });
        return;
      }
      if (parsed && isIpv4(parsed.address)) {
        this.remoteIpv4Candidates.add(parsed.address);
      }
      webDiagLog.info("ICE", "recv remote cand", {
        proto: parsed?.tcpType ? `${parsed.protocol}/${parsed.tcpType}` : parsed?.protocol,
        addr: parsed?.address,
        port: parsed?.port,
        queued: !this.pc || !this.remoteDescriptionSet,
      });
      const candidateInit: RTCIceCandidateInit = {
        candidate: msg.candidate,
        sdpMid: msg.sdpMid ?? undefined,
        sdpMLineIndex: msg.sdpMLineIndex ?? undefined,
      };
      if (!this.pc || !this.remoteDescriptionSet) {
        this.pendingRemoteCandidates.push(candidateInit);
        return;
      }
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidateInit));
      } catch (err) {
        console.warn("[WebRTC] addIceCandidate error:", err);
        webDiagLog.warn("ICE", "addIceCandidate error", { err: String(err) });
      }
    }
  }

  /**
   * Sends a raw UTF-8 JSON control message over reliable `nc.control`.
   */
  sendControl(msg: ControlMessage): boolean {
    if (!this.controlChannel || this.controlChannel.readyState !== "open") {
      return false;
    }
    try {
      this.controlChannel.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resets a single slot's frame reassembler (e.g. on slot restart/re-open)
   * so sequence tracking starts cleanly from the next arriving frame.
   */
  resetSlotAssembler(slotIndex: number): void {
    this.assemblers[slotIndex]?.reset();
  }

  /**
   * Requests an immediate IDR keyframe, strictly scoped to `stageId` when provided.
   */
  requestKeyFrame(stageId?: StageId): boolean {
    return this.sendControl({
      cmd: NC_CMD.STREAM_QUALITY,
      stageId,
      requestKeyFrame: true,
    });
  }

  setAudioMuted(muted: boolean): void {
    this.audioPlayer.setMuted(muted);
  }

  isAudioMuted(): boolean {
    return this.audioPlayer.isMuted();
  }

  get diagnosticNegotiation(): string {
    return this.negotiation?.id.slice(0, 8) ?? "-";
  }

  getTransportPath(): TransportPath {
    return this.activeTransportPath;
  }

  isLanDirect(): boolean {
    return isLanDirectPath(this.activeTransportPath);
  }

  isMdnsUnmasked(): boolean {
    return this.localIpUnmasked || this.localIpv4Candidates.size > 0;
  }

  getConnectionState(): RTCPeerConnectionState | "idle" {
    return this.lastEffectiveState;
  }

  /**
   * Returns true ONLY when the WebRTC transport is genuinely healthy (`connected`/`completed`)
   * AND the control and primary video DataChannels are open.
   */
  isTransportHealthy(): boolean {
    return this.isIceConnected() &&
      this.controlChannel?.readyState === "open" &&
      this.videoChannels[0]?.readyState === "open";
  }

  private isIceConnected(): boolean {
    if (!this.pc || this.isClosing) return false;
    const conn = this.pc.connectionState;
    const ice = this.pc.iceConnectionState;
    if (
      conn === "disconnected" ||
      conn === "failed" ||
      conn === "closed" ||
      ice === "disconnected" ||
      ice === "failed" ||
      ice === "closed"
    ) {
      return false;
    }
    return conn === "connected" || ice === "connected" || ice === "completed";
  }

  isSessionActive(): boolean {
    if (this.isClosing) return false;
    if (this.rebuildTimeoutTimer !== null) return true;
    return this.pc !== null && this.lastEffectiveState !== "closed";
  }

  onSignalingAvailable(): void {
    if (
      !this.pendingRebuildOnSignaling ||
      !this.callbacks.canRenegotiateViaSignaling()
    ) {
      return;
    }
    if (this.isTransportHealthy()) {
      this.pendingRebuildOnSignaling = false;
      this.currentIssueSeverity = null;
      return;
    }
    if (!this.pc) return;
    const targetPc = this.pc;
    const severity = this.currentIssueSeverity ?? "disconnected";
    if (severity === "failed" || severity === "channel_closed") {
      this.scheduleRebuild(FAILED_REBUILD_DELAY_MS, targetPc);
      return;
    }
    const elapsed = this.disconnectedSince
      ? Date.now() - this.disconnectedSince
      : LAN_DISCONNECTED_REBUILD_DELAY_MS;
    const remaining = Math.max(0, LAN_DISCONNECTED_REBUILD_DELAY_MS - elapsed);
    this.scheduleRebuild(remaining, targetPc);
  }

  close(resetRecovery = true): void {
    this.isClosing = true;
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.clearConnectWatchdog();
    this.clearFastIceReroll();
    this.cancelFirstFrameWatchdog();
    this.hasRenderedFrameThisSession = false;
    this.clearRecoveryTimers(resetRecovery);
    this.audioPlayer.release();

    const detachChannel = (ch: RTCDataChannel | null) => {
      if (!ch) return;
      try {
        ch.onopen = null;
        ch.onmessage = null;
        ch.onclose = null;
      } catch {
        // ignore
      }
    };
    detachChannel(this.controlChannel);
    this.videoChannels.forEach(detachChannel);
    detachChannel(this.audioChannel);

    if (this.pc) {
      try {
        this.pc.onicecandidate = null;
        this.pc.ondatachannel = null;
        this.pc.onconnectionstatechange = null;
        this.pc.oniceconnectionstatechange = null;
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }

    this.lanCapable = false;
    this.lanAttempt = null;
    this.signaling.setLanActive?.(false);
    this.controlChannel = null;
    this.videoChannels = [null, null, null];
    this.audioChannel = null;
    this.pendingRemoteCandidates = [];
    this.pendingLocalCandidates = [];
    this.clearDeferredTcpCandidates();
    this.negotiation = null;
    this.remoteDescriptionSet = false;
    this.localHostCandidates.clear();
    this.callbacks.onLocalCandidatesChanged?.(this.getLocalHostSummary());
    this.localIpv4Candidates.clear();
    this.remoteIpv4Candidates.clear();
    this.answerSent = false;
    this.channelsReadyEmitted = false;
    this.assemblers.forEach((a) => a.reset());
    this.prevVideoBytesReceived = 0;
    this.prevStatsTimestampMs = 0;

    if (resetRecovery) {
      this.activeTransportPath = "unknown";
      this.lastEffectiveState = "idle";
      this.hasEverConnected = false;
      this.rebuildAttempts = 0;
      this.fastRerollAttempts = 0;
      this.initialConnectRetryAttempts = 0;
      this.phoneReconnectedDuringNegotiation = false;
      this.pendingRebuildOnSignaling = false;
      this.currentIssueSeverity = null;
      this.disconnectedSince = null;
      this.abr.reset();
      this.lastBitrateSentBps = 0;
      this.lastFpsSent = 0;
      this.lastSlotsSignature = "";
      this.lastSlotTargets.clear();
      this.rttHistory = [];
      this.latestRemoteTelemetry = null;
      this.prevSenderDaemonDrops = 0;
      this.prevSenderSendDrops = 0;
    }
    this.isClosing = false;
  }

  clearCachedLocalIp(): void {
    this.lastConnectedLocalIp = null;
    this.localIpPermissionDenied = false;
    try {
      if (typeof window !== "undefined") {
        window.localStorage?.removeItem(LAST_CONNECTED_LOCAL_IP_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }

  handleRemoteNetworkMismatch(payload: NetworkMismatchPayload): void {
    if (this.isClosing || this.hasEverConnected) return;
    this.clearConnectWatchdog();
    this.clearFastIceReroll();
    const decision = evaluateInitialConnectFailure({
      canRenegotiate: this.callbacks.canRenegotiateViaSignaling(),
      initialRetryAttempts: this.initialConnectRetryAttempts,
      fastRerollAttempts: this.fastRerollAttempts,
      mismatchReason: payload.reason,
      fallbackDetail: payload.detail,
    });
    if (decision.kind === "retry") {
      this.scheduleInitialConnectRetry(decision);
    } else {
      this.abortInitialConnectWithMismatch(payload, false);
    }
  }

  // Start capture from the user's gesture, before the browser gathers ICE candidates.
  async unmaskLocalIpCandidates(force = false): Promise<UnmaskLocalIpResult> {
    if (this.localIpUnmasked) return { ok: true, state: "granted" };
    if (this.localIpPermissionDenied && !force) {
      return { ok: false, state: "denied", error: "麦克风权限已被拒绝" };
    }
    if (this.unmaskInFlight) return this.unmaskInFlight;
    if (!navigator.mediaDevices?.getUserMedia) {
      return { ok: false, state: "unsupported", error: "浏览器不支持麦克风授权" };
    }
    this.unmaskInFlight = this.requestLocalIpPermission();
    try {
      return await this.unmaskInFlight;
    } finally {
      this.unmaskInFlight = null;
    }
  }

  private async requestLocalIpPermission(): Promise<UnmaskLocalIpResult> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      this.localIpUnmasked = true;
      this.localIpPermissionDenied = false;
      return { ok: true, state: "granted" };
    } catch (err) {
      const name = (err as Error)?.name;
      this.localIpPermissionDenied = name === "NotAllowedError" || name === "PermissionDeniedError";
      return { ok: false, state: this.localIpPermissionDenied ? "denied" : "error", error: name };
    }
  }

  getLocalHostSummary(): string {
    if (this.localHostCandidates.size === 0) return "尚未收集";
    return Array.from(this.localHostCandidates).join(", ");
  }

  private diagnoseHotspotMismatch(): NetworkMismatchPayload {
    const carHostIp = Array.from(this.localIpv4Candidates)[0];
    const phoneWifiIp =
      this.phoneWifiIp ?? Array.from(this.remoteIpv4Candidates)[0];

    if (this.phoneWifiConnected === false) {
      return {
        reason: "no_wifi",
        carHostIp,
        detail: "手机端尚未连接 Wi-Fi 热点",
      };
    }

    if (carHostIp && phoneWifiIp && !Array.from(this.localIpv4Candidates).some(
      (ip) => isSameIpv4Subnet(ip, phoneWifiIp, this.phoneWifiPrefixLength),
    )) {
      return {
        reason: "subnet_mismatch",
        phoneWifiIp,
        carHostIp,
        detail: `车机 ${carHostIp} 与手机 ${phoneWifiIp} 不在同一子网`,
      };
    }

    const hasOnlyMdns =
      this.localHostCandidates.size > 0 &&
      Array.from(this.localHostCandidates).every((entry) => isMdnsLocalAddress(entry.split(" ")[0]));
    if (hasOnlyMdns) {
      return {
        reason: "mdns_masked",
        phoneWifiIp,
        detail: "车机浏览器仅上报了 .local mDNS 候选",
      };
    }

    return {
      reason: "lan_blocked",
      phoneWifiIp,
      carHostIp,
      detail: "10 秒内未能建立热点 UDP/TCP 直连，请检查车机热点设置或手机 VPN",
    };
  }

  clearConnectWatchdog(): void {
    this.clearReceiptTimer();
    if (this.connectWatchdogTimer !== null) {
      clearTimeout(this.connectWatchdogTimer);
      this.connectWatchdogTimer = null;
    }
  }

  private clearRecoveryTimers(clearRebuildTimeout: boolean): void {
    if (this.initialConnectRetryTimer !== null) {
      clearTimeout(this.initialConnectRetryTimer);
      this.initialConnectRetryTimer = null;
    }
    if (this.iceRestartDebounceTimer !== null) {
      clearTimeout(this.iceRestartDebounceTimer);
      this.iceRestartDebounceTimer = null;
    }
    if (this.unrecoverableTimer !== null) {
      clearTimeout(this.unrecoverableTimer);
      this.unrecoverableTimer = null;
      this.unrecoverableDeadline = 0;
    }
    if (clearRebuildTimeout && this.rebuildTimeoutTimer !== null) {
      clearTimeout(this.rebuildTimeoutTimer);
      this.rebuildTimeoutTimer = null;
    }
  }

  private handleDataPlaneIssue(
    severity: DataPlaneIssueSeverity,
    targetPc: RTCPeerConnection,
  ): void {
    if (this.pc !== targetPc || this.isClosing) return;

    const isHard = severity === "failed" || severity === "channel_closed";
    if (
      this.currentIssueSeverity === null ||
      (this.currentIssueSeverity === "disconnected" && isHard)
    ) {
      this.currentIssueSeverity = severity;
    }
    if (this.disconnectedSince === null) {
      this.disconnectedSince = Date.now();
    }

    // If initial handshake failed before ever connecting, surface hotspot mismatch immediately
    if (isHard && !this.hasEverConnected) {
      this.clearConnectWatchdog();
      if (!this.pc) {
        this.callbacks.onFatalDisconnect("手机尚未发出连接邀请。请查看手机端投屏服务状态并确认已激活。");
        return;
      }
      const mismatch = this.diagnoseHotspotMismatch();
      this.callbacks.onNetworkMismatch?.(mismatch);
    }

    const effectiveSeverity = this.currentIssueSeverity;
    const decision = evaluateDataPlaneRecovery({
      severity: effectiveSeverity,
      transportPath: this.activeTransportPath,
      canRenegotiate: this.callbacks.canRenegotiateViaSignaling(),
      rebuildAttempts: this.rebuildAttempts,
    });

    if (decision.kind === "fatal") {
      this.triggerFatalDisconnect(decision.reason);
      return;
    }

    if (decision.kind === "rebuild") {
      this.pendingRebuildOnSignaling = false;
      if (isHard && this.iceRestartDebounceTimer !== null) {
        clearTimeout(this.iceRestartDebounceTimer);
        this.iceRestartDebounceTimer = null;
      }
      this.scheduleRebuild(decision.delayMs, targetPc);
      this.ensureUnrecoverableTimer(
        isHard
          ? UNRECOVERABLE_FAILED_OFFLINE_MS + decision.delayMs
          : UNRECOVERABLE_DISCONNECTED_MS,
        targetPc,
      );
      return;
    }

    this.pendingRebuildOnSignaling = decision.waitForSignaling;
    if (this.iceRestartDebounceTimer !== null) {
      clearTimeout(this.iceRestartDebounceTimer);
      this.iceRestartDebounceTimer = null;
    }
    this.ensureUnrecoverableTimer(decision.fatalAfterMs, targetPc);
  }

  private scheduleRebuild(delayMs: number, targetPc: RTCPeerConnection): void {
    if (this.iceRestartDebounceTimer !== null) {
      clearTimeout(this.iceRestartDebounceTimer);
      this.iceRestartDebounceTimer = null;
    }
    this.iceRestartDebounceTimer = window.setTimeout(() => {
      this.iceRestartDebounceTimer = null;
      if (this.pc !== targetPc || this.isClosing) return;
      if (this.isTransportHealthy()) return;

      if (!this.callbacks.canRenegotiateViaSignaling()) {
        this.pendingRebuildOnSignaling = true;
        const isHard =
          this.currentIssueSeverity === "failed" ||
          this.currentIssueSeverity === "channel_closed";
        const elapsed = this.disconnectedSince
          ? Date.now() - this.disconnectedSince
          : 0;
        const remaining = isHard
          ? UNRECOVERABLE_FAILED_OFFLINE_MS
          : Math.max(1000, UNRECOVERABLE_DISCONNECTED_MS - elapsed);
        this.ensureUnrecoverableTimer(remaining, targetPc);
        return;
      }

      this.rebuildPeerConnection();
    }, delayMs);
  }

  private ensureUnrecoverableTimer(
    delayMs: number,
    targetPc: RTCPeerConnection,
  ): void {
    const newDeadline = Date.now() + delayMs;
    if (
      this.unrecoverableTimer !== null &&
      this.unrecoverableDeadline > 0 &&
      this.unrecoverableDeadline <= newDeadline
    ) {
      return;
    }
    if (this.unrecoverableTimer !== null) {
      clearTimeout(this.unrecoverableTimer);
    }
    this.unrecoverableDeadline = newDeadline;
    this.unrecoverableTimer = window.setTimeout(() => {
      this.unrecoverableTimer = null;
      this.unrecoverableDeadline = 0;
      if (this.pc !== targetPc || this.isClosing) return;
      if (this.isTransportHealthy()) return;

      if (
        this.callbacks.canRenegotiateViaSignaling() &&
        this.rebuildAttempts < MAX_CONSECUTIVE_REBUILDS
      ) {
        this.rebuildPeerConnection();
        return;
      }

      this.triggerFatalDisconnect("热点 LAN 直连数据通道已中断且无法恢复，已退出投屏");
    }, delayMs);
  }

  private rebuildPeerConnection(): void {
    if (this.isClosing) return;
    if (this.rebuildAttempts >= MAX_CONSECUTIVE_REBUILDS) {
      this.triggerFatalDisconnect("热点直连数据通道多次恢复失败，已退出投屏");
      return;
    }
    if (!this.callbacks.canRenegotiateViaSignaling()) {
      this.pendingRebuildOnSignaling = true;
      return;
    }

    this.rebuildAttempts++;
    this.pendingRebuildOnSignaling = false;
    if (!this.requestNegotiation(false, true)) return;

    if (this.rebuildTimeoutTimer !== null) {
      clearTimeout(this.rebuildTimeoutTimer);
    }
    this.rebuildTimeoutTimer = window.setTimeout(() => {
      this.rebuildTimeoutTimer = null;
      if (this.isClosing || this.isTransportHealthy()) return;
      if (
        this.callbacks.canRenegotiateViaSignaling() &&
        this.rebuildAttempts < MAX_CONSECUTIVE_REBUILDS
      ) {
        this.rebuildPeerConnection();
      } else {
        this.triggerFatalDisconnect("热点直连重建超时且无法恢复，已退出投屏");
      }
    }, REBUILD_TIMEOUT_MS);
  }

  private abortInitialConnectWithMismatch(
    mismatch: NetworkMismatchPayload,
    notifyPhone: boolean,
  ): void {
    if (this.isClosing) return;
    const negotiationId = this.negotiation?.id;
    this.close(true);
    if (notifyPhone && this.signaling.isConnected?.()) {
      this.signaling.send({
        type: "command",
        cmdType: "network.mismatch",
        negotiationId,
        payload: mismatch as unknown as Record<string, unknown>,
      });
    }
    this.callbacks.onNetworkMismatch?.(mismatch);
  }

  private scheduleInitialConnectRetry(decision: {
    delayMs: number;
    attempt: number;
    maxAttempts: number;
    reason: string;
  }): void {
    if (this.isClosing) return;
    if (this.initialConnectRetryTimer !== null) {
      clearTimeout(this.initialConnectRetryTimer);
      this.initialConnectRetryTimer = null;
    }
    this.initialConnectRetryAttempts = decision.attempt;
    this.close(false);
    this.callbacks.onConnectRetry?.({
      attempt: decision.attempt,
      maxAttempts: decision.maxAttempts,
      reason: decision.reason,
    });
    const deadline = performance.now() + 40_000;
    const retry = () => {
      this.initialConnectRetryTimer = null;
      if (this.isClosing || this.hasEverConnected || this.isTransportHealthy()) return;
      if (!this.callbacks.canRenegotiateViaSignaling()) {
        if (decision.reason === "signaling" && this.signaling.isActive() && performance.now() < deadline) {
          this.initialConnectRetryTimer = window.setTimeout(retry, 500);
          return;
        }
        this.triggerFatalDisconnect("信令通道或手机端不可用，已停止自动重连，请检查后手动重试");
        return;
      }
      this.requestNegotiation(false, true);
    };
    this.initialConnectRetryTimer = window.setTimeout(retry, decision.delayMs);
  }

  private triggerFatalDisconnect(reason: string): void {
    if (this.isClosing) return;
    this.close(true);
    this.callbacks.onFatalDisconnect(reason);
  }

  private async handleOffer(remoteSdp: string): Promise<void> {
    remoteSdp = filterHotspotSdp(remoteSdp);
    const attempt = this.negotiation!;
    const previous = this.pc;
    const originId = (sdp: string) => /^o=\S+ (\d+) /m.exec(sdp)?.[1];
    const sessionId = originId(remoteSdp);
    if (previous?.remoteDescription && sessionId &&
        originId(previous.remoteDescription.sdp) === sessionId &&
        previous.signalingState !== "closed") {
      try {
        await this.answerOffer(previous, remoteSdp);
        return;
      } catch (err) {
        if (this.pc !== previous || this.negotiation !== attempt) return;
        console.warn("[WebRTC] ICE restart reuse failed, rebuilding PC:", err);
      }
    }

    // Android's trickle callback can run before the initial offer is sent.
    const earlyCandidates = this.pendingRemoteCandidates;
    const observedIPs = this.remoteIpv4Candidates;
    this.remoteIpv4Candidates = new Set();
    this.close(false);
    this.negotiation = attempt;
    this.pendingRemoteCandidates = earlyCandidates;
    this.remoteIpv4Candidates = observedIPs;
    this.activeTransportPath = "unknown";
    this.lastEffectiveState = "connecting";

    // Zero-TURN / Zero-STUN pure hotspot LAN PeerConnection
    let pc: RTCPeerConnection;
    let preRolled = false;
    let preRolledCandidates: RTCIceCandidate[] = [];

    if (isNioCarBrowser()) {
      const hunted = await this.preRollNioPeerConnection(remoteSdp, attempt);
      if (this.isClosing || this.negotiation !== attempt) {
        if (hunted) {
          try { hunted.pc.close(); } catch { /* ignore */ }
        }
        return;
      }
      if (hunted) {
        pc = hunted.pc;
        preRolled = true;
        preRolledCandidates = hunted.localCandidates;
      } else {
        pc = new RTCPeerConnection({
          iceServers: [],
          bundlePolicy: "max-bundle",
          rtcpMuxPolicy: "require",
          iceTransportPolicy: "all",
          iceCandidatePoolSize: 4,
        });
      }
    } else {
      pc = new RTCPeerConnection({
        iceServers: [],
        bundlePolicy: "max-bundle",
        rtcpMuxPolicy: "require",
        iceTransportPolicy: "all",
        iceCandidatePoolSize: 4,
      });
    }
    this.pc = pc;
    this.answerSent = false;
    this.channelsReadyEmitted = false;
    this.armConnectWatchdog();

    pc.ondatachannel = (ev) => this.attachDataChannel(ev.channel);

    pc.onicecandidate = (ev) => {
      if (this.pc !== pc || !ev.candidate) return;
      if (!isAllowedHotspotHostCandidate(ev.candidate.candidate)) {
        return;
      }
      if (!this.answerSent) {
        this.pendingLocalCandidates.push(ev.candidate);
        return;
      }
      this.emitCandidate(ev.candidate);
    };

    const handleState = () => {
      if (this.pc !== pc || this.isClosing) return;
      const conn = pc.connectionState;
      const ice = pc.iceConnectionState;
      webDiagLog.info("RTC", "state change", {
        conn,
        ice,
        gather: pc.iceGatheringState,
        ctrl: this.controlChannel?.readyState ?? "-",
        vid0: this.videoChannels[0]?.readyState ?? "-",
      });

      if (conn === "failed" || ice === "failed" || conn === "closed") {
        void this.captureIceStatsSnapshot(`state_${conn}_${ice}`);
        const reported: RTCPeerConnectionState =
          conn === "closed" ? "closed" : "failed";
        this.lastEffectiveState = reported;
        if (!this.hasEverConnected) {
          this.clearConnectWatchdog();
          this.clearFastIceReroll();
          const mismatch = this.diagnoseHotspotMismatch();
          const decision = evaluateInitialConnectFailure({
            canRenegotiate: this.callbacks.canRenegotiateViaSignaling(),
            initialRetryAttempts: this.initialConnectRetryAttempts,
            fastRerollAttempts: this.fastRerollAttempts,
            mismatchReason: mismatch.reason,
            fallbackDetail: mismatch.detail,
          });
          if (decision.kind === "retry") {
            this.scheduleInitialConnectRetry(decision);
          } else {
            this.abortInitialConnectWithMismatch(mismatch, true);
          }
          return;
        }
        this.callbacks.onConnectionStateChange(reported);
        this.handleDataPlaneIssue("failed", pc);
      } else if (conn === "disconnected" || ice === "disconnected") {
        void this.captureIceStatsSnapshot("state_disconnected");
        this.lastEffectiveState = "disconnected";
        this.callbacks.onConnectionStateChange("disconnected");
        this.handleDataPlaneIssue("disconnected", pc);
      } else if (
        conn === "connected" ||
        ice === "connected" ||
        ice === "completed"
      ) {
        this.lastEffectiveState = "connected";
        this.checkChannelsReady();
      } else {
        this.lastEffectiveState = conn;
        this.callbacks.onConnectionStateChange(conn);
      }
    };

    pc.onconnectionstatechange = handleState;
    pc.oniceconnectionstatechange = handleState;
    pc.onicegatheringstatechange = () => {
      if (this.pc !== pc || this.isClosing) return;
      webDiagLog.info("ICE", "gathering state", { state: pc.iceGatheringState });
    };

    if (preRolled) {
      await this.finalizePreRolledAnswer(pc, preRolledCandidates);
    } else {
      await this.answerOffer(pc, remoteSdp);
    }
  }

  /**
   * NIO car head units enforce an inbound UDP firewall allowlist around ports 60000-60050.
   * Pre-roll small local RTCPeerConnection batches (~40ms each, zero signaling traffic) until
   * a socket lands inside the allowed UDP port range, then discard all non-matching PCs.
   */
  private async preRollNioPeerConnection(
    remoteSdp: string,
    attempt: { id: string; offerReceived: boolean; numbered: boolean },
  ): Promise<{ pc: RTCPeerConnection; localCandidates: RTCIceCandidate[] } | null> {
    const startedAt = Date.now();
    let fallback: { pc: RTCPeerConnection; localCandidates: RTCIceCandidate[] } | null = null;

    const probeOne = async (): Promise<{
      pc: RTCPeerConnection;
      localCandidates: RTCIceCandidate[];
      hit: { addr: string; port: number } | null;
    } | null> => {
      const pc = new RTCPeerConnection({
        iceServers: [],
        bundlePolicy: "max-bundle",
        rtcpMuxPolicy: "require",
        iceTransportPolicy: "all",
        iceCandidatePoolSize: 0,
      });
      const localCandidates: RTCIceCandidate[] = [];
      let hit: { addr: string; port: number } | null = null;

      try {
        await pc.setRemoteDescription({ type: "offer", sdp: remoteSdp });
        const answer = await pc.createAnswer();
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = window.setTimeout(finish, NIO_PREROLL_PROBE_TIMEOUT_MS);
          pc.onicecandidate = (ev) => {
            if (!ev.candidate) {
              finish();
              return;
            }
            if (!isAllowedHotspotHostCandidate(ev.candidate.candidate)) return;
            localCandidates.push(ev.candidate);
            const parsed = parseIceCandidateLine(ev.candidate.candidate);
            if (
              parsed &&
              parsed.protocol === "udp" &&
              isIpv4(parsed.address) &&
              isNioTargetUdpPort(parsed.port)
            ) {
              hit = { addr: parsed.address, port: parsed.port };
              finish();
            }
          };
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === "complete") finish();
          };
          void pc.setLocalDescription(answer).catch(() => finish());
        });
        return { pc, localCandidates, hit };
      } catch {
        try { pc.close(); } catch { /* ignore */ }
        return null;
      }
    };

    let batchesRun = 0;
    for (let batch = 1; batch <= NIO_PREROLL_MAX_BATCHES; batch++) {
      if (this.isClosing || this.negotiation !== attempt) {
        if (fallback) {
          try { fallback.pc.close(); } catch { /* ignore */ }
        }
        return null;
      }
      batchesRun = batch;
      const results = await Promise.all(
        Array.from({ length: NIO_PREROLL_BATCH_SIZE }, () => probeOne()),
      );
      const winner = results.find((r) => r?.hit !== null) ?? null;
      const stopAfterBatch =
        !winner &&
        (batch === NIO_PREROLL_MAX_BATCHES ||
          Date.now() - startedAt >= NIO_PREROLL_MAX_DURATION_MS);
      for (const r of results) {
        if (!r || r === winner) continue;
        if (stopAfterBatch && !fallback) {
          fallback = { pc: r.pc, localCandidates: r.localCandidates };
        } else {
          try { r.pc.close(); } catch { /* ignore */ }
        }
      }
      if (winner) {
        if (fallback) {
          try { fallback.pc.close(); } catch { /* ignore */ }
        }
        webDiagLog.info("ICE", "NIO pre-roll hit target UDP port", {
          batch,
          elapsedMs: Date.now() - startedAt,
          addr: winner.hit!.addr,
          port: winner.hit!.port,
        });
        return { pc: winner.pc, localCandidates: winner.localCandidates };
      }
      if (stopAfterBatch) {
        break;
      }
    }

    webDiagLog.warn("ICE", "NIO pre-roll missed target range, using fallback PC", {
      batches: batchesRun,
      elapsedMs: Date.now() - startedAt,
    });
    return fallback;
  }

  private async finalizePreRolledAnswer(
    pc: RTCPeerConnection,
    preRolledCandidates: RTCIceCandidate[],
  ): Promise<void> {
    const attempt = this.negotiation!;
    const isCurrent = () => this.pc === pc && this.negotiation === attempt;
    this.remoteDescriptionSet = true;

    while (isCurrent() && this.pendingRemoteCandidates.length > 0) {
      const cand = this.pendingRemoteCandidates.shift()!;
      await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }

    if (!isCurrent()) return;
    if (!pc.localDescription?.sdp || !this.signaling.send({
      type: "answer",
      negotiationId: attempt.id,
      wireVersion: attempt.protocol?.negotiatedVersion,
      sdp: filterHotspotSdp(pc.localDescription.sdp),
    })) {
      this.triggerFatalDisconnect("连接应答发送失败，请等待信令重连后重试");
      return;
    }
    this.confirmAnswer();

    const allLocal = [...preRolledCandidates, ...this.pendingLocalCandidates];
    this.pendingLocalCandidates = [];
    if (allLocal.length > 1) {
      allLocal.sort(
        (a, b) =>
          rankLocalHostCandidate(
            a.candidate,
            this.lastConnectedLocalIp,
            this.phoneWifiIp,
            this.phoneWifiPrefixLength,
          ) -
          rankLocalHostCandidate(
            b.candidate,
            this.lastConnectedLocalIp,
            this.phoneWifiIp,
            this.phoneWifiPrefixLength,
          ),
      );
    }
    for (const cand of allLocal) {
      this.emitCandidate(cand);
    }
  }

  private async answerOffer(pc: RTCPeerConnection, remoteSdp: string): Promise<void> {
    const attempt = this.negotiation!;
    const isCurrent = () => this.pc === pc && this.negotiation === attempt;
    await pc.setRemoteDescription({ type: "offer", sdp: remoteSdp });
    if (!isCurrent()) return;
    this.remoteDescriptionSet = true;

    while (isCurrent() && this.pendingRemoteCandidates.length > 0) {
      const cand = this.pendingRemoteCandidates.shift()!;
      await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }

    if (!isCurrent()) return;
    const answer = await pc.createAnswer();
    if (!isCurrent()) return;
    await pc.setLocalDescription(answer);
    if (!isCurrent()) return;
    if (!pc.localDescription?.sdp || !this.sendSessionSignal({
        type: "answer",
        negotiationId: attempt.id,
        wireVersion: attempt.protocol?.negotiatedVersion,
        sdp: filterHotspotSdp(pc.localDescription.sdp),
    })) {
      this.triggerFatalDisconnect("连接应答发送失败，请等待信令重连后重试");
      return;
    }
    this.confirmAnswer();

    if (this.pendingLocalCandidates.length > 1) {
      this.pendingLocalCandidates.sort(
        (a, b) =>
          rankLocalHostCandidate(
            a.candidate,
            this.lastConnectedLocalIp,
            this.phoneWifiIp,
            this.phoneWifiPrefixLength,
          ) -
          rankLocalHostCandidate(
            b.candidate,
            this.lastConnectedLocalIp,
            this.phoneWifiIp,
            this.phoneWifiPrefixLength,
          ),
      );
    }
    while (this.pendingLocalCandidates.length > 0) {
      this.emitCandidate(this.pendingLocalCandidates.shift()!);
    }
  }

  private clearFastIceReroll(): void {
    if (this.fastRerollTimer !== null) {
      clearTimeout(this.fastRerollTimer);
      this.fastRerollTimer = null;
    }
  }

  private scheduleFastIceReroll(): void {
    if (
      this.fastRerollTimer !== null ||
      this.hasEverConnected ||
      this.fastRerollAttempts >= MAX_FAST_ICE_REROLLS
    ) {
      return;
    }
    const targetPc = this.pc;
    const targetNeg = this.negotiation;
    this.fastRerollTimer = window.setTimeout(() => {
      this.fastRerollTimer = null;
      if (
        this.isClosing ||
        this.pc !== targetPc ||
        this.negotiation !== targetNeg ||
        this.hasEverConnected ||
        this.isTransportHealthy() ||
        !targetPc ||
        !this.callbacks.canRenegotiateViaSignaling()
      ) {
        return;
      }
      void (async () => {
        try {
          const stats = await targetPc.getStats();
          if (
            this.isClosing ||
            this.pc !== targetPc ||
            this.negotiation !== targetNeg ||
            this.hasEverConnected ||
            this.isTransportHealthy()
          ) {
            return;
          }
          let totalReqSent = 0;
          let totalRespRecv = 0;
          let totalReqRecv = 0;
          stats.forEach((report) => {
            if (report.type !== "candidate-pair") return;
            const rec = report as unknown as Record<string, unknown>;
            totalReqSent += Number(rec["requestsSent"] ?? 0);
            totalRespRecv += Number(rec["responsesReceived"] ?? 0);
            totalReqRecv += Number(rec["requestsReceived"] ?? 0);
          });
          if (totalReqSent > 0 && totalRespRecv === 0 && totalReqRecv === 0) {
            this.fastRerollAttempts++;
            webDiagLog.warn("RTC", "fast ICE re-roll (0 inbound UDP responses)", {
              attempt: this.fastRerollAttempts,
              max: MAX_FAST_ICE_REROLLS,
              totalReqSent,
            });
            this.callbacks.onConnectRetry?.({
              attempt: this.fastRerollAttempts,
              maxAttempts: MAX_FAST_ICE_REROLLS,
              reason: "ice_reroll",
            });
            this.requestNegotiation(false, true);
          }
        } catch {
          // ignore stats error
        }
      })();
    }, FAST_ICE_REROLL_MS);
  }

  private clearDeferredTcpCandidates(): void {
    if (this.tcpFallbackTimer !== null) {
      clearTimeout(this.tcpFallbackTimer);
      this.tcpFallbackTimer = null;
    }
    this.deferredTcpCandidates = [];
  }

  private scheduleTcpCandidateFallback(): void {
    if (this.tcpFallbackTimer !== null || this.deferredTcpCandidates.length === 0) return;
    const targetNegotiation = this.negotiation;
    this.tcpFallbackTimer = window.setTimeout(() => {
      this.tcpFallbackTimer = null;
      if (
        this.isClosing ||
        this.negotiation !== targetNegotiation ||
        this.isTransportHealthy()
      ) {
        this.deferredTcpCandidates = [];
        return;
      }
      const queued = this.deferredTcpCandidates;
      this.deferredTcpCandidates = [];
      webDiagLog.info("ICE", "flushing deferred TCP candidates", { count: queued.length });
      queued.sort(
        (a, b) =>
          rankLocalHostCandidate(
            a.candidate,
            this.lastConnectedLocalIp,
            this.phoneWifiIp,
            this.phoneWifiPrefixLength,
          ) -
          rankLocalHostCandidate(
            b.candidate,
            this.lastConnectedLocalIp,
            this.phoneWifiIp,
            this.phoneWifiPrefixLength,
          ),
      );
      for (const candidate of queued) {
        this.sendLocalCandidate(candidate);
      }
    }, TCP_CANDIDATE_FALLBACK_DELAY_MS);
  }

  private sendLocalCandidate(candidate: RTCIceCandidate): void {
    this.sendSessionSignal({
      type: "candidate",
      negotiationId: this.negotiation?.id,
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
    });
  }

  private emitCandidate(candidate: RTCIceCandidate): void {
    const parsed = parseIceCandidateLine(candidate.candidate);
    if (!parsed || parsed.type !== "host") return;

    const protoTag = parsed.tcpType
      ? `${parsed.protocol}/${parsed.tcpType}`
      : parsed.protocol;
    this.localHostCandidates.add(`${parsed.address} (${protoTag})`);
    this.callbacks.onLocalCandidatesChanged?.(this.getLocalHostSummary());
    if (!isMdnsLocalAddress(parsed.address) && isIpv4(parsed.address)) {
      this.localIpv4Candidates.add(parsed.address);
    }

    if (parsed.protocol === "tcp") {
      if (!this.isTransportHealthy()) {
        this.deferredTcpCandidates.push(candidate);
        webDiagLog.info("ICE", "defer local tcp cand", {
          proto: protoTag,
          addr: parsed.address,
          port: parsed.port,
        });
        this.scheduleTcpCandidateFallback();
      }
      return;
    }

    webDiagLog.info("ICE", "send local udp cand", {
      addr: parsed.address,
      port: parsed.port,
    });
    this.sendLocalCandidate(candidate);
    this.scheduleFastIceReroll();
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    channel.binaryType = "arraybuffer";

    if (this.callbacks.onProbeChannel?.(channel)) return;
    if (channel.label === DATA_CHANNELS.CONTROL) {
      this.controlChannel = channel;
      channel.onopen = () => this.checkChannelsReady();
      channel.onclose = () => {
        if (this.controlChannel !== channel || this.isClosing) return;
        this.lanCapable = false;
        this.signaling.setLanActive?.(false);
        if (this.hasEverConnected && this.pc) {
          this.handleDataPlaneIssue("channel_closed", this.pc);
        }
      };
      channel.onmessage = (ev) => {
        if (this.controlChannel !== channel) return;
        try {
          const text =
            typeof ev.data === "string"
              ? ev.data
              : this.textDecoder.decode(new Uint8Array(ev.data as ArrayBuffer));
          const msg = JSON.parse(text) as ControlMessage;
          if (msg.cmd === NC_CMD.LAN_SIGNAL) {
            const signal = msg.signal;
            if (!signal) {
              if (this.negotiation?.protocol && !this.negotiation.protocol.legacyClient &&
                  !this.negotiation.protocol.capabilities.includes("lan_signal")) return;
              this.lanCapable = true;
              this.signaling.setLanActive?.(true);
            } else if (this.lanAttempt && signal.negotiationId === this.lanAttempt &&
                (signal.type === "offer" || signal.type === "candidate")) {
              void this.handleSignal(signal);
            } else if (this.lanAttempt && signal.negotiationId === this.lanAttempt &&
                signal.type === "command" && signal.cmdType === "session.unavailable" &&
                signal.payload?.reason === "protocol_mismatch") {
              this.triggerFatalDisconnect("通信协议不兼容，请刷新网页并更新手机 App 后重试");
            }
            return;
          }
          if (msg.cmd === NC_CMD.STREAM_TELEMETRY) {
            this.onRemoteTelemetry(msg);
          }
          this.callbacks.onControlMessage(msg);
        } catch {
          // ignore malformed control JSON
        }
      };
      this.checkChannelsReady();
      return;
    }

    const videoSlotIdx = DATA_CHANNELS.VIDEO.indexOf(
      channel.label as (typeof DATA_CHANNELS.VIDEO)[number],
    );
    if (videoSlotIdx >= 0) {
      this.videoChannels[videoSlotIdx] = channel;
      const assembler = this.assemblers[videoSlotIdx];
      channel.onopen = () => {
        assembler.reset();
        this.checkChannelsReady();
      };
      channel.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        const frame = assembler.push(bytes);
        if (!frame) return;
        this.callbacks.onVideoPacket(
          frame.slotIndex,
          frame.payload,
          frame.ptsUs,
          frame.gap,
          frame.flags,
        );
      };
      this.checkChannelsReady();
      return;
    }

    if (channel.label === DATA_CHANNELS.AUDIO) {
      this.audioChannel = channel;
      channel.onopen = () => {
        this.audioPlayer.init();
      };
      channel.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        this.audioPlayer.feedPacket(bytes);
      };
      return;
    }

    if (channel.label === DATA_CHANNELS.DLNA) {
      if (!this.supportsCapability("dlna_video") || !this.callbacks.onDlnaChannel) {
        channel.close();
        return;
      }
      this.callbacks.onDlnaChannel(channel);
      return;
    }
  }

  private checkChannelsReady(): void {
    if (!this.answerSent || !this.isTransportHealthy()) return;
    if (!this.channelsReadyEmitted) {
      webDiagLog.info("RTC", "channels ready (connected)", {
        conn: this.pc?.connectionState,
        ice: this.pc?.iceConnectionState,
      });
      void this.captureIceStatsSnapshot("connected");
    }
    this.hasEverConnected = true;
    this.rebuildAttempts = 0;
    this.fastRerollAttempts = 0;
    this.initialConnectRetryAttempts = 0;
    this.pendingRebuildOnSignaling = false;
    this.currentIssueSeverity = null;
    this.disconnectedSince = null;
    this.lastEffectiveState = "connected";
    this.clearConnectWatchdog();
    this.clearFastIceReroll();
    this.clearDeferredTcpCandidates();
    this.clearRecoveryTimers(true);
    this.callbacks.onConnectionStateChange("connected");
    if (this.statsTimer === null) this.startStatsLoop();
    if (this.channelsReadyEmitted) return;
    this.channelsReadyEmitted = true;
    this.callbacks.onChannelsReady();
  }

  private startStatsLoop(): void {
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    void this.pollStatsAndAdapt(true);
    this.statsTimer = window.setInterval(() => {
      void this.pollStatsAndAdapt(false);
    }, 1_000);
  }

  private async pollStatsAndAdapt(forceSend: boolean): Promise<void> {
    if (
      !this.pc ||
      (this.pc.connectionState !== "connected" &&
        this.pc.iceConnectionState !== "connected" &&
        this.pc.iceConnectionState !== "completed")
    ) {
      return;
    }
    try {
      const nowMs = Date.now();
      const stats = await this.pc.getStats();
      const byId = new Map<string, Record<string, unknown>>();
      let transportSelectedPairId: string | null = null;
      let fallbackPair: Record<string, unknown> | null = null;
      let totalVideoBytesReceived = 0;

      stats.forEach((report) => {
        const rec = report as unknown as Record<string, unknown>;
        byId.set(report.id, rec);
        if (report.type === "transport" && rec.selectedCandidatePairId) {
          transportSelectedPairId = String(rec.selectedCandidatePairId);
        }
        if (
          report.type === "candidate-pair" &&
          rec.state === "succeeded" &&
          (rec.nominated || rec.selected || !fallbackPair)
        ) {
          fallbackPair = rec;
        }
        if (report.type === "data-channel") {
          const label = String(rec.label ?? "");
          if (label.startsWith("nc.video.")) {
            totalVideoBytesReceived += Number(rec.bytesReceived ?? 0);
          }
        }
      });

      const selectedPair =
        (transportSelectedPairId ? byId.get(transportSelectedPairId) : null) ??
        fallbackPair;

      const localCand = selectedPair
        ? byId.get(String(selectedPair["localCandidateId"] ?? ""))
        : undefined;
      const remoteCand = selectedPair
        ? byId.get(String(selectedPair["remoteCandidateId"] ?? ""))
        : undefined;

      const localType = String(localCand?.["candidateType"] ?? "unknown");
      const remoteType = String(remoteCand?.["candidateType"] ?? "unknown");
      const localProto = String(localCand?.["protocol"] ?? "").toLowerCase();
      const remoteProto = String(remoteCand?.["protocol"] ?? "").toLowerCase();
      const protocol = localProto || remoteProto || "udp";
      const tcpType = String(
        localCand?.["tcpType"] ?? remoteCand?.["tcpType"] ?? "",
      );

      let transportPath: TransportPath = "unknown";
      if (protocol === "tcp") {
        transportPath = "lan-tcp";
      } else if (localType === "prflx" || remoteType === "prflx") {
        transportPath = "lan-prflx";
      } else if (localType === "host" || remoteType === "host") {
        transportPath = "lan-udp";
      }
      this.activeTransportPath = transportPath;

      const rttSec = Number(selectedPair?.["currentRoundTripTime"] ?? 0);
      const rttMs = Math.round(rttSec * 1000);
      this.rttHistory.push({ ts: nowMs, rttMs });
      const cutoff = nowMs - 10_000;
      const abrCutoff = nowMs - 4_000;
      while (this.rttHistory.length > 0 && this.rttHistory[0].ts < cutoff) {
        this.rttHistory.shift();
      }
      let peakRttMs = rttMs;
      let abrPeakRttMs = rttMs;
      for (const sample of this.rttHistory) {
        if (sample.rttMs > peakRttMs) peakRttMs = sample.rttMs;
        if (sample.ts >= abrCutoff && sample.rttMs > abrPeakRttMs) {
          abrPeakRttMs = sample.rttMs;
        }
      }
      this.callbacks.onRttUpdate?.(rttMs);

      // Actual received video throughput from RTCDataChannelStats
      let actualRecvBps = 0;
      if (this.prevStatsTimestampMs > 0 && totalVideoBytesReceived >= this.prevVideoBytesReceived) {
        const dtSec = Math.max(0.25, (nowMs - this.prevStatsTimestampMs) / 1000);
        actualRecvBps = Math.round(
          ((totalVideoBytesReceived - this.prevVideoBytesReceived) * 8) / dtSec,
        );
      }
      this.prevVideoBytesReceived = totalVideoBytesReceived;
      this.prevStatsTimestampMs = nowMs;

      // Per-slot assembler gap/expiry telemetry
      let assemblerGapsRecent = 0;
      let assemblerExpiredRecent = 0;
      for (const assembler of this.assemblers) {
        const s = assembler.consumeStats();
        assemblerGapsRecent += s.gaps;
        assemblerExpiredRecent += s.expired;
      }

      // Active slot decoder metrics & focus info
      const snapshots = this.callbacks.getActiveSlotSnapshots();
      const activeSlots =
        snapshots.length > 0
          ? snapshots.map((s) => ({
              stageId: s.stageId,
              isFocused: s.isFocused,
            }))
          : [{ stageId: STAGE_IDS[0], isFocused: true }];
      const droppedFramesRecent = snapshots.reduce(
        (acc, s) => acc + s.droppedRecent,
        0,
      );

      // Sender telemetry (Android 1 s stream.telemetry)
      const telemetry = this.latestRemoteTelemetry;
      let senderBufferedBytes = 0;
      let totalDaemonDrops = 0;
      let totalSendDrops = 0;
      if (telemetry) {
        for (const s of telemetry.slots) {
          senderBufferedBytes = Math.max(senderBufferedBytes, s.dcBufferedBytes);
          totalDaemonDrops += s.daemonDrops;
          totalSendDrops += s.sendDrops;
        }
      }
      const senderDropsRecent =
        Math.max(0, totalDaemonDrops - this.prevSenderDaemonDrops) +
        Math.max(0, totalSendDrops - this.prevSenderSendDrops);
      this.prevSenderDaemonDrops = totalDaemonDrops;
      this.prevSenderSendDrops = totalSendDrops;

      const isPageHidden =
        !forceSend && typeof document !== "undefined" && document.hidden;

      let targetBitrateBps = this.lastBitrateSentBps || 4_500_000;
      let aggregateBitrateBps = targetBitrateBps;
      let maxFps: 24 | 30 | 60 =
        this.lastFpsSent === 24 || this.lastFpsSent === 30 ? this.lastFpsSent : 60;

      if (!isPageHidden) {
        const abrDecision = this.abr.step({
          preset: this.qualityPreset,
          rttMs,
          peakRttMs: abrPeakRttMs,
          activeSlots,
          droppedFramesRecent,
          assemblerGapsRecent,
          assemblerExpiredRecent,
          senderBufferedBytes,
          senderDropsRecent,
          thermalStatus: telemetry?.device.thermalStatus,
          wifiBand: telemetry?.device.wifiBand,
          nowMs,
        });

        targetBitrateBps = abrDecision.targetBitrateBps;
        aggregateBitrateBps = abrDecision.aggregateBitrateBps;
        maxFps = abrDecision.maxFps;

        this.lastSlotTargets.clear();
        for (const slotTarget of abrDecision.slots) {
          this.lastSlotTargets.set(slotTarget.stageId, slotTarget);
        }

        // Keep the negotiated budget for new encoders. The hint only adjusts a live input.
        const liveTargets = abrDecision.slots.map((target) => ({
          ...target,
          staticContent: snapshots.find(s => s.stageId === target.stageId)?.metrics.staticContent === true,
        }));
        const slotsSig = liveTargets
          .map((s) => `${s.stageId}:${Math.round(s.bitrateBps / 100_000)}:${s.maxFps}:${s.staticContent}`)
          .join("|");
        const bitrateChanged =
          Math.abs(abrDecision.targetBitrateBps - this.lastBitrateSentBps) > 250_000 ||
          abrDecision.maxFps !== this.lastFpsSent ||
          slotsSig !== this.lastSlotsSignature;

        // Fix ABR cache overwrite bug: ONLY update cached lastSent* if sendControl() actually succeeded!
        if (forceSend || bitrateChanged) {
          const sent = this.sendControl({
            cmd: NC_CMD.STREAM_QUALITY,
            bitrateBps: abrDecision.targetBitrateBps,
            maxFps: abrDecision.maxFps,
            preset: this.qualityPreset,
            transportPath,
            rttMs,
            slots: liveTargets,
          });
          if (sent) {
            this.lastBitrateSentBps = abrDecision.targetBitrateBps;
            this.lastFpsSent = abrDecision.maxFps;
            this.lastSlotsSignature = slotsSig;
          }
        }
      } else if (this.lastSlotTargets.size > 0) {
        let sum = 0;
        for (const slotTarget of this.lastSlotTargets.values()) {
          sum += slotTarget.bitrateBps;
        }
        if (sum > 0) aggregateBitrateBps = sum;
      }

      const focusedSnapshot =
        snapshots.find((s) => s.isFocused) ?? snapshots[0];
      const decodedFps = focusedSnapshot?.metrics.actualDecodedFps ?? 0;
      const isHardwareAccelerated =
        focusedSnapshot?.metrics.isHardwareAccelerated ?? true;
      const pacingMode: PacingMode =
        focusedSnapshot?.metrics.mode ?? "interactive";
      const videoBufferMs = focusedSnapshot?.metrics.bufferMs ?? 0;

      // Keep audio player synced with focused video pacing buffer
      this.audioPlayer.setVideoBufferTargetMs(videoBufferMs);
      const audioStats = this.audioPlayer.getStats();

      const localIpRaw = String(localCand?.["address"] ?? localCand?.["ip"] ?? "-");
      if (isIpv4(localIpRaw) && localIpRaw !== this.lastConnectedLocalIp) {
        this.lastConnectedLocalIp = localIpRaw;
        writeLastConnectedLocalIp(localIpRaw);
      }
      const localAddrStr = `${localType}:${localProto || "-"}${
        localCand?.["tcpType"] ? `/${String(localCand["tcpType"])}` : ""
      } ${localIpRaw}`;
      const remoteAddrStr = `${remoteType}:${remoteProto || "-"}${
        remoteCand?.["tcpType"] ? `/${String(remoteCand["tcpType"])}` : ""
      } ${String(remoteCand?.["address"] ?? remoteCand?.["ip"] ?? "-")}`;

      this.callbacks.onDiagnostics({
        transportPath,
        protocol,
        tcpType,
        localAddr: localAddrStr,
        remoteAddr: remoteAddrStr,
        localHostSummary: this.getLocalHostSummary(),
        mdnsUnmasked: this.isMdnsUnmasked(),
        rttMs,
        peakRttMs,
        actualRecvBps,
        targetBitrateBps,
        aggregateBitrateBps,
        maxFps,
        decodedFps,
        isHardwareAccelerated,
        pacingMode,
        videoBufferMs,
        audioStats,
        remoteTelemetry: telemetry,
      });
    } catch {
      // ignore transient getStats errors
    }
  }

  getDiagnosticSummary(): Record<string, unknown> {
    return {
      connectionState: this.pc?.connectionState ?? "none",
      iceConnectionState: this.pc?.iceConnectionState ?? "none",
      iceGatheringState: this.pc?.iceGatheringState ?? "none",
      signalingState: this.pc?.signalingState ?? "none",
      transportPath: this.activeTransportPath,
      controlChannel: this.controlChannel?.readyState ?? "none",
      video0Channel: this.videoChannels[0]?.readyState ?? "none",
      audioChannel: this.audioChannel?.readyState ?? "none",
      phoneWifiConnected: this.phoneWifiConnected,
      phoneWifiIp: this.phoneWifiIp,
      phoneWifiPrefixLength: this.phoneWifiPrefixLength,
      lastConnectedLocalIp: this.lastConnectedLocalIp,
      localIpv4Candidates: Array.from(this.localIpv4Candidates),
      remoteIpv4Candidates: Array.from(this.remoteIpv4Candidates),
      localHostCandidates: Array.from(this.localHostCandidates),
      rebuildAttempts: this.rebuildAttempts,
    };
  }

  async captureIceStatsSnapshot(reason: string): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    try {
      const stats = await pc.getStats();
      const byId = new Map<string, Record<string, unknown>>();
      stats.forEach((report) => {
        byId.set(report.id, report as unknown as Record<string, unknown>);
      });
      const pairs: Array<Record<string, unknown>> = [];
      stats.forEach((report) => {
        if (report.type !== "candidate-pair") return;
        const rec = report as unknown as Record<string, unknown>;
        const local = byId.get(String(rec["localCandidateId"] ?? ""));
        const remote = byId.get(String(rec["remoteCandidateId"] ?? ""));
        const fmt = (c?: Record<string, unknown>) =>
          c
            ? `${String(c["candidateType"] ?? "?")}:${String(c["protocol"] ?? "?")} ${String(c["address"] ?? c["ip"] ?? "?")}:${String(c["port"] ?? "?")}`
            : "?";
        pairs.push({
          state: rec["state"],
          nominated: Boolean(rec["nominated"]),
          local: fmt(local),
          remote: fmt(remote),
          reqSent: rec["requestsSent"] ?? 0,
          respRecv: rec["responsesReceived"] ?? 0,
          reqRecv: rec["requestsReceived"] ?? 0,
          respSent: rec["responsesSent"] ?? 0,
          rttMs:
            typeof rec["currentRoundTripTime"] === "number"
              ? Math.round((rec["currentRoundTripTime"] as number) * 1000)
              : undefined,
        });
      });
      webDiagLog.info("ICE_STATS", `candidate-pairs (${reason})`, {
        count: pairs.length,
        pairs: pairs.slice(0, 30),
      });
    } catch (err) {
      webDiagLog.warn("ICE_STATS", `getStats failed (${reason})`, { err: String(err) });
    }
  }
}
