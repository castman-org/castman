import {
  BENCHMARK_RESOLUTIONS,
  classifyIceCandidate,
  classifyNetworkProbeError,
  computeDiagnosticsOverview,
  computeEventRateHz,
  computeRecommendedVirtualResolution,
  evaluateSoftKeyboardDelta,
  formatDiagnosticsUploadBody,
  parseEngineVersion,
  summarizeLocalIceProbe,
  toWebSocketProbeUrl,
  WEBCODECS_PROBE_CODECS,
  WEBCODECS_PROBE_RESOLUTIONS,
  type BenchmarkResolutionSpec,
  type CarDiagnosticsReport,
  type DiagBadgeStatus,
  type Module1Snapshot,
  type Module2Snapshot,
  type Module3Snapshot,
  type Module4Snapshot,
  type Module5Snapshot,
  type Module6Snapshot,
  type NetworkProbeResultItem,
  type ParsedIceCandidate,
  type UserAgentDataLike,
  type WebCodecsMatrixEntry,
} from "../core/carDiagnostics.ts";
import type { DiagLogEvent } from "../core/diagLog.ts";
import { isNativeFullscreenSupported } from "../core/themeAndEnv.ts";
import { DGearDualChannelController } from "./dGearMonitor.ts";
import {
  probeGpuAndContexts,
  probeInlineWorkerCapabilities,
  RenderBenchmarkRunner,
  type BenchmarkPipelineId,
} from "./renderBenchmark.ts";
import { INLINE_LOOP_MP4_BYTE_SIZE } from "./sampleMp4.ts";

export interface CarDiagnosticsContext {
  roomId?: string;
  appVersion: string;
  webBuild: unknown;
  recentLogEvents: () => readonly DiagLogEvent[];
}

export interface CarDiagnosticsWorkbenchOptions {
  mountEl: HTMLElement;
  getContext: () => CarDiagnosticsContext;
  onToast?: (msg: string, level: "info" | "success" | "warn" | "error") => void;
}

type NavigatorWithExtras = Navigator & {
  userAgentData?: UserAgentDataLike & {
    getHighEntropyValues?: (hints: string[]) => Promise<UserAgentDataLike>;
  };
  deviceMemory?: number;
  wakeLock?: { request?: (type: "screen") => Promise<unknown> };
};

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function statusPillHtml(status: DiagBadgeStatus | boolean | null, trueLabel = "支持", falseLabel = "不支持"): string {
  if (typeof status === "boolean") {
    return `<span class="cdp-pill ${status ? "ok" : "error"}">${status ? escapeHtml(trueLabel) : escapeHtml(falseLabel)}</span>`;
  }
  if (status === null) {
    return `<span class="cdp-pill pending">待测</span>`;
  }
  const map: Record<DiagBadgeStatus, string> = {
    ok: "支持",
    warn: "降级",
    error: "不支持",
    pending: "探测中",
  };
  return `<span class="cdp-pill ${status}">${map[status]}</span>`;
}

