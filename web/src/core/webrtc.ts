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
} from "@niocast/shared";
import { OpusAudioPlayer, type AudioPlayerStats } from "./audioPlayer.ts";
import {
  evaluateDataPlaneRecovery,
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
  return parsed !== null && parsed.type === "host" &&
    (isPrivateIpv4(parsed.address) || isMdnsLocalAddress(parsed.address));
}

export function filterHotspotSdp(sdp: string): string {
  return sdp.split("\n").filter((line) =>
    !/^a=candidate:/i.test(line) || isAllowedHotspotHostCandidate(line)
  ).join("\n");
}

export function isMdnsLocalAddress(addr: string): boolean {
  return addr.trim().toLowerCase().endsWith(".local");
}

export function isPrivateIpv4(ip: string): boolean {
  const m = IPV4_RE.exec(ip.trim());
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export function isSameIpv4Subnet(ipA: string, ipB: string, prefixLength = 24): boolean {
  if (!isPrivateIpv4(ipA) || !isPrivateIpv4(ipB)) return false;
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
  onConnectionStateChange: (state: RTCPeerConnectionState) => void;
  onFatalDisconnect: (reason: string) => void;
  canRenegotiateViaSignaling: () => boolean;
  onChannelsReady: () => void;
  onDiagnostics: (diag: TransportDiagnostics) => void;
  getActiveSlotSnapshots: () => ActiveSlotSnapshot[];
  onRttUpdate?: (rttMs: number) => void;
  onNetworkMismatch?: (payload: NetworkMismatchPayload) => void;
  onLateUnmaskRestart?: () => void;
}

export interface UnmaskLocalIpResult {
  ok: boolean;
  state: "granted" | "denied" | "timeout" | "unsupported" | "error";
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
  private answerSent = false;
  private channelsReadyEmitted = false;

  // Recovery & watchdog timers
  private iceRestartDebounceTimer: number | null = null;
  private unrecoverableTimer: number | null = null;
  private unrecoverableDeadline = 0;
  private rebuildTimeoutTimer: number | null = null;
  private connectWatchdogTimer: number | null = null;

  // Transport & recovery state
  private activeTransportPath: TransportPath = "unknown";
  private lastEffectiveState: RTCPeerConnectionState | "idle" = "idle";
  private hasEverConnected = false;
  private isClosing = false;
  private rebuildAttempts = 0;
  private pendingRebuildOnSignaling = false;
  private currentIssueSeverity: DataPlaneIssueSeverity | null = null;
  private disconnectedSince: number | null = null;

  // mDNS unmasking & host candidate tracking
  private localIpUnmasked = false;
  private localIpPermissionDenied = false;
  private unmaskPromptPending = false;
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

  setPhoneWifiStatus(wifiConnected: boolean, wifiIp?: string, prefixLength = 24): void {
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

  /**
   * Arms the 10-second hotspot connection watchdog when Web requests negotiation
   * so we detect Wi-Fi / subnet / mDNS / firewall issues even before ICE fails.
   */
  armConnectWatchdog(): void {
    this.clearConnectWatchdog();
    this.connectWatchdogTimer = window.setTimeout(() => {
      this.connectWatchdogTimer = null;
      if (this.isClosing || this.isTransportHealthy()) return;
      const mismatch = this.diagnoseHotspotMismatch();
      this.callbacks.onNetworkMismatch?.(mismatch);
      if (this.signaling.isConnected()) {
        this.signaling.send({
          type: "command",
          cmdType: "network.mismatch",
          payload: mismatch as unknown as Record<string, unknown>,
        });
      }
    }, HOTSPOT_CONNECT_WATCHDOG_MS);
  }

  async handleSignal(
    msg: Extract<SignalingMessage, { type: "offer" | "answer" | "candidate" }>,
  ): Promise<void> {
    if (msg.type === "offer" && msg.sdp) {
      await this.handleOffer(msg.sdp);
    } else if (msg.type === "candidate" && msg.candidate) {
      if (!isAllowedHotspotHostCandidate(msg.candidate)) {
        return;
      }
      const parsed = parseIceCandidateLine(msg.candidate);
      if (parsed && isPrivateIpv4(parsed.address)) {
        this.remoteIpv4Candidates.add(parsed.address);
      }
      const candidateInit: RTCIceCandidateInit = {
        candidate: msg.candidate,
        sdpMid: msg.sdpMid ?? undefined,
        sdpMLineIndex: msg.sdpMLineIndex ?? undefined,
      };
      if (!this.pc || !this.pc.remoteDescription) {
        this.pendingRemoteCandidates.push(candidateInit);
        return;
      }
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidateInit));
      } catch (err) {
        console.warn("[WebRTC] addIceCandidate error:", err);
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
   * AND the reliable `nc.control` DataChannel has not closed.
   */
  isTransportHealthy(): boolean {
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
    if (this.controlChannel && this.controlChannel.readyState === "closed") {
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

    this.controlChannel = null;
    this.videoChannels = [null, null, null];
    this.audioChannel = null;
    this.pendingRemoteCandidates = [];
    this.pendingLocalCandidates = [];
    this.localHostCandidates.clear();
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

  /**
   * Requests microphone permission solely to unmask browser mDNS (`*.local`) host candidates
   * into real local LAN IPv4 addresses (stops tracks immediately; records nothing).
   *
   * Key guarantees:
   * - Queries `navigator.permissions.query({ name: "microphone" })` first:
   *   - `"granted"` -> immediate fast unmask
   *   - `"denied"` -> non-blocking immediate return
   *   - `"prompt"` -> waits up to `6_000 ms` without permanently locking out retries on timeout
   * - If user clicks Allow AFTER the timeout while still negotiating, automatically triggers
   *   `session.negotiate { iceRestart: true }`.
   */
  async unmaskLocalIpCandidates(options?: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<UnmaskLocalIpResult> {
    const force = options?.force ?? false;
    if (this.localIpUnmasked) {
      return { ok: true, state: "granted" };
    }
    if (!force && this.localIpPermissionDenied) {
      return {
        ok: false,
        state: "denied",
        error: "麦克风权限已被拒绝，将尝试通过手机局域网候选被动直连",
      };
    }
    if (this.unmaskInFlight) {
      return this.unmaskInFlight;
    }
    if (!force && this.unmaskPromptPending) {
      return {
        ok: false,
        state: "timeout",
        error: "浏览器麦克风授权弹窗仍在等待确认（确认后将自动触发重连）",
      };
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return {
        ok: false,
        state: "unsupported",
        error: "当前浏览器不支持 getUserMedia（可能非 HTTPS 安全上下文）",
      };
    }

    let permState: PermissionState | "unknown" = "unknown";
    try {
      if (navigator.permissions?.query) {
        const status = await navigator.permissions.query({
          name: "microphone" as PermissionName,
        });
        permState = status.state;
      }
    } catch {
      permState = "unknown";
    }

    if (permState === "denied" && !force) {
      this.localIpPermissionDenied = true;
      return {
        ok: false,
        state: "denied",
        error: "浏览器已拒绝麦克风权限（可在地址栏重新授权）",
      };
    }

    const defaultTimeout =
      permState === "granted" ? 1_500 : force ? 8_000 : 6_000;
    const timeoutMs = options?.timeoutMs ?? defaultTimeout;

    let timedOut = false;
    let timer: number | null = null;
    this.unmaskPromptPending = true;

    const runPromise = (async (): Promise<UnmaskLocalIpResult> => {
      try {
        const mediaPromise = navigator.mediaDevices
          .getUserMedia({ audio: true })
          .then(
            (stream): UnmaskLocalIpResult => {
              this.unmaskPromptPending = false;
              stream.getTracks().forEach((t) => t.stop());
              this.localIpUnmasked = true;
              this.localIpPermissionDenied = false;
              if (timedOut) {
                this.handleLateUnmaskGranted();
              }
              return { ok: true, state: "granted" };
            },
            (err): UnmaskLocalIpResult => {
              this.unmaskPromptPending = false;
              const name = (err as Error)?.name || "";
              const msg = (err as Error)?.message || String(err);
              const isDenied =
                name === "NotAllowedError" || name === "PermissionDeniedError";
              if (isDenied) {
                this.localIpPermissionDenied = true;
              }
              return {
                ok: false,
                state: isDenied ? "denied" : "error",
                error: name && name !== "Error" ? `${name}: ${msg}` : msg,
              };
            },
          );

        const timeoutPromise = new Promise<UnmaskLocalIpResult>((resolve) => {
          timer = window.setTimeout(() => {
            timedOut = true;
            resolve({
              ok: false,
              state: "timeout",
              error: "等待浏览器授权本地 IP 超时（稍后点「允许」将自动触发重连）",
            });
          }, timeoutMs);
        });

        return await Promise.race([mediaPromise, timeoutPromise]);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
        // Clear in-flight handle ONLY after race finishes so timeout never permanently locks retries
        this.unmaskInFlight = null;
      }
    })();

    this.unmaskInFlight = runPromise;
    return runPromise;
  }

  getLocalHostSummary(): string {
    if (this.localHostCandidates.size === 0) return "尚未收集";
    return Array.from(this.localHostCandidates).join(", ");
  }

  private handleLateUnmaskGranted(): void {
    if (this.isClosing) return;
    if (!this.isTransportHealthy() && this.signaling.isConnected()) {
      this.signaling.send({
        type: "command",
        cmdType: "session.negotiate",
        payload: { iceRestart: true },
      });
      this.armConnectWatchdog();
      this.callbacks.onLateUnmaskRestart?.();
    }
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
      this.localIpv4Candidates.size === 0 &&
      !this.localIpUnmasked;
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

  private clearConnectWatchdog(): void {
    if (this.connectWatchdogTimer !== null) {
      clearTimeout(this.connectWatchdogTimer);
      this.connectWatchdogTimer = null;
    }
  }

  private clearRecoveryTimers(clearRebuildTimeout: boolean): void {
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
    this.close(false);

    const sent = this.signaling.send({
      type: "command",
      cmdType: "session.negotiate",
      payload: { iceRestart: false },
    });
    if (!sent) {
      this.triggerFatalDisconnect("热点数据连接中断，且信令不可用无法重连");
      return;
    }
    this.armConnectWatchdog();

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

  private triggerFatalDisconnect(reason: string): void {
    if (this.isClosing) return;
    this.close(true);
    this.callbacks.onFatalDisconnect(reason);
  }

  private async handleOffer(remoteSdp: string): Promise<void> {
    remoteSdp = filterHotspotSdp(remoteSdp);
    // Reuse existing PeerConnection for ICE Restart when still alive
    if (
      this.pc &&
      this.pc.connectionState !== "closed" &&
      this.pc.signalingState !== "closed"
    ) {
      try {
        this.answerSent = false;
        await this.pc.setRemoteDescription({ type: "offer", sdp: remoteSdp });
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        if (this.pc.localDescription?.sdp) {
          this.signaling.send({
            type: "answer",
            sdp: filterHotspotSdp(this.pc.localDescription.sdp),
          });
        }
        this.answerSent = true;
        while (this.pendingLocalCandidates.length > 0) {
          this.emitCandidate(this.pendingLocalCandidates.shift()!);
        }
        this.armConnectWatchdog();
        return;
      } catch (err) {
        console.warn("[WebRTC] ICE restart reuse failed, rebuilding PC:", err);
      }
    }

    // Android's trickle callback can run before the initial offer is sent.
    const earlyCandidates = this.pc ? [] : this.pendingRemoteCandidates;
    this.close(false);
    this.pendingRemoteCandidates = earlyCandidates;
    this.activeTransportPath = "unknown";
    this.lastEffectiveState = "connecting";

    // Opportunistically unmask local LAN IPv4 without double-blocking if a prompt is already open
    if (
      !this.localIpUnmasked &&
      !this.localIpPermissionDenied &&
      !this.unmaskPromptPending
    ) {
      await this.unmaskLocalIpCandidates({ force: false, timeoutMs: 2_000 });
    }

    // Zero-TURN / Zero-STUN pure hotspot LAN PeerConnection
    const pc = new RTCPeerConnection({
      iceServers: [],
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceTransportPolicy: "all",
      iceCandidatePoolSize: 4,
    });
    this.pc = pc;
    this.answerSent = false;
    this.channelsReadyEmitted = false;
    this.armConnectWatchdog();

    pc.ondatachannel = (ev) => this.attachDataChannel(ev.channel);

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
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

      if (conn === "failed" || ice === "failed" || conn === "closed") {
        const reported: RTCPeerConnectionState =
          conn === "closed" ? "closed" : "failed";
        this.lastEffectiveState = reported;
        this.callbacks.onConnectionStateChange(reported);
        this.handleDataPlaneIssue("failed", pc);
      } else if (conn === "disconnected" || ice === "disconnected") {
        this.lastEffectiveState = "disconnected";
        this.callbacks.onConnectionStateChange("disconnected");
        this.handleDataPlaneIssue("disconnected", pc);
      } else if (
        conn === "connected" ||
        ice === "connected" ||
        ice === "completed"
      ) {
        this.lastEffectiveState = "connected";
        this.hasEverConnected = true;
        this.rebuildAttempts = 0;
        this.pendingRebuildOnSignaling = false;
        this.currentIssueSeverity = null;
        this.disconnectedSince = null;
        this.clearConnectWatchdog();
        this.clearRecoveryTimers(true);
        this.callbacks.onConnectionStateChange("connected");
        this.startStatsLoop();
      } else {
        this.lastEffectiveState = conn;
        this.callbacks.onConnectionStateChange(conn);
      }
    };

    pc.onconnectionstatechange = handleState;
    pc.oniceconnectionstatechange = handleState;

    await pc.setRemoteDescription({ type: "offer", sdp: remoteSdp });

    while (this.pendingRemoteCandidates.length > 0) {
      const cand = this.pendingRemoteCandidates.shift()!;
      await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (pc.localDescription?.sdp) {
      this.signaling.send({
        type: "answer",
        sdp: filterHotspotSdp(pc.localDescription.sdp),
      });
    }
    this.answerSent = true;

    while (this.pendingLocalCandidates.length > 0) {
      this.emitCandidate(this.pendingLocalCandidates.shift()!);
    }
  }

  private emitCandidate(candidate: RTCIceCandidate): void {
    const parsed = parseIceCandidateLine(candidate.candidate);
    if (!parsed || parsed.type !== "host") return;

    const protoTag = parsed.tcpType
      ? `${parsed.protocol}/${parsed.tcpType}`
      : parsed.protocol;
    this.localHostCandidates.add(`${parsed.address} (${protoTag})`);
    if (!isMdnsLocalAddress(parsed.address) && isPrivateIpv4(parsed.address)) {
      this.localIpv4Candidates.add(parsed.address);
    }

    this.signaling.send({
      type: "candidate",
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
    });
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    channel.binaryType = "arraybuffer";

    if (channel.label === DATA_CHANNELS.CONTROL) {
      this.controlChannel = channel;
      channel.onopen = () => this.checkChannelsReady();
      channel.onclose = () => {
        if (this.controlChannel !== channel || this.isClosing) return;
        if (this.hasEverConnected && this.pc) {
          this.handleDataPlaneIssue("channel_closed", this.pc);
        }
      };
      channel.onmessage = (ev) => {
        try {
          const text =
            typeof ev.data === "string"
              ? ev.data
              : this.textDecoder.decode(new Uint8Array(ev.data as ArrayBuffer));
          const msg = JSON.parse(text) as ControlMessage;
          if (msg.cmd === NC_CMD.STREAM_TELEMETRY) {
            this.onRemoteTelemetry(msg);
          }
          this.callbacks.onControlMessage(msg);
        } catch {
          // ignore malformed control JSON
        }
      };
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
    }
  }

  private checkChannelsReady(): void {
    if (this.channelsReadyEmitted) return;
    if (
      this.controlChannel?.readyState === "open" &&
      this.videoChannels[0]?.readyState === "open"
    ) {
      this.channelsReadyEmitted = true;
      this.callbacks.onChannelsReady();
    }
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
      while (this.rttHistory.length > 0 && this.rttHistory[0].ts < cutoff) {
        this.rttHistory.shift();
      }
      let peakRttMs = rttMs;
      for (const sample of this.rttHistory) {
        if (sample.rttMs > peakRttMs) peakRttMs = sample.rttMs;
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

      const abrDecision = this.abr.step({
        preset: this.qualityPreset,
        rttMs,
        peakRttMs,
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

      this.lastSlotTargets.clear();
      for (const slotTarget of abrDecision.slots) {
        this.lastSlotTargets.set(slotTarget.stageId, slotTarget);
      }

      const slotsSig = abrDecision.slots
        .map((s) => `${s.stageId}:${Math.round(s.bitrateBps / 100_000)}:${s.maxFps}`)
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
          slots: abrDecision.slots,
        });
        if (sent) {
          this.lastBitrateSentBps = abrDecision.targetBitrateBps;
          this.lastFpsSent = abrDecision.maxFps;
          this.lastSlotsSignature = slotsSig;
        }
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

      const localAddrStr = `${localType}:${localProto || "-"}${
        localCand?.["tcpType"] ? `/${String(localCand["tcpType"])}` : ""
      } ${String(localCand?.["address"] ?? localCand?.["ip"] ?? "-")}`;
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
        targetBitrateBps: abrDecision.targetBitrateBps,
        aggregateBitrateBps: abrDecision.aggregateBitrateBps,
        maxFps: abrDecision.maxFps,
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
}
