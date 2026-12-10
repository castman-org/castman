export const SLOT_TOOLBAR_HEIGHT = 52;
export const SLOT_BORDER_PX = 4; // 2px border on each side
export const SLOT_GAP_PX = 16;
export const DEFAULT_PORTRAIT_ASPECT = 9 / 20; // 0.45, standard 20:9 phone ratio (e.g. 576x1280)

export interface SlotLayoutInput {
  id: string;
  space: 1 | 2;
  isFullscreen: boolean;
  videoWidth: number;
  videoHeight: number;
  /** True while awaiting Android to deliver a newly requested fullscreen frame */
  preferFillContainer?: boolean;
}

export interface SlotLayoutResult {
  id: string;
  visible: boolean;
  slotWidth: number;
  slotHeight: number;
  screenWidth: number;
  screenHeight: number;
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
