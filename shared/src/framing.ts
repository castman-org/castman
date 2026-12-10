/**
 * Native NIO Cast binary wire framing for WebRTC DataChannels (shared across Web and Android).
 *
 * Integrity is guaranteed by DTLS/SCTP (AEAD + CRC32C), so no redundant
 * application-level checksums or double-envelopes are used.
 *
 * Over-the-Air Video Chunk ("NV", 16-byte fixed header on `nc.video.0..2`):
 *   [0..1]   0x4E 0x56 ("NV")
 *   [2]      uint8  ((version << 4) | (flags & 0x0F))
 *                   version = 1; flags: 0x01=KEYFRAME, 0x02=CODEC_CONFIG
 *   [3]      uint8  slotIndex (0..2)
 *   [4..5]   uint16 BE frameSeq (per-slot monotonic, 0..65535 wrapping)
 *   [6..7]   uint16 BE chunkIdx (0..chunkCount-1)
 *   [8..9]   uint16 BE chunkCount (1..65535)
 *   [10..15] uint48 BE ptsUs (CLOCK_MONOTONIC microseconds)
 *   [16..]   raw Annex-B H.264 slice
 *
 * Over-the-Air Audio Packet ("NA", 12-byte fixed header on `nc.audio`):
 *   [0..1]   0x4E 0x41 ("NA")
 *   [2]      uint8  ((version << 4) | (flags & 0x0F))
 *                   version = 1; flags: 0x01=SILENCE_RESUME
 *   [3]      uint8  formatId (0x01=Opus 48kHz stereo 20ms)
 *   [4..5]   uint16 BE audioSeq (increments only on sent packets)
 *   [6..11]  uint48 BE ptsUs (CLOCK_MONOTONIC microseconds)
 *   [12..]   raw RFC-6716 Opus bytes
 */

export const WIRE_VERSION = 1;

export const VIDEO_MAGIC_0 = 0x4e; // 'N'
export const VIDEO_MAGIC_1 = 0x56; // 'V'
export const VIDEO_HEADER_SIZE = 16;

export const VIDEO_FLAG_KEYFRAME = 0x01;
export const VIDEO_FLAG_CODEC_CONFIG = 0x02;

/** Optimal chunk size for car-hotspot LAN PR-SCTP DataChannels */
export const DEFAULT_VIDEO_CHUNK_BYTES = 4_096;

export const AUDIO_MAGIC_0 = 0x4e; // 'N'
export const AUDIO_MAGIC_1 = 0x41; // 'A'
export const AUDIO_HEADER_SIZE = 12;

export const AUDIO_FLAG_SILENCE_RESUME = 0x01;
export const AUDIO_FORMAT_OPUS_48K_STEREO_20MS = 0x01;

export interface EncodeVideoChunksOptions {
  slotIndex: number;
  frameSeq: number;
  ptsUs: number;
  flags?: number;
  maxChunkBytes?: number;
}

export interface ParsedVideoChunk {
  version: number;
  flags: number;
  slotIndex: number;
  frameSeq: number;
  chunkIdx: number;
  chunkCount: number;
  ptsUs: number;
  payload: Uint8Array;
}

export interface AssembledVideoFrame {
  slotIndex: number;
  frameSeq: number;
  ptsUs: number;
  flags: number;
  isKeyFrame: boolean;
  isCodecConfig: boolean;
  payload: Uint8Array;
  gap: boolean;
}

export interface SlotAssemblerStats {
  assembled: number;
  gaps: number;
  expired: number;
  droppedStale: number;
}

export interface SlotFrameAssemblerOptions {
  slotIndex?: number;
  fragTtlMs?: number;
  maxPending?: number;
}

export interface EncodeAudioPacketOptions {
  audioSeq: number;
  ptsUs: number;
  flags?: number;
  formatId?: number;
}

export interface ParsedAudioPacket {
  version: number;
  flags: number;
  isSilenceResume: boolean;
  formatId: number;
  audioSeq: number;
  ptsUs: number;
  payload: Uint8Array;
}

