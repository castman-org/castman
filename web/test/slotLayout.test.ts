import assert from "node:assert/strict";
import test from "node:test";
import {
  canAddSlot,
  resolveAppSize,
  computeAlignedRequestSize,
  computeSlotLayouts,
  computeStageLayout,
  shouldKeepSlotActive,
  computeVirtualDisplayDpi,
  getMaxAllowedSlots,
  isValidSlotCombination,
  pickSlotToReplace,
  resolveEffectiveLargeScreen,
  SLOT_BORDER_PX,
  SLOT_GAP_PX,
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
        id: "stage-0",
        space: 1,
        isFullscreen: false,
        videoWidth: 576,
        videoHeight: 1280, // 0.45 aspect (20:9 main screen)
      },
      {
        id: "stage-1",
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
      { id: "stage-0", space: 1, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
      { id: "stage-1", space: 1, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
      { id: "stage-2", space: 1, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
    ],
  });

  const totalWidth = layouts.reduce((s, l) => s + l.slotWidth, 0) + 2 * SLOT_GAP_PX;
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
        id: "stage-0",
        space: 1,
        isFullscreen: true,
        videoWidth: 576,
        videoHeight: 1280,
        preferFillContainer: false,
      },
      {
        id: "stage-1",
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
        id: "stage-1",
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

test("isValidSlotCombination and canAddSlot enforce portrait/landscape limits and Scheme 1 coexistence", () => {
  // Portrait rules: max 3 apps (1x+1x+1x, 2x+1x+1x valid), max 2 when 2x+2x
  assert.equal(
    isValidSlotCombination([
      { space: 1, landscape: false },
      { space: 1, landscape: false },
      { space: 1, landscape: false },
    ]),
    true,
  );
  assert.equal(
    isValidSlotCombination([
      { space: 2, landscape: false },
      { space: 1, landscape: false },
      { space: 1, landscape: false },
    ]),
    true,
  );
  assert.equal(
    isValidSlotCombination([
      { space: 2, landscape: false },
      { space: 2, landscape: false },
    ]),
    true,
  );
  assert.equal(
    isValidSlotCombination([
      { space: 2, landscape: false },
      { space: 2, landscape: false },
      { space: 1, landscape: false },
    ]),
    false,
  );

  // Scheme 1: 1x portrait + 1 landscape allowed; 2x + landscape or 2 portrait + 1 landscape rejected
  assert.equal(
    isValidSlotCombination([
      { space: 1, landscape: false },
      { space: 1, landscape: true },
    ]),
    true,
  );
  assert.equal(
    isValidSlotCombination([
      { space: 2, landscape: false },
      { space: 1, landscape: true },
    ]),
    false,
  );
  assert.equal(
    isValidSlotCombination([
      { space: 1, landscape: false },
      { space: 1, landscape: false },
      { space: 1, landscape: true },
    ]),
    false,
  );

  // Dual simultaneous landscape allowed; 3 landscape rejected
  assert.equal(
    isValidSlotCombination([
      { space: 1, landscape: true },
      { space: 1, landscape: true },
    ]),
    true,
  );
  assert.equal(
    canAddSlot(
      [
        { space: 1, landscape: true },
        { space: 1, landscape: true },
      ],
      { space: 1, landscape: true },
    ),
    false,
  );
  assert.equal(
    getMaxAllowedSlots([
      { space: 2, landscape: false },
      { space: 1, landscape: false },
    ]),
    3,
  );
  assert.equal(
    getMaxAllowedSlots([{ space: 1, landscape: true }]),
    2,
  );
});

test("computeStageLayout handles dual stacked landscape at full width, 1x+landscape side-by-side, and immersive mode", () => {
  // Dual stacked landscape must occupy full wrapper width in column layout
  const dualLand = computeStageLayout({
    wrapperWidth: 1400,
    wrapperHeight: 820,
    slots: [
      { id: "stage-0", space: 1, landscape: true, isFullscreen: false, videoWidth: 1280, videoHeight: 720 },
      { id: "stage-1", space: 1, landscape: true, isFullscreen: false, videoWidth: 1280, videoHeight: 720 },
    ],
  });
  assert.equal(dualLand.layoutDirection, "column");
  assert.equal(dualLand.showAddTile, false);
  assert.equal(dualLand.slots[0].slotWidth, 1400);
  assert.equal(dualLand.slots[1].slotWidth, 1400);
  assert.ok(dualLand.slots[0].slotHeight + dualLand.slots[1].slotHeight <= 820);

  // Scheme 1: 1x portrait + 1 landscape side-by-side row without showing "+" tile
  const mixed = computeStageLayout({
    wrapperWidth: 1400,
    wrapperHeight: 820,
    slots: [
      { id: "stage-0", space: 1, landscape: false, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
      { id: "stage-1", space: 1, landscape: true, isFullscreen: false, videoWidth: 1280, videoHeight: 720 },
    ],
  });
  assert.equal(mixed.layoutDirection, "row");
  assert.equal(mixed.showAddTile, false);
  assert.ok(mixed.slots[0].slotWidth + mixed.slots[1].slotWidth < 1400);

  // 2x + 1x still shows Add Tile because 2x + 1x + 1x fits
  const twoPlusOne = computeStageLayout({
    wrapperWidth: 1400,
    wrapperHeight: 820,
    slots: [
      { id: "stage-0", space: 2, landscape: false, isFullscreen: false, videoWidth: 800, videoHeight: 1280 },
      { id: "stage-1", space: 1, landscape: false, isFullscreen: false, videoWidth: 576, videoHeight: 1280 },
    ],
  });
  assert.equal(twoPlusOne.showAddTile, true);

  // Immersive full-bleed hides chrome height (no toolbar/drag bar/add-tile/border)
  const immersive = computeStageLayout({
    wrapperWidth: 1280,
    wrapperHeight: 720,
    immersive: true,
    slots: [
      { id: "stage-0", space: 1, landscape: true, isFullscreen: false, videoWidth: 1280, videoHeight: 720 },
    ],
  });
  assert.equal(immersive.showAddTile, false);
  assert.equal(immersive.slots[0].slotWidth, 1280);
  assert.equal(immersive.slots[0].slotHeight, 720);
});

test("pickSlotToReplace protects pinned slots and blocks replacement when all 3 slots are pinned", () => {
  const s0 = { id: "stage-0", isFocused: true, isPinned: true };
  const s1 = { id: "stage-1", isFocused: false, isPinned: false };
  const s2 = { id: "stage-2", isFocused: false, isPinned: true };

  // Skips focused pinned slot s0 and selects unpinned s1
  assert.equal(pickSlotToReplace([s0, s1, s2]), s1);

  // Focus on unpinned slot -> selects focused unpinned slot
  const f1 = { id: "stage-1", isFocused: true, isPinned: false };
  const f2 = { id: "stage-2", isFocused: false, isPinned: false };
  assert.equal(pickSlotToReplace([s0, f1, f2]), f1);

  // All 3 slots pinned -> returns null to block launching a new app
  assert.equal(
    pickSlotToReplace([
      { id: "stage-0", isFocused: true, isPinned: true },
      { id: "stage-1", isFocused: false, isPinned: true },
      { id: "stage-2", isFocused: false, isPinned: true },
    ]),
    null,
  );
});

test("resolveEffectiveLargeScreen enforces home-screen exclusion, per-app overrides, and wide/always/off policy", () => {
  // Home screen mirror never enables largeScreen
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "@castman/home",
      homeTarget: "@castman/home",
      policy: "always",
      perAppOverride: true,
      landscape: true,
      space: 2,
      isFullscreen: true,
    }),
    false,
  );

  // "wide" policy enables sw600dp automatically for landscape, 2x span, or fullscreen
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "com.autonavi.minimap",
      homeTarget: "@castman/home",
      policy: "wide",
      landscape: false,
      space: 1,
      isFullscreen: false,
    }),
    false,
  );
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "com.autonavi.minimap",
      homeTarget: "@castman/home",
      policy: "wide",
      landscape: true,
      space: 1,
      isFullscreen: false,
    }),
    true,
  );
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "com.tencent.mm",
      homeTarget: "@castman/home",
      policy: "wide",
      landscape: false,
      space: 2,
      isFullscreen: false,
    }),
    true,
  );
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "tv.danmaku.bili",
      homeTarget: "@castman/home",
      policy: "wide",
      landscape: false,
      space: 1,
      isFullscreen: true,
    }),
    true,
  );

  // Per-app override wins over global policy
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "com.tencent.mm",
      homeTarget: "@castman/home",
      policy: "off",
      perAppOverride: true,
      landscape: false,
      space: 1,
      isFullscreen: false,
    }),
    true,
  );
  assert.equal(
    resolveEffectiveLargeScreen({
      packageName: "com.autonavi.minimap",
      homeTarget: "@castman/home",
      policy: "always",
      perAppOverride: false,
      landscape: true,
      space: 2,
      isFullscreen: true,
    }),
    false,
  );
});

