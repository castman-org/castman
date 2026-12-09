import type { PacketType } from "./protocol.ts";

/**
 * Binary framing & fragmentation protocol shared across Web and Android.
 *
 * Inner frame (magic 0xAA 0x55, 10-byte header):
 *   [0]    0xAA
 *   [1]    0x55
 *   [2..3] uint16 BE checksum = (version + type + sum(lenBytes[0..3]) + sum(payload)) & 0xFFFF
 *   [4]    uint8  version (= 1)
 *   [5]    uint8  type (0=VIDEO_0, 1=VIDEO_1, 2=VIDEO_2, 20=CONTROL)
 *   [6..9] uint32 BE payload length
 *   [10..] payload bytes
 *
 * Outer fragment (magic 0xFB, 11-byte header, used over unordered DataChannel):
 *   [0]     0xFB (251)
 *   [1..2]  uint16 BE frameId (wrapping 0..65535)
 *   [3]     uint8  fragTotal (1..255)
 *   [4]     uint8  fragIdx (0..fragTotal-1)
 *   [5..10] uint48 BE ptsUs (microseconds timestamp)
 *   [11..]  fragment slice of an inner frame
 */

export const FRAME_MAGIC_0 = 0xaa;
export const FRAME_MAGIC_1 = 0x55;
export const FRAME_HEADER_SIZE = 10;
export const FRAME_VERSION = 1;

export const FRAG_MAGIC = 0xfb;
export const FRAG_HEADER_SIZE = 11;
/** Safe SCTP DataChannel message size across public TURN/NAT paths */
export const DEFAULT_MAX_FRAG_PAYLOAD = 14_000;

export interface InnerPacket {
  version: number;
  type: PacketType;
  data: Uint8Array;
}

export interface ReassembledFrame {
  payload: Uint8Array;
  ptsUs: number;
  frameId: number;
  gap: boolean;
}

export function computeChecksum(
  version: number,
  type: number,
  length: number,
  data: Uint8Array,
): number {
  let sum =
    version +
    type +
    ((length >>> 24) & 0xff) +
    ((length >>> 16) & 0xff) +
    ((length >>> 8) & 0xff) +
    (length & 0xff);
  for (let i = 0; i < data.length; i++) {
    sum += data[i];
  }
  return sum & 0xffff;
}

export function encodeInnerPacket(
  type: PacketType,
  data: Uint8Array,
  version: number = FRAME_VERSION,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(FRAME_HEADER_SIZE + data.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const checksum = computeChecksum(version, type, data.length, data);

  out[0] = FRAME_MAGIC_0;
  out[1] = FRAME_MAGIC_1;
  view.setUint16(2, checksum, false);
  out[4] = version;
  out[5] = type;
  view.setUint32(6, data.length, false);
  out.set(data, FRAME_HEADER_SIZE);
  return out;
}

export function parseSingleInnerPacket(buf: Uint8Array): InnerPacket | null {
  if (
    buf.length < FRAME_HEADER_SIZE ||
    buf[0] !== FRAME_MAGIC_0 ||
    buf[1] !== FRAME_MAGIC_1
  ) {
    return null;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const checksum = view.getUint16(2, false);
  const version = buf[4];
  const type = buf[5] as PacketType;
  const length = view.getUint32(6, false);
  if (buf.length < FRAME_HEADER_SIZE + length) {
    return null;
  }
  const payload = buf.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + length);
  if (computeChecksum(version, type, length, payload) !== checksum) {
    return null;
  }
  return { version, type, data: payload };
}

/**
 * Stateful stream parser for ordered channels (e.g. controlChannel) where packets
 * may arrive concatenated or split across chunks.
 */
export class StreamPacketParser {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): InnerPacket[] {
    if (chunk.length === 0) return [];
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;

    const packets: InnerPacket[] = [];
    while (this.buffer.length >= FRAME_HEADER_SIZE) {
      const headerIdx = this.findMagic(this.buffer);
      if (headerIdx === -1) {
        this.buffer = new Uint8Array(0);
        break;
      }
      if (this.buffer.length < headerIdx + FRAME_HEADER_SIZE) {
        if (headerIdx > 0) {
          this.buffer = this.buffer.slice(headerIdx);
        }
        break;
      }
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + headerIdx,
        FRAME_HEADER_SIZE,
      );
      const checksum = view.getUint16(2, false);
      const version = this.buffer[headerIdx + 4];
      const type = this.buffer[headerIdx + 5] as PacketType;
      const length = view.getUint32(6, false);
      const end = headerIdx + FRAME_HEADER_SIZE + length;
      if (this.buffer.length < end) {
        if (headerIdx > 0) {
          this.buffer = this.buffer.slice(headerIdx);
        }
        break;
      }
      const payload = this.buffer.slice(headerIdx + FRAME_HEADER_SIZE, end);
      if (computeChecksum(version, type, length, payload) !== checksum) {
        // Corrupt header/checksum: advance past magic and resync
        this.buffer = this.buffer.slice(headerIdx + 2);
        continue;
      }
      packets.push({ version, type, data: payload });
      this.buffer = this.buffer.slice(end);
    }
    return packets;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }

  private findMagic(buf: Uint8Array): number {
    for (let i = 0; i < buf.length - 1; i++) {
      if (buf[i] === FRAME_MAGIC_0 && buf[i + 1] === FRAME_MAGIC_1) {
        return i;
      }
    }
    return -1;
  }
}