function formatJsonCompact(val: unknown): string {
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

export class CarDiagnosticsWorkbench {
  private readonly mountEl: HTMLElement;
  private readonly getContext: () => CarDiagnosticsContext;
  private readonly onToast?: (msg: string, level: "info" | "success" | "warn" | "error") => void;

  private initialized = false;
  private autoProbedOnce = false;
  private cleanupGpuListeners: (() => void) | null = null;
  private cleanupTouchAndKbListeners: (() => void) | null = null;

  private benchmarkRunner = new RenderBenchmarkRunner();
  private dGearCtrl: DGearDualChannelController | null = null;
  private activeAudioCtx: AudioContext | null = null;
  private activeOscillator: OscillatorNode | null = null;

  private module1!: Module1Snapshot;
  private module2!: Module2Snapshot;
  private module3!: Module3Snapshot;
  private module4!: Module4Snapshot;
  private module5!: Module5Snapshot;
  private module6!: Module6Snapshot;

  // Interactive tracking state
  private touchActiveMap = new Map<number, { xNorm: number; yNorm: number; pointerType: string }>();
  private touchPeak = 0;
  private touchEventTimestamps: number[] = [];
  private kbBaselineInnerH = 0;
  private kbBaselineVisualH: number | null = null;
  private kbFocusTimers: number[] = [];

  private latestReportJson = "";
  private activeNetworkProbeAbort: AbortController | null = null;

  constructor(options: CarDiagnosticsWorkbenchOptions) {
    this.mountEl = options.mountEl;
    this.getContext = options.getContext;
    this.onToast = options.onToast;
    this.resetInitialSnapshots();
  }

  private resetInitialSnapshots(): void {
    this.module1 = this.collectModule1Sync();
    this.module2 = {
      probedAt: null,
      probing: false,
      apis: {
        videoDecoder: typeof VideoDecoder !== "undefined",
        videoEncoder: typeof VideoEncoder !== "undefined",
        encodedVideoChunk: typeof EncodedVideoChunk !== "undefined",
        videoFrame: typeof VideoFrame !== "undefined",
        mediaCapabilities:
          typeof navigator !== "undefined" &&
          typeof navigator.mediaCapabilities?.decodingInfo === "function",
      },
      matrix: [],
    };
    this.module3 = {
      webgl1Supported: false,
      webgl2Supported: false,
      vendor: null,
      renderer: null,
      unmaskedVendor: null,
      unmaskedRenderer: null,
      softwareRenderer: { suspected: false, matchedToken: null },
      canvas2dAttributes: null,
      offscreenCanvasSupported: typeof OffscreenCanvas !== "undefined",
      transferControlToOffscreenSupported:
        typeof HTMLCanvasElement !== "undefined" &&
        typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function",
      workerProbe: {
        tested: false,
        workerCreated: false,
        offscreenInWorker: false,
        transferredCanvasWorks: false,
        videoDecoderInWorker: false,
        videoDecoderConfigSupported: null,
        error: null,
      },
      contextLostCount: 0,
      contextRestoredCount: 0,
      contextEvents: [],
      benchmarkResolution: BENCHMARK_RESOLUTIONS[0],
      benchmarks: {},
    };
    this.module4 = {
      running: false,
      sourceMode: "captureStream",
      captureStreamSupported: false,
      rvfcSupported: false,
      videoState: {
        paused: null,
        ended: null,
        readyState: null,
        currentTime: null,
        stalled: false,
        rvfcFps: null,
        canvasFps: null,
      },
      events: [],
    };
    this.module5 = {
      apis: {
        webSocket: typeof WebSocket !== "undefined",
        rtcPeerConnection: typeof RTCPeerConnection !== "undefined",
        rtcDataChannel:
          typeof RTCPeerConnection !== "undefined" &&
          typeof RTCPeerConnection.prototype?.createDataChannel === "function",
      },
      iceProbe: {
        probing: false,
        probedAt: null,
        dataChannelOpened: false,
        candidates: [],
        summary: null,
        error: null,
      },
      customProbes: [],
    };
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    this.kbBaselineInnerH = typeof window !== "undefined" ? window.innerHeight : 0;
    this.kbBaselineVisualH =
      typeof window !== "undefined" && window.visualViewport
        ? window.visualViewport.height
        : null;
    this.module6 = {
      touch: {
        maxTouchPoints: nav?.maxTouchPoints ?? 0,
        pointerEventSupported: typeof PointerEvent !== "undefined",
        touchEventSupported:
          typeof TouchEvent !== "undefined" ||
          (typeof window !== "undefined" && "ontouchstart" in window),
        activeTouches: 0,
        peakTouches: 0,
        eventRateHz: 0,
        points: [],
      },
      keyboard: {
        focused: false,
        baselineInnerHeight: this.kbBaselineInnerH,
        currentInnerHeight: this.kbBaselineInnerH,
        baselineVisualViewportHeight: this.kbBaselineVisualH,
        currentVisualViewportHeight: this.kbBaselineVisualH,
        delta: evaluateSoftKeyboardDelta(
          this.kbBaselineInnerH,
          this.kbBaselineInnerH,
          this.kbBaselineVisualH,
          this.kbBaselineVisualH,
        ),
      },
      audio: {
        audioContextSupported:
          typeof AudioContext !== "undefined" ||
          typeof (window as Window & { webkitAudioContext?: unknown }).webkitAudioContext !== "undefined",
        audioDecoderSupported: typeof AudioDecoder !== "undefined",
        mediaDevicesSupported: Boolean(nav && nav.mediaDevices),
        getUserMediaSupported: Boolean(nav?.mediaDevices && typeof nav.mediaDevices.getUserMedia === "function"),
        toneTestStatus: "未播放",
        toneSampleRate: null,
        micTestStatus: "untested",
        micErrorName: null,
        micErrorMessage: null,
      },
    };
  }

  private collectModule1Sync(): Module1Snapshot {
    const nav = navigator as NavigatorWithExtras;
    const ua = nav.userAgent || "";
    const uaDataRaw = nav.userAgentData;
    const uaDataObj: Record<string, unknown> | null = uaDataRaw
      ? {
          brands: uaDataRaw.brands ?? null,
          mobile: uaDataRaw.mobile ?? null,
          platform: uaDataRaw.platform ?? null,
        }
      : null;

    const engine = parseEngineVersion(ua, uaDataRaw ?? null);
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    const recommendedVirtualResolution = computeRecommendedVirtualResolution(
      innerWidth,
      innerHeight,
      dpr,
    );

    return {
      collectedAt: new Date().toISOString(),
      userAgent: ua,
      userAgentData: uaDataObj,
      engine,
      isSecureContext: Boolean(window.isSecureContext),
      screen: {
        width: window.screen?.width ?? 0,
        height: window.screen?.height ?? 0,
        availWidth: window.screen?.availWidth,
        availHeight: window.screen?.availHeight,
      },
      viewport: {
        innerWidth,
        innerHeight,
        devicePixelRatio: dpr,
      },
      recommendedVirtualResolution,
      capabilities: {
        hardwareConcurrency:
          typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
        deviceMemory: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
        fullscreenSupported: isNativeFullscreenSupported(document.documentElement),
        wakeLockSupported: Boolean(nav.wakeLock && typeof nav.wakeLock.request === "function"),
      },
    };
  }

  activate(): void {
    if (!this.initialized) {
      this.renderShell();
      this.bindControls();
      this.initLiveSubsystems();
      this.initialized = true;
    } else {
      // Refresh viewport/environment metrics when re-opening
      this.module1 = this.collectModule1Sync();
      this.renderModule1();
      this.renderOverview();
    }

    if (!this.autoProbedOnce) {
      this.autoProbedOnce = true;
      void this.runAllAutoProbes();
    }
  }

  deactivate(): void {
    this.benchmarkRunner.stop();
    this.dGearCtrl?.stop();
    this.stopTone();
    this.activeNetworkProbeAbort?.abort();
    for (const t of this.kbFocusTimers) {
      window.clearTimeout(t);
    }
    this.kbFocusTimers = [];
    this.updateBenchButtonsState(false);
    this.updateDGearButtonsState();
  }

  destroy(): void {
    this.deactivate();
    this.dGearCtrl?.destroy();
    this.cleanupGpuListeners?.();
    this.cleanupTouchAndKbListeners?.();
  }

  private el<T extends HTMLElement>(id: string): T {
    const node = this.mountEl.querySelector<T>(`#${id}`);
    if (!node) {
      throw new Error(`Missing workbench element #${id}`);
    }
    return node;
  }

  private renderShell(): void {
    const origin = typeof location !== "undefined" ? location.origin : "http://127.0.0.1:5173";
    this.mountEl.innerHTML = `
      <div class="cdp-shell">
        <!-- Top Overview Bar -->
        <section class="cdp-overview" id="cdp-overview" aria-label="诊断结论总览">
          <div class="cdp-overview-head">
            <div class="cdp-overview-titles">
              <div class="cdp-eyebrow">CASTMAN 车机浏览器全维探测工作台</div>
              <div class="cdp-overview-subtitle">核心结论总览（绿：支持 · 黄：降级 · 红：不支持）</div>
            </div>
            <div class="cdp-overview-actions">
              <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-reprobe-all">重新探测全部</button>
              <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-copy-top">复制 JSON</button>
              <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-report-top">生成完整 JSON 诊断报告</button>
            </div>
          </div>
          <div class="cdp-badges-row" id="cdp-overview-badges"></div>
          <div class="cdp-reco-grid" id="cdp-overview-recos"></div>
        </section>

        <!-- Main 2-column Car Head-Unit Grid -->
        <div class="cdp-grid">
          <!-- Module 1 -->
          <article class="cdp-card" id="cdp-mod-1">
            <div class="cdp-card-head">
              <div>
                <span class="cdp-mod-num">模块 1</span>
                <h3>基础环境与视口信息</h3>
              </div>
              <button type="button" class="cdp-btn cdp-btn-ghost" id="cdp-btn-refresh-m1">刷新视口</button>
            </div>
            <div class="cdp-card-body" id="cdp-m1-body"></div>
          </article>

          <!-- Module 5 -->
          <article class="cdp-card" id="cdp-mod-5">
            <div class="cdp-card-head">
              <div>
                <span class="cdp-mod-num">模块 5</span>
                <h3>网络、私有网段与传输通道探测</h3>
              </div>
              <button type="button" class="cdp-btn cdp-btn-ghost" id="cdp-btn-reprobe-ice">重测本地 ICE</button>
            </div>
            <div class="cdp-card-body">
              <div class="cdp-kv-strip" id="cdp-m5-apis"></div>
              <div class="cdp-subbox" id="cdp-m5-ice-box"></div>
              <div class="cdp-subbox">
                <div class="cdp-subbox-title">自定义地址连通性探测（3 秒超时 · 私有网段 / Mixed Content 检测）</div>
                <div class="cdp-preset-row">
                  <button type="button" class="cdp-btn cdp-btn-chip" data-cdp-url="${escapeHtml(origin)}">当前页面 origin</button>
                  <button type="button" class="cdp-btn cdp-btn-chip" data-cdp-url="http://192.168.43.1:2952">http://192.168.43.1:2952</button>
                  <button type="button" class="cdp-btn cdp-btn-chip" data-cdp-url="http://203.0.113.1:2952">http://203.0.113.1:2952</button>
                </div>
                <div class="cdp-input-row">
                  <input type="url" class="cdp-input" id="cdp-m5-url-input" value="${escapeHtml(origin)}" placeholder="输入 http:// 或 ws:// 目标地址" autocomplete="off" />
                </div>
                <div class="cdp-btn-row">
                  <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-probe-fetch">Fetch 普通</button>
                  <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-probe-nocors">Fetch no-cors</button>
                  <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-probe-ws">WebSocket</button>
                  <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-probe-all-net">三项依次探测</button>
                </div>
                <div class="cdp-probe-results" id="cdp-m5-results">
                  <div class="cdp-muted">点击上方按钮发起探测，支持区分超时、连接拒绝、Mixed Content 与安全策略阻止。</div>
                </div>
              </div>
            </div>
          </article>

          <!-- Module 2 (Full Width) -->
          <article class="cdp-card cdp-card-wide" id="cdp-mod-2">
            <div class="cdp-card-head">
              <div>
                <span class="cdp-mod-num">模块 2</span>
                <h3>WebCodecs 硬解能力矩阵探测</h3>
              </div>
              <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-reprobe-m2">重新探测矩阵</button>
            </div>
            <div class="cdp-card-body">
              <div class="cdp-kv-strip" id="cdp-m2-apis"></div>
              <div class="cdp-table-wrap thin-scroll">
                <table class="cdp-table" id="cdp-m2-table">
                  <thead>
                    <tr>
                      <th>编码格式</th>
                      <th>Codec 字串</th>
                      <th>分辨率</th>
                      <th>prefer-hardware</th>
                      <th>prefer-software</th>
                      <th>MediaCapabilities (smooth / powerEfficient)</th>
                    </tr>
                  </thead>
                  <tbody id="cdp-m2-tbody">
                    <tr><td colspan="6" class="cdp-muted">准备异步探测…</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </article>

          <!-- Module 3 (Full Width) -->
          <article class="cdp-card cdp-card-wide" id="cdp-mod-3">
            <div class="cdp-card-head">
              <div>
                <span class="cdp-mod-num">模块 3 · 核心</span>
                <h3>渲染管线与硬件加速真伪压测</h3>
              </div>
              <button type="button" class="cdp-btn cdp-btn-ghost" id="cdp-btn-reprobe-worker">重测 Worker / GPU</button>
            </div>
            <div class="cdp-card-body">
              <canvas id="cdp-persistent-gl" width="32" height="32" style="position:absolute;width:1px;height:1px;opacity:0.01;pointer-events:none;"></canvas>
              <div class="cdp-m3-top-grid">
                <div class="cdp-subbox" id="cdp-m3-gpu-box"></div>
                <div class="cdp-subbox" id="cdp-m3-ctx-box"></div>
              </div>
              <div class="cdp-subbox cdp-bench-box">
                <div class="cdp-bench-toolbar">
                  <div class="cdp-bench-res-group" role="group" aria-label="压测分辨率">
                    ${BENCHMARK_RESOLUTIONS.map(
                      (r, i) =>
                        `<button type="button" class="cdp-btn cdp-btn-chip${i === 0 ? " active" : ""}" data-cdp-bench-res="${r.label}">${r.label}</button>`,
                    ).join("")}
                  </div>
                  <div class="cdp-bench-action-group">
                    <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-bench-all">开始 5 秒压测（三项依次）</button>
                    <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-bench-canvas2d">单测 Canvas 2D</button>
                    <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-bench-webgl2d">单测 WebGL 2D</button>
                    <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-bench-yuv">单测 YUV420P</button>
                    <button type="button" class="cdp-btn cdp-btn-danger" id="cdp-btn-bench-stop" disabled>停止压测</button>
                  </div>
                </div>
                <div class="cdp-bench-live-row">
                  <div class="cdp-bench-status" id="cdp-bench-status">待命：选择分辨率并点击「开始 5 秒压测」分别测量 Canvas 2D、WebGL 2D 纹理上传与 WebGL YUV420P 着色器渲染的真实 FPS / 平均耗时 / P95 耗时。</div>
                  <div class="cdp-bench-preview-host" id="cdp-bench-preview-host">
                    <div class="cdp-muted">压测实时渲染预览区</div>
                  </div>
                </div>
                <div class="cdp-bench-cards" id="cdp-bench-cards"></div>
              </div>
            </div>
          </article>

          <!-- Module 4 (Full Width) -->
          <article class="cdp-card cdp-card-wide" id="cdp-mod-4">
            <div class="cdp-card-head">
              <div>
                <span class="cdp-mod-num">模块 4</span>
                <h3>D 挡行车拦截双通道对比区</h3>
              </div>
              <div class="cdp-btn-row">
                <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-dgear-toggle">启动双通道测试</button>
                <button type="button" class="cdp-btn cdp-btn-chip active" id="cdp-btn-dgear-src-stream" data-dgear-src="captureStream">离线 Canvas Stream (30fps)</button>
                <button type="button" class="cdp-btn cdp-btn-chip" id="cdp-btn-dgear-src-mp4" data-dgear-src="mp4-dataurl">内联循环 MP4 (${Math.round(INLINE_LOOP_MP4_BYTE_SIZE / 1024)}KB)</button>
                <button type="button" class="cdp-btn cdp-btn-ghost" id="cdp-btn-dgear-clear">清空日志</button>
              </div>
            </div>
            <div class="cdp-card-body">
              <div class="cdp-dgear-stage">
                <div class="cdp-dgear-pane">
                  <div class="cdp-dgear-pane-title">左通道：&lt;video autoplay muted playsinline&gt;</div>
                  <div class="cdp-dgear-media-box">
                    <video id="cdp-dgear-video" autoplay muted playsinline></video>
                  </div>
                </div>
                <div class="cdp-dgear-pane">
                  <div class="cdp-dgear-pane-title">右通道：可见 &lt;canvas&gt; 同步绘制</div>
                  <div class="cdp-dgear-media-box">
                    <canvas id="cdp-dgear-canvas" width="640" height="360"></canvas>
                  </div>
                </div>
              </div>
              <div class="cdp-dgear-monitor" id="cdp-dgear-monitor"></div>
              <div class="cdp-subbox">
                <div class="cdp-subbox-title">拦截事件实时日志（精确到秒 · 200ms 状态轮询）</div>
                <pre class="cdp-event-log thin-scroll" id="cdp-dgear-log">等待启动双通道测试…</pre>
              </div>
            </div>
          </article>

          <!-- Module 6 (Full Width) -->
          <article class="cdp-card cdp-card-wide" id="cdp-mod-6">
            <div class="cdp-card-head">
              <div>
                <span class="cdp-mod-num">模块 6</span>
                <h3>触控反控、软键盘与音频探测</h3>
              </div>
              <button type="button" class="cdp-btn cdp-btn-ghost" id="cdp-btn-reset-touch">重置触控统计</button>
            </div>
            <div class="cdp-card-body cdp-m6-grid">
              <!-- 6.1 Multi-touch -->
              <div class="cdp-subbox">
                <div class="cdp-subbox-title">1) 多点触控测试板（单指拖动 / 双指缩放）</div>
                <div class="cdp-kv-strip" id="cdp-m6-touch-caps"></div>
                <canvas class="cdp-touch-pad" id="cdp-touch-pad" width="640" height="320"></canvas>
                <div class="cdp-touch-readout" id="cdp-m6-touch-readout">在上方触控板滑动或双指触摸以观测实时坐标 (0.000 ~ 1.000) 与上报频率 (Hz)</div>
              </div>

              <!-- 6.2 Keyboard & 6.3 Audio/Mic -->
              <div class="cdp-m6-right">
                <div class="cdp-subbox">
                  <div class="cdp-subbox-title">2) 原生软键盘视口挤压检测</div>
                  <div class="cdp-input-row">
                    <input type="text" class="cdp-input" id="cdp-kb-input" placeholder="点击此处弹出车机软键盘，自动检测高度变化…" autocomplete="off" />
                    <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-kb-blur">失焦收起</button>
                  </div>
                  <div id="cdp-m6-kb-readout"></div>
                </div>

                <div class="cdp-subbox">
                  <div class="cdp-subbox-title">3) 网页音频与麦克风权限探测</div>
                  <div class="cdp-kv-strip" id="cdp-m6-audio-caps"></div>
                  <div class="cdp-btn-row">
                    <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-play-tone">播放 440Hz 提示音</button>
                    <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-test-mic">测试麦克风权限</button>
                  </div>
                  <div id="cdp-m6-audio-readout"></div>
                </div>
              </div>
            </div>
          </article>
        </div>

        <!-- Module 7: Bottom Report Export Bar -->
        <section class="cdp-export-bar" id="cdp-mod-7" aria-label="诊断报告一键导出">
          <div class="cdp-export-head">
            <div>
              <span class="cdp-mod-num">模块 7</span>
              <h3>诊断报告一键导出</h3>
            </div>
            <div class="cdp-btn-row">
              <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-report-bottom">生成完整 JSON 诊断报告</button>
              <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-copy-bottom">一键复制到剪贴板</button>
              <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-view-json">弹窗查看纯文本 JSON</button>
            </div>
          </div>
          <div class="cdp-export-upload-row">
            <label class="cdp-label" for="cdp-upload-endpoint">后端上报接口</label>
            <input type="text" class="cdp-input" id="cdp-upload-endpoint" value="/api/diagnostics/logs" placeholder="默认 /api/diagnostics/logs，可修改为 /api/diagnostics 或局域网地址" />
            <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-upload-report">上报到后端保存</button>
          </div>
          <div class="cdp-upload-status" id="cdp-upload-status" style="display:none;"></div>
        </section>

        <!-- Plaintext JSON Preview Overlay -->
        <div class="cdp-json-modal" id="cdp-json-modal" style="display:none;" role="dialog" aria-modal="true" aria-label="完整 JSON 诊断报告">
          <div class="cdp-json-dialog">
            <div class="cdp-json-dialog-head">
              <h3>完整 JSON 诊断报告（可复制或直接拍照记录）</h3>
              <div class="cdp-btn-row">
                <button type="button" class="cdp-btn cdp-btn-secondary" id="cdp-btn-json-copy">复制全部</button>
                <button type="button" class="cdp-btn cdp-btn-primary" id="cdp-btn-json-close">关闭弹窗</button>
              </div>
            </div>
            <textarea class="cdp-json-textarea thin-scroll" id="cdp-json-textarea" readonly></textarea>
          </div>
        </div>
      </div>
    `;
  }

  private bindControls(): void {
    this.el("cdp-btn-reprobe-all").addEventListener("click", () => {
      void this.runAllAutoProbes();
    });
    this.el("cdp-btn-refresh-m1").addEventListener("click", () => {
      this.module1 = this.collectModule1Sync();
      void this.enrichHighEntropyUaData();
      this.renderModule1();
      this.renderOverview();
      this.onToast?.("已刷新环境与视口信息", "info");
    });
    this.el("cdp-btn-reprobe-m2").addEventListener("click", () => {
      void this.probeModule2();
    });
    this.el("cdp-btn-reprobe-worker").addEventListener("click", () => {
      void this.probeModule3Worker();
    });
    this.el("cdp-btn-reprobe-ice").addEventListener("click", () => {
      void this.probeLocalIce();
    });

    // Benchmark resolution switches
    this.mountEl.querySelectorAll<HTMLButtonElement>("[data-cdp-bench-res]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (this.benchmarkRunner.isRunning()) {
          this.onToast?.("压测运行中，请先停止再切换分辨率", "warn");
          return;
        }
        const label = btn.dataset.cdpBenchRes;
        const found = BENCHMARK_RESOLUTIONS.find((r) => r.label === label);
        if (!found) return;
        this.module3.benchmarkResolution = found;
        this.mountEl
          .querySelectorAll<HTMLButtonElement>("[data-cdp-bench-res]")
          .forEach((b) => b.classList.toggle("active", b === btn));
        this.renderModule3BenchCards();
      });
    });

    this.el("cdp-btn-bench-all").addEventListener("click", () => {
      void this.runBenchmarks(["canvas2d", "webgl2d", "webgl-yuv"]);
    });
    this.el("cdp-btn-bench-canvas2d").addEventListener("click", () => {
      void this.runBenchmarks(["canvas2d"]);
    });
    this.el("cdp-btn-bench-webgl2d").addEventListener("click", () => {
      void this.runBenchmarks(["webgl2d"]);
    });
    this.el("cdp-btn-bench-yuv").addEventListener("click", () => {
      void this.runBenchmarks(["webgl-yuv"]);
    });
    this.el("cdp-btn-bench-stop").addEventListener("click", () => {
      this.benchmarkRunner.stop();
      this.updateBenchButtonsState(false);
      this.el("cdp-bench-status").textContent = "已手动停止压测";
    });

    // Module 4 controls
    this.el("cdp-btn-dgear-toggle").addEventListener("click", () => {
      if (!this.dGearCtrl) return;
      if (this.module4.running) {
        this.dGearCtrl.stop();
      } else {
        void this.dGearCtrl.start();
      }
      this.updateDGearButtonsState();
    });
    this.el("cdp-btn-dgear-src-stream").addEventListener("click", () => {
      this.dGearCtrl?.setSourceMode("captureStream");
      this.updateDGearButtonsState();
    });
    this.el("cdp-btn-dgear-src-mp4").addEventListener("click", () => {
      this.dGearCtrl?.setSourceMode("mp4-dataurl");
      this.updateDGearButtonsState();
    });
    this.el("cdp-btn-dgear-clear").addEventListener("click", () => {
      this.dGearCtrl?.clearEvents();
    });

    // Module 5 preset URLs & probes
    this.mountEl.querySelectorAll<HTMLButtonElement>("[data-cdp-url]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const input = this.el<HTMLInputElement>("cdp-m5-url-input");
        input.value = btn.dataset.cdpUrl || "";
      });
    });
    this.el("cdp-btn-probe-fetch").addEventListener("click", () => {
      void this.runNetworkProbes(["fetch"]);
    });
    this.el("cdp-btn-probe-nocors").addEventListener("click", () => {
      void this.runNetworkProbes(["fetch-no-cors"]);
    });
    this.el("cdp-btn-probe-ws").addEventListener("click", () => {
      void this.runNetworkProbes(["websocket"]);
    });
    this.el("cdp-btn-probe-all-net").addEventListener("click", () => {
      void this.runNetworkProbes(["fetch", "fetch-no-cors", "websocket"]);
    });

    // Module 6 controls
    this.el("cdp-btn-reset-touch").addEventListener("click", () => {
      this.touchActiveMap.clear();
      this.touchPeak = 0;
      this.touchEventTimestamps = [];
      this.module6.touch.activeTouches = 0;
      this.module6.touch.peakTouches = 0;
      this.module6.touch.eventRateHz = 0;
      this.module6.touch.points = [];
      this.drawTouchPad();
      this.renderModule6Touch();
    });
    this.el("cdp-btn-kb-blur").addEventListener("click", () => {
      this.el<HTMLInputElement>("cdp-kb-input").blur();
    });
    this.el("cdp-btn-play-tone").addEventListener("click", () => {
      void this.play440HzTone();
    });
    this.el("cdp-btn-test-mic").addEventListener("click", () => {
      void this.testMicrophonePermission();
    });

    // Module 7 report & export controls
    const generateAndOpen = () => {
      this.refreshReportJson();
      this.openJsonModal();
    };
    const copyReport = async () => {
      this.refreshReportJson();
      await this.copyText(this.latestReportJson);
    };
    this.el("cdp-btn-report-top").addEventListener("click", generateAndOpen);
    this.el("cdp-btn-report-bottom").addEventListener("click", generateAndOpen);
    this.el("cdp-btn-view-json").addEventListener("click", generateAndOpen);
    this.el("cdp-btn-copy-top").addEventListener("click", () => void copyReport());
    this.el("cdp-btn-copy-bottom").addEventListener("click", () => void copyReport());
    this.el("cdp-btn-json-copy").addEventListener("click", () => void copyReport());
    this.el("cdp-btn-json-close").addEventListener("click", () => {
      this.el("cdp-json-modal").style.display = "none";
    });
    this.el("cdp-json-modal").addEventListener("click", (ev) => {
      if (ev.target === this.el("cdp-json-modal")) {
        this.el("cdp-json-modal").style.display = "none";
      }
    });
    this.el("cdp-btn-upload-report").addEventListener("click", () => {
      void this.uploadReport();
    });
  }

  private initLiveSubsystems(): void {
    // Module 3 GPU + context loss listeners
    const glCanvas = this.el<HTMLCanvasElement>("cdp-persistent-gl");
    const gpuProbe = probeGpuAndContexts(glCanvas, (evt) => {
      if (evt.type === "lost") {
        this.module3.contextLostCount += 1;
      } else {
        this.module3.contextRestoredCount += 1;
      }
      this.module3.contextEvents.push({
        type: evt.type,
        ts: evt.ts,
        iso: new Date(evt.ts).toISOString(),
      });
      if (this.module3.contextEvents.length > 50) {
        this.module3.contextEvents.shift();
      }
      this.renderModule3Meta();
      this.renderOverview();
    });
    this.cleanupGpuListeners = gpuProbe.cleanup;
    this.module3.webgl1Supported = gpuProbe.webgl1Supported;
    this.module3.webgl2Supported = gpuProbe.webgl2Supported;
    this.module3.vendor = gpuProbe.vendor;
    this.module3.renderer = gpuProbe.renderer;
    this.module3.unmaskedVendor = gpuProbe.unmaskedVendor;
    this.module3.unmaskedRenderer = gpuProbe.unmaskedRenderer;
    this.module3.softwareRenderer = gpuProbe.softwareRenderer;
    this.module3.canvas2dAttributes = gpuProbe.canvas2dAttributes;
    this.module3.offscreenCanvasSupported = gpuProbe.offscreenCanvasSupported;
    this.module3.transferControlToOffscreenSupported =
      gpuProbe.transferControlToOffscreenSupported;

    // Module 4 D-Gear Controller
    this.dGearCtrl = new DGearDualChannelController({
      videoEl: this.el<HTMLVideoElement>("cdp-dgear-video"),
      canvasEl: this.el<HTMLCanvasElement>("cdp-dgear-canvas"),
      onSnapshot: (snap) => {
        this.module4 = snap;
        this.renderModule4();
        this.renderOverview();
      },
    });
    this.module4 = this.dGearCtrl.getSnapshot();

    // Module 6 Touch Pad & Soft Keyboard listeners
    this.setupTouchAndKeyboardListeners();

    // Initial render of synchronous data
    this.renderModule1();
    this.renderModule2();
    this.renderModule3Meta();
    this.renderModule3BenchCards();
    this.renderModule4();
    this.renderModule5();
    this.renderModule6Touch();
    this.renderModule6Keyboard();
    this.renderModule6Audio();
    this.renderOverview();
  }

  private async runAllAutoProbes(): Promise<void> {
    this.module1 = this.collectModule1Sync();
    this.renderModule1();
    this.renderOverview();

    await Promise.all([
      this.enrichHighEntropyUaData(),
      this.probeModule2(),
      this.probeModule3Worker(),
      this.probeLocalIce(),
    ]);
  }

  private async enrichHighEntropyUaData(): Promise<void> {
    const nav = navigator as NavigatorWithExtras;
    if (!nav.userAgentData?.getHighEntropyValues) return;
    try {
      const high = await nav.userAgentData.getHighEntropyValues([
        "architecture",
        "model",
        "platform",
        "platformVersion",
        "uaFullVersion",
        "fullVersionList",
      ]);
      this.module1.userAgentData = {
        brands: nav.userAgentData.brands ?? null,
        mobile: nav.userAgentData.mobile ?? null,
        platform: high.platform ?? nav.userAgentData.platform ?? null,
        platformVersion: high.platformVersion ?? null,
        architecture: high.architecture ?? null,
        model: high.model ?? null,
        uaFullVersion: high.uaFullVersion ?? null,
        fullVersionList: high.fullVersionList ?? null,
      };
      this.module1.engine = parseEngineVersion(this.module1.userAgent, high);
      this.renderModule1();
      this.renderOverview();
    } catch {
      // Ignore restricted client hints
    }
  }

  private async probeModule2(): Promise<void> {
    this.module2.probing = true;
    this.module2.matrix = [];
    this.renderModule2();
    this.renderOverview();

    const hasVideoDecoder =
      typeof VideoDecoder !== "undefined" && typeof VideoDecoder.isConfigSupported === "function";
    const hasMediaCaps =
      typeof navigator !== "undefined" &&
      typeof navigator.mediaCapabilities?.decodingInfo === "function";

    const entries: WebCodecsMatrixEntry[] = [];
    for (const codecSpec of WEBCODECS_PROBE_CODECS) {
      for (const resSpec of WEBCODECS_PROBE_RESOLUTIONS) {
        let hwSupported: boolean | null = null;
        let swSupported: boolean | null = null;
        let mcSupported: boolean | null = null;
        let mcSmooth: boolean | null = null;
        let mcPowerEfficient: boolean | null = null;
        let error: string | undefined;

        if (hasVideoDecoder) {
          try {
            const hw = await VideoDecoder.isConfigSupported({
              codec: codecSpec.codec,
              codedWidth: resSpec.width,
              codedHeight: resSpec.height,
              hardwareAcceleration: "prefer-hardware",
            });
            hwSupported = Boolean(hw?.supported);
          } catch (err) {
            hwSupported = false;
            error = err instanceof Error ? err.message : String(err);
          }

          try {
            const sw = await VideoDecoder.isConfigSupported({
              codec: codecSpec.codec,
              codedWidth: resSpec.width,
              codedHeight: resSpec.height,
              hardwareAcceleration: "prefer-software",
            });
            swSupported = Boolean(sw?.supported);
          } catch (err) {
            swSupported = false;
            if (!error) error = err instanceof Error ? err.message : String(err);
          }
        }

        if (hasMediaCaps) {
          const checkMc = async (contentType: string) => {
            return navigator.mediaCapabilities.decodingInfo({
              type: "file",
              video: {
                contentType,
                width: resSpec.width,
                height: resSpec.height,
                bitrate: resSpec.bitrate,
                framerate: 30,
              },
            });
          };
          try {
            let info = await checkMc(codecSpec.mimeType);
            if (!info.supported && codecSpec.fallbackMimeType) {
              info = await checkMc(codecSpec.fallbackMimeType);
            }
            mcSupported = Boolean(info.supported);
            mcSmooth = Boolean(info.smooth);
            mcPowerEfficient = Boolean(info.powerEfficient);
          } catch {
            mcSupported = false;
            mcSmooth = false;
            mcPowerEfficient = false;
          }
        }

        entries.push({
          codecId: codecSpec.id,
          label: codecSpec.label,
          codec: codecSpec.codec,
          resolution: resSpec.label,
          width: resSpec.width,
          height: resSpec.height,
          hwSupported,
          swSupported,
          mcSupported,
          mcSmooth,
          mcPowerEfficient,
          error,
        });
      }
    }

    this.module2.matrix = entries;
    this.module2.probing = false;
    this.module2.probedAt = new Date().toISOString();
    this.renderModule2();
    this.renderOverview();
  }

  private async probeModule3Worker(): Promise<void> {
    this.module3.workerProbe = await probeInlineWorkerCapabilities();
    this.renderModule3Meta();
    this.renderOverview();
  }

  private async runBenchmarks(pipelines: readonly BenchmarkPipelineId[]): Promise<void> {
    if (this.benchmarkRunner.isRunning()) return;
    this.updateBenchButtonsState(true);
    const res = this.module3.benchmarkResolution;
    const host = this.el("cdp-bench-preview-host");
    const statusEl = this.el("cdp-bench-status");

    try {
      for (const pipeline of pipelines) {
        const label =
          pipeline === "canvas2d"
            ? "Canvas 2D 绘制"
            : pipeline === "webgl2d"
              ? "WebGL 2D 纹理上传"
              : "WebGL YUV420P 着色器渲染";
        statusEl.textContent = `正在压测 [${label}] (${res.label})…`;
        const result = await this.benchmarkRunner.runSingle(
          pipeline,
          res,
          host,
          ({ remainingMs, currentFps }) => {
            statusEl.textContent = `正在压测 [${label}] (${res.label}) · 实时 ${currentFps} fps · 剩余 ${(remainingMs / 1000).toFixed(1)}s`;
          },
          5000,
        );
        this.module3.benchmarks[pipeline] = result;
        this.renderModule3BenchCards();
        if (result.stats.elapsedMs < 4600 && pipelines.length > 1) {
          // Stopped early by user
          break;
        }
      }
      statusEl.textContent = `压测完成（分辨率 ${res.label}），数据已写入诊断报告。`;
    } finally {
      this.updateBenchButtonsState(false);
      this.renderOverview();
    }
  }

  private updateBenchButtonsState(running: boolean): void {
    const ids = [
      "cdp-btn-bench-all",
      "cdp-btn-bench-canvas2d",
      "cdp-btn-bench-webgl2d",
      "cdp-btn-bench-yuv",
    ];
    for (const id of ids) {
      const btn = this.mountEl.querySelector<HTMLButtonElement>(`#${id}`);
      if (btn) btn.disabled = running;
    }
    const stopBtn = this.mountEl.querySelector<HTMLButtonElement>("#cdp-btn-bench-stop");
    if (stopBtn) stopBtn.disabled = !running;
  }

  private async probeLocalIce(): Promise<void> {
    if (typeof RTCPeerConnection === "undefined") {
      this.module5.iceProbe = {
        probing: false,
        probedAt: new Date().toISOString(),
        dataChannelOpened: false,
        candidates: [],
        summary: summarizeLocalIceProbe([]),
        error: "RTCPeerConnection 不可用",
      };
      this.renderModule5();
      this.renderOverview();
      return;
    }

    this.module5.iceProbe.probing = true;
    this.module5.iceProbe.candidates = [];
    this.module5.iceProbe.error = null;
    this.renderModule5();
    this.renderOverview();

    const candidates: ParsedIceCandidate[] = [];
    const seen = new Set<string>();
    let pc1: RTCPeerConnection | null = null;
    let pc2: RTCPeerConnection | null = null;
    let dataChannelOpened = false;

    try {
      pc1 = new RTCPeerConnection({ iceServers: [] });
      pc2 = new RTCPeerConnection({ iceServers: [] });
      const dc1 = pc1.createDataChannel("diag-loopback");
      const dcOpenPromise = new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(() => resolve(false), 2200);
        dc1.onopen = () => {
          window.clearTimeout(timer);
          resolve(true);
        };
      });

      pc2.ondatachannel = (ev) => {
        ev.channel.onopen = () => {
          dataChannelOpened = true;
        };
      };

      const gatherDone = new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => resolve(), 2000);
        pc1!.onicecandidate = (ev) => {
          if (ev.candidate?.candidate) {
            const line = ev.candidate.candidate;
            if (!seen.has(line)) {
              seen.add(line);
              candidates.push(classifyIceCandidate(line));
            }
            void pc2?.addIceCandidate(ev.candidate).catch(() => {});
          } else if (!ev.candidate) {
            window.clearTimeout(timer);
            resolve();
          }
        };
        pc2!.onicecandidate = (ev) => {
          if (ev.candidate?.candidate) {
            void pc1?.addIceCandidate(ev.candidate).catch(() => {});
          }
        };
      });

      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);

      await gatherDone;
      dataChannelOpened = (await dcOpenPromise) || dataChannelOpened;

      this.module5.iceProbe = {
        probing: false,
        probedAt: new Date().toISOString(),
        dataChannelOpened,
        candidates,
        summary: summarizeLocalIceProbe(candidates),
        error: null,
      };
    } catch (err) {
      this.module5.iceProbe = {
        probing: false,
        probedAt: new Date().toISOString(),
        dataChannelOpened,
        candidates,
        summary: summarizeLocalIceProbe(candidates),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      try { pc1?.close(); } catch { /* ignore */ }
      try { pc2?.close(); } catch { /* ignore */ }
      this.renderModule5();
      this.renderOverview();
    }
  }

  private async runNetworkProbes(
    modes: ReadonlyArray<"fetch" | "fetch-no-cors" | "websocket">,
  ): Promise<void> {
    const rawUrl = this.el<HTMLInputElement>("cdp-m5-url-input").value.trim();
    if (!rawUrl) {
      this.onToast?.("请先输入探测地址", "warn");
      return;
    }

    this.activeNetworkProbeAbort?.abort();
    const controller = new AbortController();
    this.activeNetworkProbeAbort = controller;

    for (const mode of modes) {
      if (controller.signal.aborted) break;
      const item =
        mode === "websocket"
          ? await this.probeSingleWebSocket(rawUrl, controller.signal)
          : await this.probeSingleFetch(rawUrl, mode, controller.signal);
      this.module5.customProbes.unshift(item);
      if (this.module5.customProbes.length > 18) {
        this.module5.customProbes.length = 18;
      }
      this.renderModule5Results();
    }
  }

  private async probeSingleFetch(
    targetUrl: string,
    mode: "fetch" | "fetch-no-cors",
    parentSignal: AbortSignal,
  ): Promise<NetworkProbeResultItem> {
    const startMs = performance.now();
    const timeoutController = new AbortController();
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, 3000);
    const onParentAbort = () => timeoutController.abort();
    parentSignal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const resp = await fetch(targetUrl, {
        method: "GET",
        mode: mode === "fetch-no-cors" ? "no-cors" : "cors",
        cache: "no-store",
        signal: timeoutController.signal,
      });
      const rttMs = Math.round(performance.now() - startMs);
      const isOpaque = resp.type === "opaque";
      return {
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        url: targetUrl,
        mode,
        ok: true,
        statusCode: resp.status || undefined,
        rttMs,
        label: isOpaque ? "可达 (opaque 响应)" : `可达 (HTTP ${resp.status})`,
        detail: isOpaque
          ? "no-cors 收到不透明响应，说明网络可达且未被策略拦截"
          : `HTTP ${resp.status} ${resp.statusText || ""}`.trim(),
        ts: Date.now(),
      };
    } catch (err) {
      const rttMs = Math.round(performance.now() - startMs);
      const errorObj = err instanceof Error ? err : new Error(String(err));
      const classified = classifyNetworkProbeError({
        pageProtocol: location.protocol,
        targetUrl,
        mode,
        timedOut,
        elapsedMs: rttMs,
        errorName: errorObj.name,
        errorMessage: errorObj.message,
      });
      return {
        id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        url: targetUrl,
        mode,
        ok: false,
        rttMs,
        category: classified.category,
        label: classified.label,
        detail: classified.detail,
        ts: Date.now(),
      };
    } finally {
      window.clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  private async probeSingleWebSocket(
    targetUrl: string,
    parentSignal: AbortSignal,
  ): Promise<NetworkProbeResultItem> {
    const wsUrl = toWebSocketProbeUrl(targetUrl);
    if (!wsUrl) {
      return {
        id: `${Date.now()}-ws`,
        url: targetUrl,
        mode: "websocket",
        ok: false,
        rttMs: 0,
        category: "network-error",
        label: "URL 格式无效",
        detail: "请输入有效的 http(s):// 或 ws(s):// 地址",
        ts: Date.now(),
      };
    }

    const startMs = performance.now();
    return await new Promise<NetworkProbeResultItem>((resolve) => {
      let settled = false;
      let ws: WebSocket | null = null;
      const finish = (item: NetworkProbeResultItem) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        parentSignal.removeEventListener("abort", onAbort);
        try {
          ws?.close();
        } catch {
          // ignore
        }
        resolve(item);
      };

      const onAbort = () => {
        finish({
          id: `${Date.now()}-ws`,
          url: wsUrl,
          mode: "websocket",
          ok: false,
          rttMs: Math.round(performance.now() - startMs),
          category: "timeout",
          label: "已取消",
          detail: "探测已中止",
          ts: Date.now(),
        });
      };
      parentSignal.addEventListener("abort", onAbort, { once: true });

      const timer = window.setTimeout(() => {
        const rttMs = Math.round(performance.now() - startMs);
        const classified = classifyNetworkProbeError({
          pageProtocol: location.protocol,
          targetUrl: wsUrl,
          mode: "websocket",
          timedOut: true,
          elapsedMs: rttMs,
        });
        finish({
          id: `${Date.now()}-ws`,
          url: wsUrl,
          mode: "websocket",
          ok: false,
          rttMs,
          category: classified.category,
          label: classified.label,
          detail: classified.detail,
          ts: Date.now(),
        });
      }, 3000);

      try {
        ws = new WebSocket(wsUrl);
        ws.onopen = () => {
          const rttMs = Math.round(performance.now() - startMs);
          finish({
            id: `${Date.now()}-ws`,
            url: wsUrl,
            mode: "websocket",
            ok: true,
            rttMs,
            label: "WebSocket 握手成功",
            detail: `通道可正常建连，RTT ${rttMs} ms`,
            ts: Date.now(),
          });
        };
        ws.onclose = (ev) => {
          const rttMs = Math.round(performance.now() - startMs);
          const classified = classifyNetworkProbeError({
            pageProtocol: location.protocol,
            targetUrl: wsUrl,
            mode: "websocket",
            elapsedMs: rttMs,
            wsCloseCode: ev.code,
          });
          finish({
            id: `${Date.now()}-ws`,
            url: wsUrl,
            mode: "websocket",
            ok: false,
            rttMs,
            category: classified.category,
            label: classified.label,
            detail: classified.detail,
            ts: Date.now(),
          });
        };
        ws.onerror = () => {
          // Wait briefly for onclose with close code unless sync failure
        };
      } catch (err) {
        const rttMs = Math.round(performance.now() - startMs);
        const errorObj = err instanceof Error ? err : new Error(String(err));
        const classified = classifyNetworkProbeError({
          pageProtocol: location.protocol,
          targetUrl: wsUrl,
          mode: "websocket",
          elapsedMs: rttMs,
          errorName: errorObj.name,
          errorMessage: errorObj.message,
        });
        finish({
          id: `${Date.now()}-ws`,
          url: wsUrl,
          mode: "websocket",
          ok: false,
          rttMs,
          category: classified.category,
          label: classified.label,
          detail: classified.detail,
          ts: Date.now(),
        });
      }
    });
  }

  private setupTouchAndKeyboardListeners(): void {
    this.cleanupTouchAndKbListeners?.();
    const cleanups: Array<() => void> = [];
    const bind = (target: EventTarget, type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
      target.addEventListener(type, fn, opts);
      cleanups.push(() => target.removeEventListener(type, fn, opts));
    };

    const pad = this.el<HTMLCanvasElement>("cdp-touch-pad");
    const updateTouchPoint = (ev: PointerEvent, remove = false) => {
      const rect = pad.getBoundingClientRect();
      const now = performance.now();
      this.touchEventTimestamps.push(now);
      while (this.touchEventTimestamps.length > 0 && this.touchEventTimestamps[0] < now - 1500) {
        this.touchEventTimestamps.shift();
      }
      if (remove) {
        this.touchActiveMap.delete(ev.pointerId);
      } else if (rect.width > 0 && rect.height > 0) {
        const xNorm = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
        const yNorm = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
        this.touchActiveMap.set(ev.pointerId, {
          xNorm: Number(xNorm.toFixed(3)),
          yNorm: Number(yNorm.toFixed(3)),
          pointerType: ev.pointerType || "unknown",
        });
      }
      this.touchPeak = Math.max(this.touchPeak, this.touchActiveMap.size);
      this.module6.touch.activeTouches = this.touchActiveMap.size;
      this.module6.touch.peakTouches = this.touchPeak;
      this.module6.touch.eventRateHz = computeEventRateHz(this.touchEventTimestamps, now, 1000);
      this.module6.touch.points = Array.from(this.touchActiveMap.entries()).map(([id, p]) => ({
        id,
        ...p,
      }));
      this.drawTouchPad();
      this.renderModule6Touch();
    };

    bind(
      pad,
      "pointerdown",
      (rawEv) => {
        const ev = rawEv as PointerEvent;
        ev.preventDefault();
        try {
          pad.setPointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
        updateTouchPoint(ev, false);
      },
      { passive: false },
    );
    bind(
      pad,
      "pointermove",
      (rawEv) => {
        const ev = rawEv as PointerEvent;
        if (!this.touchActiveMap.has(ev.pointerId)) return;
        ev.preventDefault();
        updateTouchPoint(ev, false);
      },
      { passive: false },
    );
    for (const endType of ["pointerup", "pointercancel"] as const) {
      bind(pad, endType, (rawEv) => {
        updateTouchPoint(rawEv as PointerEvent, true);
      });
    }
    this.drawTouchPad();

    // Soft keyboard listeners
    const kbInput = this.el<HTMLInputElement>("cdp-kb-input");
    const sampleKeyboardViewport = () => {
      const curInner = window.innerHeight;
      const curVisual = window.visualViewport ? window.visualViewport.height : null;
      this.module6.keyboard.currentInnerHeight = curInner;
      this.module6.keyboard.currentVisualViewportHeight = curVisual;
      this.module6.keyboard.delta = evaluateSoftKeyboardDelta(
        this.kbBaselineInnerH,
        curInner,
        this.kbBaselineVisualH,
        curVisual,
      );
      this.renderModule6Keyboard();
    };

    bind(kbInput, "focus", () => {
      this.kbBaselineInnerH = window.innerHeight;
      this.kbBaselineVisualH = window.visualViewport ? window.visualViewport.height : null;
      this.module6.keyboard.focused = true;
      this.module6.keyboard.baselineInnerHeight = this.kbBaselineInnerH;
      this.module6.keyboard.baselineVisualViewportHeight = this.kbBaselineVisualH;
      sampleKeyboardViewport();
      for (const delay of [200, 500, 900]) {
        this.kbFocusTimers.push(window.setTimeout(sampleKeyboardViewport, delay));
      }
    });
    bind(kbInput, "blur", () => {
      this.module6.keyboard.focused = false;
      this.kbFocusTimers.push(window.setTimeout(sampleKeyboardViewport, 250));
    });
    bind(window, "resize", sampleKeyboardViewport, { passive: true });
    if (window.visualViewport) {
      bind(window.visualViewport, "resize", sampleKeyboardViewport, { passive: true });
    }

    this.cleanupTouchAndKbListeners = () => {
      for (const fn of cleanups) fn();
    };
  }

  private drawTouchPad(): void {
    const pad = this.el<HTMLCanvasElement>("cdp-touch-pad");
    const ctx = pad.getContext("2d");
    if (!ctx) return;

    const w = pad.width;
    const h = pad.height;
    ctx.fillStyle = "#060911";
    ctx.fillRect(0, 0, w, h);

    // Subtle grid
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      ctx.beginPath();
      ctx.moveTo((w * i) / 4, 0);
      ctx.lineTo((w * i) / 4, h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, (h * i) / 4);
      ctx.lineTo(w, (h * i) / 4);
      ctx.stroke();
    }

    if (this.touchActiveMap.size === 0) {
      ctx.fillStyle = "#64748b";
      ctx.font = "16px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("请用单指或多指触摸此区域（支持双指缩放手势探测）", w / 2, h / 2 + 6);
      ctx.textAlign = "left";
      return;
    }

    const palette = ["#22d3ee", "#fbbf24", "#34d399", "#f472b6", "#a78bfa"];
    let idx = 0;
    for (const [pointerId, pt] of this.touchActiveMap.entries()) {
      const cx = pt.xNorm * w;
      const cy = pt.yNorm * h;
      const color = palette[idx % palette.length];
      idx += 1;

      ctx.strokeStyle = color;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(cx, cy, 34, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(cx, cy, 8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 14px ui-monospace, monospace";
      ctx.fillText(`#${pointerId} (${pt.xNorm.toFixed(3)}, ${pt.yNorm.toFixed(3)})`, Math.min(w - 190, Math.max(8, cx + 40)), Math.max(20, cy));
    }
  }

  private stopTone(): void {
    try {
      this.activeOscillator?.stop();
    } catch {
      // ignore
    }
    this.activeOscillator = null;
    if (this.activeAudioCtx) {
      void this.activeAudioCtx.close().catch(() => {});
      this.activeAudioCtx = null;
    }
  }

  private async play440HzTone(): Promise<void> {
    this.stopTone();
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      this.module6.audio.toneTestStatus = "失败：浏览器不支持 AudioContext";
      this.renderModule6Audio();
      return;
    }

    try {
      const ctx = new AudioCtx();
      this.activeAudioCtx = ctx;
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 440;

      const now = ctx.currentTime;
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.18, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.58);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.6);
      this.activeOscillator = osc;

      this.module6.audio.toneSampleRate = ctx.sampleRate;
      this.module6.audio.toneTestStatus = `已触发 440Hz 提示音（state=${ctx.state}, ${ctx.sampleRate}Hz）`;
      this.renderModule6Audio();

      osc.onended = () => {
        if (this.activeOscillator === osc) {
          this.stopTone();
        }
      };
    } catch (err) {
      this.module6.audio.toneTestStatus = `播放失败：${err instanceof Error ? err.message : String(err)}`;
      this.renderModule6Audio();
    }
  }

  private async testMicrophonePermission(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      this.module6.audio.micTestStatus = "error";
      this.module6.audio.micErrorName = "undefined";
      this.module6.audio.micErrorMessage =
        "navigator.mediaDevices 或 getUserMedia 为 undefined（非 HTTPS 或车机编译层禁用）";
      this.renderModule6Audio();
      this.renderOverview();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) {
        track.stop();
      }
      this.module6.audio.micTestStatus = "granted";
      this.module6.audio.micErrorName = null;
      this.module6.audio.micErrorMessage = "已成功获取麦克风权限（已立即释放设备）";
    } catch (err) {
      const errName =
        err && typeof err === "object" && "name" in err && typeof (err as { name?: unknown }).name === "string"
          ? (err as { name: string }).name
          : "UnknownError";
      const errMsg = err instanceof Error ? err.message : String(err);
      this.module6.audio.micTestStatus = "error";
      this.module6.audio.micErrorName = errName;
      this.module6.audio.micErrorMessage = errMsg || errName;
    }
    this.renderModule6Audio();
    this.renderOverview();
  }

  private renderOverview(): void {
    const overview = computeDiagnosticsOverview({
      module1: this.module1,
      module2: this.module2,
      module3: this.module3,
      module4: this.module4,
      module5: this.module5,
      module6: this.module6,
    });

    this.el("cdp-overview-badges").innerHTML = overview.badges
      .map(
        (b) => `
          <div class="cdp-overview-badge ${b.status}">
            <span class="cdp-dot ${b.status}" aria-hidden="true"></span>
            <div>
              <div class="cdp-ob-title">${escapeHtml(b.label)}</div>
              <div class="cdp-ob-sub">${escapeHtml(b.summary)}</div>
            </div>
          </div>
        `,
      )
      .join("");

    this.el("cdp-overview-recos").innerHTML = `
      <div class="cdp-reco-item">
        <span class="cdp-reco-label">推荐渲染方案</span>
        <strong>${escapeHtml(overview.recommendedRenderPlan)}</strong>
      </div>
      <div class="cdp-reco-item">
        <span class="cdp-reco-label">推荐传输方案</span>
        <strong>${escapeHtml(overview.recommendedTransportPlan)}</strong>
      </div>
    `;
  }

  private renderModule1(): void {
    const m = this.module1;
    const kernelText = m.engine.primaryEngine.version
      ? `${m.engine.primaryEngine.name} ${m.engine.primaryEngine.version}`
      : "未识别内核版本";

    this.el("cdp-m1-body").innerHTML = `
      <div class="cdp-highlight-banner">
        <div>
          <div class="cdp-muted">解析内核版本</div>
          <div class="cdp-kernel-ver">${escapeHtml(kernelText)}</div>
          ${
            m.engine.webkitVersion && m.engine.primaryEngine.name === "Chromium"
              ? `<div class="cdp-muted">AppleWebKit/${escapeHtml(m.engine.webkitVersion)}</div>`
              : ""
          }
        </div>
        <div class="cdp-banner-right">
          <div class="cdp-muted">安全上下文 (window.isSecureContext)</div>
          <div>${statusPillHtml(m.isSecureContext, "HTTPS 安全上下文", "非安全上下文 (受限)")}</div>
        </div>
      </div>

      <div class="cdp-kv-list">
        <div class="cdp-kv-row"><span>物理屏幕 (screen)</span><strong>${m.screen.width} × ${m.screen.height}</strong></div>
        <div class="cdp-kv-row"><span>浏览器视口 (inner)</span><strong>${m.viewport.innerWidth} × ${m.viewport.innerHeight}</strong></div>
        <div class="cdp-kv-row"><span>像素缩放比 (DPR)</span><strong>${m.viewport.devicePixelRatio}x</strong></div>
        <div class="cdp-kv-row"><span>建议虚拟屏 1:1 逻辑分辨率</span><strong class="cdp-accent">${escapeHtml(m.recommendedVirtualResolution.summary)}</strong></div>
        <div class="cdp-kv-row"><span>CPU 核心数 (hardwareConcurrency)</span><strong>${m.capabilities.hardwareConcurrency ?? "未上报"}</strong></div>
        <div class="cdp-kv-row"><span>设备内存 (deviceMemory)</span><strong>${m.capabilities.deviceMemory !== null ? `${m.capabilities.deviceMemory} GB` : "未上报"}</strong></div>
        <div class="cdp-kv-row"><span>全屏 API (requestFullscreen)</span>${statusPillHtml(m.capabilities.fullscreenSupported)}</div>
        <div class="cdp-kv-row"><span>屏幕常亮 API (wakeLock)</span>${statusPillHtml(m.capabilities.wakeLockSupported)}</div>
      </div>

      <div class="cdp-code-block">
        <div class="cdp-muted">navigator.userAgent</div>
        <pre>${escapeHtml(m.userAgent)}</pre>
      </div>
      <div class="cdp-code-block">
        <div class="cdp-muted">navigator.userAgentData</div>
        <pre>${escapeHtml(m.userAgentData ? formatJsonCompact(m.userAgentData) : "不支持 navigator.userAgentData")}</pre>
      </div>
    `;
  }

  private renderModule2(): void {
    const apis = this.module2.apis;
    this.el("cdp-m2-apis").innerHTML = `
      <div class="cdp-chip-stat"><span>VideoDecoder</span>${statusPillHtml(apis.videoDecoder)}</div>
      <div class="cdp-chip-stat"><span>VideoEncoder</span>${statusPillHtml(apis.videoEncoder)}</div>
      <div class="cdp-chip-stat"><span>EncodedVideoChunk</span>${statusPillHtml(apis.encodedVideoChunk)}</div>
      <div class="cdp-chip-stat"><span>VideoFrame</span>${statusPillHtml(apis.videoFrame)}</div>
      <div class="cdp-chip-stat"><span>MediaCapabilities</span>${statusPillHtml(apis.mediaCapabilities)}</div>
    `;

    const tbody = this.el("cdp-m2-tbody");
    if (this.module2.probing && this.module2.matrix.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="cdp-muted">正在异步遍历检测 6 种编码格式 × 2 档分辨率…</td></tr>`;
      return;
    }
    if (this.module2.matrix.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="cdp-muted">尚无矩阵探测结果</td></tr>`;
      return;
    }

    tbody.innerHTML = this.module2.matrix
      .map((row) => {
        const mcText =
          row.mcSupported === null
            ? "未检测"
            : `${row.mcSupported ? "支持" : "不支持"} · smooth:${row.mcSmooth ? "是" : "否"} · powerEfficient:${row.mcPowerEfficient ? "是" : "否"}`;
        const mcClass =
          row.mcSupported && row.mcPowerEfficient
            ? "ok"
            : row.mcSupported
              ? "warn"
              : "error";
        return `
          <tr>
            <td><strong>${escapeHtml(row.label)}</strong></td>
            <td class="cdp-mono">${escapeHtml(row.codec)}</td>
            <td>${row.resolution} (${row.width}×${row.height})</td>
            <td>${statusPillHtml(row.hwSupported, "硬解支持", "不支持")}</td>
            <td>${statusPillHtml(row.swSupported, "软解支持", "不支持")}</td>
            <td><span class="cdp-pill ${mcClass}">${escapeHtml(mcText)}</span></td>
          </tr>
        `;
      })
      .join("");
  }

  private renderModule3Meta(): void {
    const m = this.module3;
    const swAlert = m.softwareRenderer.suspected
      ? `<div class="cdp-alert-danger">⚠ 疑似纯 CPU 软渲染（命中关键字：${escapeHtml(m.softwareRenderer.matchedToken || "")}）。WebGL 复杂着色器可能极慢甚至掉帧。</div>`
      : "";

    this.el("cdp-m3-gpu-box").innerHTML = `
      <div class="cdp-subbox-title">1) GPU 信息与软件模拟检测</div>
      ${swAlert}
      <div class="cdp-kv-strip">
        <div class="cdp-chip-stat"><span>WebGL 1</span>${statusPillHtml(m.webgl1Supported)}</div>
        <div class="cdp-chip-stat"><span>WebGL 2</span>${statusPillHtml(m.webgl2Supported)}</div>
      </div>
      <div class="cdp-kv-list">
        <div class="cdp-kv-row"><span>UNMASKED_VENDOR_WEBGL</span><strong class="cdp-mono">${escapeHtml(m.unmaskedVendor ?? m.vendor ?? "受限/不可用")}</strong></div>
        <div class="cdp-kv-row"><span>UNMASKED_RENDERER_WEBGL</span><strong class="cdp-mono">${escapeHtml(m.unmaskedRenderer ?? m.renderer ?? "受限/不可用")}</strong></div>
        <div class="cdp-kv-row"><span>webglcontextlost 次数</span><strong class="${m.contextLostCount > 0 ? "cdp-warn-text" : ""}">${m.contextLostCount}</strong></div>
        <div class="cdp-kv-row"><span>webglcontextrestored 次数</span><strong>${m.contextRestoredCount}</strong></div>
      </div>
    `;

    const wp = m.workerProbe;
    this.el("cdp-m3-ctx-box").innerHTML = `
      <div class="cdp-subbox-title">2) 上下文属性与内联 Worker 真实能力验证</div>
      <div class="cdp-kv-list">
        <div class="cdp-kv-row"><span>Canvas 2D getContextAttributes()</span><strong class="cdp-mono">${escapeHtml(m.canvas2dAttributes ? JSON.stringify(m.canvas2dAttributes) : "不支持")}</strong></div>
        <div class="cdp-kv-row"><span>OffscreenCanvas / transferControl</span><strong>${m.offscreenCanvasSupported ? "支持" : "不支持"} / ${m.transferControlToOffscreenSupported ? "支持" : "不支持"}</strong></div>
        <div class="cdp-kv-row"><span>Worker 内 OffscreenCanvas</span>${wp.tested ? statusPillHtml(wp.offscreenInWorker && wp.transferredCanvasWorks, "已创建并绘制成功", wp.offscreenInWorker ? "无法 transferControl" : "不可用") : statusPillHtml(null)}</div>
        <div class="cdp-kv-row"><span>Worker 内 VideoDecoder</span>${wp.tested ? statusPillHtml(wp.videoDecoderInWorker && wp.videoDecoderConfigSupported !== false, wp.videoDecoderConfigSupported ? "H.264 实测通过" : "存在", "不支持") : statusPillHtml(null)}</div>
      </div>
      ${wp.error ? `<div class="cdp-warn-text" style="margin-top:8px;">Worker 详情：${escapeHtml(wp.error)}</div>` : ""}
    `;
  }

  private renderModule3BenchCards(): void {
    const items: Array<{ id: BenchmarkPipelineId; title: string }> = [
      { id: "canvas2d", title: "Canvas 2D 绘制 (drawImage)" },
      { id: "webgl2d", title: "WebGL 2D 纹理上传 (texImage2D)" },
      { id: "webgl-yuv", title: "WebGL YUV420P 着色器渲染" },
    ];
    this.el("cdp-bench-cards").innerHTML = items
      .map((item) => {
        const res = this.module3.benchmarks[item.id];
        if (!res) {
          return `
            <div class="cdp-bench-card">
              <div class="cdp-bench-card-title">${escapeHtml(item.title)}</div>
              <div class="cdp-muted">目标分辨率：${escapeHtml(this.module3.benchmarkResolution.label)} · 待压测</div>
            </div>
          `;
        }
        if (res.error) {
          return `
            <div class="cdp-bench-card error">
              <div class="cdp-bench-card-title">${escapeHtml(item.title)}</div>
              <div class="cdp-err-text">${escapeHtml(res.error)}</div>
            </div>
          `;
        }
        const fpsStatus = res.stats.fps >= 45 ? "ok" : res.stats.fps >= 25 ? "warn" : "error";
        return `
          <div class="cdp-bench-card ${fpsStatus}">
            <div class="cdp-bench-card-title">${escapeHtml(item.title)} <span class="cdp-muted">(${res.width}×${res.height})</span></div>
            <div class="cdp-bench-metrics">
              <div><span>实际 FPS</span><strong>${res.stats.fps}</strong></div>
              <div><span>平均耗时</span><strong>${res.stats.avgMs} ms</strong></div>
              <div><span>P95 耗时</span><strong>${res.stats.p95Ms} ms</strong></div>
            </div>
            <div class="cdp-muted">总帧数 ${res.stats.frames} · 用时 ${(res.stats.elapsedMs / 1000).toFixed(2)}s</div>
          </div>
        `;
      })
      .join("");
  }

  private renderModule4(): void {
    this.updateDGearButtonsState();
    const m = this.module4;
    const v = m.videoState;
    const stallPill = v.stalled
      ? `<span class="cdp-pill error">停滞/冻结</span>`
      : m.running
        ? `<span class="cdp-pill ok">推进中</span>`
        : `<span class="cdp-pill pending">未运行</span>`;

    this.el("cdp-dgear-monitor").innerHTML = `
      <div class="cdp-chip-stat"><span>paused</span><strong>${v.paused === null ? "--" : String(v.paused)}</strong></div>
      <div class="cdp-chip-stat"><span>ended</span><strong>${v.ended === null ? "--" : String(v.ended)}</strong></div>
      <div class="cdp-chip-stat"><span>readyState</span><strong>${v.readyState === null ? "--" : String(v.readyState)}</strong></div>
      <div class="cdp-chip-stat"><span>currentTime</span><strong>${v.currentTime === null ? "--" : `${v.currentTime.toFixed(2)}s`}</strong>${stallPill}</div>
      <div class="cdp-chip-stat"><span>rVFC 回调 FPS</span><strong>${m.rvfcSupported ? (v.rvfcFps ?? "--") : "不支持 rVFC"}</strong></div>
      <div class="cdp-chip-stat"><span>Canvas 实时 FPS</span><strong>${v.canvasFps ?? "--"}</strong></div>
    `;

    const logEl = this.el("cdp-dgear-log");
    if (m.events.length === 0) {
      logEl.textContent = "等待启动双通道测试…（启动后挂 D 挡可对比左右画面并查看下方拦截事件）";
    } else {
      logEl.textContent = m.events
        .map((e) => `[${e.timeText}] [${e.source}] ${e.event}${e.detail ? ` — ${e.detail}` : ""}`)
        .join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  private updateDGearButtonsState(): void {
    const toggleBtn = this.mountEl.querySelector<HTMLButtonElement>("#cdp-btn-dgear-toggle");
    if (toggleBtn) {
      toggleBtn.textContent = this.module4.running ? "停止双通道测试" : "启动双通道测试";
      toggleBtn.classList.toggle("cdp-btn-danger", this.module4.running);
      toggleBtn.classList.toggle("cdp-btn-primary", !this.module4.running);
    }
    const streamBtn = this.mountEl.querySelector<HTMLButtonElement>("#cdp-btn-dgear-src-stream");
    const mp4Btn = this.mountEl.querySelector<HTMLButtonElement>("#cdp-btn-dgear-src-mp4");
    streamBtn?.classList.toggle("active", this.module4.sourceMode === "captureStream");
    mp4Btn?.classList.toggle("active", this.module4.sourceMode === "mp4-dataurl");
  }

  private renderModule5(): void {
    const m = this.module5;
    this.el("cdp-m5-apis").innerHTML = `
      <div class="cdp-chip-stat"><span>WebSocket</span>${statusPillHtml(m.apis.webSocket)}</div>
      <div class="cdp-chip-stat"><span>RTCPeerConnection</span>${statusPillHtml(m.apis.rtcPeerConnection)}</div>
      <div class="cdp-chip-stat"><span>RTCDataChannel</span>${statusPillHtml(m.apis.rtcDataChannel)}</div>
    `;

    const ice = m.iceProbe;
    const verdictBadge = ice.probing
      ? `<span class="cdp-pill pending">探测中…</span>`
      : ice.summary?.verdict === "lan-direct"
        ? `<span class="cdp-pill ok">本地 IP 直连可用</span>`
        : ice.summary?.verdict === "mdns-masked"
          ? `<span class="cdp-pill warn">mDNS 隐藏本地 IP</span>`
          : `<span class="cdp-pill error">直连受限</span>`;

    const candList = ice.candidates
      .slice(0, 12)
      .map(
        (c) =>
          `<div class="cdp-cand-row"><span class="cdp-pill ${c.kind === "ipv4" || c.kind === "ipv6" ? "ok" : "warn"}">${escapeHtml(c.type)}/${escapeHtml(c.kind)}</span><span class="cdp-mono">${escapeHtml(c.protocol)} ${escapeHtml(c.address)}${c.port ? `:${c.port}` : ""}</span></div>`,
      )
      .join("");

    this.el("cdp-m5-ice-box").innerHTML = `
      <div class="cdp-subbox-head">
        <span class="cdp-subbox-title">WebRTC 本地环回连通性探针（无外部 STUN）</span>
        ${verdictBadge}
      </div>
      <div class="cdp-ice-summary">${escapeHtml(ice.summary?.summary ?? (ice.probing ? "正在收集本地 ICE Candidate…" : "等待探测"))}</div>
      <div class="cdp-muted">环回 DataChannel：${ice.dataChannelOpened ? "已连通" : "未触发/待测"} · Candidate 数：${ice.candidates.length}</div>
      ${ice.error ? `<div class="cdp-err-text">${escapeHtml(ice.error)}</div>` : ""}
      ${candList ? `<div class="cdp-cand-list">${candList}</div>` : ""}
    `;
    this.renderModule5Results();
  }

  private renderModule5Results(): void {
    const host = this.el("cdp-m5-results");
    if (this.module5.customProbes.length === 0) {
      host.innerHTML = `<div class="cdp-muted">点击上方按钮发起探测，支持区分超时、连接拒绝、Mixed Content 与安全策略阻止。</div>`;
      return;
    }
    host.innerHTML = this.module5.customProbes
      .map(
        (item) => `
          <div class="cdp-probe-row">
            <span class="cdp-pill ${item.ok ? "ok" : "error"}">${escapeHtml(item.label)}</span>
            <span class="cdp-mono cdp-probe-mode">${escapeHtml(item.mode)}</span>
            <span class="cdp-mono cdp-probe-url">${escapeHtml(item.url)}</span>
            <span class="cdp-probe-rtt">${item.rttMs} ms</span>
            <span class="cdp-probe-detail">${escapeHtml(item.detail)}</span>
          </div>
        `,
      )
      .join("");
  }

  private renderModule6Touch(): void {
    const t = this.module6.touch;
    this.el("cdp-m6-touch-caps").innerHTML = `
      <div class="cdp-chip-stat"><span>maxTouchPoints</span><strong>${t.maxTouchPoints}</strong></div>
      <div class="cdp-chip-stat"><span>PointerEvent</span>${statusPillHtml(t.pointerEventSupported)}</div>
      <div class="cdp-chip-stat"><span>TouchEvent</span>${statusPillHtml(t.touchEventSupported)}</div>
      <div class="cdp-chip-stat"><span>当前手指</span><strong>${t.activeTouches}（峰值 ${t.peakTouches}）</strong></div>
      <div class="cdp-chip-stat"><span>上报频率</span><strong>${t.eventRateHz} Hz</strong></div>
    `;
    this.el("cdp-m6-touch-readout").innerHTML =
      t.points.length > 0
        ? t.points
            .map(
              (p) =>
                `<span class="cdp-pill ok">#${p.id} (${p.pointerType}) · (${p.xNorm.toFixed(3)}, ${p.yNorm.toFixed(3)})</span>`,
            )
            .join(" ")
        : `<span class="cdp-muted">在上方触控板滑动或双指触摸以观测实时坐标 (0.000 ~ 1.000) 与上报频率 (Hz)</span>`;
  }

  private renderModule6Keyboard(): void {
    const k = this.module6.keyboard;
    const cls =
      k.delta.verdict === "canvas-deformed"
        ? "error"
        : k.delta.verdict === "overlay-only"
          ? "ok"
          : "pending";
    this.el("cdp-m6-kb-readout").innerHTML = `
      <div class="cdp-kv-list" style="margin-top:8px;">
        <div class="cdp-kv-row"><span>innerHeight 基准 → 当前 (差值)</span><strong>${k.baselineInnerHeight} → ${k.currentInnerHeight} (${k.delta.deltaInnerHeight >= 0 ? "+" : ""}${k.delta.deltaInnerHeight}px)</strong></div>
        <div class="cdp-kv-row"><span>visualViewport.height 差值</span><strong>${k.delta.deltaVisualViewportHeight !== null ? `${k.delta.deltaVisualViewportHeight >= 0 ? "+" : ""}${k.delta.deltaVisualViewportHeight}px` : "不支持 visualViewport"}</strong></div>
        <div class="cdp-kv-row"><span>判断结论</span><span class="cdp-pill ${cls}">${escapeHtml(k.delta.summary)}</span></div>
      </div>
    `;
  }

  private renderModule6Audio(): void {
    const a = this.module6.audio;
    this.el("cdp-m6-audio-caps").innerHTML = `
      <div class="cdp-chip-stat"><span>AudioContext</span>${statusPillHtml(a.audioContextSupported)}</div>
      <div class="cdp-chip-stat"><span>AudioDecoder</span>${statusPillHtml(a.audioDecoderSupported)}</div>
      <div class="cdp-chip-stat"><span>getUserMedia</span>${statusPillHtml(a.getUserMediaSupported)}</div>
    `;

    const micBadge =
      a.micTestStatus === "granted"
        ? `<span class="cdp-pill ok">麦克风已授权</span>`
        : a.micTestStatus === "error"
          ? `<span class="cdp-pill error">${escapeHtml(a.micErrorName || "Error")}</span>`
          : `<span class="cdp-pill pending">未测试</span>`;

    this.el("cdp-m6-audio-readout").innerHTML = `
      <div class="cdp-kv-list" style="margin-top:8px;">
        <div class="cdp-kv-row"><span>440Hz 提示音测试</span><strong>${escapeHtml(a.toneTestStatus)}</strong></div>
        <div class="cdp-kv-row"><span>麦克风权限探测</span><span>${micBadge} <strong style="margin-left:8px;">${escapeHtml(a.micErrorMessage ?? "点击上方按钮发起权限检测")}</strong></span></div>
      </div>
    `;
  }

  private buildReport(): CarDiagnosticsReport {
    this.module1 = this.collectModule1Sync();
    if (this.dGearCtrl) {
      this.module4 = this.dGearCtrl.getSnapshot();
    }
    const overview = computeDiagnosticsOverview({
      module1: this.module1,
      module2: this.module2,
      module3: this.module3,
      module4: this.module4,
      module5: this.module5,
      module6: this.module6,
    });
    return {
      schemaVersion: "car-head-unit-diagnostics-v1",
      generatedAt: new Date().toISOString(),
      url: typeof location !== "undefined" ? location.href : "",
      overview,
      module1_environment: this.module1,
      module2_webcodecs: this.module2,
      module3_render: this.module3,
      module4_dGear: this.module4,
      module5_network: this.module5,
      module6_inputAudio: this.module6,
    };
  }

  private refreshReportJson(): CarDiagnosticsReport {
    const report = this.buildReport();
    this.latestReportJson = JSON.stringify(report, null, 2);
    return report;
  }

  private openJsonModal(): void {
    const textarea = this.el<HTMLTextAreaElement>("cdp-json-textarea");
    textarea.value = this.latestReportJson;
    this.el("cdp-json-modal").style.display = "flex";
  }

  private async copyText(text: string): Promise<void> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        this.onToast?.("已复制完整诊断 JSON 到剪贴板", "success");
        return;
      }
    } catch {
      // Fallback below
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) {
        this.onToast?.("已复制完整诊断 JSON 到剪贴板", "success");
        return;
      }
    } catch {
      // ignore
    }
    this.openJsonModal();
    this.onToast?.("剪贴板不可用，已打开纯文本弹窗供手动复制", "warn");
  }

  private async uploadReport(): Promise<void> {
    const endpointInput = this.el<HTMLInputElement>("cdp-upload-endpoint");
    const endpoint = endpointInput.value.trim() || "/api/diagnostics/logs";
    const statusBox = this.el("cdp-upload-status");
    const btn = this.el<HTMLButtonElement>("cdp-btn-upload-report");

    btn.disabled = true;
    btn.textContent = "上报中…";
    statusBox.style.display = "block";
    statusBox.className = "cdp-upload-status";
    statusBox.textContent = `正在上报诊断报告至 ${endpoint}…`;

    try {
      const report = this.refreshReportJson();
      const ctx = this.getContext();
      const formatted = formatDiagnosticsUploadBody(endpoint, report, {
        roomId: ctx.roomId,
        appVersion: ctx.appVersion,
        deviceInfo: `${this.module1.userAgent} | screen=${this.module1.screen.width}x${this.module1.screen.height}`,
        extraEvents: ctx.recentLogEvents(),
      });
      const jsonString = JSON.stringify(formatted.body);

      const useGzip =
        formatted.mode === "castman-kv" && typeof CompressionStream !== "undefined";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": useGzip ? "application/gzip" : "application/json",
        },
        body: useGzip
          ? await new Response(
              new Blob([jsonString]).stream().pipeThrough(new CompressionStream("gzip")),
            ).blob()
          : jsonString,
      });

      const respText = await res.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(respText) as Record<string, unknown>;
      } catch {
        parsed = null;
      }

      if (!res.ok) {
        throw new Error(
          String(parsed?.message || parsed?.error || `HTTP ${res.status} ${respText.slice(0, 120)}`),
        );
      }

      if (parsed?.ok && typeof parsed.id === "string") {
        const logUrl =
          typeof parsed.url === "string"
            ? parsed.url
            : `/api/diagnostics/logs/${parsed.id}`;
        statusBox.className = "cdp-upload-status ok";
        statusBox.innerHTML = `上报成功！日志 ID：<strong>${escapeHtml(parsed.id)}</strong> · 查看地址：<a href="${escapeHtml(logUrl)}" target="_blank" rel="noopener">${escapeHtml(logUrl)}</a>`;
        this.onToast?.(`诊断报告已上报：${parsed.id}`, "success");
      } else {
        statusBox.className = "cdp-upload-status ok";
        statusBox.textContent = `上报成功 (HTTP ${res.status})：${respText.slice(0, 200)}`;
        this.onToast?.("诊断报告上报成功", "success");
      }
    } catch (err) {
      statusBox.className = "cdp-upload-status error";
      statusBox.textContent = `上报失败：${err instanceof Error ? err.message : String(err)}`;
      this.onToast?.("诊断报告上报失败", "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "上报到后端保存";
    }
  }
}
