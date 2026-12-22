import assert from "node:assert/strict";
import test from "node:test";
import { createFile, MP4BoxBuffer, type Movie } from "mp4box";
import {
  demuxTsSegment,
  findMp4MoovBox,
  normalizeSegmentTimestamps,
  parseHlsManifest,
} from "../src/hlsTs.ts";

function makeBox(type: string, payloadLen: number, use64 = false): Uint8Array {
  const headerLen = use64 ? 16 : 8;
  const total = headerLen + payloadLen;
  const buf = new Uint8Array(headerLen);
  const view = new DataView(buf.buffer);
  if (use64) {
    view.setUint32(0, 1);
    buf.set(Buffer.from(type, "ascii"), 4);
    view.setBigUint64(8, BigInt(total));
  } else {
    view.setUint32(0, total);
    buf.set(Buffer.from(type, "ascii"), 4);
  }
  return buf;
}

test("findMp4MoovBox locates faststart and >4 GiB trailing moov boxes without scanning mdat", async () => {
  const faststart = new Map<number, Uint8Array>([
    [0, makeBox("ftyp", 16)],
    [24, makeBox("moov", 200)],
    [232, makeBox("mdat", 1024)],
  ]);
  const fastResult = await findMp4MoovBox(async (off, len) => {
    const chunk = faststart.get(off);
    assert.ok(chunk, `unexpected offset ${off}`);
    return chunk.subarray(0, len);
  }, 1264);
  assert.deepEqual(fastResult, { offset: 24, size: 208 });

  const fiveGiB = 5 * 1024 * 1024 * 1024;
  const moovOff = 24 + fiveGiB;
  const totalSize = moovOff + 4096;
  const sparseHeaders = new Map<number, Uint8Array>([
    [0, makeBox("ftyp", 16)],
    [24, makeBox("mdat", fiveGiB - 16, true)],
    [moovOff, makeBox("moov", 4088)],
  ]);
  const reads: number[] = [];
  const trailingResult = await findMp4MoovBox(async (off, len) => {
    reads.push(off);
    const chunk = sparseHeaders.get(off);
    assert.ok(chunk, `unexpected offset ${off}`);
    return chunk.subarray(0, len);
  }, totalSize);
  assert.deepEqual(trailingResult, { offset: moovOff, size: 4096 });
  assert.deepEqual(reads, [0, 24, moovOff]);
});

function buildTsPacket(pid: number, pusi: boolean, payload: Uint8Array): Uint8Array {
  const pkt = new Uint8Array(188).fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  const stuffing = 184 - payload.length;
  if (stuffing <= 0) {
    pkt[3] = 0x10; // payload only
    pkt.set(payload.subarray(0, 184), 4);
  } else {
    pkt[3] = 0x30; // adaptation field + payload
    const afLen = stuffing - 1;
    pkt[4] = afLen;
    if (afLen > 0) pkt[5] = 0x00;
    pkt.set(payload, 4 + stuffing);
  }
  return pkt;
}

function encodePts(ptsTicks: number): Uint8Array {
  const t = BigInt(ptsTicks);
  return Uint8Array.from([
    0x21 | (Number((t >> 30n) & 0x07n) << 1),
    Number((t >> 22n) & 0xffn),
    0x01 | (Number((t >> 15n) & 0x7fn) << 1),
    Number((t >> 7n) & 0xffn),
    0x01 | (Number(t & 0x7fn) << 1),
  ]);
}

function buildPes(streamId: number, ptsTicks: number, payload: Uint8Array): Uint8Array {
  const ptsBytes = encodePts(ptsTicks);
  const out = new Uint8Array(14 + payload.length);
  out.set([0x00, 0x00, 0x01, streamId, 0x00, 0x00, 0x80, 0x80, 0x05], 0);
  out.set(ptsBytes, 9);
  out.set(payload, 14);
  return out;
}

