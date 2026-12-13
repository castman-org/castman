import {
  VIDEO_FLAG_CODEC_CONFIG,
  VIDEO_FLAG_KEYFRAME,
  type QualityPreset,
  type StageId,
  type StreamSlotQualityTarget,
  type WifiBand,
} from "@niocast/shared";

import { StaticContentProbe } from "./staticContent.ts";

export type PacingMode = "interactive" | "smooth" | "cinema";

export interface VideoDecoderMetrics {
  staticContent?: boolean;
  actualDecodedFps: number;
  decodeQueueSize: number;
  droppedByBacklog: number;
  bufferMs: number;
  mode: PacingMode;
  keyFrameRequests: number;
  decoderErrors: number;
  isHardwareAccelerated: boolean;
  codec: string;
  jitterMs: number;
}

export interface VideoDecoderCallbacks {
  onFrameRendered?: () => void;
  onFirstFrame?: (width: number, height: number) => void;
  onResolutionChange?: (width: number, height: number) => void;
  onNeedKeyFrame?: () => void;
  onError?: (err: string) => void;
  onBufferTargetChange?: (bufferMs: number, mode: PacingMode) => void;
}

const DEFAULT_CODEC = "avc1.64002a";
const PROBE_FALLBACK_CODECS = [
  "avc1.64002a",
  "avc1.640029",
  "avc1.4d4028",
  "avc1.42e01f",
] as const;

const INTERACTIVE_HOLD_MS = 1_800;
const CINEMA_IDLE_THRESHOLD_MS = 3_000;
const CINEMA_JITTER_THRESHOLD_MS = 15;
const SMOOTH_RAMP_MS = 250;
const MAX_PREDECODE_QUEUE = 24;
const CLOCK_SKEW_WINDOW_SEC = 20;
const CLOCK_SKEW_SLEW_MS_PER_SEC = 0.2; // ~0.02%/s absorbs 20-100 ppm crystal drift

function hex2(n: number): string {
  return (n & 0xff).toString(16).padStart(2, "0");
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Scans H.264 Annex-B byte stream and returns NAL unit types (5-bit nal_unit_type).
 */
export function scanH264NalTypes(data: Uint8Array): number[] {
  const types: number[] = [];
  const len = data.length;
  let i = 0;
  while (i + 3 < len) {
    let startCodeLen = 0;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      startCodeLen = 3;
    } else if (
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      startCodeLen = 4;
    }
    if (startCodeLen > 0) {
      const idx = i + startCodeLen;
      if (idx < len) {
        types.push(data[idx] & 0x1f);
      }
      i += startCodeLen;
    } else {
      i += 1;
    }
  }
  if (types.length === 0 && len > 0) {
    types.push(data[0] & 0x1f);
  }
  return types;
}

/**
 * Extracts exact RFC 6381 `avc1.PPCCLL` codec string from an Annex-B buffer containing an SPS NAL (type 7).
 */
export function extractAvcCodecFromSps(data: Uint8Array): string | null {
  const len = data.length;
  let i = 0;
  while (i < len) {
    let nalStart = -1;
    if (i + 3 < len && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      nalStart = i + 3;
      i = nalStart;
    } else if (
      i + 4 < len &&
      data[i] === 0 &&
      data[i + 1] === 0 &&
      data[i + 2] === 0 &&
      data[i + 3] === 1
    ) {
      nalStart = i + 4;
      i = nalStart;
    } else if (i === 0 && (data[0] & 0x1f) === 7 && len >= 4) {
      nalStart = 0;
      i = 1;
    } else {
      i += 1;
      continue;
    }

    if (nalStart >= 0 && nalStart + 3 < len && (data[nalStart] & 0x1f) === 7) {
      const profileIdc = data[nalStart + 1];
      const constraintFlags = data[nalStart + 2];
      const levelIdc = data[nalStart + 3];
      return `avc1.${hex2(profileIdc)}${hex2(constraintFlags)}${hex2(levelIdc)}`;
    }
  }
  return null;
}

