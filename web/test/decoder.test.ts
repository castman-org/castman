import assert from "node:assert/strict";
import test from "node:test";
import {
  allocateMultiSlotBudgets,
  computeAdaptiveBitrate,
  computeIdrThrottleMs,
  computeVideoPacingTarget,
  ensureAnnexBStartCode,
  extractAvcCodecFromSps,
  HOTSPOT_ABR_24G_MAX_BPS,
  HOTSPOT_ABR_FPS_HYSTERESIS_MS,
  HOTSPOT_ABR_MIN_BPS,
  HOTSPOT_ABR_START_BPS,
  HotspotAbrController,
  scanH264NalTypes,
  shouldReconfigureAvcCodec,
  formatMetricsBadgeText,
} from "../src/core/videoDecoder.ts";

test("scanH264NalTypes and extractAvcCodecFromSps parse SPS, PPS, and IDR accurately", () => {
  const buf = new Uint8Array([
    0, 0, 0, 1, 0x67, 0x64, 0x00, 0x2a, // SPS (7): High Profile Level 4.2 -> avc1.64002a
    0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, // PPS (8)
    0, 0, 1, 0x65, 0x88, 0x84,          // IDR (5)
  ]);
  assert.deepEqual(scanH264NalTypes(buf), [7, 8, 5]);
  assert.equal(extractAvcCodecFromSps(buf), "avc1.64002a");

  const mainProfileSps = new Uint8Array([0, 0, 1, 0x67, 0x4d, 0x40, 0x29]);
  assert.equal(extractAvcCodecFromSps(mainProfileSps), "avc1.4d4029");

  const deltaOnly = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x01, 0x02]);
  assert.equal(extractAvcCodecFromSps(deltaOnly), null);
});

test("ensureAnnexBStartCode prepends 4-byte start code only when missing", () => {
  const raw = new Uint8Array([0x65, 0x88]);
  const fixed = ensureAnnexBStartCode(raw);
  assert.deepEqual(Array.from(fixed), [0, 0, 0, 1, 0x65, 0x88]);

  const already = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  assert.equal(ensureAnnexBStartCode(already), already);
});

test("computeIdrThrottleMs scales dynamically within [250, 600] ms", () => {
  assert.equal(computeIdrThrottleMs(5), 250);
  assert.equal(computeIdrThrottleMs(80), 250);
  assert.equal(computeIdrThrottleMs(120), 360);
  assert.equal(computeIdrThrottleMs(250), 600);
});

test("computeAdaptiveBitrate honors hotspot presets and monotonic RTT scaling without 45fps", () => {
  assert.deepEqual(
    computeAdaptiveBitrate({
      preset: "saver",
      rttMs: 5,
      activeSlotCount: 1,
      droppedFramesRecent: 0,
    }),
    { targetBitrateBps: 1_500_000, maxFps: 30 },
  );
  assert.deepEqual(
    computeAdaptiveBitrate({
      preset: "balanced",
      rttMs: 5,
      activeSlotCount: 1,
      droppedFramesRecent: 0,
    }),
    { targetBitrateBps: 3_500_000, maxFps: 60 },
  );
  assert.deepEqual(
    computeAdaptiveBitrate({
      preset: "hd",
      rttMs: 5,
      activeSlotCount: 1,
      droppedFramesRecent: 0,
    }),
    { targetBitrateBps: 8_000_000, maxFps: 60 },
  );

  // Strictly monotonic across RTT steps (fixes old 80..140ms inversion bug) and never emits 45 fps
  const rtts = [5, 50, 100, 160, 260];
  let prevBps = Infinity;
  let prevFps = Infinity;
  for (const rttMs of rtts) {
    const res = computeAdaptiveBitrate({
      preset: "auto",
      rttMs,
      activeSlotCount: 1,
      droppedFramesRecent: 0,
    });
    assert.ok(
      res.maxFps === 60 || res.maxFps === 30 || res.maxFps === 24,
      `Unexpected FPS ${res.maxFps} at RTT ${rttMs}ms`,
    );
    assert.ok(res.targetBitrateBps <= prevBps, `Bitrate must not invert at RTT ${rttMs}ms`);
    assert.ok(res.maxFps <= prevFps, `FPS must not invert at RTT ${rttMs}ms`);
    prevBps = res.targetBitrateBps;
    prevFps = res.maxFps;
  }
});

