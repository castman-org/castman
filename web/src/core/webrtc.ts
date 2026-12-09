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
  private localHostCandidates = new Set<string>();
  private lastBitrateSentBps = 0;
  private lastFpsSent = 0;

  private readonly api: EdgeApiClient;
  private readonly signaling: SignalingClient;
  private readonly callbacks: WebRtcCallbacks;

  constructor(
    api: EdgeApiClient,
    signaling: SignalingClient,
    callbacks: WebRtcCallbacks,
  ) {
    this.api = api;
    this.signaling = signaling;
    this.callbacks = callbacks;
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

  close(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.iceRestartDebounceTimer !== null) {
      clearTimeout(this.iceRestartDebounceTimer);
      this.iceRestartDebounceTimer = null;
    }
    this.stopAudioElement();
    this.audioPlayer.release();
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

    this.close();

    // Unmask browser mDNS (*.local) host candidates so Android native WebRTC can
    // connect directly over LAN (<5ms) whenever on the same Wi-Fi/hotspot, while
    // still keeping public STUN + Cloudflare TURN relay candidates for isolated networks.
    await this.unmaskLocalIpCandidates();

    // Fetch fresh Cloudflare TURN + STUN credentials before creating PeerConnection
    const roomId = this.signaling.getRoomId() || "default";
    let iceInfo: IceServersResponse;
    try {
      iceInfo = await this.api.fetchIceServers(roomId);
    } catch {
      iceInfo = {
        iceServers: [
          { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
        ],
        hasTurn: false,
        provider: "stun-only",
      };
    }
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
      const conn = pc.connectionState;
      const ice = pc.iceConnectionState;
      this.callbacks.onConnectionStateChange(conn);

      if (conn === "connected" || ice === "connected" || ice === "completed") {
        if (this.iceRestartDebounceTimer !== null) {
          clearTimeout(this.iceRestartDebounceTimer);
          this.iceRestartDebounceTimer = null;
        }
        this.startStatsLoop();
      } else if (
        conn === "failed" ||
        ice === "failed" ||
        conn === "disconnected" ||
        ice === "disconnected"
      ) {
        const delayMs = conn === "failed" || ice === "failed" ? 2000 : 5000;
        if (this.iceRestartDebounceTimer === null) {
          this.iceRestartDebounceTimer = window.setTimeout(() => {
            this.iceRestartDebounceTimer = null;
            if (
              this.pc === pc &&
              pc.connectionState !== "connected" &&
              pc.iceConnectionState !== "connected" &&
              pc.iceConnectionState !== "completed"
            ) {
              // Full clean PC rebuild so deadlocked/stale ICE state recovers reliably
              this.close();
              this.signaling.send({
                type: "cmd",
                cmdType: "startOffer",
                payload: { iceRestart: false },
              });
            }
          }, delayMs);
        }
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

  async unmaskLocalIpCandidates(): Promise<{ ok: boolean; error?: string }> {
    if (this.localIpUnmasked) return { ok: true };
    if (!navigator.mediaDevices?.getUserMedia) {
      return { ok: false, error: "当前浏览器不支持 getUserMedia（可能非 HTTPS 环境）" };
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      this.localIpUnmasked = true;
      return { ok: true };
    } catch (err) {
      const name = (err as Error)?.name || "";
      const msg = (err as Error)?.message || String(err);
      return { ok: false, error: `${name}: ${msg}` };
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
