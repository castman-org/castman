import {
  CTRL_CMD,
  encodeInnerPacket,
  FrameReassembler,
  PACKET_TYPE,
  parseSingleInnerPacket,
  StreamPacketParser,
  type ControlMessage,
  type IceServersResponse,
  type QualityPreset,
  type SignalingMessage,
  type TransportPath,
} from "@niocast/shared";
import type { EdgeApiClient, SignalingClient } from "./signaling.ts";
import { OpusAudioPlayer } from "./audioPlayer.ts";
import { IceServerCache } from "./iceCache.ts";
import {
  evaluateDataPlaneRecovery,
  FAILED_REBUILD_DELAY_MS,
  LAN_DISCONNECTED_REBUILD_DELAY_MS,
  MAX_CONSECUTIVE_REBUILDS,
  PUBLIC_DISCONNECTED_REBUILD_DELAY_MS,
  REBUILD_TIMEOUT_MS,
  UNRECOVERABLE_DISCONNECTED_MS,
  UNRECOVERABLE_FAILED_OFFLINE_MS,
  type DataPlaneIssueSeverity,
} from "./connectionPolicy.ts";
import { computeAdaptiveBitrate } from "./videoDecoder.ts";

export interface TransportDiagnostics {
  turnProvider: string;
  transportPath: TransportPath;
  localAddr: string;
  remoteAddr: string;
  localHostSummary: string;
  rttMs: number;
  targetBitrateBps: number;
  maxFps: number;
  audioPackets: number;
  audioLost: number;
  audioJitterMs: number | null;
}

export interface WebRtcCallbacks {
  onVideoPacket: (
    slotIndex: number,
    h264Data: Uint8Array,
    ptsUs?: number,
    gap?: boolean,
  ) => void;
  onControlMessage: (msg: ControlMessage) => void;
  onConnectionStateChange: (state: RTCPeerConnectionState) => void;
  onFatalDisconnect: (reason: string) => void;
  canRenegotiateViaSignaling: () => boolean;
  onChannelsReady: () => void;
  onDiagnostics: (diag: TransportDiagnostics) => void;
  getActiveSlotCount: () => number;
  consumeRecentDrops: () => number;
}

const VIDEO_TYPE_TO_SLOT: Record<number, number> = {
  [PACKET_TYPE.VIDEO_0]: 0,
  [PACKET_TYPE.VIDEO_1]: 1,
  [PACKET_TYPE.VIDEO_2]: 2,
};

/**
 * Public-network-capable WebRTC client:
 * - Dynamically retrieves Cloudflare Realtime TURN credentials (UDP 3478/443 + TLS TCP 443)
 * - Relays ALL ICE candidates (host + srflx + relay) so LAN fast-path works when available
 *   and public TURN relay automatically punches through car hotspot AP client isolation.
 * - Uses unordered DataChannel for ultra-low-latency H.264 multi-slot streams,
 *   ordered DataChannel for control, and native WebRTC AudioTrack (Opus) for audio.
 */
export class WebRtcManager {
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private videoChannel: RTCDataChannel | null = null;
  private audioChannel: RTCDataChannel | null = null;
  private audioPlayer = new OpusAudioPlayer();
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private pendingLocalCandidates: RTCIceCandidate[] = [];
  private answerSent = false;
  private iceRestartDebounceTimer: number | null = null;
  private unrecoverableTimer: number | null = null;
  private unrecoverableDeadline = 0;
  private rebuildTimeoutTimer: number | null = null;
  private activeTransportPath: TransportPath = "unknown";
  private lastEffectiveState: RTCPeerConnectionState | "idle" = "idle";
  private hasEverConnected = false;
  private isClosing = false;
  private rebuildAttempts = 0;
  private pendingRebuildOnSignaling = false;
  private currentIssueSeverity: DataPlaneIssueSeverity | null = null;
  private disconnectedSince: number | null = null;
  private reassembler = new FrameReassembler();
  private controlParser = new StreamPacketParser();
  private videoStreamParser = new StreamPacketParser();
  private textEncoder = new TextEncoder();
  private textDecoder = new TextDecoder();
  private statsTimer: number | null = null;
  private qualityPreset: QualityPreset = "auto";
  private lastIceInfo: IceServersResponse | null = null;
  private audioGestureHooked = false;
  private localIpUnmasked = false;
  private localIpUnmaskAttempted = false;
  private lastUnmaskResult: { ok: boolean; error?: string } | null = null;
  private localHostCandidates = new Set<string>();
  private lastBitrateSentBps = 0;
  private lastFpsSent = 0;