export function ensureAnnexBStartCode(data: Uint8Array): Uint8Array {
  if (
    (data.length >= 4 &&
      data[0] === 0 &&
      data[1] === 0 &&
      data[2] === 0 &&
      data[3] === 1) ||
    (data.length >= 3 && data[0] === 0 && data[1] === 0 && data[2] === 1)
  ) {
    return data;
  }
  const out = new Uint8Array(4 + data.length);
  out[3] = 1;
  out.set(data, 4);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Dynamic IDR request throttle for car-hotspot LAN: `clamp(round(rttMs * 3), 250, 600)` ms.
 */
export function computeIdrThrottleMs(rttMs: number): number {
  const safeRtt = Number.isFinite(rttMs) && rttMs > 0 ? rttMs : 20;
  return clamp(Math.round(safeRtt * 3), 250, 600);
}

const AVC_CODEC_RE = /^avc1\.([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

/**
 * Returns true only when `VideoDecoder` actually needs to be reconfigured for a stream SPS.
 * An already-configured higher-level decoder of the same AVC profile (e.g. `avc1.64002a`
 * High L4.2 vs `avc1.640029` High L4.1) decodes lower levels natively without wiping references.
 */
export function shouldReconfigureAvcCodec(
  currentCodec: string,
  spsCodec: string,
): boolean {
  const curNorm = currentCodec.trim().toLowerCase();
  const nextNorm = spsCodec.trim().toLowerCase();
  if (!nextNorm || curNorm === nextNorm) return false;
  const curMatch = AVC_CODEC_RE.exec(curNorm);
  const nextMatch = AVC_CODEC_RE.exec(nextNorm);
  if (curMatch && nextMatch && curMatch[1] === nextMatch[1]) {
    const curLevel = Number.parseInt(curMatch[3], 16);
    const nextLevel = Number.parseInt(nextMatch[3], 16);
    if (curLevel >= nextLevel) {
      return false;
    }
  }
  return true;
}

/**
 * Formats the top-bar metrics badge without masking `0fps` decoder stalls with `maxFps`.
 */
export function formatMetricsBadgeText(
  rttMs: number,
  decodedFps: number,
  hasActiveSlot: boolean,
): string {
  const safeRtt = Number.isFinite(rttMs) ? Math.max(0, Math.round(rttMs)) : 0;
  if (!hasActiveSlot) return `${safeRtt}ms`;
  const safeFps = Number.isFinite(decodedFps) ? Math.max(0, Math.round(decodedFps)) : 0;
  return `${safeRtt}ms · ${safeFps}fps`;
}

export interface MultiSlotBudgetInput {
  aggregateBitrateBps: number;
  maxFps: 24 | 30 | 60;
  activeSlots: ReadonlyArray<{ stageId: StageId; isFocused: boolean }>;
}

const MIN_SLOT_BITRATE_BPS = 600_000;

/**
 * Distributes aggregate car-hotspot bitrate & FPS budget across 1..3 active slots
 * with focus weighting (never emits 45 fps; floor 600 kbps per slot):
 * - 1 slot: 100% @ maxFps
 * - 2 slots: 60% focused @ maxFps + 40% unfocused @ min(maxFps, 30)
 * - 3 slots: 50% focused @ maxFps + 25%/25% unfocused @ min(maxFps, 30)
 */
export function allocateMultiSlotBudgets(
  params: MultiSlotBudgetInput,
): StreamSlotQualityTarget[] {
  const slots = params.activeSlots;
  if (slots.length === 0) return [];

  const agg = Math.max(MIN_SLOT_BITRATE_BPS, Math.round(params.aggregateBitrateBps));
  const focusedFps = params.maxFps;
  const unfocusedFps: 24 | 30 = focusedFps >= 30 ? 30 : 24;

  if (slots.length === 1) {
    return [
      {
        stageId: slots[0].stageId,
        bitrateBps: agg,
        maxFps: focusedFps,
      },
    ];
  }

  let focusedIdx = slots.findIndex((s) => s.isFocused);
  if (focusedIdx < 0) focusedIdx = 0;

  const focusedWeight = slots.length === 2 ? 0.6 : 0.5;
  const unfocusedWeight =
    slots.length === 2 ? 0.4 : (1 - focusedWeight) / (slots.length - 1);

  return slots.map((slot, idx) => {
    const isFocus = idx === focusedIdx;
    const weight = isFocus ? focusedWeight : unfocusedWeight;
    return {
      stageId: slot.stageId,
      bitrateBps: Math.max(MIN_SLOT_BITRATE_BPS, Math.round(agg * weight)),
      maxFps: isFocus ? focusedFps : unfocusedFps,
    };
  });
}

export interface HotspotAbrInput {
  preset: QualityPreset;
  rttMs: number;
  peakRttMs?: number;
  activeSlots: ReadonlyArray<{ stageId: StageId; isFocused: boolean }>;
  droppedFramesRecent?: number;
  assemblerGapsRecent?: number;
  assemblerExpiredRecent?: number;
  senderBufferedBytes?: number;
  senderDropsRecent?: number;
  thermalStatus?: number;
  lowActivity?: boolean;
  wifiBand?: WifiBand;
  nowMs?: number;
}

export interface HotspotAbrDecision {
  aggregateBitrateBps: number;
  targetBitrateBps: number;
  maxFps: 24 | 30 | 60;
  slots: StreamSlotQualityTarget[];
  congested: boolean;
}

export const HOTSPOT_ABR_MIN_BPS = 1_200_000;
export const HOTSPOT_ABR_START_BPS = 5_000_000;
export const HOTSPOT_ABR_MAX_BPS = 6_500_000;
export const HOTSPOT_ABR_24G_MAX_BPS = 4_500_000;
export const HOTSPOT_ABR_ADDITIVE_STEP_BPS = 350_000;
export const HOTSPOT_ABR_MULTIPLICATIVE_FACTOR = 0.78;
export const HOTSPOT_ABR_FPS_HYSTERESIS_MS = 10_000;

/**
 * Car-hotspot AIMD ABR controller (24 / 30 / 60 fps only, zero 45 fps, zero TURN tiers):
 * - Presets:
 *   - `saver`: 1.5 Mbps @ 30 fps
 *   - `balanced`: 3.5 Mbps @ 60 fps
 *   - `hd`: 8.0 Mbps @ 60 fps
 *   - `auto`: starts 5.0 Mbps @ 60 fps, bounds 1.2–6.5 Mbps (4.5 Mbps cap on 2.4 GHz),
 *     multiplicative decrease (0.78×) on RTT/loss/backlog/sender pressure,
 *     additive increase (+350 kbps) after 3 clean 1s ticks,
 *     thermal throttling cap (status >= 2), 10 s FPS upward hysteresis.
 */
export class HotspotAbrController {
  private currentAggregateBps = HOTSPOT_ABR_START_BPS;
  private currentMaxFps: 24 | 30 | 60 = 60;
  private cleanTicks = 0;
  private lastFpsChangeMs = 0;

  reset(): void {
    this.currentAggregateBps = HOTSPOT_ABR_START_BPS;
    this.currentMaxFps = 60;
    this.cleanTicks = 0;
    this.lastFpsChangeMs = 0;
  }

  getCurrentState(): { aggregateBitrateBps: number; maxFps: 24 | 30 | 60 } {
    return {
      aggregateBitrateBps: this.currentAggregateBps,
      maxFps: this.currentMaxFps,
    };
  }

  step(input: HotspotAbrInput): HotspotAbrDecision {
    const nowMs = input.nowMs ?? Date.now();
    const activeSlots =
      input.activeSlots.length > 0
        ? input.activeSlots
        : ([{ stageId: "stage-0" as StageId, isFocused: true }] as const);

    const thermal = input.thermalStatus ?? 0;

    // Fixed presets still honor multi-slot focus-weighted allocation and thermal safety
    if (input.preset === "saver") {
      const agg = 1_500_000;
      const maxFps: 24 | 30 | 60 = 30;
      const slots = allocateMultiSlotBudgets({
        aggregateBitrateBps: agg,
        maxFps,
        activeSlots,
      });
      return {
        aggregateBitrateBps: agg,
        targetBitrateBps: slots[0].bitrateBps,
        maxFps,
        slots,
        congested: false,
      };
    }

    if (input.preset === "balanced") {
      const agg = thermal >= 3 ? 2_000_000 : 3_500_000;
      const maxFps: 24 | 30 | 60 = thermal >= 2 ? 30 : 60;
      const slots = allocateMultiSlotBudgets({
        aggregateBitrateBps: agg,
        maxFps,
        activeSlots,
      });
      return {
        aggregateBitrateBps: agg,
        targetBitrateBps: slots[0].bitrateBps,
        maxFps,
        slots,
        congested: false,
      };
    }

    if (input.preset === "hd") {
      const agg = thermal >= 3 ? 3_000_000 : 8_000_000;
      const maxFps: 24 | 30 | 60 = thermal >= 3 ? 30 : 60;
      const slots = allocateMultiSlotBudgets({
        aggregateBitrateBps: agg,
        maxFps,
        activeSlots,
      });
      return {
        aggregateBitrateBps: agg,
        targetBitrateBps: slots[0].bitrateBps,
        maxFps,
        slots,
        congested: false,
      };
    }

    // Auto mode: car-hotspot AIMD
    const rttMs = Math.max(0, input.rttMs || 0);
    const peakRttMs = Math.max(rttMs, input.peakRttMs ?? rttMs);
    const drops = input.droppedFramesRecent ?? 0;
    const gaps = input.assemblerGapsRecent ?? 0;
    const expired = input.assemblerExpiredRecent ?? 0;
    const senderBuf = input.senderBufferedBytes ?? 0;
    const senderDrops = input.senderDropsRecent ?? 0;

    const bandCeiling =
      input.wifiBand === "2.4g" ? HOTSPOT_ABR_24G_MAX_BPS : HOTSPOT_ABR_MAX_BPS;
    const thermalCeiling =
      thermal >= 3
        ? 2_000_000
        : thermal >= 2
          ? 3_500_000
          : bandCeiling;
    const ceilingBps = Math.min(bandCeiling, thermalCeiling);
    const thermalMaxFps: 24 | 30 | 60 = thermal >= 2 ? 30 : 60;

    const severelyCongested =
      rttMs > 140 ||
      drops > 8 ||
      expired > 2 ||
      senderDrops > 3;

    const congested =
      severelyCongested ||
      rttMs > 65 ||
      drops > 2 ||
      gaps > 0 ||
      expired > 0 ||
      senderBuf > 384_000 ||
      senderDrops > 0;

    const clean =
      !congested &&
      rttMs <= 35 &&
      peakRttMs <= 90 &&
      drops === 0 &&
      gaps === 0 &&
      expired === 0 &&
      senderBuf < 128_000 &&
      senderDrops === 0 &&
      thermal < 2;

    if (congested) {
      this.cleanTicks = 0;
      this.currentAggregateBps = Math.max(
        HOTSPOT_ABR_MIN_BPS,
        Math.round(this.currentAggregateBps * HOTSPOT_ABR_MULTIPLICATIVE_FACTOR),
      );
      if (severelyCongested) {
        const nextFps: 24 | 30 | 60 =
          rttMs > 220 || drops > 14 ? 24 : 30;
        if (nextFps < this.currentMaxFps) {
          this.currentMaxFps = nextFps;
          this.lastFpsChangeMs = nowMs;
        }
      } else if (this.currentAggregateBps < 2_000_000 && this.currentMaxFps === 60) {
        this.currentMaxFps = 30;
        this.lastFpsChangeMs = nowMs;
      }
    } else if (clean) {
      this.cleanTicks += 1;
      if (this.cleanTicks >= 3) {
        this.currentAggregateBps = Math.min(
          ceilingBps,
          this.currentAggregateBps + HOTSPOT_ABR_ADDITIVE_STEP_BPS,
        );
        // Step FPS up only after 10 s hysteresis
        if (
          this.currentMaxFps < thermalMaxFps &&
          (this.lastFpsChangeMs === 0 ||
            nowMs - this.lastFpsChangeMs >= HOTSPOT_ABR_FPS_HYSTERESIS_MS)
        ) {
          if (this.currentMaxFps === 24 && this.currentAggregateBps >= 1_800_000) {
            this.currentMaxFps = 30;
            this.lastFpsChangeMs = nowMs;
          } else if (
            this.currentMaxFps === 30 &&
            thermalMaxFps === 60 &&
            this.currentAggregateBps >= 3_200_000
          ) {
            this.currentMaxFps = 60;
            this.lastFpsChangeMs = nowMs;
          }
        }
      }
    } else {
      // Moderate steady state: decay clean streak without dropping bitrate
      this.cleanTicks = 0;
    }

    // Enforce thermal & band ceilings monotonically
    if (this.currentAggregateBps > ceilingBps) {
      this.currentAggregateBps = Math.max(HOTSPOT_ABR_MIN_BPS, ceilingBps);
    }
    if (this.currentMaxFps > thermalMaxFps) {
      this.currentMaxFps = thermalMaxFps;
      this.lastFpsChangeMs = nowMs;
    }

    const slots = allocateMultiSlotBudgets({
      aggregateBitrateBps: this.currentAggregateBps,
      maxFps: this.currentMaxFps,
      activeSlots,
    });
    const focusedTarget =
      slots.find((_, i) => activeSlots[i]?.isFocused) ?? slots[0];

    return {
      aggregateBitrateBps: this.currentAggregateBps,
      targetBitrateBps: focusedTarget.bitrateBps,
      maxFps: this.currentMaxFps,
      slots,
      congested,
    };
  }
}

/**
 * Stateless helper for one-shot adaptive bitrate & FPS calculation under car-hotspot LAN.
 * Strictly monotonically non-increasing with RTT/drops and only emits 24/30/60 fps.
 */
export function computeAdaptiveBitrate(params: {
  preset: QualityPreset;
  rttMs: number;
  activeSlotCount: number;
  droppedFramesRecent: number;
  thermalStatus?: number;
  wifiBand?: WifiBand;
}): { targetBitrateBps: number; maxFps: 24 | 30 | 60 } {
  const slotCount = Math.max(1, Math.min(3, Math.round(params.activeSlotCount)));
  const activeSlots: Array<{ stageId: StageId; isFocused: boolean }> = [];
  for (let i = 0; i < slotCount; i++) {
    activeSlots.push({
      stageId: (`stage-${i}`) as StageId,
      isFocused: i === 0,
    });
  }

  if (params.preset === "saver") {
    const alloc = allocateMultiSlotBudgets({
      aggregateBitrateBps: 1_500_000,
      maxFps: 30,
      activeSlots,
    });
    return { targetBitrateBps: alloc[0].bitrateBps, maxFps: 30 };
  }
  if (params.preset === "balanced") {
    const maxFps: 24 | 30 | 60 = (params.thermalStatus ?? 0) >= 2 ? 30 : 60;
    const alloc = allocateMultiSlotBudgets({
      aggregateBitrateBps: 3_500_000,
      maxFps,
      activeSlots,
    });
    return { targetBitrateBps: alloc[0].bitrateBps, maxFps };
  }
  if (params.preset === "hd") {
    const maxFps: 24 | 30 | 60 = (params.thermalStatus ?? 0) >= 3 ? 30 : 60;
    const alloc = allocateMultiSlotBudgets({
      aggregateBitrateBps: 8_000_000,
      maxFps,
      activeSlots,
    });
    return { targetBitrateBps: alloc[0].bitrateBps, maxFps };
  }

  // Auto hotspot LAN tiers (strictly monotonic with RTT & drops; never emits 45 fps)
  const rtt = Math.max(0, params.rttMs || 0);
  const drops = Math.max(0, params.droppedFramesRecent || 0);
  const thermal = params.thermalStatus ?? 0;

  let aggBps =
    params.wifiBand === "2.4g" ? HOTSPOT_ABR_24G_MAX_BPS : HOTSPOT_ABR_START_BPS;
  let maxFps: 24 | 30 | 60 = 60;

  if (rtt > 220 || drops > 14) {
    aggBps = Math.min(aggBps, 1_400_000);
    maxFps = 24;
  } else if (rtt > 140 || drops > 8) {
    aggBps = Math.min(aggBps, 2_200_000);
    maxFps = 30;
  } else if (rtt > 80 || drops > 3) {
    aggBps = Math.min(aggBps, 3_400_000);
    maxFps = 30;
  } else if (rtt > 40) {
    aggBps = Math.min(aggBps, 4_200_000);
    maxFps = 60;
  }

  if (thermal >= 3) {
    aggBps = Math.min(aggBps, 2_000_000);
    maxFps = Math.min(maxFps, 30) as 24 | 30;
  } else if (thermal >= 2) {
    aggBps = Math.min(aggBps, 3_500_000);
    maxFps = Math.min(maxFps, 30) as 24 | 30;
  }

  const alloc = allocateMultiSlotBudgets({
    aggregateBitrateBps: Math.max(HOTSPOT_ABR_MIN_BPS, aggBps),
    maxFps,
    activeSlots,
  });
  return { targetBitrateBps: alloc[0].bitrateBps, maxFps };
}

/**
 * Computes desired pre-decode pacing mode and buffer depth (ms) from idle time,
 * RFC 3550 arrival jitter, and cinema eligibility.
 */
export function computeVideoPacingTarget(params: {
  idleMs: number;
  jitterMs: number;
  cinemaEligible: boolean;
  isFocused: boolean;
  lipSyncEnabled: boolean;
}): { mode: PacingMode; targetBufferMs: number } {
  const safeJ = Number.isFinite(params.jitterMs) ? Math.max(0, params.jitterMs) : 0;

  if (params.idleMs < INTERACTIVE_HOLD_MS) {
    return { mode: "interactive", targetBufferMs: 0 };
  }

  const smoothRaw = clamp(2.5 * safeJ + 12, 24, 65);

  if (
    params.cinemaEligible &&
    params.isFocused &&
    params.lipSyncEnabled &&
    params.idleMs >= CINEMA_IDLE_THRESHOLD_MS &&
    safeJ > CINEMA_JITTER_THRESHOLD_MS
  ) {
    return {
      mode: "cinema",
      targetBufferMs: Math.round(clamp(3.0 * safeJ + 35, 80, 120)),
    };
  }

  // Smooth 250 ms ramp out of interactive mode so the transition never causes a sudden hitch
  const rampProgress = clamp(
    (params.idleMs - INTERACTIVE_HOLD_MS) / SMOOTH_RAMP_MS,
    0,
    1,
  );
  return {
    mode: "smooth",
    targetBufferMs: Math.round(smoothRaw * rampProgress),
  };
}

interface QueuedEncodedChunk {
  type: "key" | "delta";
  timestampUs: number;
  data: Uint8Array;
  releaseAtMs: number;
}

interface SkewBucket {
  sec: number;
  minOffsetMs: number;
}

/**
 * Hardware-accelerated WebCodecs H.264 decoder bound to a single DisplaySlot canvas.
 *
 * Key optimizations:
 * - Dynamic SPS-derived `avc1.PPCCLL` probing (`prefer-hardware`)
 * - Compressed-only pre-decode pacing queue (NEVER buffers decoded `VideoFrame`s)
 * - 20 s sliding-window slow clock-skew PLL + Interactive / Smooth / Cinema pacing
 * - 1-slot `rAF` VSync painter with `{ alpha: false, desynchronized: false }`
 * - Zero NALU scan when `"NV"` header flags indicate a pure delta frame
 * - Backlog drop resets `hasKeyFrame = false` + dynamic `clamp(rtt*3, 250, 600)` ms IDR request
 */
export class SlotVideoDecoder {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly callbacks: VideoDecoderCallbacks;

  private decoder: VideoDecoder | null = null;
  private configuredCodec = DEFAULT_CODEC;
  private isHardwareAccelerated = true;
  private hasKeyFrame = false;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private basePtsUs: number | null = null;
  private basePerfMs: number | null = null;

  // Counters & telemetry
  private frameCount = 0;
  private droppedByBacklog = 0;
  private totalDroppedByBacklog = 0;
  private keyFrameRequests = 0;
  private decoderErrors = 0;
  private lastKeyFrameReqMs = 0;
  private rttMs = 15;
  private decodedFrameTimestamps: number[] = [];

  // Pacing, clock-skew PLL & 1-slot rAF VSync
  private preDecodeQueue: QueuedEncodedChunk[] = [];
  private lastKeyframeChunk: { timestampUs: number; data: Uint8Array } | null = null;
  private pendingFrame: VideoFrame | null = null;
  private rafId: number | null = null;
  private lastActivityMs = 0;
  private cinemaEligible = false;
  private still?: StaticContentProbe;
  private isFocused = true;
  private currentMode: PacingMode = "interactive";
  private currentBufferMs = 0;
  private lastReportedBufferMs = -1;

  // RFC 3550 arrival jitter & 20 s sliding-window clock-skew PLL
  private lastTransitMs: number | null = null;
  private jitterMs = 0;
  private skewBuckets: SkewBucket[] = [];
  private pllBaseOffsetMs: number | null = null;
  private lastPllUpdateMs = 0;
  private initEpoch = 0;

  constructor(canvas: HTMLCanvasElement, callbacks: VideoDecoderCallbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", {
      alpha: false,
      desynchronized: false,
    });
    this.callbacks = callbacks;
  }

  init(): boolean {
    if (typeof window === "undefined" || !("VideoDecoder" in window)) {
      this.callbacks.onError?.("当前浏览器不支持 WebCodecs VideoDecoder");
      return false;
    }
    this.release();
    const epoch = ++this.initEpoch;

    this.createAndConfigureDecoder(this.configuredCodec, true);
    void this.probeBestCodec(this.configuredCodec, epoch);

    this.frameCount = 0;
    this.hasKeyFrame = false;
    this.basePtsUs = null;
    this.basePerfMs = null;
    this.lastTransitMs = null;
    this.jitterMs = 0;
    this.skewBuckets = [];
    this.pllBaseOffsetMs = null;
    this.lastPllUpdateMs = 0;
    this.decodedFrameTimestamps = [];
    this.lastActivityMs = performance.now();
    this.updatePacingMode(performance.now());
    return true;
  }

  setRttMs(rttMs: number): void {
    if (Number.isFinite(rttMs) && rttMs >= 0) {
      this.rttMs = rttMs;
    }
  }

  setCinemaEligible(eligible: boolean): void {
    this.cinemaEligible = eligible;
  }

  monitorStaticContent(enabled: boolean): void {
    this.still = enabled ? new StaticContentProbe() : undefined;
  }

  setFocused(focused: boolean): void {
    this.isFocused = focused;
  }

  /**
   * Immediately enters Interactive (0 ms) pacing mode for 1.8 s and flushes any queued
   * compressed chunks directly to `VideoDecoder.decode()` for minimal touch-to-glass latency.
   */
  notifyUserActivity(): void {
    this.still?.reset();
    const now = performance.now();
    this.lastActivityMs = now;
    this.currentMode = "interactive";
    this.currentBufferMs = 0;
    this.notifyBufferTargetIfChanged();
    this.flushPreDecodeQueueImmediately();
  }

  feed(
    rawData: Uint8Array,
    ptsUs?: number,
    hasGap?: boolean,
    flags?: number,
  ): void {
    if (!this.decoder || this.decoder.state !== "configured") {
      return;
    }

    const nowMs = performance.now();
    const hasExplicitFlags = typeof flags === "number";
    const flagKey = hasExplicitFlags && (flags & VIDEO_FLAG_KEYFRAME) !== 0;
    const flagConfig = hasExplicitFlags && (flags & VIDEO_FLAG_CODEC_CONFIG) !== 0;

    let isIdr: boolean;
    let isPureConfig = false;
    let nalTypes: number[] | null = null;

    if (hasExplicitFlags && !flagKey && !flagConfig) {
      // Fast path: skip full-frame NALU scan completely for pure delta frames
      isIdr = false;
    } else {
      nalTypes = scanH264NalTypes(rawData);
      isIdr = flagKey || nalTypes.includes(5);
      isPureConfig =
        !isIdr &&
        (flagConfig ||
          (nalTypes.length > 0 && nalTypes.every((t) => t === 7 || t === 8)));
    }

    // Pure SPS / PPS parameter sets
    if (isPureConfig) {
      const normalized = ensureAnnexBStartCode(rawData);
      const hasSps = nalTypes ? nalTypes.includes(7) : false;
      const hasPps = nalTypes ? nalTypes.includes(8) : false;
      if (hasSps && hasPps) {
        this.sps = normalized;
        this.pps = null;
      } else if (hasSps) {
        this.sps = normalized;
      } else if (hasPps) {
        this.pps = normalized;
      } else {
        this.sps = normalized;
      }
      this.maybeAdaptCodecFromSps(normalized);
      return;
    }

    // Packet gap: invalidate reference state & request targeted IDR
    if (hasGap && !isIdr) {
      this.hasKeyFrame = false;
      this.preDecodeQueue = [];
      this.requestKeyFrameThrottled();
      return;
    }

    if (!isIdr && !this.hasKeyFrame) {
      this.requestKeyFrameThrottled();
      return;
    }

    // Update pacing mode & backlog watermark (3 interactive / 4 smooth-cinema)
    this.updatePacingMode(nowMs);
    const maxQueue = this.currentMode === "interactive" ? 3 : 4;

    if (this.decoder.decodeQueueSize > maxQueue && !isIdr) {
      this.droppedByBacklog += 1;
      this.totalDroppedByBacklog += 1;
      // CRITICAL: Dropping any P-frame corrupts subsequent references until next IDR
      this.hasKeyFrame = false;
      this.preDecodeQueue = [];
      this.requestKeyFrameThrottled();
      return;
    }

    let timestampUs: number;
    if (typeof ptsUs === "number" && ptsUs > 0) {
      if (this.basePtsUs === null) this.basePtsUs = ptsUs;
      timestampUs = Math.max(0, ptsUs - this.basePtsUs);
    } else {
      if (this.basePerfMs === null) this.basePerfMs = nowMs;
      timestampUs = Math.floor((nowMs - this.basePerfMs) * 1000);
    }

    const mediaPtsMs = timestampUs / 1000;
    this.updateJitterAndClockPll(nowMs, mediaPtsMs, Boolean(hasGap));

    const normalized = ensureAnnexBStartCode(rawData);
    let chunkBytes: Uint8Array;
    if (isIdr) {
      const hasInlineSps = nalTypes ? nalTypes.includes(7) : false;
      const hasInlinePps = nalTypes ? nalTypes.includes(8) : false;
      if (hasInlineSps) {
        this.maybeAdaptCodecFromSps(normalized);
      }
      if (hasInlineSps && hasInlinePps) {
        chunkBytes = normalized;
      } else if (this.sps && this.pps) {
        chunkBytes = concatBytes([this.sps, this.pps, normalized]);
      } else if (this.sps) {
        chunkBytes = concatBytes([this.sps, normalized]);
      } else {
        chunkBytes = normalized;
      }
      this.hasKeyFrame = true;
      this.lastKeyframeChunk = { timestampUs, data: chunkBytes };
    } else {
      chunkBytes = normalized;
    }

    // Interactive mode (0 ms buffer): decode immediately with zero pacing delay
    if (this.currentBufferMs <= 0) {
      if (this.preDecodeQueue.length > 0) {
        this.flushPreDecodeQueueImmediately();
      }
      this.decodeCompressedChunk(isIdr ? "key" : "delta", timestampUs, chunkBytes);
      return;
    }

    // Smooth / Cinema mode: buffer compressed EncodedVideoChunk payload before decode()
    const baseOffset = this.pllBaseOffsetMs ?? nowMs - mediaPtsMs;
    const releaseAtMs = Math.min(
      nowMs + this.currentBufferMs + 25,
      Math.max(nowMs, baseOffset + mediaPtsMs + this.currentBufferMs),
    );

    if (isIdr && this.preDecodeQueue.length >= MAX_PREDECODE_QUEUE - 1) {
      this.preDecodeQueue = [];
    } else if (this.preDecodeQueue.length >= MAX_PREDECODE_QUEUE) {
      this.droppedByBacklog += 1;
      this.totalDroppedByBacklog += 1;
      this.hasKeyFrame = false;
      this.preDecodeQueue = [];
      this.requestKeyFrameThrottled();
      return;
    }

    this.preDecodeQueue.push({
      type: isIdr ? "key" : "delta",
      timestampUs,
      data: chunkBytes,
      releaseAtMs,
    });
    this.ensureRafScheduled();
  }

  consumeDroppedCount(): number {
    const n = this.droppedByBacklog;
    this.droppedByBacklog = 0;
    return n;
  }

  getMetrics(): VideoDecoderMetrics {
    const now = performance.now();
    this.pruneDecodedTimestamps(now);
    return {
      actualDecodedFps: this.decodedFrameTimestamps.length,
      staticContent: this.still?.idle === true,
      decodeQueueSize: this.decoder?.decodeQueueSize ?? 0,
      droppedByBacklog: this.totalDroppedByBacklog,
      bufferMs: this.currentBufferMs,
      mode: this.currentMode,
      keyFrameRequests: this.keyFrameRequests,
      decoderErrors: this.decoderErrors,
      isHardwareAccelerated: this.isHardwareAccelerated,
      codec: this.configuredCodec,
      jitterMs: Math.round(this.jitterMs * 10) / 10,
    };
  }

  release(): void {
    this.still?.reset();
    this.initEpoch += 1;
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pendingFrame) {
      try {
        this.pendingFrame.close();
      } catch {
        // ignore
      }
      this.pendingFrame = null;
    }
    this.preDecodeQueue = [];
    this.lastKeyframeChunk = null;
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") {
          this.decoder.close();
        }
      } catch {
        // ignore close errors
      }
      this.decoder = null;
    }
    this.hasKeyFrame = false;
  }

  private createAndConfigureDecoder(codec: string, preferHardware: boolean): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        // ignore
      }
    }
    this.decoder = new VideoDecoder({
      output: (frame) => this.handleDecodedFrame(frame),
      error: (err) => {
        this.decoderErrors += 1;
        this.callbacks.onError?.(String(err?.message ?? err));
        this.hasKeyFrame = false;
        this.preDecodeQueue = [];
        this.requestKeyFrameThrottled();
        this.recover();
      },
    });
    this.configuredCodec = codec;
    this.isHardwareAccelerated = preferHardware;
    this.decoder.configure({
      codec,
      hardwareAcceleration: preferHardware ? "prefer-hardware" : "no-preference",
      optimizeForLatency: true,
    });
  }

  private async probeBestCodec(preferredCodec: string, epoch: number): Promise<void> {
    if (typeof VideoDecoder === "undefined" || !VideoDecoder.isConfigSupported) {
      return;
    }
    const candidates = [
      preferredCodec,
      ...PROBE_FALLBACK_CODECS.filter((c) => c !== preferredCodec),
    ];

    for (const codec of candidates) {
      try {
        const hwSupport = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        });
        if (epoch !== this.initEpoch) return;
        if (hwSupport.supported) {
          this.isHardwareAccelerated = true;
          if (codec !== this.configuredCodec && this.decoder && this.decoder.state !== "closed") {
            this.reconfigureCodec(codec, true);
          }
          return;
        }
      } catch {
        // try next candidate
      }
    }

    // Fallback to browser default acceleration
    for (const codec of candidates) {
      try {
        const swSupport = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "no-preference",
          optimizeForLatency: true,
        });
        if (epoch !== this.initEpoch) return;
        if (swSupport.supported) {
          this.isHardwareAccelerated = false;
          if (this.decoder && this.decoder.state !== "closed") {
            this.reconfigureCodec(codec, false);
          }
          return;
        }
      } catch {
        // continue
      }
    }
  }

  private maybeAdaptCodecFromSps(spsData: Uint8Array): void {
    const spsCodec = extractAvcCodecFromSps(spsData);
    if (!spsCodec || !shouldReconfigureAvcCodec(this.configuredCodec, spsCodec)) return;
    const epoch = this.initEpoch;
    if (typeof VideoDecoder !== "undefined" && VideoDecoder.isConfigSupported) {
      void VideoDecoder.isConfigSupported({
        codec: spsCodec,
        hardwareAcceleration: "prefer-hardware",
        optimizeForLatency: true,
      })
        .then((res) => {
          if (epoch !== this.initEpoch || !this.decoder || this.decoder.state === "closed") {
            return;
          }
          if (res.supported) {
            this.reconfigureCodec(spsCodec, true);
            if (this.lastKeyframeChunk) {
              this.hasKeyFrame = true;
              this.decodeCompressedChunk(
                "key",
                this.lastKeyframeChunk.timestampUs,
                this.lastKeyframeChunk.data,
              );
            } else {
              this.lastKeyFrameReqMs = 0;
              this.requestKeyFrameThrottled();
            }
          }
        })
        .catch(() => {});
    }
  }

  private reconfigureCodec(codec: string, preferHardware: boolean): void {
    if (!this.decoder || this.decoder.state === "closed") return;
    try {
      this.configuredCodec = codec;
      this.isHardwareAccelerated = preferHardware;
      this.hasKeyFrame = false;
      this.preDecodeQueue = [];
      this.decoder.configure({
        codec,
        hardwareAcceleration: preferHardware ? "prefer-hardware" : "no-preference",
        optimizeForLatency: true,
      });
    } catch {
      // keep existing configuration
    }
  }

  private updatePacingMode(nowMs: number): void {
    const idleMs = Math.max(0, nowMs - this.lastActivityMs);
    const next = computeVideoPacingTarget({
      idleMs,
      jitterMs: this.jitterMs,
      cinemaEligible: this.cinemaEligible,
      isFocused: this.isFocused,
      lipSyncEnabled: Boolean(this.callbacks.onBufferTargetChange),
    });
    this.currentMode = next.mode;
    this.currentBufferMs = next.targetBufferMs;
    this.notifyBufferTargetIfChanged();
  }

  private notifyBufferTargetIfChanged(): void {
    if (Math.abs(this.currentBufferMs - this.lastReportedBufferMs) >= 3) {
      this.lastReportedBufferMs = this.currentBufferMs;
      this.callbacks.onBufferTargetChange?.(this.currentBufferMs, this.currentMode);
    }
  }

  private updateJitterAndClockPll(
    arrivalMs: number,
    mediaPtsMs: number,
    resetTransit: boolean,
  ): void {
    const offsetMs = arrivalMs - mediaPtsMs;

    // RFC 3550 interarrival jitter
    if (this.lastTransitMs === null || resetTransit) {
      this.lastTransitMs = offsetMs;
    } else {
      const diff = Math.abs(offsetMs - this.lastTransitMs);
      this.lastTransitMs = offsetMs;
      this.jitterMs += (diff - this.jitterMs) / 16;
    }

    // 20-second sliding-window minimum offset with slow ~0.02%/s PLL tracking
    const secBucket = Math.floor(arrivalMs / 1000);
    const lastBucket = this.skewBuckets[this.skewBuckets.length - 1];
    if (lastBucket && lastBucket.sec === secBucket) {
      if (offsetMs < lastBucket.minOffsetMs) {
        lastBucket.minOffsetMs = offsetMs;
      }
    } else {
      this.skewBuckets.push({ sec: secBucket, minOffsetMs: offsetMs });
    }
    const cutoffSec = secBucket - CLOCK_SKEW_WINDOW_SEC;
    while (this.skewBuckets.length > 0 && this.skewBuckets[0].sec < cutoffSec) {
      this.skewBuckets.shift();
    }

    let windowMin = offsetMs;
    for (const b of this.skewBuckets) {
      if (b.minOffsetMs < windowMin) windowMin = b.minOffsetMs;
    }

    if (
      this.pllBaseOffsetMs === null ||
      Math.abs(windowMin - this.pllBaseOffsetMs) > 500
    ) {
      this.pllBaseOffsetMs = windowMin;
      this.lastPllUpdateMs = arrivalMs;
      return;
    }

    const dtSec = Math.max(0, (arrivalMs - this.lastPllUpdateMs) / 1000);
    this.lastPllUpdateMs = arrivalMs;
    const maxSlew = dtSec * CLOCK_SKEW_SLEW_MS_PER_SEC;
    const delta = windowMin - this.pllBaseOffsetMs;
    if (Math.abs(delta) <= maxSlew) {
      this.pllBaseOffsetMs = windowMin;
    } else {
      this.pllBaseOffsetMs += Math.sign(delta) * maxSlew;
    }
  }

  private flushPreDecodeQueueImmediately(): void {
    if (this.preDecodeQueue.length === 0) return;
    const queued = this.preDecodeQueue;
    this.preDecodeQueue = [];
    for (const item of queued) {
      this.decodeCompressedChunk(item.type, item.timestampUs, item.data);
    }
  }

  private drainDuePreDecodeChunks(nowMs: number): void {
    if (!this.decoder || this.decoder.state !== "configured") {
      this.preDecodeQueue = [];
      return;
    }
    const maxQueue = this.currentMode === "interactive" ? 3 : 4;
    while (this.preDecodeQueue.length > 0) {
      const next = this.preDecodeQueue[0];
      if (next.releaseAtMs > nowMs) break;
      if (this.decoder.decodeQueueSize > maxQueue && next.type !== "key") {
        // Defer delta frames to the next rAF tick instead of wiping the buffer & GOP
        break;
      }
      this.preDecodeQueue.shift();
      this.decodeCompressedChunk(next.type, next.timestampUs, next.data);
    }
  }

  private decodeCompressedChunk(
    type: "key" | "delta",
    timestampUs: number,
    data: Uint8Array,
  ): void {
    if (!this.decoder || this.decoder.state !== "configured") return;
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type,
          timestamp: timestampUs,
          data,
        }),
      );
    } catch (err) {
      this.decoderErrors += 1;
      this.callbacks.onError?.(String(err));
      this.hasKeyFrame = false;
      this.preDecodeQueue = [];
      this.requestKeyFrameThrottled();
    }
  }

  /**
   * 1-slot decoded VideoFrame handoff to rAF: NEVER buffers more than 1 decoded frame
   * so Snapdragon 8155/8295 GPU surface pools never deadlock.
   */
  private handleDecodedFrame(frame: VideoFrame): void {
    const now = performance.now();
    this.decodedFrameTimestamps.push(now);
    this.pruneDecodedTimestamps(now);

    if (this.pendingFrame) {
      try {
        this.pendingFrame.close();
      } catch {
        // ignore
      }
    }
    this.pendingFrame = frame;
    this.ensureRafScheduled();
  }

  private ensureRafScheduled(): void {
    if (this.rafId !== null) return;
    if (typeof requestAnimationFrame !== "function") {
      this.onAnimationFrame();
      return;
    }
    this.rafId = requestAnimationFrame(() => this.onAnimationFrame());
  }

  private onAnimationFrame(): void {
    this.rafId = null;
    const now = performance.now();

    if (this.preDecodeQueue.length > 0) {
      this.updatePacingMode(now);
      this.drainDuePreDecodeChunks(now);
    }

    const frame = this.pendingFrame;
    this.pendingFrame = null;
    if (frame) {
      try {
        if (this.ctx) {
          const w = frame.displayWidth || this.canvas.width;
          const h = frame.displayHeight || this.canvas.height;
          if (this.canvas.width !== w || this.canvas.height !== h) {
            this.canvas.width = w;
            this.canvas.height = h;
            this.callbacks.onResolutionChange?.(w, h);
          }
          this.ctx.imageSmoothingEnabled = false;
          this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
          // Sample only continuous redraws. Natural silence needs no throttle.
          if (this.still && now - this.lastActivityMs > 1000 &&
              (this.still.idle || this.decodedFrameTimestamps.length > 18)) {
            this.still.observe(now, frame);
          }
          this.callbacks.onFrameRendered?.();
          this.frameCount += 1;
          if (this.frameCount === 1) {
            this.callbacks.onFirstFrame?.(w, h);
          }
        }
      } finally {
        frame.close();
      }
    }

    if (this.preDecodeQueue.length > 0 || this.pendingFrame !== null) {
      this.ensureRafScheduled();
    }
  }

  private pruneDecodedTimestamps(nowMs: number): void {
    const cutoff = nowMs - 1000;
    while (
      this.decodedFrameTimestamps.length > 0 &&
      this.decodedFrameTimestamps[0] < cutoff
    ) {
      this.decodedFrameTimestamps.shift();
    }
  }

  private recover(): void {
    setTimeout(() => {
      if (!this.decoder || this.decoder.state === "closed") {
        this.init();
      }
    }, 250);
  }

  private requestKeyFrameThrottled(): void {
    const now = performance.now();
    const throttleMs = computeIdrThrottleMs(this.rttMs);
    if (now - this.lastKeyFrameReqMs > throttleMs) {
      this.lastKeyFrameReqMs = now;
      this.keyFrameRequests += 1;
      this.callbacks.onNeedKeyFrame?.();
    }
  }
}
