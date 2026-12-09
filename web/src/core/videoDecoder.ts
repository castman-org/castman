import type { QualityPreset, TransportPath } from "@niocast/shared";

/**
 * Scans H.264 Annex-B byte stream and returns NAL unit types (5-bit nal_unit_type).
 */
export function scanH264NalTypes(data: Uint8Array): number[] {
  const types: number[] = [];
  const len = data.length;
  let i = 0;
  while (i + 3 < len) {
    let startCodeLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      startCodeLen = 3;
    } else if (
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      startCodeLen = 4;
    }
    if (startCodeLen > 0) {
      const idx = i + startCodeLen;
      if (idx < len) {
        types.push(data[idx] & 0x1f);
      }
      i += startCodeLen;
    } else {
      i += 1;
    }
  }
  if (types.length === 0 && len > 0) {
    types.push(data[0] & 0x1f);
  }
  return types;
}

export function ensureAnnexBStartCode(data: Uint8Array): Uint8Array {
  if (
    (data.length >= 4 &&
      data[0] === 0 &&
      data[1] === 0 &&
      data[2] === 0 &&
      data[3] === 1) ||
    (data.length >= 3 && data[0] === 0 && data[1] === 0 && data[2] === 1)
  ) {
    return data;
  }
  const out = new Uint8Array(4 + data.length);
  out[3] = 1;
  out.set(data, 4);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Computes recommended H.264 bitrate & FPS for public-network / TURN conditions.
 */
export function computeAdaptiveBitrate(params: {
  preset: QualityPreset;
  transportPath: TransportPath;
  rttMs: number;
  activeSlotCount: number;
  droppedFramesRecent: number;
}): { targetBitrateBps: number; maxFps: number } {
  const slots = Math.max(1, params.activeSlotCount);
  if (params.preset === "saver") {
    return { targetBitrateBps: Math.round(1_200_000 / Math.sqrt(slots)), maxFps: 30 };
  }
  if (params.preset === "balanced") {
    return { targetBitrateBps: Math.round(2_500_000 / Math.sqrt(slots)), maxFps: 45 };
  }
  if (params.preset === "hd") {
    return { targetBitrateBps: Math.round(5_000_000 / Math.sqrt(slots)), maxFps: 60 };
  }

  // Auto ABR: tailor to LAN host vs public STUN vs public TURN relay + RTT
  let baseBps =
    params.transportPath === "host"
      ? 4_000_000
      : params.transportPath === "srflx" || params.transportPath === "prflx"
        ? 2_600_000
        : 1_800_000; // Cloudflare TURN relay default

  let maxFps = params.transportPath === "host" ? 45 : 30;

  if (params.rttMs > 240 || params.droppedFramesRecent > 18) {
    baseBps = Math.min(baseBps, 1_200_000);
    maxFps = 24;
  } else if (params.rttMs > 140 || params.droppedFramesRecent > 8) {
    baseBps = Math.min(baseBps, 2_000_000);
    maxFps = 30;
  } else if (params.rttMs > 80) {
    baseBps = Math.min(baseBps, 3_000_000);
    maxFps = 45;
  }

  // Share bandwidth budget smoothly when 2 or 3 virtual displays are active
  const perSlot = Math.max(600_000, Math.round(baseBps / Math.pow(slots, 0.65)));
  return { targetBitrateBps: perSlot, maxFps };
}

export interface VideoDecoderCallbacks {
  onFirstFrame?: (width: number, height: number) => void;
  onResolutionChange?: (width: number, height: number) => void;
  onNeedKeyFrame?: () => void;
  onError?: (err: string) => void;
}

/**
 * Hardware-accelerated WebCodecs H.264 decoder bound to a single DisplaySlot canvas.
 */
export class SlotVideoDecoder {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly callbacks: VideoDecoderCallbacks;
  private decoder: VideoDecoder | null = null;
  private hasKeyFrame = false;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private basePtsUs: number | null = null;
  private basePerfMs: number | null = null;
  private frameCount = 0;
  private droppedByBacklog = 0;
  private lastKeyFrameReqMs = 0;

  constructor(canvas: HTMLCanvasElement, callbacks: VideoDecoderCallbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    this.callbacks = callbacks;
  }

  init(): boolean {
    if (!("VideoDecoder" in window)) {
      this.callbacks.onError?.("当前浏览器不支持 WebCodecs VideoDecoder");
      return false;
    }
    this.release();
    this.decoder = new VideoDecoder({
      output: (frame) => this.handleFrame(frame),
      error: (err) => {
        this.callbacks.onError?.(String(err?.message ?? err));
        this.hasKeyFrame = false;
        this.requestKeyFrameThrottled();
        this.recover();
      },
    });
    this.decoder.configure({
      codec: "avc1.640029",
      optimizeForLatency: true,
    });
    this.frameCount = 0;
    this.hasKeyFrame = false;
    this.basePtsUs = null;
    this.basePerfMs = null;
    return true;
  }

  feed(rawData: Uint8Array, ptsUs?: number, hasGap?: boolean): void {
    if (!this.decoder || this.decoder.state !== "configured") {
      return;
    }

    const nalTypes = scanH264NalTypes(rawData);
    const isIdr = nalTypes.includes(5);

    // Pure SPS / PPS parameter sets
    if (
      nalTypes.length > 0 &&
      nalTypes.every((t) => t === 7 || t === 8) &&
      !isIdr
    ) {
      const normalized = ensureAnnexBStartCode(rawData);
      if (nalTypes.includes(7) && nalTypes.includes(8)) {
        this.sps = normalized;
        this.pps = null;
      } else if (nalTypes.includes(7)) {
        this.sps = normalized;
      } else if (nalTypes.includes(8)) {
        this.pps = normalized;
      }
      return;
    }

    // Drop non-IDR delta frames when decoder queue backs up
    if (this.decoder.decodeQueueSize > 5 && !isIdr) {
      this.droppedByBacklog += 1;
      return;
    }

    // Packet gap on unordered DataChannel: wait for next IDR & ask phone for one
    if (hasGap && !isIdr) {
      this.hasKeyFrame = false;
      this.requestKeyFrameThrottled();
      return;
    }

    if (!isIdr && !this.hasKeyFrame) {
      this.requestKeyFrameThrottled();
      return;
    }

    let timestampUs: number;
    if (typeof ptsUs === "number" && ptsUs > 0) {
      if (this.basePtsUs === null) this.basePtsUs = ptsUs;
      timestampUs = Math.max(0, ptsUs - this.basePtsUs);
    } else {
      if (this.basePerfMs === null) this.basePerfMs = performance.now();
      timestampUs = Math.floor((performance.now() - this.basePerfMs) * 1000);
    }

    const normalized = ensureAnnexBStartCode(rawData);
    let chunkBytes: Uint8Array;
    if (isIdr) {
      if (nalTypes.includes(7) && nalTypes.includes(8)) {
        chunkBytes = normalized;
      } else if (this.sps && this.pps) {
        chunkBytes = concatBytes([this.sps, this.pps, normalized]);
      } else if (this.sps) {
        chunkBytes = concatBytes([this.sps, normalized]);
      } else {
        chunkBytes = normalized;
      }
      this.hasKeyFrame = true;
    } else {
      chunkBytes = normalized;
    }

    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: isIdr ? "key" : "delta",
          timestamp: timestampUs,
          data: chunkBytes,
        }),
      );
    } catch (err) {
      this.callbacks.onError?.(String(err));
      this.hasKeyFrame = false;
      this.requestKeyFrameThrottled();
    }
  }

  consumeDroppedCount(): number {
    const n = this.droppedByBacklog;
    this.droppedByBacklog = 0;
    return n;
  }

  release(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") {
          this.decoder.close();
        }
      } catch {
        // ignore close errors
      }
      this.decoder = null;
    }
    this.hasKeyFrame = false;
  }

  private handleFrame(frame: VideoFrame): void {
    try {
      if (!this.ctx) return;
      const w = frame.displayWidth || this.canvas.width;
      const h = frame.displayHeight || this.canvas.height;
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        this.callbacks.onResolutionChange?.(w, h);
      }
      this.ctx.imageSmoothingEnabled = false;
      this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      this.frameCount += 1;
      if (this.frameCount === 1) {
        this.callbacks.onFirstFrame?.(w, h);
      }
    } finally {
      frame.close();
    }
  }

  private recover(): void {
    setTimeout(() => {
      if (!this.decoder || this.decoder.state === "closed") {
        this.init();
      }
    }, 250);
  }

  private requestKeyFrameThrottled(): void {
    const now = performance.now();
    if (now - this.lastKeyFrameReqMs > 1200) {
      this.lastKeyFrameReqMs = now;
      this.callbacks.onNeedKeyFrame?.();
    }
  }
}