test("computeVirtualDisplayDpi scales appropriately for phone vs sw600dp large-screen mode", () => {
  assert.equal(computeVirtualDisplayDpi(576, 1280, false), 240);
  assert.equal(computeVirtualDisplayDpi(1280, 720, false), 300);
  assert.equal(computeVirtualDisplayDpi(1280, 720, true), 186);
  assert.ok((720 * 160) / computeVirtualDisplayDpi(1280, 720, true) >= 600);
});

test("immersive mode fills the viewport when the stream rotates independently of the slot", () => {
  const slot = { id: "stage-0", space: 1, landscape: false, isFullscreen: false, videoWidth: 2400, videoHeight: 1080 } as const;
  for (const slots of [[slot], [{ ...slot, isFullscreen: true }, { ...slot, id: "stage-1" }]]) {
    const layout = computeStageLayout({ wrapperWidth: 1920, wrapperHeight: 1080, immersive: true, slots });
    assert.deepEqual(layout.slots.filter(s => s.visible), [{
      id: slot.id, visible: true, slotWidth: 1920, slotHeight: 1080, screenWidth: 1920, screenHeight: 1080,
    }]);
  }
});

test("app size falls back for this launch only and respects full layouts", () => {
  const small = { space: 1, landscape: false } as const;
  const wide = { space: 2, landscape: false } as const;
  const landscape = { space: 1, landscape: true } as const;
  assert.deepEqual(resolveAppSize([]), small);
  assert.deepEqual(resolveAppSize([wide], "landscape"), small);
  assert.deepEqual(resolveAppSize([small], "landscape"), landscape);
  assert.deepEqual(resolveAppSize([wide, small], "2x"), small);
  assert.deepEqual(resolveAppSize([wide], "2x"), wide);
  assert.equal(resolveAppSize([wide, wide], "2x"), null);
});

