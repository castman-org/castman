/**
 * Low-latency WebCodecs AudioDecoder + AudioWorklet stereo ring-buffer player
 * (with automatic overlap-safe AudioBufferSourceNode fallback) for internal
 * Android Opus packets streamed over `nc.audio` using the 12-byte `"NA"` header.
 */

import {
  AUDIO_FLAG_SILENCE_RESUME,
  parseAudioPacket,
} from "@niocast/shared";

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const FADE_MS = 5;
const MIN_TARGET_BUFFER_MS = 45;
const MAX_TARGET_BUFFER_MS = 180;

export { AUDIO_FLAG_SILENCE_RESUME };

export interface ParsedAudioFrame {
  version: number;
  flags: number;
  silenceResume: boolean;
  formatId: number;
  audioSeq: number;
  ptsUs: number;
  opusData: Uint8Array;
}

export interface AudioPlayerStats {
  packetsReceived: number;
  packetsLost: number;
  framesDecoded: number;
  arrivalJitterMs: number;
  bufferDepthMs: number | null;
  targetBufferMs: number;
  underrunCount: number;
  engine: "worklet" | "nodes";
}

export interface AudioSeqGapResult {
  delta: number;
  lost: number;
  isStale: boolean;
}

export interface Rfc3550JitterState {
  lastTransitMs: number | null;
  jitterMs: number;
}

/**
 * Computes 16-bit wrap-around sequence gap for `nc.audio` packets.
 * Because Android only increments `audioSeq` on transmitted packets (not silence-gated frames),
 * `lost = delta - 1` reflects true network/channel packet loss.
 */
export function computeAudioSeqGap(
  prevSeq: number | null,
  nextSeq: number,
): AudioSeqGapResult {
  if (prevSeq === null) {
    return { delta: 1, lost: 0, isStale: false };
  }
  const diff = (nextSeq - prevSeq) & 0xffff;
  if (diff === 0 || diff >= 0x8000) {
    return { delta: 0, lost: 0, isStale: true };
  }
  return { delta: diff, lost: diff - 1, isStale: false };
}

/**
 * Updates RFC 3550 interarrival jitter estimate (in ms).
 * Resets transit reference on `silenceResume` so silence gating pauses never inflate jitter.
 */
export function updateRfc3550Jitter(
  state: Rfc3550JitterState,
  arrivalMs: number,
  mediaPtsMs: number,
  silenceResume: boolean,
): number {
  const transitMs = arrivalMs - mediaPtsMs;
  if (state.lastTransitMs === null || silenceResume) {
    state.lastTransitMs = transitMs;
    return state.jitterMs;
  }
  const diff = Math.abs(transitMs - state.lastTransitMs);
  state.lastTransitMs = transitMs;
  state.jitterMs += (diff - state.jitterMs) / 16;
  return state.jitterMs;
}

/**
 * Computes adaptive jitter + lip-sync target audio buffer depth (ms):
 * `max(45 ms, clamp(2.5 * J + 20, 35, 75), videoBufferMs + 10 ms)`
 * Keeps audio slightly behind video across Interactive / Smooth / Cinema modes
 * within ITU-R BT.1359 lip-sync bounds.
 */
export function computeTargetAudioBufferMs(
  arrivalJitterMs: number,
  videoBufferMs = 0,
): number {
  const safeJ = Number.isFinite(arrivalJitterMs) ? Math.max(0, arrivalJitterMs) : 0;
  const safeVideo = Number.isFinite(videoBufferMs) ? Math.max(0, videoBufferMs) : 0;
  const jitterTarget = Math.max(35, Math.min(75, 2.5 * safeJ + 20));
  const raw = Math.max(MIN_TARGET_BUFFER_MS, jitterTarget, safeVideo + 10);
  return Math.round(Math.min(MAX_TARGET_BUFFER_MS, raw));
}

