export const SLOT_TOOLBAR_HEIGHT = 44;
export const SLOT_DRAG_BAR_HEIGHT = 20;
export const SLOT_BORDER_PX = 3; // 1.5px border on each side
export const SLOT_GAP_PX = 14;
export const ADD_TILE_RESERVE_PX = 82;
export const PORTRAIT_UNIT_BUDGET = 4;
export const DEFAULT_PORTRAIT_ASPECT = 9 / 20; // 0.45, standard 20:9 phone ratio (e.g. 576x1280)
export const DEFAULT_LANDSCAPE_ASPECT = 16 / 9;

export interface SlotLayoutInput {
  id: string;
  space: 1 | 2;
  landscape?: boolean;
  isFullscreen: boolean;
  videoWidth: number;
  videoHeight: number;
  /** True while awaiting Android to deliver a newly requested fullscreen frame */
  preferFillContainer?: boolean;
}

export interface StageSlotLayoutInput extends SlotLayoutInput {
  landscape?: boolean;
}

export interface SlotLayoutResult {
  id: string;
  visible: boolean;
  slotWidth: number;
  slotHeight: number;
  screenWidth: number;
  screenHeight: number;
}

export interface StageLayoutResult {
  layoutDirection: "row" | "column";
  showAddTile: boolean;
  slots: SlotLayoutResult[];
}

export function getPortraitUnits(slot: {
  space: 1 | 2;
  landscape?: boolean;
}): number {
  return slot.landscape ? 0 : slot.space;
}

export function isValidSlotCombination(
  slots: ReadonlyArray<{ space: 1 | 2; landscape?: boolean }>,
): boolean {
  if (slots.length === 0) return true;
  const landscapeCount = slots.filter((s) => Boolean(s.landscape)).length;
  const portraitSlots = slots.filter((s) => !s.landscape);

  if (landscapeCount === 0) {
    const portraitUnits = portraitSlots.reduce((sum, s) => sum + s.space, 0);
    return portraitSlots.length <= 3 && portraitUnits <= PORTRAIT_UNIT_BUDGET;
  }
  if (portraitSlots.length === 0) {
    return landscapeCount <= 2;
  }
  // Scheme 1: allow at most 1x portrait + 1 landscape side-by-side
  return (
    landscapeCount === 1 &&
    portraitSlots.length === 1 &&
    portraitSlots[0].space === 1
  );
}

export function canAddSlot(
  slots: ReadonlyArray<{ space: 1 | 2; landscape?: boolean }>,
  nextSlot: { space?: 1 | 2; landscape?: boolean } = {
    space: 1,
    landscape: false,
  },
): boolean {
  return isValidSlotCombination([
    ...slots,
    {
      space: nextSlot.space ?? 1,
      landscape: Boolean(nextSlot.landscape),
    },
  ]);
}

export function getMaxAllowedSlots(
  slots: ReadonlyArray<{ space: 1 | 2; landscape?: boolean }>,
): number {
  const landscapeCount = slots.filter((s) => Boolean(s.landscape)).length;
  if (landscapeCount > 0) return 2;
  const has2x = slots.some((s) => s.space === 2);
  if (!has2x) return 3;
  const twoXCount = slots.filter((s) => s.space === 2).length;
  return twoXCount >= 2 ? 2 : 3;
}

export interface EvictableSlotCandidate {
  isFocused: boolean;
  isPinned: boolean;
}

/**
 * Selects which active slot should be evicted when opening a new app at capacity.
 * Pinned slots are never evicted; returns `null` when every active slot is pinned.
 */
export function pickSlotToReplace<T extends EvictableSlotCandidate>(
  activeSlots: ReadonlyArray<T>,
): T | null {
  const focusedUnpinned = activeSlots.find((s) => s.isFocused && !s.isPinned);
  if (focusedUnpinned) return focusedUnpinned;
  for (let i = activeSlots.length - 1; i >= 0; i--) {
    if (!activeSlots[i].isPinned) return activeSlots[i];
  }
  return null;
}

/**
 * Stage layout engine supporting:
 * - Portrait multi-screen: `1x+1x+1x`, `2x+1x+1x`, `2x+2x`
 * - Coexistence Scheme 1: `1x portrait + 1 landscape` side-by-side (`row`)
 * - Dual simultaneous landscape windows stacked top-to-bottom (`column`, full width)
 * - Fullscreen / single-slot focus & immersive full-bleed mode
 */
