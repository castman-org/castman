import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyIceCandidate,
  classifyNetworkProbeError,
  computeBenchmarkStats,
  computeDiagnosticsOverview,
  computeEventRateHz,
  computeRecommendedVirtualResolution,
  detectSoftwareRenderer,
  evaluateSoftKeyboardDelta,
  formatDiagnosticsUploadBody,
  parseEngineVersion,
  summarizeLocalIceProbe,
  toWebSocketProbeUrl,
  type CarDiagnosticsReport,
  type Module1Snapshot,
  type Module2Snapshot,
  type Module3Snapshot,
  type Module4Snapshot,
  type Module5Snapshot,
  type Module6Snapshot,
} from "../src/core/carDiagnostics.ts";

test("parseEngineVersion extracts Chromium and WebKit versions from UA and userAgentData", () => {
  const chrome = parseEngineVersion(
    "Mozilla/5.0 (Linux; Android 12; NIO) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.5735.196 Safari/537.36",
  );
  assert.equal(chrome.chromiumVersion, "114.0.5735.196");
  assert.equal(chrome.webkitVersion, "537.36");
  assert.deepEqual(chrome.primaryEngine, { name: "Chromium", version: "114.0.5735.196" });

  const withHighEntropy = parseEngineVersion(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    {
      brands: [{ brand: "Chromium", version: "120" }],
      fullVersionList: [{ brand: "Chromium", version: "120.0.6099.234" }],
    },
  );
  assert.equal(withHighEntropy.chromiumVersion, "120.0.6099.234");

  const safari = parseEngineVersion(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  );
  assert.equal(safari.chromiumVersion, null);
  assert.equal(safari.webkitVersion, "605.1.15");
  assert.deepEqual(safari.primaryEngine, { name: "WebKit", version: "605.1.15" });

  const unknown = parseEngineVersion("CustomCarShell/1.0");
  assert.deepEqual(unknown.primaryEngine, { name: "Unknown", version: null });
});

test("computeRecommendedVirtualResolution computes 16px-aligned logical and physical sizes", () => {
  const r1 = computeRecommendedVirtualResolution(1440, 820, 1);
  assert.equal(r1.logicalWidth, 1440);
  assert.equal(r1.logicalHeight, 820);
  assert.equal(r1.alignedLogicalWidth, 1440);
  assert.equal(r1.alignedLogicalHeight, 816);
  assert.equal(r1.physicalWidth, 1440);
  assert.equal(r1.physicalHeight, 820);

  const r2 = computeRecommendedVirtualResolution(1280, 720, 1.5);
  assert.equal(r2.alignedLogicalWidth, 1280);
  assert.equal(r2.alignedLogicalHeight, 720);
  assert.equal(r2.physicalWidth, 1920);
  assert.equal(r2.physicalHeight, 1080);
  assert.equal(r2.alignedPhysicalWidth, 1920);
  assert.equal(r2.alignedPhysicalHeight, 1088);
});

test("detectSoftwareRenderer flags CPU software rasterizers and ignores real GPUs", () => {
  assert.deepEqual(detectSoftwareRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)))"), {
    suspected: true,
    matchedToken: "SwiftShader",
  });
  assert.deepEqual(detectSoftwareRenderer("llvmpipe (LLVM 15.0.7, 256 bits)"), {
    suspected: true,
    matchedToken: "llvmpipe",
  });
  assert.deepEqual(detectSoftwareRenderer("Microsoft Basic Render Driver"), {
    suspected: true,
    matchedToken: "Microsoft Basic",
  });
  assert.deepEqual(detectSoftwareRenderer("Software Rasterizer"), {
    suspected: true,
    matchedToken: "Software",
  });
  assert.deepEqual(detectSoftwareRenderer("Adreno (TM) 740"), {
    suspected: false,
    matchedToken: null,
  });
  assert.deepEqual(detectSoftwareRenderer(null), {
    suspected: false,
    matchedToken: null,
  });
});

test("computeBenchmarkStats handles empty input and computes FPS, avg, and P95", () => {
  assert.deepEqual(computeBenchmarkStats([], 5000), {
    frames: 0,
    elapsedMs: 5000,
    fps: 0,
    avgMs: 0,
    p95Ms: 0,
  });

  const times = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100 ms
  const stats = computeBenchmarkStats(times, 2000);
  assert.equal(stats.frames, 100);
  assert.equal(stats.fps, 50);
  assert.equal(stats.avgMs, 50.5);
  assert.equal(stats.p95Ms, 95);
});

