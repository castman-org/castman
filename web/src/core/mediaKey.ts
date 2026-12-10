import { HOME_SCREEN_TARGET, type StageId } from "@niocast/shared";

const MUSIC_APPS = new Set([
  "com.netease.cloudmusic",
  "com.tencent.qqmusic",
  "com.kugou.android",
  "com.kuwo.player",
  "cn.kuwo.player",
  "com.ximalaya.ting.android",
  "com.apple.android.music",
  "com.spotify.music",
  "com.google.android.apps.youtube.music",
  "com.miui.player",
  "com.huawei.music",
  "com.oppo.music",
  "com.vivo.music",
]);

export const LONG_VIDEO_APPS = new Set([
  "com.tencent.qqlive",
  "com.qiyi.video",
  "com.youku.phone",
  "tv.danmaku.bili",
  "com.bilibili.app.in",
  "com.google.android.youtube",
  "com.netflix.mediaclient",
]);

export const SHORT_VIDEO_APPS = new Set([
  "com.ss.android.ugc.aweme",
  "com.ss.android.ugc.aweme.lite",
  "com.smile.gifmaker",
  "com.kuaishou.nebula",
  "com.xingin.xhs",
  "com.zhiliaoapp.musically",
  "com.sina.weibo",
]);

export function isCinemaApp(packageName: string): boolean {
  return LONG_VIDEO_APPS.has(packageName) || SHORT_VIDEO_APPS.has(packageName);
}

const MEDIA_ACTION_KEYCODE: Record<string, number> = {
  nexttrack: 87,
  previoustrack: 88,
  play: 126,
  pause: 127,
  stop: 86,
};

export const MEDIA_FOCUS_ELEMENT_ID = "niocast-media-focus";
export const MEDIA_FOCUS_SAMPLE_RATE = 16_000;
export const MEDIA_FOCUS_DURATION_SEC = 20;
export const MEDIA_FOCUS_TONE_HZ = 24;
export const MEDIA_FOCUS_AMPLITUDE = 8;
export const MEDIA_FOCUS_VOLUME = 0.01;

export interface MediaKeyTarget {
  stageId: StageId;
  packageName: string;
  isPlaying: boolean;
  isFocused: boolean;
  sendHardKey: (keycode: number) => void;
  sendSwipe: (dir: "up" | "down") => void;
  sendPageScroll: (dir: "up" | "down") => void;
}

/**
 * Generates an inaudible 20s 16kHz PCM WAV keepalive buffer (24Hz, amp 8)
 * so car head-unit browsers keep MediaSession focus active and route
 * steering-wheel prev/next/play/pause buttons to NIO Cast.
 */
export function buildNioCastFocusWavBytes(
  durationSeconds = MEDIA_FOCUS_DURATION_SEC,
  sampleRate = MEDIA_FOCUS_SAMPLE_RATE,
): Uint8Array<ArrayBuffer> {
  const frameCount = Math.max(1, Math.floor(sampleRate * durationSeconds));
  const pcmBytes = frameCount * 2;
  const out = new Uint8Array(44 + pcmBytes);
  const view = new DataView(out.buffer);

  // RIFF/WAVE PCM16 mono header
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + pcmBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, pcmBytes, true);

  const omega = (2 * Math.PI * MEDIA_FOCUS_TONE_HZ) / sampleRate;
  for (let i = 0; i < frameCount; i++) {
    const val = Math.round(Math.sin(omega * i) * MEDIA_FOCUS_AMPLITUDE);
    view.setInt16(44 + i * 2, val, true);
  }
  return out;
}

function createNioCastFocusUrl(): string {
  const wavBytes = buildNioCastFocusWavBytes();
  return URL.createObjectURL(new Blob([wavBytes], { type: "audio/wav" }));
}

export class SteeringWheelMediaController {
  private focusAudioEl: HTMLAudioElement | null = null;
  private focusAudioUrl: string | null = null;
  private lastTargetStage: StageId | null = null;
  private active = false;
  private gestureUnlockCleanup: (() => void) | null = null;
  private readonly getTargets: () => MediaKeyTarget[];

  constructor(getTargets: () => MediaKeyTarget[]) {
    this.getTargets = getTargets;
    this.registerMediaSessionHandlers();
  }