export function computeStageLayout(params: {
  wrapperWidth: number;
  wrapperHeight: number;
  slots: readonly StageSlotLayoutInput[];
  toolbarHeight?: number;
  dragBarHeight?: number;
  borderPx?: number;
  gapPx?: number;
  addReservePx?: number;
  singleFocusMode?: boolean;
  immersive?: boolean;
}): StageLayoutResult {
  const {
    wrapperWidth,
    wrapperHeight,
    slots,
    toolbarHeight = SLOT_TOOLBAR_HEIGHT,
    dragBarHeight = SLOT_DRAG_BAR_HEIGHT,
    borderPx = SLOT_BORDER_PX,
    gapPx = SLOT_GAP_PX,
    addReservePx = ADD_TILE_RESERVE_PX,
    singleFocusMode = false,
    immersive = false,
  } = params;

  if (slots.length === 0) {
    return {
      layoutDirection: "row",
      showAddTile: !immersive,
      slots: [],
    };
  }

  const safeWrapperW = Math.max(240, Math.floor(wrapperWidth));
  const safeWrapperH = Math.max(240, Math.floor(wrapperHeight));
  const effectiveBorder = immersive ? 0 : borderPx;
  const effectiveGap = immersive ? 6 : gapPx;

  const fullSlot =
    slots.find((s) => s.isFullscreen) ??
    ((singleFocusMode || immersive) && slots.length === 1 ? slots[0] : undefined);

  const effectiveDragBar =
    !immersive && !fullSlot && slots.length > 1 ? dragBarHeight : 0;
  const effectiveToolbar = immersive ? 0 : toolbarHeight;
  const chromeHeight = effectiveToolbar + effectiveDragBar;

  const maxScreenW = Math.max(160, safeWrapperW - effectiveBorder);
  const maxScreenH = Math.max(140, safeWrapperH - chromeHeight - effectiveBorder);

  if (fullSlot) {
    return {
      layoutDirection: "row",
      showAddTile: false,
      slots: slots.map((s) => {
        if (s !== fullSlot) {
          return {
            id: s.id,
            visible: false,
            slotWidth: 0,
            slotHeight: 0,
            screenWidth: 0,
            screenHeight: 0,
          };
        }
        if (
          s.preferFillContainer ||
          immersive ||
          s.videoWidth <= 0 ||
          s.videoHeight <= 0
        ) {
          return {
            id: s.id,
            visible: true,
            slotWidth: maxScreenW + effectiveBorder,
            slotHeight: maxScreenH + chromeHeight + effectiveBorder,
            screenWidth: maxScreenW,
            screenHeight: maxScreenH,
          };
        }

        const aspect =
          s.videoWidth > 0 && s.videoHeight > 0
            ? s.videoWidth / s.videoHeight
            : s.landscape
              ? DEFAULT_LANDSCAPE_ASPECT
              : DEFAULT_PORTRAIT_ASPECT * s.space;
        let screenW: number;
        let screenH: number;
        if (maxScreenW / maxScreenH > aspect) {
          screenH = maxScreenH;
          screenW = Math.min(maxScreenW, Math.round(screenH * aspect));
        } else {
          screenW = maxScreenW;
          screenH = Math.min(maxScreenH, Math.round(screenW / aspect));
        }
        return {
          id: s.id,
          visible: true,
          slotWidth: screenW + effectiveBorder,
          slotHeight: screenH + chromeHeight + effectiveBorder,
          screenWidth: screenW,
          screenHeight: screenH,
        };
      }),
    };
  }

  // Dual simultaneous landscape windows: stacked top-to-bottom at full width
  if (slots.length === 2 && slots.every((s) => Boolean(s.landscape))) {
    const perSlotH = Math.floor((safeWrapperH - effectiveGap) / 2);
    const screenW = maxScreenW;
    const screenH = Math.max(100, perSlotH - chromeHeight - effectiveBorder);
    return {
      layoutDirection: "column",
      showAddTile: false,
      slots: slots.map((s) => ({
        id: s.id,
        visible: true,
        slotWidth: safeWrapperW,
        slotHeight: screenH + chromeHeight + effectiveBorder,
        screenWidth: screenW,
        screenHeight: screenH,
      })),
    };
  }

  const canAddAnother =
    !immersive &&
    (canAddSlot(slots, { space: 1, landscape: false }) ||
      canAddSlot(slots, { space: 1, landscape: true }));
  const reserveW = canAddAnother ? addReservePx : 0;

  const availTotalScreenW = Math.max(
    160,
    safeWrapperW -
      reserveW -
      (slots.length - 1) * effectiveGap -
      slots.length * effectiveBorder,
  );

  const aspects = slots.map((s) =>
    s.videoWidth > 0 && s.videoHeight > 0
      ? s.videoWidth / s.videoHeight
      : s.landscape
        ? DEFAULT_LANDSCAPE_ASPECT
        : DEFAULT_PORTRAIT_ASPECT * s.space,
  );

  const idealScreenWidths = aspects.map((a) => maxScreenH * a);
  const sumIdealW = idealScreenWidths.reduce((acc, w) => acc + w, 0);
  const scale = sumIdealW > availTotalScreenW ? availTotalScreenW / sumIdealW : 1;

  const baseScreenH = Math.max(120, Math.floor(maxScreenH * scale));
  const screenWidths = aspects.map((a) =>
    Math.max(96, Math.round(baseScreenH * a)),
  );

  let totalW = screenWidths.reduce((acc, w) => acc + w, 0);
  while (totalW > availTotalScreenW) {
    let maxIdx = 0;
    for (let i = 1; i < screenWidths.length; i++) {
      if (screenWidths[i] > screenWidths[maxIdx]) maxIdx = i;
    }
    if (screenWidths[maxIdx] <= 96) break;
    screenWidths[maxIdx] -= 1;
    totalW -= 1;
  }

  return {
    layoutDirection: "row",
    showAddTile: canAddAnother,
    slots: slots.map((s, idx) => {
      const screenW = screenWidths[idx];
      const aspect = aspects[idx];
      const screenH = Math.min(
        maxScreenH,
        Math.max(120, Math.round(screenW / aspect)),
      );
      return {
        id: s.id,
        visible: true,
        slotWidth: screenW + effectiveBorder,
        slotHeight: screenH + chromeHeight + effectiveBorder,
        screenWidth: screenW,
        screenHeight: screenH,
      };
    }),
  };
}