/**
 * Signed 16-bit modular sequence difference `a - b` in [-32768, 32767].
 * Positive means `a` is ahead of `b`; negative means `a` is behind (stale).
 */
export function seqDiff16(a: number, b: number): number {
  const diff = (a - b) & 0xffff;
  return diff >= 0x8000 ? diff - 0x10000 : diff;
}

function writeUint48BE(out: Uint8Array, offset: number, value: number): void {
  const safe = Math.max(0, Math.floor(value));
  const hi = Math.floor(safe / 0x1_0000_0000) & 0xffff;
  const lo = safe >>> 0;
  out[offset] = (hi >>> 8) & 0xff;
  out[offset + 1] = hi & 0xff;
  out[offset + 2] = (lo >>> 24) & 0xff;
  out[offset + 3] = (lo >>> 16) & 0xff;
  out[offset + 4] = (lo >>> 8) & 0xff;
  out[offset + 5] = lo & 0xff;
}

function readUint48BE(buf: Uint8Array, offset: number): number {
  return (
    buf[offset] * 0x100_0000_0000 +
    buf[offset + 1] * 0x1_0000_0000 +
    buf[offset + 2] * 0x100_0000 +
    buf[offset + 3] * 0x1_0000 +
    buf[offset + 4] * 0x100 +
    buf[offset + 5]
  );
}

/**
 * Split a raw Annex-B H.264 access unit into 16-byte "NV" video chunks.
 */
export function encodeVideoChunks(
  payload: Uint8Array,
  options: EncodeVideoChunksOptions,
): Uint8Array<ArrayBuffer>[] {
  const maxChunkBytes = options.maxChunkBytes ?? DEFAULT_VIDEO_CHUNK_BYTES;
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes <= 0) {
    throw new Error(`Invalid maxChunkBytes: ${maxChunkBytes}`);
  }
  const chunkCount = Math.max(1, Math.ceil(payload.length / maxChunkBytes));
  if (chunkCount > 0xffff) {
    throw new Error(`Video frame too large (${chunkCount} > 65535 chunks)`);
  }

  const verAndFlags =
    ((WIRE_VERSION & 0x0f) << 4) | ((options.flags ?? 0) & 0x0f);
  const slotIndex = options.slotIndex & 0xff;
  const frameSeq = options.frameSeq & 0xffff;
  const chunks: Uint8Array<ArrayBuffer>[] = new Array(chunkCount);

  for (let idx = 0; idx < chunkCount; idx++) {
    const start = idx * maxChunkBytes;
    const end = Math.min(payload.length, start + maxChunkBytes);
    const slice = payload.subarray(start, end);
    const out = new Uint8Array(VIDEO_HEADER_SIZE + slice.length);

    out[0] = VIDEO_MAGIC_0;
    out[1] = VIDEO_MAGIC_1;
    out[2] = verAndFlags;
    out[3] = slotIndex;
    out[4] = (frameSeq >>> 8) & 0xff;
    out[5] = frameSeq & 0xff;
    out[6] = (idx >>> 8) & 0xff;
    out[7] = idx & 0xff;
    out[8] = (chunkCount >>> 8) & 0xff;
    out[9] = chunkCount & 0xff;
    writeUint48BE(out, 10, options.ptsUs);
    out.set(slice, VIDEO_HEADER_SIZE);

    chunks[idx] = out;
  }

  return chunks;
}

/**
 * Parse a single 16-byte "NV" video chunk without copying its payload slice.
 */
export function parseVideoChunk(buf: Uint8Array): ParsedVideoChunk | null {
  if (
    buf.length < VIDEO_HEADER_SIZE ||
    buf[0] !== VIDEO_MAGIC_0 ||
    buf[1] !== VIDEO_MAGIC_1
  ) {
    return null;
  }
  const version = (buf[2] >>> 4) & 0x0f;
  if (version !== WIRE_VERSION) {
    return null;
  }
  const flags = buf[2] & 0x0f;
  const slotIndex = buf[3];
  const frameSeq = (buf[4] << 8) | buf[5];
  const chunkIdx = (buf[6] << 8) | buf[7];
  const chunkCount = (buf[8] << 8) | buf[9];
  if (chunkCount === 0 || chunkIdx >= chunkCount) {
    return null;
  }
  const ptsUs = readUint48BE(buf, 10);
  const payload = buf.subarray(VIDEO_HEADER_SIZE);

  return {
    version,
    flags,
    slotIndex,
    frameSeq,
    chunkIdx,
    chunkCount,
    ptsUs,
    payload,
  };
}

