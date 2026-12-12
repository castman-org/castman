import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  computeContainedContentRect,
  shouldSubmitOnEnterKey,
} from "../src/core/inputController.ts";
import {
  buildNioCastFocusWavBytes,
  isCinemaApp,
  MEDIA_FOCUS_DURATION_SEC,
  MEDIA_FOCUS_ELEMENT_ID,
  MEDIA_FOCUS_SAMPLE_RATE,
  MEDIA_FOCUS_VOLUME,
} from "../src/core/mediaKey.ts";
import { PASSCODE_STORAGE_KEY } from "../src/core/signaling.ts";
import {
  computeBottomDockClearancePx,
  DEFAULT_CAR_BOTTOM_DOCK_PX,
  detectCarBrowserEnv,
  initAutoTheme,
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

test("computeBottomDockClearancePx applies default car clearance and respects overrides", () => {
  assert.equal(computeBottomDockClearancePx({ isCarEnv: true }), DEFAULT_CAR_BOTTOM_DOCK_PX);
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

test("NIO Cast branding and media controls match the web app and manifest", () => {
  assert.equal(THEME_STORAGE_KEY, "niocast_theme");
  assert.equal(PASSCODE_STORAGE_KEY, "niocast_passcode");
  assert.equal(MEDIA_FOCUS_ELEMENT_ID, "niocast-media-focus");
  assert.equal(MEDIA_FOCUS_SAMPLE_RATE, 16_000);
  assert.equal(MEDIA_FOCUS_DURATION_SEC, 20);
  assert.equal(MEDIA_FOCUS_VOLUME, 0.01);
  assert.equal(isCinemaApp("tv.danmaku.bili"), true);
  assert.equal(isCinemaApp("com.ss.android.ugc.aweme"), true);
  assert.equal(isCinemaApp("com.autonavi.minimap"), false);

  const wav = buildNioCastFocusWavBytes(1, 16_000);
  assert.equal(wav.length, 44 + 16_000 * 2);
  const dv = new DataView(wav.buffer);
  assert.equal(dv.getUint32(24, true), 16_000);

  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const manifest = readFileSync(
    new URL("../public/manifest.webmanifest", import.meta.url),
    "utf8",
  );
  assert.equal(indexHtml.includes("diag-turn-provider"), false, "TURN row must be removed");
  assert.equal(indexHtml.includes("btn-screen-toggle"), false, "screen-off tile must be removed");
  assert.equal(indexHtml.includes("手机熄屏"), false, "screen-off UI copy must be removed");
  assert.match(indexHtml, /<title>NIO Cast[^<]*<\/title>/);
  assert.match(
    indexHtml,
    /id="btn-audio-route"[\s\S]*?id="audio-route-sub"[^>]*>手机 \/ 蓝牙<\/div>[\s\S]*?<\/button>/,
  );
  assert.match(indexHtml, /id="btn-retry-connect"[^>]*>手动重试<\/button>/);
  assert.match(indexHtml, /id="btn-reset-connection"[^>]*>重置连接<\/button>/);
  assert.match(manifest, /"name":\s*"NIO Cast[^"]*"/);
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
  assert.equal(mainTs.includes("DEVICE_SCREEN_POWER"), false, "web must not send or handle screen-off command");
  assert.match(mainTs, /let audioRouteTarget:\s*AudioOutputRoute\s*=\s*"device";/);
  assert.match(mainTs, /function enterCastView\(\): void \{[\s\S]*?audioRouteTarget = "device";/);
  assert.match(mainTs, /signaling\.stopReconnect\(\)/);
  assert.match(mainTs, /btnRetryConnect\.addEventListener\("click"/);
  assert.match(mainTs, /btnResetConnection\.addEventListener\("click"/);
  assert.equal(
    /btnAudioRoute\.addEventListener\("click"[\s\S]*?mediaKeyCtrl\.release\(\)/.test(mainTs),
    false,
    "toggling audio route must not release steering-wheel media controls",
  );
});

test("Skyline restores manual mode, resumes system changes and preserves skin selection", () => {
  const storage = new Map([[THEME_STORAGE_KEY, "dark"]]);
  const attrs = new Map<string, string>();
  let systemLight = true;
  let update: ((event: { matches: boolean }) => void) | undefined;
  const browser = {
    location: { search: "" },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    document: { documentElement: { setAttribute: (key: string, value: string) => attrs.set(key, value) } },
    window: {
      matchMedia: (query: string) => ({
        matches: query.includes("light") === systemLight,
        addEventListener: (_: string, handler: typeof update) => { update = handler; },
      }),
    },
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(browser)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const theme = initAutoTheme();
    const changes: string[] = [];
    theme.onChange(() => changes.push(theme.getMode()));
    assert.equal(attrs.get("data-skin"), "skyline");
    assert.equal(attrs.get("data-theme"), "dark");
    theme.setPreference("auto");
    assert.equal(storage.has(THEME_STORAGE_KEY), false);
    assert.equal(attrs.get("data-theme"), "light");
    systemLight = false;
    update!({ matches: false });
    assert.equal(attrs.get("data-mode"), "dark");
    theme.setPreference("light");
    update!({ matches: false });
    assert.equal(attrs.get("data-theme"), "light");
    assert.equal(storage.get(THEME_STORAGE_KEY), "light");
    assert.deepEqual(changes, ["dark", "light", "dark", "light"]);
    browser.location.search = "?skin=classic&theme=auto";
    const restored = initAutoTheme();
    assert.equal(restored.getSkin(), "classic");
    assert.equal(restored.getPreference(), "auto");
    assert.equal(restored.getMode(), "dark");
  } finally {
    for (const key of Object.keys(browser)) {
      const descriptor = Object.getOwnPropertyDescriptor(originals, key)?.value;
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
