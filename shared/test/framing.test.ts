import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AUDIO_FLAG_SILENCE_RESUME,
  AUDIO_FORMAT_OPUS_48K_STEREO_20MS,
  AUDIO_HEADER_SIZE,
  AUDIO_MAGIC_0,
  AUDIO_MAGIC_1,
  DATA_CHANNELS,
  DEFAULT_VIDEO_CHUNK_BYTES,
  HOME_SCREEN_TARGET,
  NC_CMD,
  STAGE_IDS,
  SlotFrameAssembler,
  WS_CLOSE_CODE,
  VIDEO_FLAG_CODEC_CONFIG,
  VIDEO_FLAG_KEYFRAME,
  VIDEO_HEADER_SIZE,
  VIDEO_MAGIC_0,
  VIDEO_MAGIC_1,
  BROWSER_KIND,
  LABEL_AT,
  WAKE_SOCKET_PREFIX,
  WIRE_VERSION,
  encodeAudioPacket,
  encodeVideoChunks,
  parseAudioPacket,
  parseVideoChunk,
  seqDiff16,
  slotIndexToStageId,
  stageIdToSlotIndex,
} from "../src/index.ts";

test("NV video chunking and out-of-order reassembly preserves header fields and payload", () => {
  const payload = new Uint8Array(10_500);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;

  const chunks = encodeVideoChunks(payload, {
    slotIndex: 1,
    frameSeq: 42,
    ptsUs: 987_654_321_012,
    flags: VIDEO_FLAG_KEYFRAME | VIDEO_FLAG_CODEC_CONFIG,
  });

  assert.equal(DEFAULT_VIDEO_CHUNK_BYTES, 4_096);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0][0], VIDEO_MAGIC_0);
  assert.equal(chunks[0][1], VIDEO_MAGIC_1);
  assert.equal(chunks[0][2], (WIRE_VERSION << 4) | 0x03);
  assert.equal(chunks[0][3], 1);
  assert.equal(chunks[0].length, VIDEO_HEADER_SIZE + DEFAULT_VIDEO_CHUNK_BYTES);

  const parsed0 = parseVideoChunk(chunks[0]);
  assert.ok(parsed0);
  assert.equal(parsed0.version, 1);
  assert.equal(parsed0.slotIndex, 1);
  assert.equal(parsed0.frameSeq, 42);
  assert.equal(parsed0.chunkIdx, 0);
  assert.equal(parsed0.chunkCount, 3);
  assert.equal(parsed0.ptsUs, 987_654_321_012);

  const assembler = new SlotFrameAssembler({ slotIndex: 1 });
  assert.equal(assembler.push(chunks[2], 1000), null);
  assert.equal(assembler.push(chunks[0], 1001), null);
  const frame = assembler.push(chunks[1], 1002);
  assert.ok(frame);
  assert.equal(frame.slotIndex, 1);
  assert.equal(frame.frameSeq, 42);
  assert.equal(frame.ptsUs, 987_654_321_012);
  assert.equal(frame.isKeyFrame, true);
  assert.equal(frame.isCodecConfig, true);
  assert.equal(frame.gap, false);
  assert.deepEqual(frame.payload, payload);

  assert.deepEqual(assembler.consumeStats(), {
    assembled: 1,
    gaps: 0,
    expired: 0,
    droppedStale: 0,
  });
  // Second consumeStats returns zeroed counters
  assert.deepEqual(assembler.consumeStats(), {
    assembled: 0,
    gaps: 0,
    expired: 0,
    droppedStale: 0,
  });
});

test("single-chunk fast path is zero-copy subarray of incoming buffer", () => {
  const payload = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x10]);
  const [chunk] = encodeVideoChunks(payload, {
    slotIndex: 0,
    frameSeq: 7,
    ptsUs: 123_456,
    flags: 0,
  });

  const assembler = new SlotFrameAssembler({ slotIndex: 0 });
  const frame = assembler.push(chunk, 100);
  assert.ok(frame);
  assert.equal(frame.payload.buffer, chunk.buffer);
  assert.equal(frame.payload.byteOffset, chunk.byteOffset + VIDEO_HEADER_SIZE);
  assert.equal(frame.payload.byteLength, payload.length);
  assert.equal(frame.isKeyFrame, false);
  assert.equal(frame.isCodecConfig, false);
  assert.deepEqual(frame.payload, payload);
});