test("classifyIceCandidate and summarizeLocalIceProbe distinguish LAN direct vs mDNS masked vs restricted", () => {
  const ipv4Cand = classifyIceCandidate(
    "candidate:1 1 udp 2122260223 192.168.43.10 54321 typ host generation 0",
  );
  assert.equal(ipv4Cand.type, "host");
  assert.equal(ipv4Cand.kind, "ipv4");
  assert.equal(ipv4Cand.protocol, "udp");
  assert.equal(ipv4Cand.address, "192.168.43.10");
  assert.equal(ipv4Cand.port, 54321);

  const mdnsCand = classifyIceCandidate(
    "candidate:2 1 udp 2122260223 a1b2c3d4-0000-4000-8000-000000000001.local 54322 typ host",
  );
  assert.equal(mdnsCand.type, "host");
  assert.equal(mdnsCand.kind, "mdns");

  const direct = summarizeLocalIceProbe([ipv4Cand, mdnsCand]);
  assert.equal(direct.verdict, "lan-direct");
  assert.equal(direct.hostIpv4Count, 1);
  assert.equal(direct.mdnsCount, 1);

  const masked = summarizeLocalIceProbe([mdnsCand]);
  assert.equal(masked.verdict, "mdns-masked");

  const restricted = summarizeLocalIceProbe([]);
  assert.equal(restricted.verdict, "restricted");
});

test("classifyNetworkProbeError and toWebSocketProbeUrl categorize failures clearly", () => {
  assert.equal(toWebSocketProbeUrl("http://192.168.43.1:2952"), "ws://192.168.43.1:2952/");
  assert.equal(toWebSocketProbeUrl("https://go.castman.org"), "wss://go.castman.org/");
  assert.equal(toWebSocketProbeUrl("not a url"), null);

  assert.equal(
    classifyNetworkProbeError({
      pageProtocol: "https:",
      targetUrl: "http://192.168.43.1:2952",
      mode: "websocket",
      errorName: "SecurityError",
      errorMessage: "Mixed Content: insecure WebSocket connection",
    }).category,
    "mixed-content",
  );

  assert.equal(
    classifyNetworkProbeError({
      pageProtocol: "https:",
      targetUrl: "https://203.0.113.1:2952",
      mode: "fetch",
      timedOut: true,
      elapsedMs: 3005,
    }).category,
    "timeout",
  );

  assert.equal(
    classifyNetworkProbeError({
      pageProtocol: "http:",
      targetUrl: "http://192.168.43.1:2952",
      mode: "fetch",
      errorName: "SecurityError",
      errorMessage: "Blocked by Private Network Access",
    }).category,
    "security-policy",
  );

  assert.equal(
    classifyNetworkProbeError({
      pageProtocol: "http:",
      targetUrl: "ws://127.0.0.1:2952",
      mode: "websocket",
      elapsedMs: 42,
      wsCloseCode: 1006,
    }).category,
    "connection-refused",
  );
});

test("computeEventRateHz and evaluateSoftKeyboardDelta compute accurate touch rate and viewport delta", () => {
  const hz = computeEventRateHz([100, 500, 1000, 1250, 1500], 1500, 1000);
  assert.equal(hz, 4);

  assert.equal(evaluateSoftKeyboardDelta(820, 480, 820, 480).verdict, "canvas-deformed");
  assert.equal(evaluateSoftKeyboardDelta(820, 820, 820, 460).verdict, "overlay-only");
  assert.equal(evaluateSoftKeyboardDelta(820, 810, 820, 810).verdict, "no-change");
});

