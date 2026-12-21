import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  computeContainedContentRect,
  shouldSubmitOnEnterKey,
} from "../src/core/inputController.ts";
import {
  buildCastmanFocusWavBytes,
  isCinemaApp,
  MEDIA_FOCUS_DURATION_SEC,
  MEDIA_FOCUS_ELEMENT_ID,
  MEDIA_FOCUS_SAMPLE_RATE,
  MEDIA_FOCUS_VOLUME,
} from "../src/core/mediaKey.ts";
import { PASSCODE_STORAGE_KEY } from "../src/core/signaling.ts";
import {
  compareVersionNames,
  evaluatePhoneAppVersion,
  resolvePhoneBrand,
} from "../src/core/phoneBrand.ts";
import {
  computeBottomDockClearancePx,
  detectCarBrowserEnv,
  exitNativeFullscreen,
  getNativeFullscreenElement,
  isNativeFullscreenSupported,
  requestNativeFullscreen,
  THEME_STORAGE_KEY,
} from "../src/core/themeAndEnv.ts";

test("shouldSubmitOnEnterKey blocks Chinese IME composition commits and Shift+Enter", () => {
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    true,
  );

  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: true,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    false,
  );

  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: true,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    false,
  );
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: true,
      msSinceCompositionEnd: -1,
    }),
    false,
  );
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 229,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    false,
  );

  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: 25,
    }),
    false,
  );

  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: 250,
    }),
    true,
  );
});

test("computeContainedContentRect calculates exact letterboxed/pillarboxed video box in one pass", () => {
  // Portrait 9:18 canvas inside square 400x400 box -> pillarboxed 200x400 at left + 100
  const pillar = computeContainedContentRect({
    rectLeft: 10,
    rectTop: 20,
    rectWidth: 400,
    rectHeight: 400,
    canvasWidth: 540,
    canvasHeight: 1080,
  });
  assert.equal(pillar.left, 110);
  assert.equal(pillar.top, 20);
  assert.equal(pillar.width, 200);
  assert.equal(pillar.height, 400);

  // Landscape 16:9 canvas inside 320x360 box -> letterboxed 320x180 at top + 90
  const letter = computeContainedContentRect({
    rectLeft: 0,
    rectTop: 0,
    rectWidth: 320,
    rectHeight: 360,
    canvasWidth: 1280,
    canvasHeight: 720,
  });
  assert.equal(letter.left, 0);
  assert.equal(letter.top, 90);
  assert.equal(letter.width, 320);
  assert.equal(letter.height, 180);
});

test("detectCarBrowserEnv identifies NIO/Android Automotive/Linux car browsers without flagging desktop or phones", () => {
  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 12; NIO) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36",
      screenWidth: 1920,
      screenHeight: 1200,
      innerWidth: 960,
      innerHeight: 860,
      coarsePointer: true,
      maxTouchPoints: 5,
    }),
    true,
  );

  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36",
      screenWidth: 1920,
      screenHeight: 1080,
      innerWidth: 960,
      innerHeight: 820,
      coarsePointer: true,
      maxTouchPoints: 10,
    }),
    true,
  );

  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36",
      screenWidth: 1920,
      screenHeight: 1080,
      innerWidth: 1000,
      innerHeight: 860,
      coarsePointer: true,
      maxTouchPoints: 5,
    }),
    true,
  );

  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36",
      screenWidth: 1512,
      screenHeight: 982,
      innerWidth: 1400,
      innerHeight: 860,
      coarsePointer: false,
      maxTouchPoints: 0,
    }),
    false,
  );

  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Xiaomi 15 Pro) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36",
      screenWidth: 412,
      screenHeight: 915,
      innerWidth: 412,
      innerHeight: 800,
      coarsePointer: true,
      maxTouchPoints: 5,
    }),
    false,
  );
});