interface PendingVideoEntry {
  slotIndex: number;
  flags: number;
  chunkCount: number;
  ptsUs: number;
  parts: Array<Uint8Array | null>;
  received: number;
  totalBytes: number;
  ts: number;
}

/**
 * Per-slot "NV" video frame reassembler.
 *
 * Features:
 * - Signed 16-bit sequence wrap-around (`seqDiff16`) rejecting stale/replayed frames
 * - Zero-copy fast path for single-chunk frames (`chunkCount === 1`)
 * - 16-bit chunk count support (>255 chunks)
 * - TTL and bounded-capacity eviction for incomplete frames
 * - Per-interval telemetry via `consumeStats()`
 */
export class SlotFrameAssembler {
  private readonly pending = new Map<number, PendingVideoEntry>();
  private readonly expectedSlotIndex?: number;
  private readonly fragTtlMs: number;
  private readonly maxPending: number;
  private lastDeliveredSeq = -1;

  private stats: SlotAssemblerStats = {
    assembled: 0,
    gaps: 0,
    expired: 0,
    droppedStale: 0,
  };

  constructor(options: SlotFrameAssemblerOptions = {}) {
    this.expectedSlotIndex = options.slotIndex;
    this.fragTtlMs = options.fragTtlMs ?? 400;
    this.maxPending = options.maxPending ?? 32;
  }

  push(chunk: Uint8Array, nowMs: number = Date.now()): AssembledVideoFrame | null {
    const parsed = parseVideoChunk(chunk);
    if (!parsed) {
      return null;
    }
    if (
      this.expectedSlotIndex !== undefined &&
      parsed.slotIndex !== this.expectedSlotIndex
    ) {
      return null;
    }

    if (this.lastDeliveredSeq !== -1) {
      const diff = seqDiff16(parsed.frameSeq, this.lastDeliveredSeq);
      if (diff <= 0) {
        this.stats.droppedStale += 1;
        return null;
      }
    }

    // Zero-copy fast path for single-chunk frames
    if (parsed.chunkCount === 1) {
      this.pending.delete(parsed.frameSeq);
      const frame = this.deliver(
        parsed.frameSeq,
        parsed.slotIndex,
        parsed.ptsUs,
        parsed.flags,
        parsed.payload,
      );
      this.cleanup(nowMs);
      return frame;
    }

    let entry = this.pending.get(parsed.frameSeq);
    if (!entry) {
      entry = {
        slotIndex: parsed.slotIndex,
        flags: parsed.flags,
        chunkCount: parsed.chunkCount,
        ptsUs: parsed.ptsUs,
        parts: new Array<Uint8Array | null>(parsed.chunkCount).fill(null),
        received: 0,
        totalBytes: 0,
        ts: nowMs,
      };
      this.pending.set(parsed.frameSeq, entry);
    } else if (entry.chunkCount !== parsed.chunkCount) {
      return null;
    }

    if (entry.parts[parsed.chunkIdx] === null) {
      entry.parts[parsed.chunkIdx] = parsed.payload;
      entry.received += 1;
      entry.totalBytes += parsed.payload.length;
      entry.flags |= parsed.flags;
    }

    if (entry.received === entry.chunkCount) {
      this.pending.delete(parsed.frameSeq);
      const merged = new Uint8Array(entry.totalBytes);
      let offset = 0;
      for (let i = 0; i < entry.parts.length; i++) {
        const part = entry.parts[i]!;
        merged.set(part, offset);
        offset += part.length;
      }
      const frame = this.deliver(
        parsed.frameSeq,
        entry.slotIndex,
        entry.ptsUs,
        entry.flags,
        merged,
      );
      this.cleanup(nowMs);
      return frame;
    }

    this.cleanup(nowMs);
    return null;
  }