test("ES8 window changes preserve video aspect and reclaim dock space", () => {
  const slots = [{
    id: "main", space: 1 as const, landscape: true, isFullscreen: false,
    videoWidth: 1920, videoHeight: 1080,
  }];
  for (const [width, height] of [[1152, 956], [1920, 1016], [1152, 956]]) {
    const wrapperWidth = width - 92 - 6 - 8;
    const wrapperHeight = height - 8;
    const [normal] = computeStageLayout({
      wrapperWidth, wrapperHeight, slots, toolbarHeight: 72, addReservePx: 0,
    }).slots;
    assert.ok(normal.slotWidth <= wrapperWidth && normal.slotHeight <= wrapperHeight);
    // The shared layout floors the scaled height before rounding the width.
    assert.ok(Math.min(wrapperWidth - normal.slotWidth, wrapperHeight - normal.slotHeight) <= 1);
    assert.ok(Math.abs(normal.screenWidth * 9 / 16 - normal.screenHeight) <= 1);
    const [flush] = computeStageLayout({
      wrapperWidth: width, wrapperHeight: height, slots, immersive: true,
    }).slots;
    assert.deepEqual([flush.screenWidth, flush.screenHeight], [width, height]);
  }
});

test("launcher keeps running slots active without resuming covered slots", () => {
  for (const view of ["stage", "launcher"] as const) {
    assert.equal(shouldKeepSlotActive(view, false), true);
    assert.equal(shouldKeepSlotActive(view, true), false);
  }
  assert.equal(shouldKeepSlotActive("dlna", false), false);
});
