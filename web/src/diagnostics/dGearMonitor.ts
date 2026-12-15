import type { DGearMonitorEvent, Module4Snapshot } from "../core/carDiagnostics.ts";
import { INLINE_LOOP_MP4_DATA_URL } from "./sampleMp4.ts";

type VideoWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, metadata: unknown) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

type CanvasWithCapture = HTMLCanvasElement & {
  captureStream?: (frameRate?: number) => MediaStream;
};

function formatSecondTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatMsClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function drawSyncPattern(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  frameIndex: number,
  nowEpochMs: number,
  elapsedSec: number,
  channelTitle: string,
): void {
  ctx.fillStyle = "#090d16";
  ctx.fillRect(0, 0, w, h);

  // Grid backdrop
  ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 80) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y < h; y += 60) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Smoothly oscillating high-contrast color block
  const phase = (Math.sin(elapsedSec * 2.4) + 1) * 0.5;
  const blockW = 128;
  const blockH = 92;
  const blockX = Math.round(24 + phase * (w - blockW - 48));
  const blockY = Math.round(h * 0.44);
  ctx.fillStyle = "#22d3ee";
  ctx.fillRect(blockX, blockY, blockW, blockH);
  ctx.fillStyle = "#f59e0b";
  ctx.fillRect(blockX + 12, blockY + 12, blockW - 24, blockH - 24);

  // Horizontal progress bar
  const barProgress = (elapsedSec % 2) / 2;
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(24, h - 42, w - 48, 16);
  ctx.fillStyle = "#34d399";
  ctx.fillRect(24, h - 42, Math.round((w - 48) * barProgress), 16);

  // Labels & timestamps
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 24px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText(channelTitle, 24, 40);

  ctx.fillStyle = "#38bdf8";
  ctx.font = "bold 30px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText(formatMsClock(nowEpochMs), 24, 86);

  ctx.fillStyle = "#fbbf24";
  ctx.font = "bold 26px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText(`FRAME #${String(frameIndex).padStart(5, "0")}`, 24, 126);
}

export class DGearDualChannelController {
  private readonly videoEl: VideoWithRvfc;
  private readonly canvasEl: HTMLCanvasElement;
  private readonly onSnapshot: (snapshot: Module4Snapshot) => void;

  private sourceCanvas: CanvasWithCapture | null = null;
  private sourceStream: MediaStream | null = null;
  private running = false;
  private sourceMode: "captureStream" | "mp4-dataurl" = "captureStream";
  private rafId: number | null = null;
  private pollTimer: number | null = null;
  private rvfcId: number | null = null;

  private startPerfMs = 0;
  private lastSourceDrawMs = 0;
  private sourceFrameIndex = 0;
  private canvasFrameIndex = 0;

  private lastVideoCurrentTime = -1;
  private lastVideoProgressPerfMs = 0;
  private rvfcTimestamps: number[] = [];
  private canvasTimestamps: number[] = [];
  private events: DGearMonitorEvent[] = [];
  private cleanupListeners: Array<() => void> = [];

  readonly captureStreamSupported: boolean;
  readonly rvfcSupported: boolean;

  constructor(options: {
    videoEl: HTMLVideoElement;
    canvasEl: HTMLCanvasElement;
    onSnapshot: (snapshot: Module4Snapshot) => void;
  }) {
    this.videoEl = options.videoEl as VideoWithRvfc;
    this.canvasEl = options.canvasEl;
    this.onSnapshot = options.onSnapshot;

    const testCanvas = document.createElement("canvas") as CanvasWithCapture;
    this.captureStreamSupported = typeof testCanvas.captureStream === "function";
    this.rvfcSupported = typeof this.videoEl.requestVideoFrameCallback === "function";
  }

  setSourceMode(mode: "captureStream" | "mp4-dataurl"): void {
    if (this.sourceMode === mode) return;
    this.sourceMode = mode;
    if (this.running) {
      this.logEvent("system", "switch-source", `切换 <video> 测试源为 ${mode}`);
      void this.setupVideoSource();
    } else {
      this.emitSnapshot();
    }
  }