test("16-bit sequence wrap-around handles contiguous rollover, gaps, and stale frame rejection", () => {
  assert.equal(seqDiff16(0, 65535), 1);
  assert.equal(seqDiff16(1, 65535), 2);
  assert.equal(seqDiff16(65535, 0), -1);
  assert.equal(seqDiff16(65534, 2), -4);
  assert.equal(seqDiff16(2, 65534), 4);
  assert.equal(seqDiff16(100, 100), 0);

  const assembler = new SlotFrameAssembler({ slotIndex: 0 });
  const makeFrame = (seq: number) =>
    encodeVideoChunks(new Uint8Array([seq & 0xff]), {
      slotIndex: 0,
      frameSeq: seq,
      ptsUs: seq * 16_666,
    })[0];

  const f65535 = assembler.push(makeFrame(65535), 100);
  assert.ok(f65535);
  assert.equal(f65535.gap, false);

  // Exact rollover 65535 -> 0 must NOT report a gap
  const f0 = assembler.push(makeFrame(0), 116);
  assert.ok(f0);
  assert.equal(f0.frameSeq, 0);
  assert.equal(f0.gap, false);

  // Late / duplicate frames from before wrap must be rejected as stale
  assert.equal(assembler.push(makeFrame(65535), 120), null);
  assert.equal(assembler.push(makeFrame(65534), 121), null);
  assert.equal(assembler.push(makeFrame(0), 122), null);

  // Skipping frame 1 -> frame 2 must report gap=true
  const f2 = assembler.push(makeFrame(2), 140);
  assert.ok(f2);
  assert.equal(f2.frameSeq, 2);
  assert.equal(f2.gap, true);

  // Late frame 1 arriving after frame 2 must be dropped as stale
  assert.equal(assembler.push(makeFrame(1), 145), null);

  assert.deepEqual(assembler.consumeStats(), {
    assembled: 3,
    gaps: 1,
    expired: 0,
    droppedStale: 4,
  });
});

test("supports >255 video chunks per frame (u16 chunkCount)", () => {
  // 300 chunks * 64 bytes = 19,200 bytes
  const payload = new Uint8Array(300 * 64);
  for (let i = 0; i < payload.length; i++) payload[i] = (i ^ (i >> 8)) & 0xff;

  const chunks = encodeVideoChunks(payload, {
    slotIndex: 2,
    frameSeq: 500,
    ptsUs: 55_000_000,
    flags: VIDEO_FLAG_KEYFRAME,
    maxChunkBytes: 64,
  });
  assert.equal(chunks.length, 300);

  const lastParsed = parseVideoChunk(chunks[299]);
  assert.ok(lastParsed);
  assert.equal(lastParsed.chunkIdx, 299);
  assert.equal(lastParsed.chunkCount, 300);

  const assembler = new SlotFrameAssembler({ slotIndex: 2 });
  for (let i = 0; i < chunks.length - 1; i++) {
    assert.equal(assembler.push(chunks[i], 1000), null);
  }
  const assembled = assembler.push(chunks[chunks.length - 1], 1001);
  assert.ok(assembled);
  assert.equal(assembled.frameSeq, 500);
  assert.equal(assembled.isKeyFrame, true);
  assert.deepEqual(assembled.payload, payload);
});

