import type { DiagLogEvent } from "./diagLog.ts";

export type DiagBadgeStatus = "ok" | "warn" | "error" | "pending";

export interface CodecProbeSpec {
  id: string;
  label: string;
  codec: string;
  mimeType: string;
  fallbackMimeType?: string;
}

export interface ResolutionProbeSpec {
  label: "720p" | "1080p";
  width: number;
  height: number;
  bitrate: number;
}

export interface BenchmarkResolutionSpec {
  label: "1280×720" | "1600×900" | "1920×1080";
  width: number;
  height: number;
}

export const WEBCODECS_PROBE_CODECS: readonly CodecProbeSpec[] = [
  {
    id: "h264-baseline",
    label: "H.264 Baseline",
    codec: "avc1.42E01E",
    mimeType: 'video/mp4; codecs="avc1.42E01E"',
  },
  {
    id: "h264-main",
    label: "H.264 Main",
    codec: "avc1.4D4028",
    mimeType: 'video/mp4; codecs="avc1.4D4028"',
  },
  {
    id: "h264-high",
    label: "H.264 High",
    codec: "avc1.640028",
    mimeType: 'video/mp4; codecs="avc1.640028"',
  },
  {
    id: "hevc",
    label: "H.265 / HEVC",
    codec: "hvc1.1.6.L120.90",
    mimeType: 'video/mp4; codecs="hvc1.1.6.L120.90"',
  },
  {
    id: "vp9",
    label: "VP9",
    codec: "vp09.00.10.08",
    mimeType: 'video/mp4; codecs="vp09.00.10.08"',
    fallbackMimeType: 'video/webm; codecs="vp09.00.10.08"',
  },
  {
    id: "av1",
    label: "AV1",
    codec: "av01.0.08M.08",
    mimeType: 'video/mp4; codecs="av01.0.08M.08"',
  },
] as const;

export const WEBCODECS_PROBE_RESOLUTIONS: readonly ResolutionProbeSpec[] = [
  { label: "720p", width: 1280, height: 720, bitrate: 4_000_000 },
  { label: "1080p", width: 1920, height: 1080, bitrate: 8_000_000 },
] as const;

export const BENCHMARK_RESOLUTIONS: readonly BenchmarkResolutionSpec[] = [
  { label: "1280×720", width: 1280, height: 720 },
  { label: "1600×900", width: 1600, height: 900 },
  { label: "1920×1080", width: 1920, height: 1080 },
] as const;

export interface UaBrandEntry {
  brand: string;
  version: string;
}

export interface UserAgentDataLike {
  brands?: readonly UaBrandEntry[];
  fullVersionList?: readonly UaBrandEntry[];
  mobile?: boolean;
  platform?: string;
  platformVersion?: string;
  architecture?: string;
  model?: string;
  uaFullVersion?: string;
}

export interface EngineVersionInfo {
  chromiumVersion: string | null;
  webkitVersion: string | null;
  primaryEngine: {
    name: "Chromium" | "WebKit" | "Unknown";
    version: string | null;
  };
}

export function parseEngineVersion(
  userAgent: string,
  uaData?: UserAgentDataLike | null,
): EngineVersionInfo {
  const ua = userAgent || "";
  const brandCandidates = [
    ...(uaData?.fullVersionList ?? []),
    ...(uaData?.brands ?? []),
  ];

  let chromiumVersion: string | null = null;
  for (const item of brandCandidates) {
    if (!item || typeof item.brand !== "string" || typeof item.version !== "string") continue;
    if (/chrom(?:e|ium)|edge|opera|android webview/i.test(item.brand) && item.version.trim()) {
      const ver = item.version.trim();
      if (!chromiumVersion || ver.length > chromiumVersion.length) {
        chromiumVersion = ver;
      }
    }
  }

  if (!chromiumVersion) {
    const match = ua.match(/(?:Chrom(?:e|ium)|Edg(?:A|iOS)?|CriOS)\/([\d.]+)/i);
    if (match?.[1]) chromiumVersion = match[1];
  }

  let webkitVersion: string | null = null;
  const webkitMatch = ua.match(/AppleWebKit\/([\d.]+)/i);
  if (webkitMatch?.[1]) {
    webkitVersion = webkitMatch[1];
  }

  if (chromiumVersion) {
    return {
      chromiumVersion,
      webkitVersion,
      primaryEngine: { name: "Chromium", version: chromiumVersion },
    };
  }
  if (webkitVersion) {
    return {
      chromiumVersion: null,
      webkitVersion,
      primaryEngine: { name: "WebKit", version: webkitVersion },
    };
  }
  return {
    chromiumVersion: null,
    webkitVersion: null,
    primaryEngine: { name: "Unknown", version: null },
  };
}