  clearEvents(): void {
    this.events = [];
    this.emitSnapshot();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.startPerfMs = performance.now();
    this.lastSourceDrawMs = 0;
    this.sourceFrameIndex = 0;
    this.canvasFrameIndex = 0;
    this.lastVideoCurrentTime = -1;
    this.lastVideoProgressPerfMs = performance.now();
    this.rvfcTimestamps = [];
    this.canvasTimestamps = [];

    this.canvasEl.width = 640;
    this.canvasEl.height = 360;

    this.attachMonitorListeners();
    this.logEvent("system", "start", `启动双通道测试（源：${this.sourceMode}）`);

    await this.setupVideoSource();
    this.scheduleRvfc();
    this.startDrawLoop();
    this.startPollTimer();
    this.emitSnapshot();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.logEvent("system", "stop", "已停止双通道测试");

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.rvfcId !== null && typeof this.videoEl.cancelVideoFrameCallback === "function") {
      try {
        this.videoEl.cancelVideoFrameCallback(this.rvfcId);
      } catch {
        // ignore
      }
      this.rvfcId = null;
    }

    this.teardownVideoSource();
    this.detachMonitorListeners();
    this.emitSnapshot();
  }

  destroy(): void {
    this.stop();
  }

  getSnapshot(): Module4Snapshot {
    const nowPerf = performance.now();
    const cutoff = nowPerf - 1000;
    const rvfcCount = this.rvfcTimestamps.filter((t) => t >= cutoff).length;
    const canvasCount = this.canvasTimestamps.filter((t) => t >= cutoff).length;

    const hasVideo = this.running || this.videoEl.readyState > 0;
    const currentTime = hasVideo ? Number(this.videoEl.currentTime.toFixed(3)) : null;
    const stalled =
      this.running &&
      nowPerf - this.lastVideoProgressPerfMs >= 650 &&
      (this.videoEl.paused || this.videoEl.readyState < 2 || currentTime === this.lastVideoCurrentTime);

    return {
      running: this.running,
      sourceMode: this.sourceMode,
      captureStreamSupported: this.captureStreamSupported,
      rvfcSupported: this.rvfcSupported,
      videoState: {
        paused: hasVideo ? this.videoEl.paused : null,
        ended: hasVideo ? this.videoEl.ended : null,
        readyState: hasVideo ? this.videoEl.readyState : null,
        currentTime,
        stalled,
        rvfcFps: this.rvfcSupported ? (this.running ? rvfcCount : null) : null,
        canvasFps: this.running ? canvasCount : null,
      },
      events: [...this.events],
    };
  }

  private emitSnapshot(): void {
    this.onSnapshot(this.getSnapshot());
  }

  private logEvent(
    source: DGearMonitorEvent["source"],
    event: string,
    detail?: string,
  ): void {
    const ts = Date.now();
    this.events.push({
      ts,
      timeText: formatSecondTime(ts),
      source,
      event,
      detail,
    });
    if (this.events.length > 500) {
      this.events.splice(0, this.events.length - 500);
    }
    this.emitSnapshot();
  }

  private teardownVideoSource(): void {
    try {
      this.videoEl.pause();
    } catch {
      // ignore
    }
    if (this.sourceStream) {
      for (const track of this.sourceStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.sourceStream = null;
    }
    this.videoEl.srcObject = null;
    this.videoEl.removeAttribute("src");
    try {
      this.videoEl.load();
    } catch {
      // ignore
    }
    this.sourceCanvas = null;
  }

  private async setupVideoSource(): Promise<void> {
    this.teardownVideoSource();
    if (!this.running) return;

    if (this.sourceMode === "captureStream") {
      if (!this.captureStreamSupported) {
        this.logEvent("system", "captureStream-unsupported", "当前浏览器不支持 canvas.captureStream");
        return;
      }
      const hidden = document.createElement("canvas") as CanvasWithCapture;
      hidden.width = 640;
      hidden.height = 360;
      this.sourceCanvas = hidden;
      const hiddenCtx = hidden.getContext("2d", { alpha: false });
      if (hiddenCtx) {
        drawSyncPattern(hiddenCtx, 640, 360, 0, Date.now(), 0, "LEFT <video> (captureStream)");
      }
      try {
        this.sourceStream = hidden.captureStream!(30);
        this.videoEl.muted = true;
        this.videoEl.playsInline = true;
        this.videoEl.autoplay = true;
        this.videoEl.srcObject = this.sourceStream;
        await this.videoEl.play();
      } catch (err) {
        this.logEvent(
          "video",
          "play-error",
          err instanceof Error ? err.message : String(err),
        );
      }
    } else {
      try {
        this.videoEl.srcObject = null;
        this.videoEl.muted = true;
        this.videoEl.playsInline = true;
        this.videoEl.autoplay = true;
        this.videoEl.loop = true;
        this.videoEl.src = INLINE_LOOP_MP4_DATA_URL;
        await this.videoEl.play();
      } catch (err) {
        this.logEvent(
          "video",
          "mp4-play-error",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  private startDrawLoop(): void {
    const canvasCtx = this.canvasEl.getContext("2d", { alpha: false });

    const frame = (nowPerf: number) => {
      if (!this.running) return;
      const elapsedSec = (nowPerf - this.startPerfMs) / 1000;
      const epochNow = Date.now();

      // Right visible <canvas> updates every rAF (30-60fps)
      if (canvasCtx) {
        this.canvasFrameIndex += 1;
        this.canvasTimestamps.push(nowPerf);
        while (this.canvasTimestamps.length > 0 && this.canvasTimestamps[0] < nowPerf - 1500) {
          this.canvasTimestamps.shift();
        }
        drawSyncPattern(
          canvasCtx,
          this.canvasEl.width,
          this.canvasEl.height,
          this.canvasFrameIndex,
          epochNow,
          elapsedSec,
          "RIGHT <canvas> 2D",
        );
      }

      // Left hidden source canvas updates at ~30fps when using captureStream
      if (this.sourceMode === "captureStream" && this.sourceCanvas) {
        if (nowPerf - this.lastSourceDrawMs >= 32) {
          this.lastSourceDrawMs = nowPerf;
          const srcCtx = this.sourceCanvas.getContext("2d", { alpha: false });
          if (srcCtx) {
            this.sourceFrameIndex += 1;
            drawSyncPattern(
              srcCtx,
              this.sourceCanvas.width,
              this.sourceCanvas.height,
              this.sourceFrameIndex,
              epochNow,
              elapsedSec,
              "LEFT <video> (captureStream)",
            );
          }
        }
      }

      this.rafId = requestAnimationFrame(frame);
    };

    this.rafId = requestAnimationFrame(frame);
  }

  private scheduleRvfc(): void {
    if (!this.rvfcSupported || !this.running) return;
    const onVideoFrame = () => {
      if (!this.running) return;
      const nowPerf = performance.now();
      this.rvfcTimestamps.push(nowPerf);
      while (this.rvfcTimestamps.length > 0 && this.rvfcTimestamps[0] < nowPerf - 1500) {
        this.rvfcTimestamps.shift();
      }
      this.rvfcId = this.videoEl.requestVideoFrameCallback!(onVideoFrame);
    };
    try {
      this.rvfcId = this.videoEl.requestVideoFrameCallback!(onVideoFrame);
    } catch {
      // ignore if unsupported dynamically
    }
  }

  private startPollTimer(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
    }
    this.pollTimer = window.setInterval(() => {
      if (!this.running) return;
      const ct = this.videoEl.currentTime;
      if (ct !== this.lastVideoCurrentTime && !this.videoEl.paused) {
        this.lastVideoCurrentTime = ct;
        this.lastVideoProgressPerfMs = performance.now();
      }
      this.emitSnapshot();
    }, 200);
  }

  private attachMonitorListeners(): void {
    this.detachMonitorListeners();
    const bind = (
      target: EventTarget,
      eventName: string,
      source: DGearMonitorEvent["source"],
      getDetail?: () => string | undefined,
    ) => {
      const handler = () => {
        this.logEvent(source, eventName, getDetail?.());
      };
      target.addEventListener(eventName, handler);
      this.cleanupListeners.push(() => target.removeEventListener(eventName, handler));
    };

    for (const ev of ["pause", "play", "playing", "waiting", "stalled", "error"] as const) {
      bind(this.videoEl, ev, "video", () => {
        const ct = Number.isFinite(this.videoEl.currentTime)
          ? this.videoEl.currentTime.toFixed(2)
          : "--";
        return `paused=${this.videoEl.paused} ready=${this.videoEl.readyState} t=${ct}s`;
      });
    }

    bind(document, "visibilitychange", "page", () => `visibilityState=${document.visibilityState}`);
    bind(document, "freeze", "page", () => "Page Lifecycle freeze");
    bind(document, "resume", "page", () => "Page Lifecycle resume");
    bind(window, "blur", "page", () => "window blur");
    bind(window, "focus", "page", () => "window focus");
  }

  private detachMonitorListeners(): void {
    for (const fn of this.cleanupListeners) {
      fn();
    }
    this.cleanupListeners = [];
  }
}