/**
 * Computes 16px-aligned H.264 encoder dimensions matching the target CSS screen box
 * with minimal aspect-ratio drift. Always scales proportionally to `maxEdge` so even
 * dpr=1 / shorter car split-screen viewports keep exact aspect ratio and crisp HD
 * resolution without one-axis min-width clamping distortion.
 */
export function computeAlignedRequestSize(
  cssWidth: number,
  cssHeight: number,
  dpr = 1,
  maxEdge = 1280,
): { width: number; height: number } {
  const safeDpr = Math.max(1, Math.min(dpr || 1, 2));
  const rawW = Math.max(1, cssWidth) * safeDpr;
  const rawH = Math.max(1, cssHeight) * safeDpr;
  const scale = maxEdge / Math.max(rawW, rawH, 1);
  const scaledW = rawW * scale;
  const scaledH = rawH * scale;

  const align16 = (v: number): number => {
    const rounded = Math.round(v / 16) * 16;
    return Math.max(320, Math.min(maxEdge, rounded));
  };

  return {
    width: align16(scaledW),
    height: align16(scaledH),
  };
}

export type LargeScreenPolicy = "off" | "wide" | "always";

export function resolveEffectiveLargeScreen(params: {
  packageName: string;
  homeTarget: string;
  policy: LargeScreenPolicy;
  perAppOverride?: boolean;
  landscape: boolean;
  space: 1 | 2;
  isFullscreen: boolean;
}): boolean {
  if (!params.packageName || params.packageName === params.homeTarget) {
    return false;
  }
  if (typeof params.perAppOverride === "boolean") {
    return params.perAppOverride;
  }
  if (params.policy === "off") return false;
  if (params.policy === "always") return true;
  return params.landscape || params.space === 2 || params.isFullscreen;
}

export function computeVirtualDisplayDpi(
  width: number,
  height: number,
  largeScreen: boolean,
): number {
  const shortEdge = Math.min(width, height);
  const divisor = largeScreen ? 3.875 : 2.4;
  return Math.max(160, Math.min(320, Math.round(shortEdge / divisor)));
}

/**
 * Computes exact CSS outer slot dimensions and inner screenWrap dimensions for all active
 * display slots so every slot's video canvas matches its decoded frame aspect ratio with
 * zero left/right or top/bottom black bars.
 */