test("computeBottomDockClearancePx reserves space only for explicit overrides", () => {
  assert.equal(computeBottomDockClearancePx({ isCarEnv: true }), 0);
  assert.equal(computeBottomDockClearancePx({ isCarEnv: false }), 0);
  assert.equal(
    computeBottomDockClearancePx({ isCarEnv: false, queryBottomInset: "110" }),
    110,
  );
  assert.equal(
    computeBottomDockClearancePx({ isCarEnv: true, queryBottomInset: "0" }),
    0,
  );
  assert.equal(
    computeBottomDockClearancePx({ isCarEnv: true, storedBottomInset: "80" }),
    80,
  );
});

test("castman branding and media controls match the web app and manifest", () => {
  assert.equal(THEME_STORAGE_KEY, "castman_theme");
  assert.equal(PASSCODE_STORAGE_KEY, "castman_passcode");
  assert.equal(MEDIA_FOCUS_ELEMENT_ID, "castman-media-focus");
  assert.equal(MEDIA_FOCUS_SAMPLE_RATE, 16_000);
  assert.equal(MEDIA_FOCUS_DURATION_SEC, 20);
  assert.equal(MEDIA_FOCUS_VOLUME, 0.01);
  assert.equal(isCinemaApp("tv.danmaku.bili"), true);
  assert.equal(isCinemaApp("com.ss.android.ugc.aweme"), true);
  assert.equal(isCinemaApp("com.autonavi.minimap"), false);

  const wav = buildCastmanFocusWavBytes(1, 16_000);
  assert.equal(wav.length, 44 + 16_000 * 2);
  const dv = new DataView(wav.buffer);
  assert.equal(dv.getUint32(24, true), 16_000);

  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const manifest = readFileSync(
    new URL("../public/manifest.webmanifest", import.meta.url),
    "utf8",
  );
  assert.equal(indexHtml.includes("diag-turn-provider"), false, "TURN row must be removed");
  assert.match(
    indexHtml,
    /id="btn-screen-toggle"[\s\S]*?<span>手机熄屏<\/span>[\s\S]*?id="screen-toggle-sub"[^>]*>当前亮屏<\/div>[\s\S]*?<\/button>/,
  );
  assert.match(indexHtml, /<title>castman<\/title>/);
  assert.match(
    indexHtml,
    /id="btn-audio-route"[\s\S]*?id="audio-route-sub"[^>]*>手机 \/ 蓝牙<\/div>[\s\S]*?<\/button>/,
  );
  assert.match(indexHtml, /id="btn-retry-connect"[^>]*>手动重试<\/button>/);
  assert.match(indexHtml, /id="btn-reset-connection"[^>]*>重置连接<\/button>/);
  assert.match(manifest, /"name":\s*"castman"/);
  assert.equal(manifest.includes("公网"), false);

  assert.match(indexHtml, /<link rel="icon" href="\/favicon\.ico" sizes="32x32" \/>/);
  assert.match(indexHtml, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg" \/>/);
  assert.match(indexHtml, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png" \/>/);
  assert.match(indexHtml, /class="topbar-brand-icon" src="\/favicon\.svg"/);
  assert.match(indexHtml, /class="apk-brand-icon" src="\/favicon\.svg"/);

  const parsedManifest = JSON.parse(manifest) as {
    icons?: Array<{ src: string; sizes?: string; type?: string; purpose?: string }>;
  };
  assert.ok(Array.isArray(parsedManifest.icons) && parsedManifest.icons.length >= 4);
  const purposes = new Set(parsedManifest.icons.map((icon) => icon.purpose));
  assert.ok(purposes.has("any"), "manifest must declare standard any-purpose icons");
  assert.ok(purposes.has("maskable"), "manifest must declare maskable icons");
  for (const iconPath of [
    "../public/favicon.ico",
    "../public/favicon.svg",
    "../public/apple-touch-icon.png",
    ...parsedManifest.icons.map((icon) => `../public${icon.src}`),
  ]) {
    assert.equal(existsSync(new URL(iconPath, import.meta.url)), true, `missing web icon asset: ${iconPath}`);
  }

  const mainTs = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const mainCss = readFileSync(new URL("../src/styles/main.css", import.meta.url), "utf8");
  assert.match(mainCss, /\[data-immersive="true"\] \.app-shell\s*\{\s*padding-bottom:\s*0;/);
  const displaySlotTs = readFileSync(new URL("../src/core/displaySlot.ts", import.meta.url), "utf8");
  assert.equal(indexHtml.includes("沉浸全屏"), false, "legacy copy 沉浸全屏 must be replaced with 全屏模式");
  assert.match(indexHtml, /id="btn-immersive"[\s\S]*?<span>全屏模式<\/span>/);
  assert.match(indexHtml, /<button [^>]*id="immersive-exit-zone"[^>]*>退出全屏<\/button>/);
  assert.match(indexHtml, /id="cc-immersive-label">打开应用后可开启全屏模式<\/span>/);
  assert.match(
    indexHtml,
    /class="sidebar-bottom"[\s\S]*?id="dock-screen-anchor"[\s\S]*?id="btn-dock-screen"[\s\S]*?phone-screen-fill[\s\S]*?id="dock-screen-popover"[\s\S]*?id="btn-dock-notif"[\s\S]*?id="btn-dock-control"/,
  );
  assert.match(
    indexHtml,
    /id="btn-screen-toggle"[\s\S]*?phone-screen-fill[\s\S]*?<span>手机熄屏<\/span>/,
  );
  assert.match(mainCss, /\.sb-action-btn\.active\s*\{[\s\S]*?border-color:\s*var\(--skin-accent\)/);
  assert.match(mainCss, /\.dock-screen-popover\s*\{[\s\S]*?border-left:\s*3px solid var\(--skin-accent\)/);
  assert.match(mainTs, /NC_CMD\.DEVICE_SCREEN_POWER\b/);
  assert.match(mainTs, /NC_CMD\.DEVICE_SCREEN_POWER_ACK\b/);
  assert.doesNotMatch(mainTs.split("onChannelsReady:")[1].split("onDiagnostics:")[0], /DEVICE_SCREEN_POWER/);
  assert.match(mainTs, /onFrameRendered:[\s\S]*?if \(hasPresentedWindow \|\|[\s\S]*?poweredOn:\s*false/);
  assert.match(mainTs, /active\.length === 0[\s\S]*?DEVICE_SCREEN_POWER, poweredOn: true/);
  assert.match(mainTs, /"pagehide"[\s\S]*?NC_CMD.SESSION_TERMINATE/);
  assert.match(mainTs, /showDockScreenPopover\(/);
  assert.match(mainTs, /syncScreenPowerUI\(\)/);
  assert.match(mainTs, /requestNativeFullscreen/);
  assert.match(mainTs, /exitNativeFullscreen/);
  assert.match(mainTs, /fullscreenchange/);
  assert.match(mainTs, /let audioRouteTarget = loadAudioRoute\(\);/);
  assert.match(mainTs, /getItem\(AUDIO_ROUTE_STORAGE_KEY\) === "car" \? "car" : "device"/);
  assert.match(mainTs, /setItem\(AUDIO_ROUTE_STORAGE_KEY, route\)/);
  assert.match(mainTs, /if \(!wasAlreadyInCastView\) enterCastView\(\);\s*sendAudioRoute\(\);/);
  assert.match(mainTs, /rememberAudioRoute\(msg.route\)/);
  assert.match(mainTs, /signaling\.stopReconnect\(\)/);
  assert.match(mainTs, /btnRetryConnect\.addEventListener\("click"/);
  assert.match(mainTs, /btnResetConnection\.addEventListener\("click"/);
  assert.equal(
    /btnAudioRoute\.addEventListener\("click"[\s\S]*?mediaKeyCtrl\.release\(\)/.test(mainTs),
    false,
    "toggling audio route must not release steering-wheel media controls",
  );
  assert.match(
    indexHtml,
    /id="large-screen-pills"[\s\S]*?data-large-screen="off"[\s\S]*?class="cc-quality-pill active" data-large-screen="wide"[\s\S]*?data-large-screen="always"/,
  );
  assert.equal(displaySlotTs.includes('data-act="large-screen"'), false);
  assert.match(displaySlotTs, /resolveDefaultLargeScreen/);
  assert.match(displaySlotTs, /largeScreen:\s*this\.largeScreen/);
  assert.match(mainTs, /castman_large_screen_policy/);
  assert.equal(mainTs.includes("castman_app_large_screen_prefs"), false);

  // UI modification round checks
  assert.match(indexHtml, /id="btn-browser-label"[\s\S]*?class="car-label-edit-icon"/);
  assert.match(mainCss, /\.topbar-brand\s*\{[\s\S]*?font-weight:\s*600;/);
  assert.match(indexHtml, /id="btn-standby-start-cast"[^>]*>开始投屏<\/button>/);
  assert.match(
    indexHtml,
    /class="topbar-right"[\s\S]*?id="signaling-badge"[\s\S]*?id="metrics-badge"/,
  );
  assert.match(mainTs, /updateSignalingBadge/);
  assert.match(mainTs, /onStateChange:/);
  assert.match(indexHtml, /id="standby-device-icon"/);
  assert.match(indexHtml, /id="paired-app-version"/);
  assert.match(indexHtml, /id="btn-paired-app-update"/);
  assert.match(displaySlotTs, /data-act="text"/);
  for (const removedToken of [
    'id="dock-slot-count"',
    'class="qr-quiet-caption"',
    'class="pairing-subcopy"',
    'class="pairing-feature-grid"',
    'id="stage-empty-card"',
    'class="add-tile-label"',
    'id="btn-cc-text-input"',
    'id="btn-open-rename"',
    'id="apk-status-desc"',
    'class="apk-qr-caption"',
    'id="btn-notif-center"',
  ]) {
    assert.equal(indexHtml.includes(removedToken), false, `Removed UI token still in web/index.html: ${removedToken}`);
  }
});

test("native fullscreen helpers handle standard options, fallbacks, webkit prefixes, and rejections", async () => {
  const fakeEl = {} as Element;
  assert.equal(getNativeFullscreenElement({ fullscreenElement: fakeEl }), fakeEl);
  assert.equal(getNativeFullscreenElement({ webkitFullscreenElement: fakeEl }), fakeEl);
  assert.equal(getNativeFullscreenElement({}), null);

  assert.equal(isNativeFullscreenSupported({ requestFullscreen: async () => {} }), true);
  assert.equal(isNativeFullscreenSupported({ webkitRequestFullscreen: () => {} }), true);
  assert.equal(isNativeFullscreenSupported({}), false);
  assert.equal(isNativeFullscreenSupported(null), false);

  // Already in fullscreen -> returns true without invoking requestFullscreen again
  let calledWhenActive = false;
  assert.equal(
    await requestNativeFullscreen(
      {
        requestFullscreen: async () => {
          calledWhenActive = true;
        },
      },
      { fullscreenElement: fakeEl },
    ),
    true,
  );
  assert.equal(calledWhenActive, false);

  // Standard call receives { navigationUI: "hide" }
  const receivedOpts: Array<FullscreenOptions | undefined> = [];
  assert.equal(
    await requestNativeFullscreen(
      {
        requestFullscreen: async (opts) => {
          receivedOpts.push(opts);
        },
      },
      {},
    ),
    true,
  );
  assert.deepEqual(receivedOpts, [{ navigationUI: "hide" }]);

  // Options throw -> retries zero-arg requestFullscreen
  let argCounts: number[] = [];
  assert.equal(
    await requestNativeFullscreen(
      {
        requestFullscreen: async (...args: unknown[]) => {
          argCounts.push(args.length);
          if (args.length > 0) throw new TypeError("options unsupported");
        },
      },
      {},
    ),
    true,
  );
  assert.deepEqual(argCounts, [1, 0]);

  // WebKit fallback
  let webkitEntered = false;
  assert.equal(
    await requestNativeFullscreen(
      {
        webkitRequestFullscreen: () => {
          webkitEntered = true;
        },
      },
      {},
    ),
    true,
  );
  assert.equal(webkitEntered, true);

  // Rejection returns false cleanly
  assert.equal(
    await requestNativeFullscreen(
      {
        requestFullscreen: async () => {
          throw new Error("NotAllowedError");
        },
      },
      {},
    ),
    false,
  );

  // exitNativeFullscreen: no-op when not in fullscreen
  let exitCalled = false;
  assert.equal(
    await exitNativeFullscreen({
      fullscreenElement: null,
      exitFullscreen: async () => {
        exitCalled = true;
      },
    }),
    false,
  );
  assert.equal(exitCalled, false);

  // exitNativeFullscreen: standard and WebKit
  let stdExited = false;
  assert.equal(
    await exitNativeFullscreen({
      fullscreenElement: fakeEl,
      exitFullscreen: async () => {
        stdExited = true;
      },
    }),
    true,
  );
  assert.equal(stdExited, true);

  let wkExited = false;
  assert.equal(
    await exitNativeFullscreen({
      webkitFullscreenElement: fakeEl,
      webkitExitFullscreen: () => {
        wkExited = true;
      },
    }),
    true,
  );
  assert.equal(wkExited, true);
});

test("resolvePhoneBrand and evaluatePhoneAppVersion detect OEM logos and APK updates accurately", () => {
  assert.equal(resolvePhoneBrand({ brand: "Xiaomi", model: "2410DPN6CC" }).id, "xiaomi");
  assert.equal(resolvePhoneBrand({ brand: "Redmi", model: "23127PN0CC" }).id, "xiaomi");
  assert.equal(resolvePhoneBrand({ model: "SM-S9280" }).id, "samsung");
  assert.equal(resolvePhoneBrand({ brand: "HONOR", model: "Magic7" }).id, "honor");
  assert.equal(resolvePhoneBrand({ brand: "HUAWEI" }).id, "huawei");
  assert.equal(resolvePhoneBrand({ brand: "OnePlus" }).id, "oneplus");
  assert.equal(resolvePhoneBrand({ brand: "OPPO" }).id, "oppo");
  assert.equal(resolvePhoneBrand({ brand: "vivo" }).id, "vivo");
  assert.equal(resolvePhoneBrand({ brand: "iQOO" }).id, "iqoo");
  assert.equal(resolvePhoneBrand({ model: "Pixel 9 Pro" }).id, "google");
  assert.equal(resolvePhoneBrand({}).id, "generic");

  assert.equal(compareVersionNames("1.0.12", "1.0.9"), 1);
  assert.equal(compareVersionNames("v1.0.10", "1.0.10"), 0);
  assert.equal(compareVersionNames("1.0.2", "1.1.0"), -1);

  assert.deepEqual(
    evaluatePhoneAppVersion(
      { appVersionName: "1.0.10", appVersionCode: 10 },
      { available: true, versionName: "1.0.11", versionCode: 11 },
    ),
    { installedLabel: "App v1.0.10", hasUpdate: true, latestLabel: "v1.0.11" },
  );

  assert.deepEqual(
    evaluatePhoneAppVersion(
      { appVersionName: "1.0.11", appVersionCode: 11 },
      { available: true, versionName: "1.0.11", versionCode: 11 },
    ),
    { installedLabel: "App v1.0.11", hasUpdate: false, latestLabel: "v1.0.11" },
  );

  assert.deepEqual(
    evaluatePhoneAppVersion(
      { appVersionName: "1.0.9" },
      { available: true, versionName: "1.0.12" },
    ),
    { installedLabel: "App v1.0.9", hasUpdate: true, latestLabel: "v1.0.12" },
  );

  assert.deepEqual(
    evaluatePhoneAppVersion(
      { appVersionName: "1.0.10", appVersionCode: 10 },
      { available: false },
    ),
    { installedLabel: "App v1.0.10", hasUpdate: false, latestLabel: null },
  );

  assert.deepEqual(
    evaluatePhoneAppVersion(null, { available: true, versionName: "1.0.11", versionCode: 11 }),
    { installedLabel: null, hasUpdate: false, latestLabel: "v1.0.11" },
  );
});