export interface VirtualResolutionRecommendation {
  logicalWidth: number;
  logicalHeight: number;
  alignedLogicalWidth: number;
  alignedLogicalHeight: number;
  physicalWidth: number;
  physicalHeight: number;
  alignedPhysicalWidth: number;
  alignedPhysicalHeight: number;
  devicePixelRatio: number;
  summary: string;
}

function align16(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 16;
  return Math.max(16, Math.round(value / 16) * 16);
}

export function computeRecommendedVirtualResolution(
  innerWidth: number,
  innerHeight: number,
  devicePixelRatio: number,
): VirtualResolutionRecommendation {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const logicalWidth = Math.max(1, Math.round(Number.isFinite(innerWidth) ? innerWidth : 0));
  const logicalHeight = Math.max(1, Math.round(Number.isFinite(innerHeight) ? innerHeight : 0));
  const alignedLogicalWidth = align16(logicalWidth);
  const alignedLogicalHeight = align16(logicalHeight);
  const physicalWidth = Math.max(1, Math.round(logicalWidth * dpr));
  const physicalHeight = Math.max(1, Math.round(logicalHeight * dpr));
  const alignedPhysicalWidth = align16(physicalWidth);
  const alignedPhysicalHeight = align16(physicalHeight);

  const summary =
    `${alignedLogicalWidth}×${alignedLogicalHeight}` +
    (alignedLogicalWidth !== logicalWidth || alignedLogicalHeight !== logicalHeight
      ? `（精确视口 ${logicalWidth}×${logicalHeight}，16px 对齐）`
      : "（1:1 精确匹配视口）") +
    (dpr !== 1 ? ` · 物理像素约 ${alignedPhysicalWidth}×${alignedPhysicalHeight}` : "");

  return {
    logicalWidth,
    logicalHeight,
    alignedLogicalWidth,
    alignedLogicalHeight,
    physicalWidth,
    physicalHeight,
    alignedPhysicalWidth,
    alignedPhysicalHeight,
    devicePixelRatio: dpr,
    summary,
  };
}

const SOFTWARE_RENDERER_TOKENS = [
  "SwiftShader",
  "llvmpipe",
  "Software",
  "Microsoft Basic",
] as const;

export interface SoftwareRendererCheck {
  suspected: boolean;
  matchedToken: string | null;
}

export function detectSoftwareRenderer(renderer: string | null | undefined): SoftwareRendererCheck {
  if (!renderer || typeof renderer !== "string") {
    return { suspected: false, matchedToken: null };
  }
  const lower = renderer.toLowerCase();
  for (const token of SOFTWARE_RENDERER_TOKENS) {
    if (lower.includes(token.toLowerCase())) {
      return { suspected: true, matchedToken: token };
    }
  }
  return { suspected: false, matchedToken: null };
}

export interface BenchmarkStats {
  frames: number;
  elapsedMs: number;
  fps: number;
  avgMs: number;
  p95Ms: number;
}

export function computeBenchmarkStats(
  drawTimesMs: readonly number[],
  elapsedMs: number,
): BenchmarkStats {
  const validElapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const cleanTimes = drawTimesMs.filter((v) => Number.isFinite(v) && v >= 0);
  const frames = cleanTimes.length;
  if (frames === 0) {
    return {
      frames: 0,
      elapsedMs: validElapsed,
      fps: 0,
      avgMs: 0,
      p95Ms: 0,
    };
  }
  const sum = cleanTimes.reduce((acc, v) => acc + v, 0);
  const avgMs = sum / frames;
  const sorted = [...cleanTimes].sort((a, b) => a - b);
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const p95Ms = sorted[p95Index];
  const fps = validElapsed > 0 ? (frames * 1000) / validElapsed : 0;

  return {
    frames,
    elapsedMs: Number(validElapsed.toFixed(1)),
    fps: Number(fps.toFixed(1)),
    avgMs: Number(avgMs.toFixed(2)),
    p95Ms: Number(p95Ms.toFixed(2)),
  };
}

export interface ParsedIceCandidate {
  raw: string;
  protocol: string;
  address: string;
  port: number | null;
  type: "host" | "srflx" | "prflx" | "relay" | "unknown";
  kind: "ipv4" | "ipv6" | "mdns" | "other";
}