test("stale incomplete frames are expired on TTL timeout and on newer frame delivery", () => {
  const assembler = new SlotFrameAssembler({
    slotIndex: 0,
    fragTtlMs: 200,
    maxPending: 4,
  });

  // Incomplete frame 10 (only chunk 0 of 2)
  const f10Chunks = encodeVideoChunks(new Uint8Array(6_000), {
    slotIndex: 0,
    frameSeq: 10,
    ptsUs: 10_000,
  });
  assert.equal(assembler.push(f10Chunks[0], 1000), null);

  // Incomplete frame 11 pushed after TTL expires frame 10
  const f11Chunks = encodeVideoChunks(new Uint8Array(6_000), {
    slotIndex: 0,
    frameSeq: 11,
    ptsUs: 26_666,
  });
  assert.equal(assembler.push(f11Chunks[0], 1250), null);
  assert.deepEqual(assembler.consumeStats(), {
    assembled: 0,
    gaps: 0,
    expired: 1,
    droppedStale: 0,
  });

  // Complete frame 12 supersedes incomplete frame 11 immediately
  const f12Chunk = encodeVideoChunks(new Uint8Array([1, 2, 3]), {
    slotIndex: 0,
    frameSeq: 12,
    ptsUs: 43_333,
  })[0];
  const f12 = assembler.push(f12Chunk, 1260);
  assert.ok(f12);
  assert.equal(f12.frameSeq, 12);

  // Remaining chunk of frame 11 arriving late is dropped as stale
  assert.equal(assembler.push(f11Chunks[1], 1265), null);

  assert.deepEqual(assembler.consumeStats(), {
    assembled: 1,
    gaps: 0,
    expired: 1,
    droppedStale: 1,
  });
});

test("NA audio packet encode and zero-copy parse roundtrip", () => {
  const opus = new Uint8Array([0xfc, 0x11, 0x22, 0x33, 0x44, 0x55]);
  const encoded = encodeAudioPacket(opus, {
    audioSeq: 65535,
    ptsUs: 1_234_567_890_123,
    flags: AUDIO_FLAG_SILENCE_RESUME,
  });

  assert.equal(encoded.length, AUDIO_HEADER_SIZE + opus.length);
  assert.equal(encoded[0], AUDIO_MAGIC_0);
  assert.equal(encoded[1], AUDIO_MAGIC_1);
  assert.equal(encoded[2], (WIRE_VERSION << 4) | AUDIO_FLAG_SILENCE_RESUME);
  assert.equal(encoded[3], AUDIO_FORMAT_OPUS_48K_STEREO_20MS);

  const parsed = parseAudioPacket(encoded);
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.flags, AUDIO_FLAG_SILENCE_RESUME);
  assert.equal(parsed.isSilenceResume, true);
  assert.equal(parsed.formatId, AUDIO_FORMAT_OPUS_48K_STEREO_20MS);
  assert.equal(parsed.audioSeq, 65535);
  assert.equal(parsed.ptsUs, 1_234_567_890_123);
  assert.equal(parsed.payload.buffer, encoded.buffer);
  assert.equal(parsed.payload.byteOffset, AUDIO_HEADER_SIZE);
  assert.deepEqual(parsed.payload, opus);

  // Reject wrong magic or version or truncated packet
  assert.equal(parseAudioPacket(encoded.subarray(0, AUDIO_HEADER_SIZE - 1)), null);
  const badMagic = encoded.slice();
  badMagic[1] = 0x56;
  assert.equal(parseAudioPacket(badMagic), null);
  const badVersion = encoded.slice();
  badVersion[2] = (2 << 4) | 0x01;
  assert.equal(parseAudioPacket(badVersion), null);
});

