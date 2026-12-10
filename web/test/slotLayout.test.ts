import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAlignedRequestSize,
  computeSlotLayouts,
  SLOT_BORDER_PX,
  SLOT_TOOLBAR_HEIGHT,
} from "../src/core/slotLayout.ts";

test("computeAlignedRequestSize rounds to nearest 16px without downward truncation drift", () => {
  // 20:9 portrait (360x800 @ 2x -> 720x1600 -> scaled to maxEdge 1280 => 576x1280)
  assert.deepEqual(computeAlignedRequestSize(360, 800, 2, 1280), {
    width: 576,
    height: 1280,
  });

  // Slightly wider 9:19.5 portrait (332x720 @ 2x -> 590.22x1280 -> nearest 16 is 592, not 576!)
  assert.deepEqual(computeAlignedRequestSize(332, 720, 2, 1280), {
    width: 592,
    height: 1280,
  });

  // Narrow dpr=1 car split-screen portrait (227x504, 0.45 aspect) scales proportionally to crisp 576x1280
  // instead of clamping width to 320 and distorting aspect ratio
  assert.deepEqual(computeAlignedRequestSize(227, 504, 1, 1280), {
    width: 576,
    height: 1280,
  });

  // Extreme skinny aspect still respects minimum 320px width and 1280px maxEdge
  assert.deepEqual(computeAlignedRequestSize(100, 500, 1, 1280), {
    width: 320,
    height: 1280,
  });
});

test("computeSlotLayouts matches decoded video aspect ratio to eliminate side black bars", () => {
  const layouts = computeSlotLayouts({
    wrapperWidth: 1000,
    wrapperHeight: 700,
    slots: [
      {
        id: "display_0",
        space: 1,
        isFullscreen: false,
        videoWidth: 576,
        videoHeight: 1280, // 0.45 aspect (20:9 main screen)
      },
      {
        id: "display_1",
        space: 1,
        isFullscreen: false,
        videoWidth: 544,
        videoHeight: 1280, // 0.425 aspect (narrower virtual display)
      },
    ],
  });

  assert.equal(layouts.length, 2);
  for (const [idx, expectedAspect] of [
    [0, 576 / 1280],
    [1, 544 / 1280],
  ] as const) {
    const l = layouts[idx];
    assert.equal(l.visible, true);
    assert.equal(l.slotWidth, l.screenWidth + SLOT_BORDER_PX);
    assert.equal(l.slotHeight, l.screenHeight + SLOT_TOOLBAR_HEIGHT + SLOT_BORDER_PX);
    assert.ok(l.slotHeight <= 700);
    const actualAspect = l.screenWidth / l.screenHeight;
    assert.ok(
      Math.abs(actualAspect - expectedAspect) < 0.005,
      `slot ${idx} aspect ${actualAspect} should match ${expectedAspect}`,
    );
  }
});

test("computeSlotLayouts scales height proportionally when 3 slots share a narrow car split-screen", () => {
  const layouts = computeSlotLayouts({
    wrapperWidth: 780,
    wrapperHeight: 680,
    slots: [
      { id: "display_0", space: 1, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
      { id: "display_1", space: 1, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
      { id: "display_2", space: 1, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
    ],
  });

  const totalWidth = layouts.reduce((s, l) => s + l.slotWidth, 0) + 2 * 16;
  assert.ok(totalWidth <= 780, `totalWidth ${totalWidth} must fit inside 780px`);
  for (const l of layouts) {
    assert.ok(l.slotHeight <= 680);
    // Exact 0.45 aspect preserved so neither side nor top/bottom black bars appear
    assert.ok(Math.abs(l.screenWidth / l.screenHeight - 0.45) < 0.01);
  }
});

test("computeSlotLayouts fits fullscreen portrait mirror cleanly without side black bars, and fills container while awaiting virtual resize", () => {
  const portraitMirror = computeSlotLayouts({
    wrapperWidth: 1100,
    wrapperHeight: 660,
    slots: [
      {
        id: "display_0",
        space: 1,
        isFullscreen: true,
        videoWidth: 576,
        videoHeight: 1280,
        preferFillContainer: false,
      },
      {
        id: "display_1",
        space: 1,
        isFullscreen: false,
        videoWidth: 576,
        videoHeight: 1280,
      },
    ],
  });

  assert.equal(portraitMirror[0].visible, true);
  assert.equal(portraitMirror[1].visible, false);
  assert.ok(Math.abs(portraitMirror[0].screenWidth / portraitMirror[0].screenHeight - 0.45) < 0.005);

  const awaitingLandscapeResize = computeSlotLayouts({
    wrapperWidth: 1100,
    wrapperHeight: 660,
    slots: [
      {
        id: "display_1",
        space: 1,
        isFullscreen: true,
        videoWidth: 576,
        videoHeight: 1280,
        preferFillContainer: true,
      },
    ],
  });
  assert.equal(awaitingLandscapeResize[0].slotWidth, 1100);
  assert.equal(awaitingLandscapeResize[0].slotHeight, 660);
});