test("allocateMultiSlotBudgets distributes focus-weighted budgets with 600kbps floor", () => {
  const two = allocateMultiSlotBudgets({
    aggregateBitrateBps: 5_000_000,
    maxFps: 60,
    activeSlots: [
      { stageId: "stage-0", isFocused: false },
      { stageId: "stage-1", isFocused: true },
    ],
  });
  assert.deepEqual(two, [
    { stageId: "stage-0", bitrateBps: 2_000_000, maxFps: 30 },
    { stageId: "stage-1", bitrateBps: 3_000_000, maxFps: 60 },
  ]);

  const threeLow = allocateMultiSlotBudgets({
    aggregateBitrateBps: 1_500_000,
    maxFps: 60,
    activeSlots: [
      { stageId: "stage-0", isFocused: true },
      { stageId: "stage-1", isFocused: false },
      { stageId: "stage-2", isFocused: false },
    ],
  });
  assert.equal(threeLow[0].bitrateBps, 750_000);
  assert.equal(threeLow[0].maxFps, 60);
  assert.equal(threeLow[1].bitrateBps, 600_000); // floor respected
  assert.equal(threeLow[1].maxFps, 30);
  assert.equal(threeLow[2].bitrateBps, 600_000);
  assert.equal(threeLow[2].maxFps, 30);
});

test("HotspotAbrController applies AIMD decrease, 3-tick clean increase, thermal/2.4G caps, and 10s FPS hysteresis", () => {
  const abr = new HotspotAbrController();
  const singleSlot = [{ stageId: "stage-0" as const, isFocused: true }];

  // Clean ticks 1 & 2 hold start bitrate; tick 3 adds +350 kbps
  let t = 10_000;
  const s1 = abr.step({ preset: "auto", rttMs: 6, activeSlots: singleSlot, nowMs: t });
  assert.equal(s1.aggregateBitrateBps, HOTSPOT_ABR_START_BPS);
  assert.equal(s1.maxFps, 60);

  abr.step({ preset: "auto", rttMs: 6, activeSlots: singleSlot, nowMs: (t += 1_000) });
  const s3 = abr.step({ preset: "auto", rttMs: 6, activeSlots: singleSlot, nowMs: (t += 1_000) });
  assert.equal(s3.aggregateBitrateBps, HOTSPOT_ABR_START_BPS + 350_000);

  // Congestion spike triggers 0.78x decrease & FPS drop on severe RTT
  const congested = abr.step({
    preset: "auto",
    rttMs: 180,
    activeSlots: singleSlot,
    nowMs: (t += 1_000),
  });
  assert.equal(congested.congested, true);
  assert.equal(congested.maxFps, 30);
  assert.ok(congested.aggregateBitrateBps < s3.aggregateBitrateBps);

  // Clean ticks within 10 s hysteresis must NOT immediately bounce FPS back to 60
  for (let i = 0; i < 4; i++) {
    const res = abr.step({
      preset: "auto",
      rttMs: 5,
      activeSlots: singleSlot,
      nowMs: (t += 1_000),
    });
    assert.equal(res.maxFps, 30);
  }

  // Once 10 s hysteresis elapses and bitrate >= 3.2M, FPS steps cleanly back to 60
  const recovered = abr.step({
    preset: "auto",
    rttMs: 5,
    activeSlots: singleSlot,
    nowMs: t + HOTSPOT_ABR_FPS_HYSTERESIS_MS,
  });
  assert.equal(recovered.maxFps, 60);

  // 2.4 GHz cap & thermal >= 3 cap
  const wifi24 = abr.step({
    preset: "auto",
    rttMs: 5,
    wifiBand: "2.4g",
    activeSlots: singleSlot,
    nowMs: (t += 11_000),
  });
  assert.ok(wifi24.aggregateBitrateBps <= HOTSPOT_ABR_24G_MAX_BPS);

  const thermalCap = abr.step({
    preset: "auto",
    rttMs: 5,
    thermalStatus: 3,
    activeSlots: singleSlot,
    nowMs: (t += 1_000),
  });
  assert.ok(thermalCap.aggregateBitrateBps <= 2_000_000);
  assert.ok(thermalCap.aggregateBitrateBps >= HOTSPOT_ABR_MIN_BPS);
  assert.equal(thermalCap.maxFps, 30);
});