test("demuxTsSegment parses PAT/PMT, H.264 Annex-B video, and ADTS AAC audio", () => {
  // PAT pointing program 1 -> PMT PID 0x100
  const pat = Uint8Array.from([
    0x00, // pointer
    0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00, // prog 1 -> 0x100
    0x00, 0x00, 0x00, 0x00,
  ]);
  // PMT pointing H.264 (0x1b) -> PID 0x101, AAC (0x0f) -> PID 0x102
  const pmt = Uint8Array.from([
    0x00, // pointer
    0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x01, 0xf0, 0x00,
    0x1b, 0xe1, 0x01, 0xf0, 0x00,
    0x0f, 0xe1, 0x02, 0xf0, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  const sps = Uint8Array.from([0x67, 0x64, 0x00, 0x1f, 0xac]);
  const pps = Uint8Array.from([0x68, 0xeb, 0xe3, 0xcb]);
  const idr = Uint8Array.from([0x65, 0x88, 0x84, 0x21]);
  const slice = Uint8Array.from([0x41, 0x9a, 0x22, 0x33]);

  const annexB1 = Uint8Array.from([
    0, 0, 0, 1, ...sps,
    0, 0, 0, 1, ...pps,
    0, 0, 0, 1, ...idr,
  ]);
  const annexB2 = Uint8Array.from([0, 0, 1, ...slice]);

  // ADTS frame: AAC-LC (profile=2 -> 1), 48kHz (freqIdx=3), 2ch (chanCfg=2), frameLen = 7 + 4 = 11
  const aacPayload = Uint8Array.from([0x21, 0x10, 0x04, 0x60]);
  const adts = Uint8Array.from([
    0xff, 0xf1, (1 << 6) | (3 << 2) | 0, (2 << 6) | 0, 0x01, (0x0b & 0x07) << 5 | 0x1f, 0xfc,
    ...aacPayload,
  ]);
  // fix frame length bits for length 11 (0b00000001011)
  adts[3] = (2 << 6);
  adts[4] = (11 >> 3) & 0xff;
  adts[5] = ((11 & 0x07) << 5) | 0x1f;

  const packets = [
    buildTsPacket(0x0000, true, pat),
    buildTsPacket(0x0100, true, pmt),
    buildTsPacket(0x0101, true, buildPes(0xe0, 90000, annexB1)),
    buildTsPacket(0x0101, true, buildPes(0xe0, 93000, annexB2)),
    buildTsPacket(0x0102, true, buildPes(0xc0, 90000, adts)),
  ];
  const stream = new Uint8Array(packets.length * 188);
  packets.forEach((p, idx) => stream.set(p, idx * 188));

  const res = demuxTsSegment(stream);
  assert.equal(res.vc?.codec, "avc1.64001f");
  assert.equal(res.ac?.codec, "mp4a.40.2");
  assert.equal(res.ac?.sampleRate, 48000);
  assert.equal(res.ac?.numberOfChannels, 2);
  assert.equal(res.video.length, 2);
  assert.equal(res.video[0].key, true);
  assert.equal(res.video[0].time, 0);
  assert.deepEqual(res.video[0].data, Uint8Array.from([0, 0, 0, 4, ...idr]));
  assert.equal(res.video[1].key, false);
  assert.ok(Math.abs(res.video[1].time - (3000 / 90000)) < 1e-6);
  assert.deepEqual(res.video[1].data, Uint8Array.from([0, 0, 0, 4, ...slice]));
  assert.equal(res.audio.length, 1);
  assert.equal(res.audio[0].time, 0);
  assert.deepEqual(res.audio[0].data, aacPayload);
});

test("mp4box parses sparse ftyp + trailing moov sanity check", () => {
  const file = createFile();
  let readyMovie: Movie | undefined;
  file.onReady = m => { readyMovie = m; };
  // Minimal ftyp box (20 bytes)
  const ftyp = new Uint8Array([
    0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70,
    0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(ftyp.buffer, 0));
  assert.equal(readyMovie, undefined);
});

test("parseHlsManifest expands compact durations and legacy segments cleanly", () => {
  const durations = Array.from({ length: 3000 }, (_, i) => (i % 2 === 0 ? 2.5 : 3.0));
  const compact = parseHlsManifest(JSON.stringify({
    name: "DLNA",
    title: "测试电影",
    duration: 8250,
    live: false,
    init: false,
    durations,
  }));
  assert.equal(compact.name, "DLNA");
  assert.equal(compact.title, "测试电影");
  assert.equal(compact.duration, 8250);
  assert.equal(compact.segments.length, 3000);
  assert.deepEqual(compact.segments[0], { i: 0, d: 2.5, t: 0 });
  assert.deepEqual(compact.segments[1], { i: 1, d: 3.0, t: 2.5 });
  assert.equal(compact.segments[2999].t, 8247.0);

  const legacy = parseHlsManifest(JSON.stringify({
    name: "hls-fixture",
    duration: 6,
    live: false,
    init: true,
    segments: [{ i: 0, d: 3, t: 0 }, { i: 1, d: 3, t: 3 }],
  }));
  assert.equal(legacy.init, true);
  assert.equal(legacy.segments.length, 2);
  assert.deepEqual(legacy.segments[1], { i: 1, d: 3, t: 3 });
});

test("normalizeSegmentTimestamps aligns arbitrary PTS origins while keeping A/V offset", () => {
  const highOrigin = normalizeSegmentTimestamps({
    video: [{ data: new Uint8Array([1]), time: 3600.1, key: true }],
    audio: [{ data: new Uint8Array([2]), time: 3600.0, key: true }],
  }, 0);
  assert.ok(Math.abs(highOrigin.audio[0].time - 0) < 1e-6);
  assert.ok(Math.abs(highOrigin.video[0].time - 0.1) < 1e-6);

  const resetDiscontinuity = normalizeSegmentTimestamps({
    video: [{ data: new Uint8Array([1]), time: 0.04, key: true }],
    audio: [{ data: new Uint8Array([2]), time: 0.0, key: true }],
  }, 120);
  assert.ok(Math.abs(resetDiscontinuity.audio[0].time - 120.0) < 1e-6);
  assert.ok(Math.abs(resetDiscontinuity.video[0].time - 120.04) < 1e-6);
});