test("computeDiagnosticsOverview synthesizes ideal, degraded, and software-GPU states", () => {
  const baseM1: Module1Snapshot = {
    collectedAt: "2026-12-15T00:00:00.000Z",
    userAgent: "Chrome/120.0.0.0",
    userAgentData: null,
    engine: {
      chromiumVersion: "120.0.0.0",
      webkitVersion: "537.36",
      primaryEngine: { name: "Chromium", version: "120.0.0.0" },
    },
    isSecureContext: true,
    screen: { width: 1920, height: 1080 },
    viewport: { innerWidth: 1440, innerHeight: 820, devicePixelRatio: 1 },
    recommendedVirtualResolution: computeRecommendedVirtualResolution(1440, 820, 1),
    capabilities: {
      hardwareConcurrency: 8,
      deviceMemory: 8,
      fullscreenSupported: true,
      wakeLockSupported: true,
    },
  };

  const baseM2: Module2Snapshot = {
    probedAt: "2026-12-15T00:00:00.000Z",
    probing: false,
    apis: {
      videoDecoder: true,
      videoEncoder: true,
      encodedVideoChunk: true,
      videoFrame: true,
      mediaCapabilities: true,
    },
    matrix: [
      {
        codecId: "h264-baseline",
        label: "H.264 Baseline",
        codec: "avc1.42E01E",
        resolution: "720p",
        width: 1280,
        height: 720,
        hwSupported: true,
        swSupported: true,
        mcSupported: true,
        mcSmooth: true,
        mcPowerEfficient: true,
      },
    ],
  };

  const baseM3: Module3Snapshot = {
    webgl1Supported: true,
    webgl2Supported: true,
    vendor: "Qualcomm",
    renderer: "Adreno",
    unmaskedVendor: "Qualcomm",
    unmaskedRenderer: "Adreno (TM) 740",
    softwareRenderer: { suspected: false, matchedToken: null },
    canvas2dAttributes: { alpha: false, desynchronized: true },
    offscreenCanvasSupported: true,
    transferControlToOffscreenSupported: true,
    workerProbe: {
      tested: true,
      workerCreated: true,
      offscreenInWorker: true,
      transferredCanvasWorks: true,
      videoDecoderInWorker: true,
      videoDecoderConfigSupported: true,
      error: null,
    },
    contextLostCount: 0,
    contextRestoredCount: 0,
    contextEvents: [],
    benchmarkResolution: { label: "1280×720", width: 1280, height: 720 },
    benchmarks: {},
  };

  const baseM4: Module4Snapshot = {
    running: false,
    sourceMode: "captureStream",
    captureStreamSupported: true,
    rvfcSupported: true,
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

  const baseM5: Module5Snapshot = {
    apis: { webSocket: true, rtcPeerConnection: true, rtcDataChannel: true },
    iceProbe: {
      probing: false,
      probedAt: "2026-12-15T00:00:00.000Z",
      dataChannelOpened: true,
      candidates: [],
      summary: {
        total: 1,
        hostIpv4Count: 1,
        hostIpv6Count: 0,
        mdnsCount: 0,
        otherCount: 0,
        types: ["host"],
        verdict: "lan-direct",
        summary: "ok",
      },
      error: null,
    },
    customProbes: [],
  };

  const baseM6: Module6Snapshot = {
    touch: {
      maxTouchPoints: 10,
      pointerEventSupported: true,
      touchEventSupported: true,
      activeTouches: 0,
      peakTouches: 0,
      eventRateHz: 0,
      points: [],
    },
    keyboard: {
      focused: false,
      baselineInnerHeight: 820,
      currentInnerHeight: 820,
      baselineVisualViewportHeight: 820,
      currentVisualViewportHeight: 820,
      delta: evaluateSoftKeyboardDelta(820, 820, 820, 820),
    },
    audio: {
      audioContextSupported: true,
      audioDecoderSupported: true,
      mediaDevicesSupported: true,
      getUserMediaSupported: true,
      toneTestStatus: "未播放",
      toneSampleRate: null,
      micTestStatus: "untested",
      micErrorName: null,
      micErrorMessage: null,
    },
  };

  const ideal = computeDiagnosticsOverview({
    module1: baseM1,
    module2: baseM2,
    module3: baseM3,
    module4: baseM4,
    module5: baseM5,
    module6: baseM6,
  });
  assert.equal(ideal.badges.find((b) => b.key === "webCodecs")?.status, "ok");
  assert.equal(ideal.badges.find((b) => b.key === "gpu")?.status, "ok");
  assert.equal(ideal.badges.find((b) => b.key === "transport")?.status, "ok");
  assert.match(ideal.recommendedRenderPlan, /Worker OffscreenCanvas/);

  const degraded = computeDiagnosticsOverview({
    module1: { ...baseM1, isSecureContext: false },
    module2: {
      ...baseM2,
      matrix: [{ ...baseM2.matrix[0], hwSupported: false, swSupported: true }],
    },
    module3: {
      ...baseM3,
      unmaskedRenderer: "Google SwiftShader",
      softwareRenderer: { suspected: true, matchedToken: "SwiftShader" },
    },
    module4: {
      ...baseM4,
      videoState: { ...baseM4.videoState, stalled: true },
      events: [{ ts: 1000, timeText: "10:00:00", source: "video", event: "pause" }],
    },
    module5: {
      ...baseM5,
      iceProbe: {
        ...baseM5.iceProbe,
        summary: { ...baseM5.iceProbe.summary!, verdict: "mdns-masked", hostIpv4Count: 0, mdnsCount: 1 },
      },
    },
    module6: baseM6,
  });
  assert.equal(degraded.badges.find((b) => b.key === "secureContext")?.status, "error");
  assert.equal(degraded.badges.find((b) => b.key === "gpu")?.status, "error");
  assert.equal(degraded.badges.find((b) => b.key === "dGear")?.status, "warn");
  assert.equal(degraded.badges.find((b) => b.key === "transport")?.status, "warn");

  const report: CarDiagnosticsReport = {
    schemaVersion: "car-head-unit-diagnostics-v1",
    generatedAt: "2026-12-15T00:00:00.000Z",
    url: "https://go.castman.org/diagnostics",
    overview: ideal,
    module1_environment: baseM1,
    module2_webcodecs: baseM2,
    module3_render: baseM3,
    module4_dGear: {
      ...baseM4,
      events: [{ ts: 123456, timeText: "10:00:01", source: "video", event: "pause" }],
    },
    module5_network: baseM5,
    module6_inputAudio: baseM6,
  };

  const kvPayload = formatDiagnosticsUploadBody("/api/diagnostics/logs", report, {
    roomId: "room_abc123",
    appVersion: "1.0.0",
    deviceInfo: "CarBrowser",
  });
  assert.equal(kvPayload.mode, "castman-kv");
  const kvBody = kvPayload.body as {
    source: string;
    events: Array<{ ts: number; level: string; tag: string; msg: string }>;
  };
  assert.equal(kvBody.source, "web");
  assert.ok(kvBody.events.length >= 2);
  assert.equal(kvBody.events[1].tag, "DGEAR_VIDEO");

  const rawPayload = formatDiagnosticsUploadBody("/api/diagnostics", report, {});
  assert.equal(rawPayload.mode, "raw-json");
  assert.equal(rawPayload.body, report);
});