export function classifyIceCandidate(candidateLine: string): ParsedIceCandidate {
  const raw = candidateLine.trim();
  const tokens = raw.split(/\s+/);
  // Standard SDP candidate format:
  // candidate:<foundation> <component> <protocol> <priority> <ip/host> <port> typ <type> ...
  const protocol = (tokens[2] ?? "").toLowerCase() || "unknown";
  const address = tokens[4] ?? "";
  const parsedPort = Number(tokens[5]);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : null;

  const typIdx = tokens.indexOf("typ");
  const rawType = typIdx >= 0 ? (tokens[typIdx + 1] ?? "").toLowerCase() : "";
  const type: ParsedIceCandidate["type"] =
    rawType === "host" || rawType === "srflx" || rawType === "prflx" || rawType === "relay"
      ? rawType
      : "unknown";

  let kind: ParsedIceCandidate["kind"] = "other";
  if (address.toLowerCase().endsWith(".local")) {
    kind = "mdns";
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) {
    kind = "ipv4";
  } else if (address.includes(":")) {
    kind = "ipv6";
  }

  return { raw, protocol, address, port, type, kind };
}

export interface LocalIceProbeSummary {
  total: number;
  hostIpv4Count: number;
  hostIpv6Count: number;
  mdnsCount: number;
  otherCount: number;
  types: string[];
  verdict: "lan-direct" | "mdns-masked" | "restricted";
  summary: string;
}