test("protocol constants match frozen castman contract", () => {
  assert.deepEqual(STAGE_IDS, ["stage-0", "stage-1", "stage-2"]);
  assert.equal(HOME_SCREEN_TARGET, "@castman/home");
  assert.equal(DATA_CHANNELS.CONTROL, "nc.control");
  assert.deepEqual(DATA_CHANNELS.VIDEO, ["nc.video.0", "nc.video.1", "nc.video.2"]);
  assert.equal(DATA_CHANNELS.AUDIO, "nc.audio");
  assert.equal(DATA_CHANNELS.DLNA, "nc.dlna");
  assert.equal(NC_CMD.SURFACE_OPEN, "surface.open");
  assert.equal(NC_CMD.SURFACE_ORIENTATION_CHANGED, "surface.orientationChanged");
  assert.equal(NC_CMD.NOTIFICATION_POST, "notification.post");
  assert.equal(NC_CMD.NOTIFICATION_REMOVE, "notification.remove");
  assert.equal(NC_CMD.NOTIFICATION_DISMISS, "notification.dismiss");
  assert.equal(NC_CMD.NOTIFICATION_LIST_REQ, "notification.list.req");
  assert.equal(NC_CMD.NOTIFICATION_LIST_RES, "notification.list.res");
  assert.equal(NC_CMD.STREAM_TELEMETRY, "stream.telemetry");
  assert.equal(WS_CLOSE_CODE.PAIRING_REVOKED, 4005);
  assert.equal(WS_CLOSE_CODE.IDLE_TIMEOUT, 4007);
  assert.equal(stageIdToSlotIndex("stage-2"), 2);
  assert.equal(slotIndexToStageId(1), "stage-1");
});

test("shared protocol matches cross-language protocol-contract.json", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../protocol-contract.json", import.meta.url), "utf8"),
  );
  const fromHex = (hex: string) =>
    Uint8Array.from({ length: hex.length / 2 }, (_, i) =>
      parseInt(hex.slice(i * 2, i * 2 + 2), 16),
    );
  const toHex = (bytes: Uint8Array) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

  assert.equal(WIRE_VERSION, contract.wireVersion);
  assert.equal(BROWSER_KIND, contract.browserKind);
  assert.equal(LABEL_AT, contract.labelAt);
  assert.equal(WAKE_SOCKET_PREFIX, contract.wakeSocketPrefix);
  assert.deepEqual(STAGE_IDS, contract.stageIds);
  assert.equal(HOME_SCREEN_TARGET, contract.homeScreenTarget);
  assert.equal(DEFAULT_VIDEO_CHUNK_BYTES, contract.defaultVideoChunkBytes);
  assert.equal(DATA_CHANNELS.CONTROL, contract.dataChannels.control);
  assert.deepEqual(DATA_CHANNELS.VIDEO, contract.dataChannels.video);
  assert.equal(DATA_CHANNELS.AUDIO, contract.dataChannels.audio);
  assert.equal(DATA_CHANNELS.DLNA, contract.dataChannels.dlna);
  assert.deepEqual(NC_CMD, contract.commands);

  const nv = contract.frames.nv;
  const nvPayload = fromHex(nv.payloadHex);
  const nvChunks = encodeVideoChunks(nvPayload, {
    slotIndex: nv.slotIndex,
    frameSeq: nv.frameSeq,
    ptsUs: nv.ptsUs,
    flags: nv.flags,
  });
  assert.equal(nvChunks.length, 1);
  assert.equal(toHex(nvChunks[0]), nv.expectedHex);
  const parsedNv = parseVideoChunk(nvChunks[0]);
  assert.ok(parsedNv);
  assert.equal(parsedNv.version, contract.wireVersion);
  assert.equal(parsedNv.slotIndex, nv.slotIndex);
  assert.equal(parsedNv.frameSeq, nv.frameSeq);
  assert.equal(parsedNv.ptsUs, nv.ptsUs);
  assert.equal(parsedNv.flags, nv.flags);
  assert.deepEqual(parsedNv.payload, nvPayload);

  const na = contract.frames.na;
  const naPayload = fromHex(na.payloadHex);
  const naPacket = encodeAudioPacket(naPayload, {
    audioSeq: na.audioSeq,
    ptsUs: na.ptsUs,
    flags: na.flags,
  });
  assert.equal(toHex(naPacket), na.expectedHex);
  const parsedNa = parseAudioPacket(naPacket);
  assert.ok(parsedNa);
  assert.equal(parsedNa.version, contract.wireVersion);
  assert.equal(parsedNa.audioSeq, na.audioSeq);
  assert.equal(parsedNa.ptsUs, na.ptsUs);
  assert.equal(parsedNa.flags, na.flags);
  assert.deepEqual(parsedNa.payload, naPayload);
});