/**
 * Parses the 12-byte NIO Cast `"NA"` audio packet header via `@niocast/shared` without copying payload bytes.
 */
export function parseRawAudioPacket(raw: Uint8Array): ParsedAudioFrame | null {
  const parsed = parseAudioPacket(raw);
  if (!parsed || parsed.payload.length === 0) return null;
  return {
    version: parsed.version,
    flags: parsed.flags,
    silenceResume: parsed.isSilenceResume,
    formatId: parsed.formatId,
    audioSeq: parsed.audioSeq,
    ptsUs: parsed.ptsUs,
    opusData: parsed.payload,
  };
}

/**
 * Cancels and disconnects any scheduled AudioBufferSourceNodes that would overlap
 * a snapped playout cursor (fixes the 180 ms double-audio overlap bug on jitter spikes).
 */
export function cancelOverlappedScheduledNodes<
  T extends { startTime: number; endTime: number; stop: () => void; disconnect: () => void },
>(nodes: T[], nowSec: number, newStartSec: number): T[] {
  const kept: T[] = [];
  for (const node of nodes) {
    if (node.endTime <= nowSec) {
      continue;
    }
    if (node.endTime > newStartSec) {
      try {
        node.stop();
      } catch {
        // already stopped
      }
      try {
        node.disconnect();
      } catch {
        // already disconnected
      }
      continue;
    }
    kept.push(node);
  }
  return kept;
}

const WORKLET_PROCESSOR_NAME = "niocast-stereo-ring-processor";

/**
 * Self-contained AudioWorkletProcessor loaded via Blob URL (zero network latency,
 * Service Worker safe). Implements a stereo Float32 ring buffer with:
 * - ±0.8% linear-interpolation drift resampling to hold target fill depth click-free
 * - 5 ms fade-out on underrun and 5 ms fade-in on startup / recovery / SILENCE_RESUME
 * - Smooth overflow trim when tab throttling causes bursts
 */