export function summarizeLocalIceProbe(
  candidates: readonly ParsedIceCandidate[],
): LocalIceProbeSummary {
  let hostIpv4Count = 0;
  let hostIpv6Count = 0;
  let mdnsCount = 0;
  let otherCount = 0;
  const typeSet = new Set<string>();

  for (const cand of candidates) {
    typeSet.add(cand.type);
    if (cand.type === "host") {
      if (cand.kind === "ipv4") hostIpv4Count += 1;
      else if (cand.kind === "ipv6") hostIpv6Count += 1;
      else if (cand.kind === "mdns") mdnsCount += 1;
      else otherCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const total = candidates.length;
  let verdict: LocalIceProbeSummary["verdict"] = "restricted";
  let summary = "未收集到可用本地 ICE Candidate，可能被车机禁用或限制了局域网直连";

  if (hostIpv4Count > 0 || hostIpv6Count > 0) {
    verdict = "lan-direct";
    summary = `已暴露真实本地 IP（IPv4 ${hostIpv4Count} / IPv6 ${hostIpv6Count} / mDNS ${mdnsCount}），支持局域网直连`;
  } else if (mdnsCount > 0) {
    verdict = "mdns-masked";
    summary = `仅收集到 ${mdnsCount} 个 mDNS (.local) Candidate，本地 IPv4 被浏览器隐藏（需授权麦克风或依赖服务端辅助）`;
  } else if (total > 0) {
    summary = `共 ${total} 个 Candidate，但无 host 本地直连地址（类型：${Array.from(typeSet).join(", ")}）`;
  }

  return {
    total,
    hostIpv4Count,
    hostIpv6Count,
    mdnsCount,
    otherCount,
    types: Array.from(typeSet),
    verdict,
    summary,
  };
}

export type NetworkProbeErrorCategory =
  | "mixed-content"
  | "timeout"
  | "security-policy"
  | "connection-refused"
  | "network-error";

export interface NetworkProbeErrorClassification {
  category: NetworkProbeErrorCategory;
  label: string;
  detail: string;
}

export function classifyNetworkProbeError(params: {
  pageProtocol: string;
  targetUrl: string;
  mode: "fetch" | "fetch-no-cors" | "websocket";
  timedOut?: boolean;
  elapsedMs?: number;
  errorName?: string;
  errorMessage?: string;
  wsCloseCode?: number;
}): NetworkProbeErrorClassification {
  const {
    pageProtocol,
    targetUrl,
    mode,
    timedOut = false,
    elapsedMs = 0,
    errorName = "",
    errorMessage = "",
    wsCloseCode,
  } = params;

  const normalizedPageProto = pageProtocol.toLowerCase();
  const errNameLower = errorName.toLowerCase();
  const errMsgLower = errorMessage.toLowerCase();

  let parsedTarget: URL | null = null;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    parsedTarget = null;
  }

  const targetProto = parsedTarget?.protocol.toLowerCase() ?? "";
  const targetHost = (parsedTarget?.hostname ?? "").toLowerCase();
  const isLoopback =
    targetHost === "localhost" ||
    targetHost === "127.0.0.1" ||
    targetHost === "::1" ||
    targetHost === "[::1]";

  const isMixedScheme =
    normalizedPageProto === "https:" &&
    (targetProto === "http:" || targetProto === "ws:") &&
    !isLoopback;

  if (
    errMsgLower.includes("mixed content") ||
    errMsgLower.includes("insecure websocket") ||
    (isMixedScheme && (errNameLower === "securityerror" || mode === "websocket"))
  ) {
    return {
      category: "mixed-content",
      label: "Mixed Content 拦截",
      detail: `HTTPS 页面禁止直接访问非加密 ${targetProto || "http/ws"} 目标`,
    };
  }

  if (timedOut || errNameLower === "aborterror") {
    return {
      category: "timeout",
      label: "超时无响应",
      detail: "3 秒内未收到响应（目标不可达、黑洞 IP 或被防火墙丢包）",
    };
  }

  if (
    errNameLower === "securityerror" ||
    errMsgLower.includes("private network") ||
    errMsgLower.includes("content security policy") ||
    errMsgLower.includes("blocked by")
  ) {
    return {
      category: "security-policy",
      label: "安全策略阻止",
      detail: errorMessage || "浏览器安全策略或 PNA/CSP 拦截了该请求",
    };
  }

  if (isMixedScheme && elapsedMs < 300) {
    return {
      category: "mixed-content",
      label: "Mixed Content / 策略拦截",
      detail: "HTTPS 页面请求明文 HTTP/WS 目标被浏览器快速阻断",
    };
  }

  if (mode === "websocket" && (wsCloseCode === 1006 || elapsedMs < 2500)) {
    return {
      category: "connection-refused",
      label: "连接拒绝或握手失败",
      detail: `WebSocket 异常关闭${wsCloseCode ? ` (code ${wsCloseCode})` : ""}`,
    };
  }

  if (elapsedMs > 0 && elapsedMs < 2500) {
    return {
      category: "connection-refused",
      label: "连接拒绝 / CORS / 网络阻断",
      detail: errorMessage || "目标端口拒绝连接或跨域策略阻止读取",
    };
  }

  return {
    category: "network-error",
    label: "网络请求失败",
    detail: errorMessage || "请求未能完成",
  };
}

export function toWebSocketProbeUrl(inputUrl: string): string | null {
  try {
    const parsed = new URL(inputUrl.trim());
    if (parsed.protocol === "http:") {
      parsed.protocol = "ws:";
      return parsed.toString();
    }
    if (parsed.protocol === "https:") {
      parsed.protocol = "wss:";
      return parsed.toString();
    }
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function computeEventRateHz(
  timestampsMs: readonly number[],
  nowMs: number,
  windowMs = 1000,
): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(windowMs) || windowMs <= 0) return 0;
  const cutoff = nowMs - windowMs;
  let count = 0;
  for (const ts of timestampsMs) {
    if (Number.isFinite(ts) && ts >= cutoff && ts <= nowMs) {
      count += 1;
    }
  }
  return Number(((count * 1000) / windowMs).toFixed(1));
}

export interface SoftKeyboardDeltaResult {
  deltaInnerHeight: number;
  deltaVisualViewportHeight: number | null;
  verdict: "canvas-deformed" | "overlay-only" | "no-change";
  summary: string;
}

export function evaluateSoftKeyboardDelta(
  baselineInnerH: number,
  currentInnerH: number,
  baselineVisualH: number | null,
  currentVisualH: number | null,
): SoftKeyboardDeltaResult {
  const deltaInnerHeight = Math.round(currentInnerH - baselineInnerH);
  const deltaVisualViewportHeight =
    baselineVisualH !== null && currentVisualH !== null
      ? Math.round(currentVisualH - baselineVisualH)
      : null;

  if (Math.abs(deltaInnerHeight) >= 80) {
    return {
      deltaInnerHeight,
      deltaVisualViewportHeight,
      verdict: "canvas-deformed",
      summary: `innerHeight 变化 ${deltaInnerHeight}px，软键盘弹出时会压缩布局并可能导致投屏画布变形`,
    };
  }
  if (deltaVisualViewportHeight !== null && Math.abs(deltaVisualViewportHeight) >= 80) {
    return {
      deltaInnerHeight,
      deltaVisualViewportHeight,
      verdict: "overlay-only",
      summary: `innerHeight 基本不变 (${deltaInnerHeight}px)，仅 visualViewport 变化 ${deltaVisualViewportHeight}px（浮层键盘，不会顶变形画布）`,
    };
  }
  return {
    deltaInnerHeight,
    deltaVisualViewportHeight,
    verdict: "no-change",
    summary: "当前未检测到明显视口高度变化（可能使用外接键盘、浮层软键盘或尚未弹出）",
  };
}

export interface WebCodecsMatrixEntry {
  codecId: string;
  label: string;
  codec: string;
  resolution: "720p" | "1080p";
  width: number;
  height: number;
  hwSupported: boolean | null;
  swSupported: boolean | null;
  mcSupported: boolean | null;
  mcSmooth: boolean | null;
  mcPowerEfficient: boolean | null;
  error?: string;
}

export interface Module1Snapshot {
  collectedAt: string;
  userAgent: string;
  userAgentData: Record<string, unknown> | null;
  engine: EngineVersionInfo;
  isSecureContext: boolean;
  screen: { width: number; height: number; availWidth?: number; availHeight?: number };
  viewport: { innerWidth: number; innerHeight: number; devicePixelRatio: number };
  recommendedVirtualResolution: VirtualResolutionRecommendation;
  capabilities: {
    hardwareConcurrency: number | null;
    deviceMemory: number | null;
    fullscreenSupported: boolean;
    wakeLockSupported: boolean;
  };
}

export interface Module2Snapshot {
  probedAt: string | null;
  probing: boolean;
  apis: {
    videoDecoder: boolean;
    videoEncoder: boolean;
    encodedVideoChunk: boolean;
    videoFrame: boolean;
    mediaCapabilities: boolean;
  };
  matrix: WebCodecsMatrixEntry[];
}

export interface Module3BenchmarkResult {
  pipeline: "canvas2d" | "webgl2d" | "webgl-yuv";
  label: string;
  width: number;
  height: number;
  stats: BenchmarkStats;
  ranAt: string;
  error?: string;
}

export interface Module3Snapshot {
  webgl1Supported: boolean;
  webgl2Supported: boolean;
  vendor: string | null;
  renderer: string | null;
  unmaskedVendor: string | null;
  unmaskedRenderer: string | null;
  softwareRenderer: SoftwareRendererCheck;
  canvas2dAttributes: Record<string, unknown> | null;
  offscreenCanvasSupported: boolean;
  transferControlToOffscreenSupported: boolean;
  workerProbe: {
    tested: boolean;
    workerCreated: boolean;
    offscreenInWorker: boolean;
    transferredCanvasWorks: boolean;
    videoDecoderInWorker: boolean;
    videoDecoderConfigSupported: boolean | null;
    error: string | null;
  };
  contextLostCount: number;
  contextRestoredCount: number;
  contextEvents: Array<{ type: "lost" | "restored"; ts: number; iso: string }>;
  benchmarkResolution: BenchmarkResolutionSpec;
  benchmarks: Partial<Record<"canvas2d" | "webgl2d" | "webgl-yuv", Module3BenchmarkResult>>;
}

export interface DGearMonitorEvent {
  ts: number;
  timeText: string;
  source: "video" | "page" | "system";
  event: string;
  detail?: string;
}

export interface Module4Snapshot {
  running: boolean;
  sourceMode: "captureStream" | "mp4-dataurl";
  captureStreamSupported: boolean;
  rvfcSupported: boolean;
  videoState: {
    paused: boolean | null;
    ended: boolean | null;
    readyState: number | null;
    currentTime: number | null;
    stalled: boolean;
    rvfcFps: number | null;
    canvasFps: number | null;
  };
  events: DGearMonitorEvent[];
}

export interface NetworkProbeResultItem {
  id: string;
  url: string;
  mode: "fetch" | "fetch-no-cors" | "websocket";
  ok: boolean;
  statusCode?: number;
  rttMs: number;
  category?: NetworkProbeErrorCategory;
  label: string;
  detail: string;
  ts: number;
}

export interface Module5Snapshot {
  apis: {
    webSocket: boolean;
    rtcPeerConnection: boolean;
    rtcDataChannel: boolean;
  };
  iceProbe: {
    probing: boolean;
    probedAt: string | null;
    dataChannelOpened: boolean;
    candidates: ParsedIceCandidate[];
    summary: LocalIceProbeSummary | null;
    error: string | null;
  };
  customProbes: NetworkProbeResultItem[];
}

export interface Module6Snapshot {
  touch: {
    maxTouchPoints: number;
    pointerEventSupported: boolean;
    touchEventSupported: boolean;
    activeTouches: number;
    peakTouches: number;
    eventRateHz: number;
    points: Array<{ id: number; xNorm: number; yNorm: number; pointerType: string }>;
  };
  keyboard: {
    focused: boolean;
    baselineInnerHeight: number;
    currentInnerHeight: number;
    baselineVisualViewportHeight: number | null;
    currentVisualViewportHeight: number | null;
    delta: SoftKeyboardDeltaResult;
  };
  audio: {
    audioContextSupported: boolean;
    audioDecoderSupported: boolean;
    mediaDevicesSupported: boolean;
    getUserMediaSupported: boolean;
    toneTestStatus: string;
    toneSampleRate: number | null;
    micTestStatus: "untested" | "granted" | "error";
    micErrorName: string | null;
    micErrorMessage: string | null;
  };
}

export interface CarDiagnosticsReport {
  schemaVersion: "car-head-unit-diagnostics-v1";
  generatedAt: string;
  url: string;
  overview: DiagnosticsOverview;
  module1_environment: Module1Snapshot;
  module2_webcodecs: Module2Snapshot;
  module3_render: Module3Snapshot;
  module4_dGear: Module4Snapshot;
  module5_network: Module5Snapshot;
  module6_inputAudio: Module6Snapshot;
}

export interface OverviewBadge {
  key: "secureContext" | "webCodecs" | "gpu" | "transport" | "touchAudio" | "dGear";
  label: string;
  status: DiagBadgeStatus;
  summary: string;
}

export interface DiagnosticsOverview {
  badges: OverviewBadge[];
  recommendedRenderPlan: string;
  recommendedTransportPlan: string;
}

export function computeDiagnosticsOverview(input: {
  module1: Module1Snapshot;
  module2: Module2Snapshot;
  module3: Module3Snapshot;
  module4: Module4Snapshot;
  module5: Module5Snapshot;
  module6: Module6Snapshot;
}): DiagnosticsOverview {
  const { module1, module2, module3, module4, module5, module6 } = input;

  // 1. Secure Context
  const secureBadge: OverviewBadge = module1.isSecureContext
    ? {
        key: "secureContext",
        label: "安全上下文",
        status: "ok",
        summary: "HTTPS / 安全上下文就绪",
      }
    : {
        key: "secureContext",
        label: "安全上下文",
        status: "error",
        summary: "非 HTTPS（WebCodecs / 麦克风受限）",
      };

  // 2. WebCodecs H.264 / H.265
  const h264Rows = module2.matrix.filter((r) => r.codecId.startsWith("h264"));
  const anyHw = module2.matrix.some((r) => r.hwSupported === true);
  const h264Hw = h264Rows.some((r) => r.hwSupported === true);
  const h264Sw = h264Rows.some((r) => r.swSupported === true);
  let webCodecsBadge: OverviewBadge;
  if (!module2.apis.videoDecoder) {
    webCodecsBadge = {
      key: "webCodecs",
      label: "WebCodecs 解码",
      status: "error",
      summary: "无 VideoDecoder（需降级软解或视频标签）",
    };
  } else if (module2.probing && module2.matrix.length === 0) {
    webCodecsBadge = {
      key: "webCodecs",
      label: "WebCodecs 解码",
      status: "pending",
      summary: "正在异步探测硬解矩阵…",
    };
  } else if (h264Hw) {
    webCodecsBadge = {
      key: "webCodecs",
      label: "WebCodecs 解码",
      status: "ok",
      summary: "支持 H.264 硬解",
    };
  } else if (anyHw || h264Sw) {
    webCodecsBadge = {
      key: "webCodecs",
      label: "WebCodecs 解码",
      status: "warn",
      summary: anyHw ? "仅部分编码支持硬解" : "仅支持 WebCodecs 软解",
    };
  } else {
    webCodecsBadge = {
      key: "webCodecs",
      label: "WebCodecs 解码",
      status: "error",
      summary: "矩阵探测均不支持",
    };
  }

  // 3. GPU & Render Pipeline
  let gpuBadge: OverviewBadge;
  if (!module3.webgl1Supported && !module3.webgl2Supported) {
    gpuBadge = {
      key: "gpu",
      label: "GPU 渲染",
      status: "error",
      summary: "不支持 WebGL，仅可 Canvas 2D",
    };
  } else if (module3.softwareRenderer.suspected) {
    gpuBadge = {
      key: "gpu",
      label: "GPU 渲染",
      status: "error",
      summary: `疑似纯 CPU 软渲染 (${module3.softwareRenderer.matchedToken})`,
    };
  } else if (module3.contextLostCount > 0) {
    gpuBadge = {
      key: "gpu",
      label: "GPU 渲染",
      status: "warn",
      summary: `WebGL 上下文丢失 ${module3.contextLostCount} 次`,
    };
  } else {
    gpuBadge = {
      key: "gpu",
      label: "GPU 渲染",
      status: "ok",
      summary: module3.unmaskedRenderer
        ? `硬件 WebGL (${module3.unmaskedRenderer})`
        : module3.webgl2Supported
          ? "WebGL2 硬件加速可用"
          : "WebGL1 可用",
    };
  }

  // 4. Transport & ICE
  let transportBadge: OverviewBadge;
  if (!module5.apis.rtcPeerConnection || !module5.apis.webSocket) {
    transportBadge = {
      key: "transport",
      label: "传输通道",
      status: "error",
      summary: "缺少 WebRTC 或 WebSocket",
    };
  } else if (module5.iceProbe.probing) {
    transportBadge = {
      key: "transport",
      label: "传输通道",
      status: "pending",
      summary: "正在探测本地 ICE…",
    };
  } else if (module5.iceProbe.summary?.verdict === "lan-direct") {
    transportBadge = {
      key: "transport",
      label: "传输通道",
      status: "ok",
      summary: "WebRTC LAN host 直连可用",
    };
  } else if (module5.iceProbe.summary?.verdict === "mdns-masked") {
    transportBadge = {
      key: "transport",
      label: "传输通道",
      status: "warn",
      summary: "本地 IP 被 mDNS 隐藏（建议授权或降级）",
    };
  } else {
    transportBadge = {
      key: "transport",
      label: "传输通道",
      status: "warn",
      summary: "未获取到本地 host ICE Candidate",
    };
  }

  // 5. Touch & Audio
  const hasPointerOrTouch =
    module6.touch.pointerEventSupported || module6.touch.touchEventSupported;
  let touchAudioBadge: OverviewBadge;
  if (!hasPointerOrTouch) {
    touchAudioBadge = {
      key: "touchAudio",
      label: "触控与音频",
      status: "warn",
      summary: "仅指针/无触控事件",
    };
  } else if (!module6.audio.audioContextSupported) {
    touchAudioBadge = {
      key: "touchAudio",
      label: "触控与音频",
      status: "warn",
      summary: "触控可用，缺少 AudioContext",
    };
  } else if (module6.audio.micTestStatus === "error") {
    touchAudioBadge = {
      key: "touchAudio",
      label: "触控与音频",
      status: "warn",
      summary: `触控/出声正常，麦克风: ${module6.audio.micErrorName ?? "受限"}`,
    };
  } else {
    touchAudioBadge = {
      key: "touchAudio",
      label: "触控与音频",
      status: "ok",
      summary: `${module6.touch.maxTouchPoints} 点触控 · AudioContext 就绪`,
    };
  }

  // 6. D-Gear Dual Channel
  let dGearBadge: OverviewBadge;
  const hasPauseOrStall =
    module4.videoState.stalled ||
    module4.events.some(
      (ev) => ev.source === "video" && (ev.event === "pause" || ev.event === "stalled"),
    );
  if (hasPauseOrStall) {
    dGearBadge = {
      key: "dGear",
      label: "D 挡拦截检测",
      status: "warn",
      summary: "检测到 <video> 暂停或停滞，建议采用 Canvas 渲染",
    };
  } else if (module4.running || module4.events.length > 0) {
    dGearBadge = {
      key: "dGear",
      label: "D 挡拦截检测",
      status: "ok",
      summary: module4.running ? "双通道运行正常" : "已完成对比观测（未见异常）",
    };
  } else {
    dGearBadge = {
      key: "dGear",
      label: "D 挡拦截检测",
      status: "pending",
      summary: "未启动（挂 D 挡前点击启动对比）",
    };
  }

  // Recommendations
  const workerVideoRender =
    module3.workerProbe.offscreenInWorker &&
    module3.workerProbe.transferredCanvasWorks &&
    module3.workerProbe.videoDecoderInWorker;

  let recommendedRenderPlan: string;
  if (h264Hw && !module3.softwareRenderer.suspected && (module3.webgl2Supported || module3.webgl1Supported)) {
    recommendedRenderPlan = workerVideoRender
      ? "推荐：WebCodecs H.264 硬解 + Worker OffscreenCanvas / WebGL 纹理渲染（避开 <video> 规避 D 挡拦截，最低延迟）"
      : "推荐：WebCodecs H.264 硬解 + 主线程 WebGL / Canvas2D 渲染（规避 <video> D 挡拦截）";
  } else if (module2.apis.videoDecoder && h264Sw) {
    recommendedRenderPlan = module3.softwareRenderer.suspected
      ? "降级：WebCodecs 软解 + Canvas 2D drawImage（检测到软渲染 GPU，避免高开销 WebGL 着色器）"
      : "降级：WebCodecs 软解 + WebGL / Canvas 2D 渲染（硬解不可用时的次优方案）";
  } else if (module3.webgl2Supported || module3.webgl1Supported) {
    recommendedRenderPlan =
      "降级：WASM 软解 + WebGL YUV420P 着色器渲染（不支持 WebCodecs 硬解时的兜底方案）";
  } else {
    recommendedRenderPlan =
      "兜底：WASM 软解 + Canvas 2D 绘制，或原生 <video>（需实测 D 挡是否拦截视频标签）";
  }

  let recommendedTransportPlan: string;
  if (!module5.apis.rtcPeerConnection) {
    recommendedTransportPlan = module5.apis.webSocket
      ? "降级：浏览器不支持 WebRTC，需采用 WebSocket 私有协议传输"
      : "受限：WebRTC 与 WebSocket 均不可用，请检查安全上下文或车机 WebView 配置";
  } else if (module5.iceProbe.summary?.verdict === "lan-direct") {
    recommendedTransportPlan =
      "推荐：WebRTC DataChannel（NV/NA 自定义帧）热点 LAN 直连，已暴露本地 Host IP";
  } else if (module5.iceProbe.summary?.verdict === "mdns-masked") {
    recommendedTransportPlan =
      "降级：WebRTC mDNS 隐藏了本地 IP；建议检查麦克风授权解封 IP，或使用手机端直连/同网段候选辅助";
  } else {
    recommendedTransportPlan =
      "待排查：WebRTC 未收集到本地直连候选，请通过下方地址探测确认车机是否拦截私有网段";
  }

  return {
    badges: [
      secureBadge,
      webCodecsBadge,
      gpuBadge,
      transportBadge,
      touchAudioBadge,
      dGearBadge,
    ],
    recommendedRenderPlan,
    recommendedTransportPlan,
  };
}

export function formatDiagnosticsUploadBody(
  endpointUrl: string,
  report: CarDiagnosticsReport,
  context: {
    roomId?: string;
    appVersion?: string;
    deviceInfo?: string;
    extraEvents?: readonly DiagLogEvent[];
  },
): { mode: "castman-kv" | "raw-json"; body: unknown } {
  let pathname = endpointUrl.trim();
  try {
    pathname = new URL(endpointUrl, "https://castman.invalid").pathname;
  } catch {
    // keep raw string
  }

  if (pathname.replace(/\/+$/, "") === "/api/diagnostics/logs") {
    const events: DiagLogEvent[] = [
      {
        ts: Date.now(),
        level: "info",
        tag: "CAR_DIAG",
        msg: "car head-unit capability snapshot",
        data: {
          overview: report.overview,
          engine: report.module1_environment.engine,
          recommendedVirtualResolution:
            report.module1_environment.recommendedVirtualResolution,
        },
      },
      ...report.module4_dGear.events.map<DiagLogEvent>((ev) => ({
        ts: ev.ts,
        level:
          ev.event === "pause" || ev.event === "stalled" || ev.event === "error"
            ? "warn"
            : "info",
        tag: `DGEAR_${ev.source.toUpperCase()}`,
        msg: ev.event,
        data: ev.detail ? { detail: ev.detail, timeText: ev.timeText } : { timeText: ev.timeText },
      })),
      ...(context.extraEvents ?? []).slice(-200),
    ];

    return {
      mode: "castman-kv",
      body: {
        source: "web",
        roomId: context.roomId,
        appVersion: context.appVersion,
        deviceInfo: context.deviceInfo,
        summary: {
          reportType: report.schemaVersion,
          ...report,
        },
        events,
      },
    };
  }

  return {
    mode: "raw-json",
    body: report,
  };
}