  consumeStats(): SlotAssemblerStats {
    const snapshot: SlotAssemblerStats = {
      assembled: this.stats.assembled,
      gaps: this.stats.gaps,
      expired: this.stats.expired,
      droppedStale: this.stats.droppedStale,
    };
    this.stats.assembled = 0;
    this.stats.gaps = 0;
    this.stats.expired = 0;
    this.stats.droppedStale = 0;
    return snapshot;
  }

  reset(): void {
    this.pending.clear();
    this.lastDeliveredSeq = -1;
    this.stats.assembled = 0;
    this.stats.gaps = 0;
    this.stats.expired = 0;
    this.stats.droppedStale = 0;
  }

  private deliver(
    frameSeq: number,
    slotIndex: number,
    ptsUs: number,
    flags: number,
    payload: Uint8Array,
  ): AssembledVideoFrame {
    let gap = false;
    if (this.lastDeliveredSeq !== -1) {
      const diff = seqDiff16(frameSeq, this.lastDeliveredSeq);
      if (diff > 1) {
        gap = true;
        this.stats.gaps += 1;
      }
    }
    this.lastDeliveredSeq = frameSeq;
    this.stats.assembled += 1;

    // Any older incomplete frames can no longer be delivered once frameSeq has advanced
    for (const pendingSeq of this.pending.keys()) {
      if (seqDiff16(pendingSeq, frameSeq) <= 0) {
        this.pending.delete(pendingSeq);
        this.stats.expired += 1;
      }
    }

    return {
      slotIndex,
      frameSeq,
      ptsUs,
      flags,
      isKeyFrame: (flags & VIDEO_FLAG_KEYFRAME) !== 0,
      isCodecConfig: (flags & VIDEO_FLAG_CODEC_CONFIG) !== 0,
      payload,
      gap,
    };
  }

  private cleanup(nowMs: number): void {
    for (const [seq, entry] of this.pending) {
      if (nowMs - entry.ts > this.fragTtlMs) {
        this.pending.delete(seq);
        this.stats.expired += 1;
      }
    }
    while (this.pending.size > this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
      this.stats.expired += 1;
    }
  }
}

/**
 * Encode a raw RFC-6716 Opus packet with the 12-byte "NA" header.
 */
export function encodeAudioPacket(
  opusPayload: Uint8Array,
  options: EncodeAudioPacketOptions,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(AUDIO_HEADER_SIZE + opusPayload.length);
  const seq = options.audioSeq & 0xffff;

  out[0] = AUDIO_MAGIC_0;
  out[1] = AUDIO_MAGIC_1;
  out[2] = ((WIRE_VERSION & 0x0f) << 4) | ((options.flags ?? 0) & 0x0f);
  out[3] = (options.formatId ?? AUDIO_FORMAT_OPUS_48K_STEREO_20MS) & 0xff;
  out[4] = (seq >>> 8) & 0xff;
  out[5] = seq & 0xff;
  writeUint48BE(out, 6, options.ptsUs);
  out.set(opusPayload, AUDIO_HEADER_SIZE);

  return out;
}

/**
 * Parse a 12-byte "NA" audio packet without copying its Opus payload slice.
 */
export function parseAudioPacket(buf: Uint8Array): ParsedAudioPacket | null {
  if (
    buf.length < AUDIO_HEADER_SIZE ||
    buf[0] !== AUDIO_MAGIC_0 ||
    buf[1] !== AUDIO_MAGIC_1
  ) {
    return null;
  }
  const version = (buf[2] >>> 4) & 0x0f;
  if (version !== WIRE_VERSION) {
    return null;
  }
  const flags = buf[2] & 0x0f;
  const formatId = buf[3];
  const audioSeq = (buf[4] << 8) | buf[5];
  const ptsUs = readUint48BE(buf, 6);
  const payload = buf.subarray(AUDIO_HEADER_SIZE);

  return {
    version,
    flags,
    isSilenceResume: (flags & AUDIO_FLAG_SILENCE_RESUME) !== 0,
    formatId,
    audioSeq,
    ptsUs,
    payload,
  };
}