const WORKLET_PROCESSOR_SOURCE = `
class NioCastStereoRingProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sr = sampleRate || 48000;
    this.capacity = Math.max(16384, Math.round(sr * 0.6));
    this.ringL = new Float32Array(this.capacity);
    this.ringR = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.buffered = 0;
    this.targetFrames = Math.round(sr * 0.05);
    this.fadeLen = Math.max(16, Math.round(sr * 0.005));
    this.fadeInPos = this.fadeLen;
    this.fadeOutLeft = 0;
    this.lastL = 0;
    this.lastR = 0;
    this.primed = false;
    this.underrunCount = 0;
    this.statsCounter = 0;
    this.currentStep = 1.0;

    if (options && options.processorOptions && typeof options.processorOptions.targetMs === "number") {
      this.setTargetMs(options.processorOptions.targetMs);
    }

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "config" && typeof msg.targetMs === "number") {
        this.setTargetMs(msg.targetMs);
        return;
      }
      if (msg.type === "reset") {
        this.readPos = 0;
        this.writePos = 0;
        this.buffered = 0;
        this.primed = false;
        this.fadeInPos = 0;
        this.fadeOutLeft = 0;
        return;
      }
      if (msg.type === "pcm") {
        const left = new Float32Array(msg.left);
        const right = new Float32Array(msg.right);
        const count = Math.min(left.length, right.length);
        if (count <= 0) return;

        if (msg.silenceResume && this.buffered < this.fadeLen) {
          this.fadeInPos = 0;
          this.primed = false;
        }

        // Trim overflow smoothly before writing if buffer grew way past target
        const maxBuf = Math.max(this.targetFrames * 2.5, Math.round(sampleRate * 0.24));
        if (this.buffered + count > maxBuf) {
          const keep = Math.min(this.targetFrames, this.buffered);
          const drop = Math.max(0, Math.floor(this.buffered - keep));
          if (drop > 0) {
            this.readPos = (this.readPos + drop) % this.capacity;
            this.buffered = Math.max(0, this.buffered - drop);
            this.fadeInPos = 0;
          }
        }

        const cap = this.capacity;
        const writeCount = Math.min(count, cap - 2);
        const start = count - writeCount;
        const tailCount = Math.min(writeCount, cap - this.writePos);
        if (this.buffered + writeCount > cap - 2) {
          const drop = this.buffered + writeCount - (cap - 2);
          this.readPos = (this.readPos + drop) % cap;
          this.buffered -= drop;
        }
        this.ringL.set(left.subarray(start, start + tailCount), this.writePos);
        this.ringR.set(right.subarray(start, start + tailCount), this.writePos);
        if (tailCount < writeCount) {
          this.ringL.set(left.subarray(start + tailCount, count), 0);
          this.ringR.set(right.subarray(start + tailCount, count), 0);
        }
        this.writePos = (this.writePos + writeCount) % cap;
        this.buffered += writeCount;
      }
    };
  }

  setTargetMs(ms) {
    const clamped = Math.max(35, Math.min(180, ms));
    this.targetFrames = Math.round((clamped / 1000) * sampleRate);
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const blockLen = outL.length;
    const cap = this.capacity;

    // Prime before releasing audio after startup, underrun, or silence resume
    if (!this.primed) {
      const primeThreshold = Math.max(960, Math.min(Math.round(this.targetFrames * 0.8), Math.round(sampleRate * 0.08)));
      if (this.buffered >= primeThreshold) {
        this.primed = true;
        this.fadeInPos = 0;
      } else {
        for (let i = 0; i < blockLen; i++) {
          if (this.fadeOutLeft > 0) {
            const g = this.fadeOutLeft / this.fadeLen;
            outL[i] = this.lastL * g;
            if (outR) outR[i] = this.lastR * g;
            this.fadeOutLeft--;
          } else {
            outL[i] = 0;
            if (outR) outR[i] = 0;
          }
        }
        this.maybePostStats();
        return true;
      }
    }

    // Smooth drift resampling within +-0.8% (deadband +-6ms)
    const err = this.buffered - this.targetFrames;
    const deadband = sampleRate * 0.006;
    let step = 1.0;
    if (Math.abs(err) > deadband) {
      const adj = Math.max(-0.008, Math.min(0.008, err / (sampleRate * 1.5)));
      step = 1.0 + adj;
    }
    this.currentStep = step;

    for (let i = 0; i < blockLen; i++) {
      if (this.buffered < 2) {
        // Underrun: initiate 5ms fade-out from last sample & re-prime cleanly
        this.primed = false;
        this.underrunCount += 1;
        this.fadeOutLeft = this.fadeLen;
        for (let j = i; j < blockLen; j++) {
          if (this.fadeOutLeft > 0) {
            const g = this.fadeOutLeft / this.fadeLen;
            outL[j] = this.lastL * g;
            if (outR) outR[j] = this.lastR * g;
            this.fadeOutLeft--;
          } else {
            outL[j] = 0;
            if (outR) outR[j] = 0;
          }
        }
        break;
      }

      const idx0 = Math.floor(this.readPos);
      const idx1 = idx0 + 1 >= cap ? 0 : idx0 + 1;
      const frac = this.readPos - idx0;

      let sL = this.ringL[idx0] + frac * (this.ringL[idx1] - this.ringL[idx0]);
      let sR = this.ringR[idx0] + frac * (this.ringR[idx1] - this.ringR[idx0]);

      if (this.fadeInPos < this.fadeLen) {
        const g = this.fadeInPos / this.fadeLen;
        sL *= g;
        sR *= g;
        this.fadeInPos++;
      }

      outL[i] = sL;
      if (outR) outR[i] = sR;
      this.lastL = sL;
      this.lastR = sR;

      this.readPos += step;
      if (this.readPos >= cap) this.readPos -= cap;
      this.buffered = Math.max(0, this.buffered - step);
    }

    this.maybePostStats();
    return true;
  }

  maybePostStats() {
    this.statsCounter++;
    if (this.statsCounter >= 75) {
      this.statsCounter = 0;
      this.port.postMessage({
        type: "stats",
        bufferMs: Math.round((this.buffered / sampleRate) * 1000),
        underrunCount: this.underrunCount,
        step: this.currentStep,
      });
    }
  }
}
registerProcessor("${WORKLET_PROCESSOR_NAME}", NioCastStereoRingProcessor);
`;