/**
 * Split an encoded inner packet into 0xFB fragments for unordered WebRTC DataChannel.
 */
export function fragmentFrame(
  innerPacket: Uint8Array,
  frameId: number,
  ptsUs: number,
  maxPayloadSize: number = DEFAULT_MAX_FRAG_PAYLOAD,
): Uint8Array[] {
  const safePts = Math.max(0, Math.floor(ptsUs));
  const total = Math.max(1, Math.ceil(innerPacket.length / maxPayloadSize));
  if (total > 255) {
    throw new Error(`Frame too large to fragment (${total} > 255 chunks)`);
  }
  const id = frameId & 0xffff;
  const fragments: Uint8Array[] = [];

  for (let idx = 0; idx < total; idx++) {
    const start = idx * maxPayloadSize;
    const end = Math.min(innerPacket.length, start + maxPayloadSize);
    const slice = innerPacket.subarray(start, end);
    const out = new Uint8Array(FRAG_HEADER_SIZE + slice.length);
    out[0] = FRAG_MAGIC;
    out[1] = (id >>> 8) & 0xff;
    out[2] = id & 0xff;
    out[3] = total;
    out[4] = idx;
    // Write 48-bit big-endian ptsUs
    const hi = Math.floor(safePts / 0x1_0000_0000);
    const lo = safePts >>> 0;
    out[5] = (hi >>> 8) & 0xff;
    out[6] = hi & 0xff;
    out[7] = (lo >>> 24) & 0xff;
    out[8] = (lo >>> 16) & 0xff;
    out[9] = (lo >>> 8) & 0xff;
    out[10] = lo & 0xff;
    out.set(slice, FRAG_HEADER_SIZE);
    fragments.push(out);
  }
  return fragments;
}

interface PendingEntry {
  fragTotal: number;
  ptsUs: number;
  parts: Array<Uint8Array | null>;
  received: number;
  ts: number;
}

/**
 * Reassembles 0xFB fragments arriving over an unordered/unreliable DataChannel.
 * Detects sequence gaps so the WebCodecs decoder can skip directly to the next IDR frame.
 */
export class FrameReassembler {
  private pending = new Map<number, PendingEntry>();
  private lastDeliveredId = -1;
  private readonly fragTtlMs: number;
  private readonly maxPending: number;

  constructor(fragTtlMs = 1000, maxPending = 64) {
    this.fragTtlMs = fragTtlMs;
    this.maxPending = maxPending;
  }

  push(chunk: Uint8Array, nowMs: number = Date.now()): ReassembledFrame | null {
    if (chunk.length < FRAG_HEADER_SIZE || chunk[0] !== FRAG_MAGIC) {
      return null;
    }
    const frameId = (chunk[1] << 8) | chunk[2];
    const fragTotal = chunk[3];
    const fragIdx = chunk[4];
    if (fragTotal <= 0 || fragIdx >= fragTotal) {
      return null;
    }

    const ptsUs =
      chunk[5] * 0x100_0000_0000 +
      chunk[6] * 0x1_0000_0000 +
      chunk[7] * 0x100_0000 +
      chunk[8] * 0x1_0000 +
      chunk[9] * 0x100 +
      chunk[10];
    const body = chunk.subarray(FRAG_HEADER_SIZE);

    if (fragTotal === 1) {
      return this.deliver(frameId, ptsUs, body);
    }

    let entry = this.pending.get(frameId);
    if (!entry) {
      entry = {
        fragTotal,
        ptsUs,
        parts: new Array<Uint8Array | null>(fragTotal).fill(null),
        received: 0,
        ts: nowMs,
      };
      this.pending.set(frameId, entry);
    }

    if (entry.parts[fragIdx] === null) {
      entry.parts[fragIdx] = body;
      entry.received += 1;
    }

    this.cleanup(nowMs);

    if (entry.received === entry.fragTotal) {
      this.pending.delete(frameId);
      let totalBytes = 0;
      for (const part of entry.parts) {
        totalBytes += part!.length;
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of entry.parts) {
        merged.set(part!, offset);
        offset += part!.length;
      }
      return this.deliver(frameId, entry.ptsUs, merged);
    }

    return null;
  }

  reset(): void {
    this.pending.clear();
    this.lastDeliveredId = -1;
  }

  private deliver(
    frameId: number,
    ptsUs: number,
    payload: Uint8Array,
  ): ReassembledFrame {
    let gap = false;
    if (this.lastDeliveredId !== -1) {
      const expected = (this.lastDeliveredId + 1) & 0xffff;
      if (frameId !== expected) {
        gap = true;
      }
    }
    this.lastDeliveredId = frameId;
    return { payload, ptsUs, frameId, gap };
  }

  private cleanup(nowMs: number): void {
    for (const [id, entry] of this.pending) {
      if (nowMs - entry.ts > this.fragTtlMs) {
        this.pending.delete(id);
      }
    }
    while (this.pending.size > this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
    }
  }
}
