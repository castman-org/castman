import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeInnerPacket,
  parseSingleInnerPacket,
  StreamPacketParser,
  fragmentFrame,
  FrameReassembler,
  PACKET_TYPE,
} from "../src/index.ts";

test("encode and parse single inner packet", () => {
  const payload = new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21]);
  const encoded = encodeInnerPacket(PACKET_TYPE.VIDEO_0, payload);
  const parsed = parseSingleInnerPacket(encoded);
  assert.ok(parsed);
  assert.equal(parsed.type, PACKET_TYPE.VIDEO_0);
  assert.deepEqual(parsed.data, payload);

  // Corrupt checksum must be rejected
  encoded[encoded.length - 1] ^= 0xff;
  assert.equal(parseSingleInnerPacket(encoded), null);
});

test("stream parser handles concatenated and partial chunks", () => {
  const p1 = encodeInnerPacket(PACKET_TYPE.CONTROL, new TextEncoder().encode('{"a":1}'));
  const p2 = encodeInnerPacket(PACKET_TYPE.CONTROL, new TextEncoder().encode('{"b":2}'));
  const combined = new Uint8Array(p1.length + p2.length);
  combined.set(p1, 0);
  combined.set(p2, p1.length);

  const parser = new StreamPacketParser();
  const out1 = parser.push(combined.subarray(0, 7));
  assert.equal(out1.length, 0);

  const out2 = parser.push(combined.subarray(7));
  assert.equal(out2.length, 2);
  assert.equal(new TextDecoder().decode(out2[0].data), '{"a":1}');
  assert.equal(new TextDecoder().decode(out2[1].data), '{"b":2}');
});

test("fragment and out-of-order reassembly detects sequence gaps", () => {
  const payload = new Uint8Array(40_000);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const inner = encodeInnerPacket(PACKET_TYPE.VIDEO_1, payload);

  const frags0 = fragmentFrame(inner, 10, 123_456_789, 14_000);
  assert.equal(frags0.length, 3);

  const reassembler = new FrameReassembler();
  // Deliver out of order
  assert.equal(reassembler.push(frags0[2]), null);
  assert.equal(reassembler.push(frags0[0]), null);
  const done0 = reassembler.push(frags0[1]);
  assert.ok(done0);
  assert.equal(done0.frameId, 10);
  assert.equal(done0.ptsUs, 123_456_789);
  assert.equal(done0.gap, false);

  const parsed = parseSingleInnerPacket(done0.payload);
  assert.ok(parsed);
  assert.equal(parsed.type, PACKET_TYPE.VIDEO_1);
  assert.deepEqual(parsed.data, payload);

  // Skip frameId 11 -> frameId 12 must report gap=true
  const smallInner = encodeInnerPacket(PACKET_TYPE.VIDEO_1, new Uint8Array([1, 2, 3]));
  const frags2 = fragmentFrame(smallInner, 12, 123_490_000, 14_000);
  const done2 = reassembler.push(frags2[0]);
  assert.ok(done2);
  assert.equal(done2.gap, true);
});
