import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAdaptiveBitrate,
  ensureAnnexBStartCode,
  scanH264NalTypes,
} from "../src/core/videoDecoder.ts";

test("scanH264NalTypes finds SPS, PPS, and IDR in Annex-B buffers", () => {
  const buf = new Uint8Array([
    0, 0, 0, 1, 0x67, 0x64, 0x00, 0x29, // SPS (7)
    0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, // PPS (8)
    0, 0, 1, 0x65, 0x88, 0x84,          // IDR (5)
  ]);
  assert.deepEqual(scanH264NalTypes(buf), [7, 8, 5]);
});

test("ensureAnnexBStartCode prepends 4-byte start code only when missing", () => {
  const raw = new Uint8Array([0x65, 0x88]);
  const fixed = ensureAnnexBStartCode(raw);
  assert.deepEqual(Array.from(fixed), [0, 0, 0, 1, 0x65, 0x88]);

  const already = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  assert.equal(ensureAnnexBStartCode(already), already);
});

test("computeAdaptiveBitrate scales down gracefully on TURN relay and high RTT", () => {
  const lan = computeAdaptiveBitrate({
    preset: "auto",
    transportPath: "host",
    rttMs: 8,
    activeSlotCount: 1,
    droppedFramesRecent: 0,
  });
  const turnGood = computeAdaptiveBitrate({
    preset: "auto",
    transportPath: "relay",
    rttMs: 45,
    activeSlotCount: 1,
    droppedFramesRecent: 0,
  });
  const turnPoorMulti = computeAdaptiveBitrate({
    preset: "auto",
    transportPath: "relay",
    rttMs: 260,
    activeSlotCount: 3,
    droppedFramesRecent: 20,
  });

  assert.ok(lan.targetBitrateBps > turnGood.targetBitrateBps);
  assert.ok(turnGood.targetBitrateBps > turnPoorMulti.targetBitrateBps);
  assert.equal(turnPoorMulti.maxFps, 24);
});