test("computeVideoPacingTarget switches cleanly across interactive, smooth, and lip-synced cinema modes", () => {
  // Touch activity -> 0ms interactive mode for 1.8 s
  assert.deepEqual(
    computeVideoPacingTarget({
      idleMs: 500,
      jitterMs: 25,
      cinemaEligible: true,
      isFocused: true,
      lipSyncEnabled: true,
    }),
    { mode: "interactive", targetBufferMs: 0 },
  );

  // Idle > 2.1 s on non-cinema app -> smooth mode [24, 65] ms
  const smooth = computeVideoPacingTarget({
    idleMs: 2_500,
    jitterMs: 12,
    cinemaEligible: false,
    isFocused: true,
    lipSyncEnabled: true,
  });
  assert.equal(smooth.mode, "smooth");
  assert.equal(smooth.targetBufferMs, 42); // 2.5*12 + 12

  // Cinema app + focused + idle >= 3 s + jitter > 15 ms + lipSyncEnabled -> 80..120 ms cinema mode
  const cinema = computeVideoPacingTarget({
    idleMs: 4_000,
    jitterMs: 20,
    cinemaEligible: true,
    isFocused: true,
    lipSyncEnabled: true,
  });
  assert.equal(cinema.mode, "cinema");
  assert.ok(cinema.targetBufferMs >= 80 && cinema.targetBufferMs <= 120);

  // Without lipSyncEnabled, cinema mode is forbidden (falls back to smooth)
  const noLipSync = computeVideoPacingTarget({
    idleMs: 4_000,
    jitterMs: 20,
    cinemaEligible: true,
    isFocused: true,
    lipSyncEnabled: false,
  });
  assert.equal(noLipSync.mode, "smooth");
});

test("auto preserves 60fps on quiet displays without thermal throttle and recovers from thermal cap with hysteresis", () => {
  const abr = new HotspotAbrController();
  const input = { preset: "auto" as const, activeSlots: [{ stageId: "stage-0" as const, isFocused: true }], rttMs: 4 };
  assert.equal(abr.step({ ...input, nowMs: 1000, lowActivity: true, thermalStatus: 1 }).maxFps, 60);
  assert.equal(abr.step({ ...input, nowMs: 2000, thermalStatus: 2 }).maxFps, 30);
  assert.equal(abr.step({ ...input, nowMs: 5000, thermalStatus: 1 }).maxFps, 30);
  assert.equal(abr.step({ ...input, nowMs: 8000, thermalStatus: 1 }).maxFps, 30);
  assert.equal(abr.step({ ...input, nowMs: 13000, thermalStatus: 1 }).maxFps, 60);
  assert.equal(abr.step({ ...input, nowMs: 14000, preset: "hd", lowActivity: true }).maxFps, 60);
});

test("HotspotAbrController does not repeatedly decay bitrate on a resolved historical RTT spike", () => {
  const abr = new HotspotAbrController();
  const singleSlot = [{ stageId: "stage-0" as const, isFocused: true }];

  let t = 10_000;
  abr.step({ preset: "auto", rttMs: 8, peakRttMs: 8, activeSlots: singleSlot, nowMs: t });
  const afterSpike = abr.step({
    preset: "auto",
    rttMs: 180,
    peakRttMs: 180,
    activeSlots: singleSlot,
    nowMs: (t += 1_000),
  });
  const expectedPostSpike = afterSpike.aggregateBitrateBps;
  assert.ok(expectedPostSpike < HOTSPOT_ABR_START_BPS);

  // Subsequent ticks with normal current RTT (8ms) must NOT decay again even while peakRttMs stays 180
  for (let i = 0; i < 6; i++) {
    const steady = abr.step({
      preset: "auto",
      rttMs: 8,
      peakRttMs: 180,
      activeSlots: singleSlot,
      nowMs: (t += 1_000),
    });
    assert.equal(steady.congested, false);
    assert.equal(steady.aggregateBitrateBps, expectedPostSpike);
  }

  // Once peakRttMs clears <= 90, 3 clean ticks resume additive ramp-up
  for (let i = 0; i < 2; i++) {
    abr.step({ preset: "auto", rttMs: 8, peakRttMs: 25, activeSlots: singleSlot, nowMs: (t += 1_000) });
  }
  const resumed = abr.step({
    preset: "auto",
    rttMs: 8,
    peakRttMs: 25,
    activeSlots: singleSlot,
    nowMs: (t += 1_000),
  });
  assert.ok(resumed.aggregateBitrateBps > expectedPostSpike);
});

test("shouldReconfigureAvcCodec skips redundant resets for same-profile lower levels", () => {
  assert.equal(shouldReconfigureAvcCodec("avc1.64002a", "avc1.640029"), false);
  assert.equal(shouldReconfigureAvcCodec("avc1.64002a", "avc1.640028"), false);
  assert.equal(shouldReconfigureAvcCodec("avc1.64002a", "avc1.64002a"), false);
  assert.equal(shouldReconfigureAvcCodec("avc1.640029", "avc1.64002a"), true);
  assert.equal(shouldReconfigureAvcCodec("avc1.64002a", "avc1.4d4029"), true);
});

test("formatMetricsBadgeText exposes 0fps stalls instead of masking with maxFps", () => {
  assert.equal(formatMetricsBadgeText(8, 0, true), "8ms · 0fps");
  assert.equal(formatMetricsBadgeText(8, 59.4, true), "8ms · 59fps");
  assert.equal(formatMetricsBadgeText(8, 0, false), "8ms");
});
