import { LAUNCHER_PKG, type DisplayName } from "@niocast/shared";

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

const LONG_VIDEO_APPS = new Set([
  "com.tencent.qqlive",
  "com.qiyi.video",
  "com.youku.phone",
  "tv.danmaku.bili",
  "com.bilibili.app.in",
  "com.google.android.youtube",
  "com.netflix.mediaclient",
]);

const SHORT_VIDEO_APPS = new Set([
  "com.ss.android.ugc.aweme",
  "com.ss.android.ugc.aweme.lite",
  "com.smile.gifmaker",
  "com.kuaishou.nebula",
  "com.xingin.xhs",
  "com.zhiliaoapp.musically",
  "com.sina.weibo",
]);

const MEDIA_ACTION_KEYCODE: Record<string, number> = {
  nexttrack: 87,
  previoustrack: 88,
  play: 126,
  pause: 127,
  stop: 86,
};

export interface MediaKeyTarget {
  displayName: DisplayName;
  packageName: string;
  isPlaying: boolean;
  isFocused: boolean;
  sendHardKey: (keycode: number) => void;
  sendSwipe: (dir: "ArrowUp" | "ArrowDown") => void;
  sendPageScroll: (dir: "ArrowUp" | "ArrowDown") => void;
}

/**
 * Generates a silent/near-silent 30s 40Hz WAV blob so car head-unit browsers
 * (e.g. NioBrowser, Linux x86_64 car browsers) keep MediaSession focus active
 * and deliver steering-wheel prev/next/play/pause buttons to our handlers.
 */
function createAnchorWavUrl(durationSeconds = 30): string {
  const sampleRate = 8000;
  const numSamples = sampleRate * durationSeconds;
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 40 * i) / sampleRate) * 12);
    view.setInt16(44 + i * 2, sample, true);
  }
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

export class SteeringWheelMediaController {
  private anchorEl: HTMLAudioElement | null = null;
  private lastTargetDisplay: DisplayName | null = null;
  private getTargets: () => MediaKeyTarget[];

  constructor(getTargets: () => MediaKeyTarget[]) {
    this.getTargets = getTargets;
    this.registerMediaSessionHandlers();
  }

  activate(activeAppNames: string[]): void {
    if (!("mediaSession" in navigator)) return;
    this.ensureAnchorPlaying();
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: "NIO Cast",
        artist: activeAppNames.length ? activeAppNames.join(" · ") : "手机投屏中控",
        album: "公网车机投屏",
      });
      navigator.mediaSession.playbackState = "playing";
    } catch {
      // ignore unsupported browsers
    }
  }

  release(): void {
    if (this.anchorEl) {
      try {
        this.anchorEl.pause();
        this.anchorEl.currentTime = 0;
      } catch {
        // ignore
      }
    }
    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "none";
        navigator.mediaSession.metadata = null;
      } catch {
        // ignore
      }
    }
  }

  private ensureAnchorPlaying(): void {
    if (!this.anchorEl) {
      const audio = document.createElement("audio");
      audio.id = "mediaAnchor";
      audio.volume = 0.02;
      audio.setAttribute("playsinline", "");
      audio.style.display = "none";
      audio.src = createAnchorWavUrl(30);
      audio.addEventListener("ended", () => {
        audio.currentTime = 0;
        audio.play().catch(() => {});
      });
      document.body.appendChild(audio);
      this.anchorEl = audio;
    }
    this.anchorEl.play().catch(() => {});
  }

  private registerMediaSessionHandlers(): void {
    if (!("mediaSession" in navigator)) return;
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
    const nonLauncher = targets.filter((t) => t.packageName !== LAUNCHER_PKG);
    const target =
      focused ??
      (nonLauncher.length === 1
        ? nonLauncher[0]
        : nonLauncher.find((t) => t.displayName === this.lastTargetDisplay)) ??
      targets[0];

    if (!target) {
      this.release();
      return;
    }

    const pkg = target.packageName;
    const isTrackNav = action === "nexttrack" || action === "previoustrack";
    const isMediaApp = MUSIC_APPS.has(pkg) || LONG_VIDEO_APPS.has(pkg);
    const isShortVideo = SHORT_VIDEO_APPS.has(pkg);
    const dir = action === "nexttrack" ? "ArrowDown" : "ArrowUp";

    if (!isTrackNav || isMediaApp) {
      const kc = MEDIA_ACTION_KEYCODE[action];
      if (kc) target.sendHardKey(kc);
    } else if (isShortVideo) {
      target.sendSwipe(dir);
    } else {
      target.sendPageScroll(dir);
    }

    this.lastTargetDisplay = target.displayName;
  }
}