  private readonly api: EdgeApiClient;
  private readonly iceCache: IceServerCache;
  private readonly signaling: SignalingClient;
  private readonly callbacks: WebRtcCallbacks;

  constructor(
    api: EdgeApiClient,
    signaling: SignalingClient,
    callbacks: WebRtcCallbacks,
  ) {
    this.api = api;
    this.iceCache = new IceServerCache((roomId) =>
      this.api.fetchIceServers(roomId),
    );
    this.signaling = signaling;
    this.callbacks = callbacks;
  }

  prefetchIceServers(roomId: string): void {
    this.iceCache.prefetch(roomId);
  }

  invalidateIceCache(roomId?: string): void {
    this.iceCache.invalidate(roomId);
  }

  setQualityPreset(preset: QualityPreset): void {
    this.qualityPreset = preset;
    this.lastBitrateSentBps = 0; // force immediate re-evaluation
    void this.pollStatsAndAdapt(true);
  }

  async handleSignal(
    msg: Extract<SignalingMessage, { type: "signal" }>,
  ): Promise<void> {
    if (msg.signalType === "offer" && msg.sdp) {
      await this.handleOffer(msg.sdp);
    } else if (msg.signalType === "candidate" && msg.candidate) {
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

  sendControl(msg: ControlMessage): boolean {
    if (!this.controlChannel || this.controlChannel.readyState !== "open") {
      return false;
    }
    const jsonBytes = this.textEncoder.encode(JSON.stringify(msg));
    const packet = encodeInnerPacket(PACKET_TYPE.CONTROL, jsonBytes);
    this.controlChannel.send(packet);
    return true;
  }

  requestKeyFrame(): void {
    this.sendControl({
      type: CTRL_CMD.BITRATE_CONTROL,
      targetBitrateBps: this.lastBitrateSentBps || 2_200_000,
      maxFps: this.lastFpsSent || 45,
      requestKeyFrame: true,
      preset: this.qualityPreset,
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
    return this.activeTransportPath === "host";
  }

  getConnectionState(): RTCPeerConnectionState | "idle" {
    return this.lastEffectiveState;
  }

  /**
   * Returns true ONLY when the WebRTC transport is genuinely healthy (`connected`/`completed`)
   * AND the reliable control DataChannel has not closed.
   * Note: during ICE `disconnected`, DataChannels remain `open`, so this deliberately returns
   * `false` for `disconnected` so recovery and unrecoverable watchdogs never bail out early.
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

  /**
   * Returns true while a WebRTC session is running OR undergoing recovery
   * (including waiting for LAN ICE self-healing while public signaling is offline).
   */
  isSessionActive(): boolean {
    if (this.isClosing) return false;
    if (this.rebuildTimeoutTimer !== null) return true;
    return this.pc !== null && this.lastEffectiveState !== "closed";
  }

  /**
   * Called when public signaling reconnects and the phone peer is online again.
   * If the data plane had previously degraded while offline, kick off recovery now.
   */
  onSignalingAvailable(): void {
    if (!this.pendingRebuildOnSignaling || !this.callbacks.canRenegotiateViaSignaling()) {
      return;
    }
    if (this.isTransportHealthy()) {
      this.pendingRebuildOnSignaling = false;
      this.currentIssueSeverity = null;
      return;
    }
    if (!this.pc) {
      return;
    }
    const targetPc = this.pc;
    const severity = this.currentIssueSeverity ?? "disconnected";
    if (severity === "failed" || severity === "channel_closed") {
      this.scheduleRebuild(FAILED_REBUILD_DELAY_MS, targetPc);
      return;
    }
    const baseDelay = this.isLanDirect()
      ? LAN_DISCONNECTED_REBUILD_DELAY_MS
      : PUBLIC_DISCONNECTED_REBUILD_DELAY_MS;
    const elapsed = this.disconnectedSince ? Date.now() - this.disconnectedSince : baseDelay;
    const remaining = Math.max(0, baseDelay - elapsed);
    this.scheduleRebuild(remaining, targetPc);
  }

  close(resetRecovery = true): void {
    this.isClosing = true;
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.clearRecoveryTimers(resetRecovery);
    this.stopAudioElement();
    this.audioPlayer.release();
    if (this.controlChannel) {
      try {
        this.controlChannel.onopen = null;
        this.controlChannel.onmessage = null;
        this.controlChannel.onclose = null;
      } catch {
        // ignore
      }
    }
    if (this.videoChannel) {
      try {
        this.videoChannel.onopen = null;
        this.videoChannel.onmessage = null;
        this.videoChannel.onclose = null;
      } catch {
        // ignore
      }
    }
    if (this.audioChannel) {
      try {
        this.audioChannel.onopen = null;
        this.audioChannel.onmessage = null;
        this.audioChannel.onclose = null;
      } catch {
        // ignore
      }
    }
    if (this.pc) {
      try {
        this.pc.onicecandidate = null;
        this.pc.ontrack = null;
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
    this.videoChannel = null;
    this.audioChannel = null;
    this.pendingRemoteCandidates = [];
    this.pendingLocalCandidates = [];
    this.localHostCandidates.clear();
    this.answerSent = false;
    this.reassembler.reset();
    this.controlParser.reset();
    this.videoStreamParser.reset();
    if (resetRecovery) {
      this.activeTransportPath = "unknown";
      this.lastEffectiveState = "idle";
      this.hasEverConnected = false;
      this.rebuildAttempts = 0;
      this.pendingRebuildOnSignaling = false;
      this.currentIssueSeverity = null;
      this.disconnectedSince = null;
    }
    this.isClosing = false;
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

    // Escalate severity monotonically until the connection recovers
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
      // On escalation (disconnected -> failed/channel_closed), reset debounce to shorter delay
      if (isHard && this.iceRestartDebounceTimer !== null) {
        clearTimeout(this.iceRestartDebounceTimer);
        this.iceRestartDebounceTimer = null;
      }
      this.scheduleRebuild(decision.delayMs, targetPc);
      // Also arm an unrecoverable safety net in case signaling drops mid-wait
      this.ensureUnrecoverableTimer(
        isHard
          ? UNRECOVERABLE_FAILED_OFFLINE_MS + decision.delayMs
          : UNRECOVERABLE_DISCONNECTED_MS,
        targetPc,
      );
      return;
    }

    // wait_local_recovery: NEVER destroy the PeerConnection while signaling is offline;
    // let ICE self-heal locally on LAN and only exit once truly unrecoverable.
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

      // Re-verify signaling right before tearing down PC so we NEVER suicide a LAN PC
      // if public internet dropped during the debounce window!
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

      // Last chance: if signaling recovered before the deadline and retries remain, try rebuild
      if (
        this.callbacks.canRenegotiateViaSignaling() &&
        this.rebuildAttempts < MAX_CONSECUTIVE_REBUILDS
      ) {
        this.rebuildPeerConnection();
        return;
      }

      const reason = this.isLanDirect()
        ? "LAN 直连数据通道已中断且无法恢复，已退出投屏"
        : "投屏数据连接已断开且无法恢复，已退出投屏";
      this.triggerFatalDisconnect(reason);
    }, delayMs);
  }

  private rebuildPeerConnection(): void {
    if (this.isClosing) return;
    if (this.rebuildAttempts >= MAX_CONSECUTIVE_REBUILDS) {
      this.triggerFatalDisconnect("投屏数据连接多次恢复失败，已退出投屏");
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
      type: "cmd",
      cmdType: "startOffer",
      payload: { iceRestart: false },
    });
    if (!sent) {
      this.triggerFatalDisconnect("投屏数据连接中断，且信令不可用无法重连");
      return;
    }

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
        this.triggerFatalDisconnect("投屏数据连接重建超时且无法恢复，已退出投屏");
      }
    }, REBUILD_TIMEOUT_MS);
  }

  private triggerFatalDisconnect(reason: string): void {
    if (this.isClosing) return;
    this.close(true);
    this.callbacks.onFatalDisconnect(reason);
  }

  private async handleOffer(remoteSdp: string): Promise<void> {
    // Reuse existing PeerConnection for ICE Restart when still alive
    if (
      this.pc &&
      this.pc.connectionState !== "closed" &&
      this.pc.signalingState !== "closed"
    ) {
      try {
        await this.pc.setRemoteDescription({ type: "offer", sdp: remoteSdp });
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.signaling.send({
          type: "signal",
          signalType: "answer",
          sdp: this.pc.localDescription?.sdp,
        });
        return;
      } catch (err) {
        console.warn("[WebRTC] ICE restart reuse failed, rebuilding PC:", err);
      }
    }

    this.close(false);
    this.activeTransportPath = "unknown";
    this.lastEffectiveState = "connecting";

    // Unmask browser mDNS (*.local) host candidates ONCE with a short timeout
    // so Android native WebRTC can connect directly over LAN (<5ms) whenever possible,
    // without blocking offer handling if the car browser denies or ignores getUserMedia.
    if (!this.localIpUnmaskAttempted) {
      await this.unmaskLocalIpCandidates({ force: false, timeoutMs: 2_500 });
    }

    // Reuse prefetched ICE/TURN credentials immediately (0ms), or bound fetch wait
    // so cross-border HTTP slowness never stalls WebRTC answer generation.
    const roomId = this.signaling.getRoomId() || "default";
    const iceInfo = await this.iceCache.getOrFetch(roomId, {
      forceRefresh: this.lastIceInfo?.provider === "stun-only",
      waitTimeoutMs: 5_000,
    });
    this.lastIceInfo = iceInfo;

    const pc = new RTCPeerConnection({
      iceServers: iceInfo.iceServers as RTCIceServer[],
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceTransportPolicy: "all",
      iceCandidatePoolSize: 8,
    });
    this.pc = pc;
    this.answerSent = false;

    pc.ondatachannel = (ev) => this.attachDataChannel(ev.channel);
    pc.ontrack = (ev) => this.attachAudioTrack(ev);

    try {
      pc.addTransceiver("audio", { direction: "recvonly" });
    } catch {
      // ignore if SDP already specifies audio transceiver
    }

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      // CRITICAL: buffer local candidates until AFTER `answer` is sent so
      // Android never receives candidates before setRemoteDescription(answer).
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
    this.signaling.send({
      type: "signal",
      signalType: "answer",
      sdp: pc.localDescription?.sdp,
    });
    this.answerSent = true;

    while (this.pendingLocalCandidates.length > 0) {
      this.emitCandidate(this.pendingLocalCandidates.shift()!);
    }
  }

  async unmaskLocalIpCandidates(options?: {
    force?: boolean;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; error?: string }> {
    const force = options?.force ?? false;
    const timeoutMs = options?.timeoutMs ?? (force ? 8_000 : 2_500);

    if (this.localIpUnmasked) return { ok: true };
    if (!force && this.localIpUnmaskAttempted && this.lastUnmaskResult) {
      return this.lastUnmaskResult;
    }

    this.localIpUnmaskAttempted = true;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.lastUnmaskResult = {
        ok: false,
        error: "当前浏览器不支持 getUserMedia（可能非 HTTPS 环境）",
      };
      return this.lastUnmaskResult;
    }

    let timedOut = false;
    let timer: number | null = null;
    try {
      const mediaPromise = navigator.mediaDevices
        .getUserMedia({ audio: true })
        .then(
          (stream) => {
            stream.getTracks().forEach((t) => t.stop());
            if (timedOut) {
              this.localIpUnmasked = true;
              this.lastUnmaskResult = { ok: true };
            }
            return { ok: true as const };
          },
          (err) => {
            const name = (err as Error)?.name || "";
            const msg = (err as Error)?.message || String(err);
            return {
              ok: false as const,
              error: name && name !== "Error" ? `${name}: ${msg}` : msg,
            };
          },
        );

      const timeoutPromise = new Promise<{ ok: false; error: string }>(
        (resolve) => {
          timer = window.setTimeout(() => {
            timedOut = true;
            resolve({ ok: false, error: "请求麦克风权限超时" });
          }, timeoutMs);
        },
      );

      const result = await Promise.race([mediaPromise, timeoutPromise]);
      if (result.ok) {
        this.localIpUnmasked = true;
      }
      this.lastUnmaskResult = result;
      return result;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  getLocalHostSummary(): string {
    if (this.localHostCandidates.size === 0) return "尚未收集";
    return Array.from(this.localHostCandidates).join(", ");
  }

  private emitCandidate(candidate: RTCIceCandidate): void {
    const parts = candidate.candidate.split(/\s+/);
    const addr = parts[4];
    const typeIdx = parts.indexOf("typ");
    const candType = typeIdx >= 0 ? parts[typeIdx + 1] : "";
    if (candType === "host" && addr) {
      this.localHostCandidates.add(addr);
    }
    this.signaling.send({
      type: "signal",
      signalType: "candidate",
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
    });
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    channel.binaryType = "arraybuffer";
    if (channel.label === "controlChannel") {
      this.controlChannel = channel;
      channel.onopen = () => this.checkChannelsReady();
      channel.onclose = () => {
        if (this.controlChannel !== channel || this.isClosing) return;
        if (this.hasEverConnected && this.pc) {
          this.handleDataPlaneIssue("channel_closed", this.pc);
        }
      };
      channel.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        const packets = this.controlParser.push(bytes);
        for (const pkt of packets) {
          if (pkt.type !== PACKET_TYPE.CONTROL) continue;
          try {
            const msg = JSON.parse(
              this.textDecoder.decode(pkt.data),
            ) as ControlMessage;
            this.callbacks.onControlMessage(msg);
          } catch {
            // ignore malformed control JSON
          }
        }
      };
    } else if (channel.label === "videoChannel") {
      this.videoChannel = channel;
      channel.onopen = () => {
        this.reassembler.reset();
        this.checkChannelsReady();
      };
      channel.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        if (bytes.length >= 11 && bytes[0] === 0xfb) {
          const frame = this.reassembler.push(bytes);
          if (!frame) return;
          const inner = parseSingleInnerPacket(frame.payload);
          if (!inner) return;
          const slotIdx = VIDEO_TYPE_TO_SLOT[inner.type];
          if (slotIdx !== undefined) {
            this.callbacks.onVideoPacket(
              slotIdx,
              inner.data,
              frame.ptsUs,
              frame.gap,
            );
          }
          return;
        }
        // Fallback: unfragmented 0xAA55 inner packet
        const packets = this.videoStreamParser.push(bytes);
        for (const pkt of packets) {
          const slotIdx = VIDEO_TYPE_TO_SLOT[pkt.type];
          if (slotIdx !== undefined) {
            this.callbacks.onVideoPacket(slotIdx, pkt.data);
          }
        }
      };
    } else if (channel.label === "audioChannel") {
      this.audioChannel = channel;
      channel.onopen = () => {
        this.audioPlayer.init();
      };
      channel.onmessage = (ev) => {
        const bytes = new Uint8Array(ev.data as ArrayBuffer);
        const inner = parseSingleInnerPacket(bytes);
        if (inner && inner.type === PACKET_TYPE.AUDIO) {
          this.audioPlayer.feedPacket(inner.data);
        }
      };
    }
  }

  private checkChannelsReady(): void {
    if (
      this.controlChannel?.readyState === "open" &&
      this.videoChannel?.readyState === "open"
    ) {
      this.callbacks.onChannelsReady();
    }
  }

  private attachAudioTrack(ev: RTCTrackEvent): void {
    const track = ev.track;
    if (!track || track.kind !== "audio") return;
    const audioEl = document.getElementById(
      "phoneAudio",
    ) as HTMLAudioElement | null;
    if (!audioEl) return;

    const stream = ev.streams?.[0] ?? new MediaStream([track]);
    audioEl.srcObject = stream;
    audioEl.autoplay = true;
    audioEl.muted = false;
    audioEl.play().catch(() => {
      this.hookAudioGestureResume(audioEl);
    });
  }

  private hookAudioGestureResume(audioEl: HTMLAudioElement): void {
    if (this.audioGestureHooked) return;
    this.audioGestureHooked = true;
    const events = ["pointerdown", "click", "touchstart", "keydown"];
    const resume = () => {
      audioEl
        .play()
        .then(() => {
          this.audioGestureHooked = false;
          events.forEach((e) => document.removeEventListener(e, resume, true));
        })
        .catch(() => {});
    };
    events.forEach((e) => document.addEventListener(e, resume, true));
  }

  private stopAudioElement(): void {
    const audioEl = document.getElementById(
      "phoneAudio",
    ) as HTMLAudioElement | null;
    if (!audioEl) return;
    try {
      audioEl.pause();
      const stream = audioEl.srcObject as MediaStream | null;
      stream?.getTracks().forEach((t) => t.stop());
      audioEl.srcObject = null;
    } catch {
      // ignore
    }
  }

  private startStatsLoop(): void {
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    void this.pollStatsAndAdapt(true);
    this.statsTimer = window.setInterval(() => {
      void this.pollStatsAndAdapt(false);
    }, 3000);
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
      const stats = await this.pc.getStats();
      const byId = new Map<string, Record<string, unknown>>();
      let transportSelectedPairId: string | null = null;
      let fallbackPair: Record<string, unknown> | null = null;
      let audioInbound: Record<string, unknown> | null = null;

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
        if (report.type === "inbound-rtp" && rec.kind === "audio") {
          audioInbound = rec;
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
      const localIp = String(localCand?.["address"] ?? localCand?.["ip"] ?? "");
      const remoteIp = String(remoteCand?.["address"] ?? remoteCand?.["ip"] ?? "");
      const isPrivateIp = (ip: string) =>
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fe80:|fd)/i.test(ip);

      let transportPath: TransportPath = "unknown";
      if (localType === "relay" || remoteType === "relay") {
        transportPath = "relay";
      } else if (
        (localType === "host" && remoteType === "host") ||
        (localType === "host" &&
          remoteType === "prflx" &&
          (!remoteIp || isPrivateIp(remoteIp))) ||
        (remoteType === "host" &&
          localType === "prflx" &&
          (!localIp || isPrivateIp(localIp)))
      ) {
        // Peer-reflexive (prflx) paired with local LAN host happens when direct LAN UDP
        // arrives faster than cloud signaling delivers the peer's host candidate.
        transportPath = "host";
      } else if (localType === "srflx" || remoteType === "srflx") {
        transportPath = "srflx";
      } else if (localType === "prflx" || remoteType === "prflx") {
        transportPath = "prflx";
      } else if (localType === "host" || remoteType === "host") {
        transportPath = "host";
      }

      this.activeTransportPath = transportPath;

      const rttSec = Number(selectedPair?.["currentRoundTripTime"] ?? 0);
      const rttMs = Math.round(rttSec * 1000);
      const drops = this.callbacks.consumeRecentDrops();

      const abr = computeAdaptiveBitrate({
        preset: this.qualityPreset,
        transportPath,
        rttMs,
        activeSlotCount: this.callbacks.getActiveSlotCount(),
        droppedFramesRecent: drops,
      });

      const bitrateChanged =
        Math.abs(abr.targetBitrateBps - this.lastBitrateSentBps) > 250_000 ||
        abr.maxFps !== this.lastFpsSent;

      if (forceSend || bitrateChanged) {
        this.lastBitrateSentBps = abr.targetBitrateBps;
        this.lastFpsSent = abr.maxFps;
        this.sendControl({
          type: CTRL_CMD.BITRATE_CONTROL,
          targetBitrateBps: abr.targetBitrateBps,
          maxFps: abr.maxFps,
          preset: this.qualityPreset,
          transportPath,
          rttMs,
        });
      }

      const jitterCount = Number(audioInbound?.["jitterBufferEmittedCount"] ?? 0);
      const jitterDelay = Number(audioInbound?.["jitterBufferDelay"] ?? 0);
      const rtpAudioJitterMs =
        jitterCount > 0 ? Math.round((jitterDelay / jitterCount) * 1000) : null;
      const opusStats = this.audioPlayer.getStats();

      this.callbacks.onDiagnostics({
        turnProvider: this.lastIceInfo?.provider ?? "unknown",
        transportPath,
        localAddr: `${localType}:${String(localCand?.["protocol"] ?? "")} ${String(
          localCand?.["address"] ?? localCand?.["ip"] ?? "-",
        )}`,
        remoteAddr: `${remoteType}:${String(remoteCand?.["protocol"] ?? "")} ${String(
          remoteCand?.["address"] ?? remoteCand?.["ip"] ?? "-",
        )}`,
        localHostSummary: this.getLocalHostSummary(),
        rttMs,
        targetBitrateBps: abr.targetBitrateBps,
        maxFps: abr.maxFps,
        audioPackets:
          opusStats.packets > 0
            ? opusStats.packets
            : Number(audioInbound?.["packetsReceived"] ?? 0),
        audioLost: Number(audioInbound?.["packetsLost"] ?? 0),
        audioJitterMs: opusStats.bufferMs ?? rtpAudioJitterMs,
      });
    } catch {
      // ignore transient getStats errors
    }
  }
}