export function computeSlotLayouts(params: {
  wrapperWidth: number;
  wrapperHeight: number;
  slots: readonly SlotLayoutInput[];
  toolbarHeight?: number;
  borderPx?: number;
  gapPx?: number;
}): SlotLayoutResult[] {
  const {
    wrapperWidth,
    wrapperHeight,
    slots,
    toolbarHeight = SLOT_TOOLBAR_HEIGHT,
    borderPx = SLOT_BORDER_PX,
    gapPx = SLOT_GAP_PX,
  } = params;

  if (slots.length === 0) return [];

  const safeWrapperW = Math.max(240, Math.floor(wrapperWidth));
  const safeWrapperH = Math.max(240, Math.floor(wrapperHeight));
  const maxScreenW = Math.max(160, safeWrapperW - borderPx);
  const maxScreenH = Math.max(160, safeWrapperH - toolbarHeight - borderPx);

  const fullSlot = slots.find((s) => s.isFullscreen);
  if (fullSlot) {
    return slots.map((s) => {
      if (s !== fullSlot) {
        return {
          id: s.id,
          visible: false,
          slotWidth: 0,
          slotHeight: 0,
          screenWidth: 0,
          screenHeight: 0,
        };
      }

      if (s.preferFillContainer || s.videoWidth <= 0 || s.videoHeight <= 0) {
        return {
          id: s.id,
          visible: true,
          slotWidth: maxScreenW + borderPx,
          slotHeight: maxScreenH + toolbarHeight + borderPx,
          screenWidth: maxScreenW,
          screenHeight: maxScreenH,
        };
      }

      const aspect = s.videoWidth / s.videoHeight;
      let screenW: number;
      let screenH: number;
      if (maxScreenW / maxScreenH > aspect) {
        screenH = maxScreenH;
        screenW = Math.min(maxScreenW, Math.round(screenH * aspect));
      } else {
        screenW = maxScreenW;
        screenH = Math.min(maxScreenH, Math.round(screenW / aspect));
      }

      return {
        id: s.id,
        visible: true,
        slotWidth: screenW + borderPx,
        slotHeight: screenH + toolbarHeight + borderPx,
        screenWidth: screenW,
        screenHeight: screenH,
      };
    });
  }

  const availTotalScreenW = Math.max(
    160,
    safeWrapperW - (slots.length - 1) * gapPx - slots.length * borderPx,
  );

  const aspects = slots.map((s) =>
    s.videoWidth > 0 && s.videoHeight > 0
      ? s.videoWidth / s.videoHeight
      : DEFAULT_PORTRAIT_ASPECT * s.space,
  );

  const idealScreenWidths = aspects.map((a) => maxScreenH * a);
  const sumIdealW = idealScreenWidths.reduce((acc, w) => acc + w, 0);
  const scale = sumIdealW > availTotalScreenW ? availTotalScreenW / sumIdealW : 1;

  const baseScreenH = Math.max(120, Math.floor(maxScreenH * scale));
  const screenWidths = aspects.map((a) => Math.max(100, Math.round(baseScreenH * a)));

  // Guard against 1-2px rounding overflow across multiple slots
  let totalW = screenWidths.reduce((acc, w) => acc + w, 0);
  while (totalW > availTotalScreenW) {
    let maxIdx = 0;
    for (let i = 1; i < screenWidths.length; i++) {
      if (screenWidths[i] > screenWidths[maxIdx]) maxIdx = i;
    }
    if (screenWidths[maxIdx] <= 100) break;
    screenWidths[maxIdx] -= 1;
    totalW -= 1;
  }

  return slots.map((s, idx) => {
    const screenW = screenWidths[idx];
    const aspect = aspects[idx];
    const screenH = Math.min(maxScreenH, Math.max(120, Math.round(screenW / aspect)));
    return {
      id: s.id,
      visible: true,
      slotWidth: screenW + borderPx,
      slotHeight: screenH + toolbarHeight + borderPx,
      screenWidth: screenW,
      screenHeight: screenH,
    };
  });
}

export type AppSize = "1x" | "2x" | "landscape";

export function resolveAppSize(
  active: Parameters<typeof canAddSlot>[0],
  preferred: AppSize = "1x",
) {
  const portrait = { space: 1, landscape: false } as const;
  const wanted = { space: preferred === "2x" ? 2 : 1, landscape: preferred === "landscape" } as const;
  if (canAddSlot(active, wanted)) return wanted;
  return canAddSlot(active, portrait) ? portrait : null;
}

// Launcher and tab visibility affect local presentation only. Suspending
// slots would release Android audio capture and detach video apps.
export function shouldKeepSlotActive(
  view: "launcher" | "stage" | "dlna",
  coveredByFullscreenSlot: boolean,
): boolean {
  return view !== "dlna" && !coveredByFullscreenSlot;
}