interface ScheduledFallbackNode {
  src: AudioBufferSourceNode;
  startTime: number;
  endTime: number;
  stop: () => void;
  disconnect: () => void;
}

export class OpusAudioPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private workletBlobUrl: string | null = null;
  private engine: "worklet" | "nodes" = "nodes";
  private decoder: AudioDecoder | null = null;

  // Fallback AudioBufferSourceNode playout state
  private nextPlayTime = 0;
  private scheduledNodes: ScheduledFallbackNode[] = [];

  // Runtime state & stats
  private muted = false;
  private gestureHooked = false;
  private packetsReceived = 0;
  private packetsLost = 0;
  private framesDecoded = 0;
  private underrunCount = 0;
  private lastAudioSeq: number | null = null;
  private jitterState: Rfc3550JitterState = { lastTransitMs: null, jitterMs: 0 };
  private videoBufferTargetMs = 0;
  private targetBufferMs = MIN_TARGET_BUFFER_MS;
  private lastBufferDepthMs: number | null = null;
  private pendingSilenceResumeByTs = new Map<number, boolean>();
  private initEpoch = 0;

  init(): void {
    this.release();
    const epoch = ++this.initEpoch;

    if (typeof window === "undefined" || !("AudioDecoder" in window)) {
      console.warn("[AudioPlayer] WebCodecs AudioDecoder not supported");
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = this.muted ? 0 : 1;
    this.gainNode.connect(this.ctx.destination);

    this.resetCounters();

    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
      this.hookGestureUnlock();
    }

    // Attempt primary AudioWorkletNode initialization asynchronously;
    // falls back seamlessly to overlap-safe AudioBufferSourceNode until/unless ready.
    void this.initAudioWorklet(this.ctx, this.gainNode, epoch);

    this.configureDecoder();
  }

  /**
   * Feeds a raw 12-byte `"NA"` packet received over `nc.audio`.
   */
  feedPacket(rawPacket: Uint8Array): void {
    const parsed = parseRawAudioPacket(rawPacket);
    if (!parsed) return;
    this.feedParsedPacket(parsed);
  }

  /**
   * Feeds an already-parsed `"NA"` audio packet (e.g. from `@niocast/shared` `parseAudioPacket`).
   */
  feedParsedPacket(packet: {
    audioSeq: number;
    ptsUs: number;
    flags: number;
    opusData: Uint8Array;
  }): void {
    if (packet.opusData.length === 0) return;

    if (!this.decoder || this.decoder.state !== "configured") {
      this.init();
      if (!this.decoder || this.decoder.state !== "configured") return;
    }

    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }

    const silenceResume = (packet.flags & AUDIO_FLAG_SILENCE_RESUME) !== 0;
    const seqGap = computeAudioSeqGap(this.lastAudioSeq, packet.audioSeq);
    if (seqGap.isStale) {
      return;
    }
    this.lastAudioSeq = packet.audioSeq;
    this.packetsReceived += 1;
    this.packetsLost += seqGap.lost;

    // Update RFC 3550 jitter & adaptive target buffer
    const arrivalMs = performance.now();
    const mediaPtsMs = packet.ptsUs / 1000;
    updateRfc3550Jitter(this.jitterState, arrivalMs, mediaPtsMs, silenceResume);
    this.recomputeTargetBuffer();

    if (silenceResume) {
      if (this.pendingSilenceResumeByTs.size > 32) {
        const oldestKey = this.pendingSilenceResumeByTs.keys().next().value;
        if (oldestKey !== undefined) {
          this.pendingSilenceResumeByTs.delete(oldestKey);
        }
      }
      this.pendingSilenceResumeByTs.set(packet.ptsUs, true);
    }

    try {
      this.decoder.decode(
        new EncodedAudioChunk({
          type: "key",
          timestamp: packet.ptsUs,
          data: packet.opusData,
        }),
      );
    } catch {
      // Ignore single malformed Opus packet
    }
  }

  /**
   * Synchronizes audio playout target with the focused video slot's pacing buffer
   * so Interactive / Smooth / Cinema modes maintain lip-sync within ITU-R BT.1359 bounds.
   */
  setVideoBufferTargetMs(videoBufferMs: number): void {
    const safe = Number.isFinite(videoBufferMs) ? Math.max(0, videoBufferMs) : 0;
    if (Math.abs(safe - this.videoBufferTargetMs) < 1) return;
    this.videoBufferTargetMs = safe;
    this.recomputeTargetBuffer();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
    }
    if (!muted && this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  getStats(): AudioPlayerStats {
    return {
      packetsReceived: this.packetsReceived,
      packetsLost: this.packetsLost,
      framesDecoded: this.framesDecoded,
      arrivalJitterMs: Math.round(this.jitterState.jitterMs * 10) / 10,
      bufferDepthMs: this.lastBufferDepthMs,
      targetBufferMs: this.targetBufferMs,
      underrunCount: this.underrunCount,
      engine: this.engine,
    };
  }

  release(): void {
    this.initEpoch += 1;
    this.cancelAllFallbackNodes();

    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }

    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }

    if (this.workletBlobUrl) {
      try {
        URL.revokeObjectURL(this.workletBlobUrl);
      } catch {
        // ignore
      }
      this.workletBlobUrl = null;
    }

    if (this.ctx) {
      try {
        void this.ctx.close();
      } catch {
        // ignore
      }
      this.ctx = null;
      this.gainNode = null;
    }

    this.engine = "nodes";
    this.nextPlayTime = 0;
    this.pendingSilenceResumeByTs.clear();
  }

  private resetCounters(): void {
    this.nextPlayTime = 0;
    this.scheduledNodes = [];
    this.packetsReceived = 0;
    this.packetsLost = 0;
    this.framesDecoded = 0;
    this.underrunCount = 0;
    this.lastAudioSeq = null;
    this.jitterState = { lastTransitMs: null, jitterMs: 0 };
    this.targetBufferMs = computeTargetAudioBufferMs(0, this.videoBufferTargetMs);
    this.lastBufferDepthMs = null;
    this.pendingSilenceResumeByTs.clear();
  }

  private recomputeTargetBuffer(): void {
    const nextTarget = computeTargetAudioBufferMs(
      this.jitterState.jitterMs,
      this.videoBufferTargetMs,
    );
    if (nextTarget !== this.targetBufferMs) {
      this.targetBufferMs = nextTarget;
      if (this.workletNode && this.engine === "worklet") {
        this.workletNode.port.postMessage({
          type: "config",
          targetMs: this.targetBufferMs,
        });
      }
    }
  }

  private async initAudioWorklet(
    ctx: AudioContext,
    gainNode: GainNode,
    epoch: number,
  ): Promise<void> {
    if (
      typeof AudioWorkletNode === "undefined" ||
      !ctx.audioWorklet ||
      typeof Blob === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      this.engine = "nodes";
      return;
    }

    let blobUrl: string | null = null;
    try {
      const blob = new Blob([WORKLET_PROCESSOR_SOURCE], {
        type: "application/javascript",
      });
      blobUrl = URL.createObjectURL(blob);
      this.workletBlobUrl = blobUrl;

      await ctx.audioWorklet.addModule(blobUrl);

      // Guard against release() / re-init while addModule was awaiting
      if (epoch !== this.initEpoch || this.ctx !== ctx) {
        URL.revokeObjectURL(blobUrl);
        return;
      }

      const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [CHANNELS],
        processorOptions: { targetMs: this.targetBufferMs },
      });

      node.port.onmessage = (ev) => {
        const msg = ev.data as {
          type?: string;
          bufferMs?: number;
          underrunCount?: number;
        };
        if (msg?.type === "stats") {
          if (typeof msg.bufferMs === "number") {
            this.lastBufferDepthMs = msg.bufferMs;
          }
          if (typeof msg.underrunCount === "number") {
            this.underrunCount = msg.underrunCount;
          }
        }
      };

      node.connect(gainNode);
      this.cancelAllFallbackNodes();
      this.nextPlayTime = 0;
      this.workletNode = node;
      this.engine = "worklet";
      URL.revokeObjectURL(blobUrl);
      if (this.workletBlobUrl === blobUrl) {
        this.workletBlobUrl = null;
      }
    } catch (err) {
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // ignore
        }
      }
      if (this.workletBlobUrl === blobUrl) {
        this.workletBlobUrl = null;
      }
      if (epoch === this.initEpoch) {
        this.engine = "nodes";
        console.warn("[AudioPlayer] AudioWorklet unavailable, using fallback nodes:", err);
      }
    }
  }

  private configureDecoder(): void {
    this.decoder = new AudioDecoder({
      output: (audioData) => this.handleAudioData(audioData),
      error: (err) => {
        console.warn("[AudioPlayer] AudioDecoder error:", err);
        this.reconfigureDecoder();
      },
    });
    this.decoder.configure({
      codec: "opus",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: CHANNELS,
    });
  }

  private extractStereoPlanar(data: AudioData): {
    left: Float32Array<ArrayBuffer>;
    right: Float32Array<ArrayBuffer>;
    frames: number;
    sampleRate: number;
  } {
    const channels = Math.max(1, data.numberOfChannels);
    const frames = data.numberOfFrames;
    const sampleRate = data.sampleRate || SAMPLE_RATE;
    const fmt = data.format || "f32-planar";

    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    if (fmt === "f32-planar") {
      data.copyTo(left, { planeIndex: 0, format: "f32-planar" });
      if (channels >= 2) {
        data.copyTo(right, { planeIndex: 1, format: "f32-planar" });
      } else {
        right.set(left);
      }
    } else if (fmt === "f32") {
      const interleaved = new Float32Array(frames * channels);
      data.copyTo(interleaved, { planeIndex: 0, format: "f32" });
      for (let i = 0; i < frames; i++) {
        const l = interleaved[i * channels];
        left[i] = l;
        right[i] = channels >= 2 ? interleaved[i * channels + 1] : l;
      }
    } else if (fmt === "s16-planar") {
      const tmp = new Int16Array(frames);
      data.copyTo(tmp, { planeIndex: 0, format: "s16-planar" });
      for (let i = 0; i < frames; i++) left[i] = tmp[i] / 32768;
      if (channels >= 2) {
        data.copyTo(tmp, { planeIndex: 1, format: "s16-planar" });
        for (let i = 0; i < frames; i++) right[i] = tmp[i] / 32768;
      } else {
        right.set(left);
      }
    } else {
      const tmp = new Int16Array(frames * channels);
      data.copyTo(tmp, { planeIndex: 0, format: "s16" });
      for (let i = 0; i < frames; i++) {
        const l = tmp[i * channels] / 32768;
        left[i] = l;
        right[i] = channels >= 2 ? tmp[i * channels + 1] / 32768 : l;
      }
    }

    return { left, right, frames, sampleRate };
  }

  private handleAudioData(data: AudioData): void {
    try {
      if (!this.ctx || !this.gainNode) return;
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
        return;
      }

      const silenceResume = this.pendingSilenceResumeByTs.delete(data.timestamp);
      const { left, right, frames, sampleRate } = this.extractStereoPlanar(data);

      if (this.engine === "worklet" && this.workletNode) {
        // Zero-copy transfer of planar f32 buffers off main thread
        this.workletNode.port.postMessage(
          {
            type: "pcm",
            left: left.buffer,
            right: right.buffer,
            silenceResume,
          },
          [left.buffer, right.buffer],
        );
        this.framesDecoded += 1;
        return;
      }

      // Overlap-safe fallback: AudioBufferSourceNode
      this.playFallbackNodes(left, right, frames, sampleRate, silenceResume);
      this.framesDecoded += 1;
    } finally {
      data.close();
    }
  }

  private playFallbackNodes(
    left: Float32Array<ArrayBuffer>,
    right: Float32Array<ArrayBuffer>,
    frames: number,
    sampleRate: number,
    silenceResume: boolean,
  ): void {
    if (!this.ctx || !this.gainNode) return;

    const now = this.ctx.currentTime;
    const targetSec = this.targetBufferMs / 1000;
    const maxDriftSec = Math.max(0.22, targetSec + 0.12);
    const hadPrior = this.nextPlayTime > 0;
    const isUnderrun = hadPrior && this.nextPlayTime < now + 0.005;
    const isTooFarAhead = this.nextPlayTime > now + maxDriftSec;

    let snapped = false;
    if (!hadPrior || isUnderrun || isTooFarAhead || silenceResume) {
      if (isUnderrun && !silenceResume) {
        this.underrunCount += 1;
      }
      const newStart = now + targetSec;
      this.scheduledNodes = cancelOverlappedScheduledNodes(
        this.scheduledNodes,
        now,
        newStart,
      );
      this.nextPlayTime = newStart;
      snapped = true;
    } else {
      // Prune completed nodes
      this.scheduledNodes = this.scheduledNodes.filter((n) => n.endTime > now);
    }

    if (snapped || silenceResume) {
      const fadeSamples = Math.min(
        frames,
        Math.max(16, Math.round((sampleRate * FADE_MS) / 1000)),
      );
      for (let i = 0; i < fadeSamples; i++) {
        const g = i / fadeSamples;
        left[i] *= g;
        right[i] *= g;
      }
    }

    const audioBuf = this.ctx.createBuffer(CHANNELS, frames, sampleRate);
    audioBuf.getChannelData(0).set(left);
    audioBuf.getChannelData(1).set(right);

    const startTime = this.nextPlayTime;
    const duration = frames / sampleRate;
    const endTime = startTime + duration;
    this.lastBufferDepthMs = Math.max(0, Math.round((startTime - now) * 1000));

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.gainNode);
    src.start(startTime);

    this.scheduledNodes.push({
      src,
      startTime,
      endTime,
      stop: () => src.stop(),
      disconnect: () => src.disconnect(),
    });
    this.nextPlayTime = endTime;
  }

  private cancelAllFallbackNodes(): void {
    for (const node of this.scheduledNodes) {
      try {
        node.stop();
      } catch {
        // ignore
      }
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.scheduledNodes = [];
  }

  private reconfigureDecoder(): void {
    try {
      if (this.decoder && this.decoder.state !== "closed") {
        this.decoder.close();
      }
      this.configureDecoder();
    } catch {
      // ignore
    }
  }

  private hookGestureUnlock(): void {
    if (this.gestureHooked || typeof document === "undefined") return;
    this.gestureHooked = true;
    const events = ["pointerdown", "click", "touchstart", "keydown"];
    const unlock = () => {
      if (this.ctx && this.ctx.state === "suspended") {
        this.ctx
          .resume()
          .then(() => {
            this.gestureHooked = false;
            events.forEach((e) => document.removeEventListener(e, unlock, true));
          })
          .catch(() => {});
      }
    };
    events.forEach((e) => document.addEventListener(e, unlock, true));
  }
}