  activate(activeAppNames: string[]): void {
    this.active = true;
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    this.ensureFocusAnchorPlaying();
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: "NIO Cast",
        artist: activeAppNames.length ? activeAppNames.join(" · ") : "蔚来车机多屏互联",
        album: "车机热点多屏直连",
      });
      navigator.mediaSession.playbackState = "playing";
    } catch {
      // ignore unsupported browsers
    }
  }

  release(): void {
    this.active = false;
    this.clearGestureUnlock();
    if (this.focusAudioEl) {
      try {
        this.focusAudioEl.pause();
        this.focusAudioEl.currentTime = 0;
      } catch {
        // ignore
      }
    }
    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "none";
        navigator.mediaSession.metadata = null;
      } catch {
        // ignore
      }
    }
  }

  destroy(): void {
    this.release();
    if (this.focusAudioEl) {
      this.focusAudioEl.remove();
      this.focusAudioEl = null;
    }
    if (this.focusAudioUrl) {
      try {
        URL.revokeObjectURL(this.focusAudioUrl);
      } catch {
        // ignore
      }
      this.focusAudioUrl = null;
    }
  }

  private ensureFocusAnchorPlaying(): void {
    if (!this.focusAudioEl) {
      const audio = document.createElement("audio");
      audio.id = MEDIA_FOCUS_ELEMENT_ID;
      audio.volume = MEDIA_FOCUS_VOLUME;
      audio.loop = true;
      audio.setAttribute("playsinline", "");
      audio.style.display = "none";
      this.focusAudioUrl = createNioCastFocusUrl();
      audio.src = this.focusAudioUrl;
      audio.addEventListener("ended", () => {
        audio.currentTime = 0;
        audio.play().catch(() => {});
      });
      document.body.appendChild(audio);
      this.focusAudioEl = audio;
    }
    const playPromise = this.focusAudioEl.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        this.hookGestureUnlock();
      });
    }
  }

  private hookGestureUnlock(): void {
    if (this.gestureUnlockCleanup || !this.active || typeof document === "undefined") {
      return;
    }
    const events = ["pointerdown", "touchstart", "keydown"] as const;
    const onGesture = () => {
      this.clearGestureUnlock();
      if (!this.active || !this.focusAudioEl) return;
      this.focusAudioEl.play().catch(() => {});
      if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
        try {
          navigator.mediaSession.playbackState = "playing";
        } catch {
          // ignore
        }
      }
    };
    for (const ev of events) {
      document.addEventListener(ev, onGesture, { passive: true });
    }
    this.gestureUnlockCleanup = () => {
      for (const ev of events) {
        document.removeEventListener(ev, onGesture);
      }
      this.gestureUnlockCleanup = null;
    };
  }

  private clearGestureUnlock(): void {
    if (this.gestureUnlockCleanup) {
      this.gestureUnlockCleanup();
    }
  }

  private registerMediaSessionHandlers(): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const actions: MediaSessionAction[] = [
      "nexttrack",
      "previoustrack",
      "play",
      "pause",
      "stop",
    ];
    for (const action of actions) {
      try {
        navigator.mediaSession.setActionHandler(action, () => {
          this.handleAction(action);
        });
      } catch {
        // ignore unsupported action
      }
    }
  }

  private handleAction(action: MediaSessionAction): void {
    const targets = this.getTargets().filter((t) => t.isPlaying);
    const focused = targets.find((t) => t.isFocused);
    const nonHome = targets.filter((t) => t.packageName !== HOME_SCREEN_TARGET);
    const target =
      focused ??
      (nonHome.length === 1
        ? nonHome[0]
        : nonHome.find((t) => t.stageId === this.lastTargetStage)) ??
      targets[0];

    if (!target) {
      this.release();
      return;
    }

    const pkg = target.packageName;
    const isTrackNav = action === "nexttrack" || action === "previoustrack";
    const isMediaApp = MUSIC_APPS.has(pkg) || LONG_VIDEO_APPS.has(pkg);
    const isShortVideo = SHORT_VIDEO_APPS.has(pkg);
    const dir: "up" | "down" = action === "nexttrack" ? "down" : "up";

    if (!isTrackNav || isMediaApp) {
      const kc = MEDIA_ACTION_KEYCODE[action];
      if (kc) target.sendHardKey(kc);
    } else if (isShortVideo) {
      target.sendSwipe(dir);
    } else {
      target.sendPageScroll(dir);
    }

    this.lastTargetStage = target.stageId;
  }
}
