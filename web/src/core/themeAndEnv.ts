/**
 * Solar sunrise/sunset auto day/night theme and car head-unit browser detection.
 */

const DEFAULT_LATITUDE = 31.2; // ~Shanghai latitude default

function computeSunriseSunset(date: Date = new Date()): {
  sunrise: number;
  sunset: number;
} {
  const tzHours = -date.getTimezoneOffset() / 60;
  const lon = tzHours * 15;
  const startOfYear = new Date(date.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((date.getTime() - startOfYear.getTime()) / 86_400_000);
  const rad = Math.PI / 180;
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + dayOfYear)) / 365);
  const cosH = Math.max(
    -1,
    Math.min(1, -Math.tan(DEFAULT_LATITUDE * rad) * Math.tan(decl * rad)),
  );
  const hourAngle = Math.acos(cosH) / rad;
  const solarNoon = 12 - lon / 15 + tzHours;
  return {
    sunrise: solarNoon - hourAngle / 15,
    sunset: solarNoon + hourAngle / 15,
  };
}

export function getAutoTheme(date: Date = new Date()): "light" | "dark" {
  const { sunrise, sunset } = computeSunriseSunset(date);
  const nowHours =
    date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  return nowHours >= sunrise && nowHours < sunset ? "light" : "dark";
}

export const THEME_STORAGE_KEY = "niocast_theme";
export const SKIN_STORAGE_KEY = "niocast_skin";

export type ThemeMode = "light" | "dark";
export type SkinId = "cedar-obsidian" | "cedar-natural" | "classic";

export const DEFAULT_SKIN: SkinId = "cedar-obsidian";

const VALID_SKINS = new Set<SkinId>([
  "cedar-obsidian",
  "cedar-natural",
  "classic",
]);

function normalizeSkin(raw: string | null | undefined): SkinId | null {
  if (!raw) return null;
  const trimmed = raw.trim() as SkinId;
  return VALID_SKINS.has(trimmed) ? trimmed : null;
}

export function getSystemPreferredMode(): ThemeMode {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    try {
      if (window.matchMedia("(prefers-color-scheme: light)").matches) {
        return "light";
      }
      if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
        return "dark";
      }
    } catch {
      // ignore matchMedia error
    }
  }
  return "dark";
}

export function initAutoTheme(): {
  toggle: () => ThemeMode;
  setSkin: (skin: SkinId) => void;
  getSkin: () => SkinId;
  getMode: () => ThemeMode;
} {
  let manualOverride: string | null = null;
  let storedSkin: SkinId | null = null;
  try {
    const params = new URLSearchParams(location.search);
    manualOverride =
      params.get("theme") || localStorage.getItem(THEME_STORAGE_KEY);
    storedSkin =
      normalizeSkin(params.get("skin")) ??
      normalizeSkin(localStorage.getItem(SKIN_STORAGE_KEY));
  } catch {
    // ignore storage/location errors
  }

  let currentMode: ThemeMode =
    manualOverride === "light" || manualOverride === "dark"
      ? manualOverride
      : getSystemPreferredMode();
  let currentSkin: SkinId = storedSkin ?? DEFAULT_SKIN;

  const applyMode = (theme: ThemeMode) => {
    currentMode = theme;
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-mode", theme);
  };

  const applySkin = (skin: SkinId) => {
    currentSkin = skin;
    document.documentElement.setAttribute("data-skin", skin);
  };

  applySkin(currentSkin);
  applyMode(currentMode);

  if (
    manualOverride !== "light" &&
    manualOverride !== "dark" &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    try {
      const mql = window.matchMedia("(prefers-color-scheme: light)");
      const onChange = (ev: MediaQueryListEvent) => {
        if (manualOverride === "light" || manualOverride === "dark") return;
        applyMode(ev.matches ? "light" : "dark");
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
      } else if (typeof mql.addListener === "function") {
        mql.addListener(onChange);
      }
    } catch {
      // ignore matchMedia listener error
    }
  }

  return {
    toggle(): ThemeMode {
      const next: ThemeMode = currentMode === "dark" ? "light" : "dark";
      manualOverride = next;
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      applyMode(next);
      return next;
    },
    setSkin(skin: SkinId): void {
      const resolved = normalizeSkin(skin) ?? DEFAULT_SKIN;
      try {
        localStorage.setItem(SKIN_STORAGE_KEY, resolved);
      } catch {
        // ignore
      }
      applySkin(resolved);
    },
    getSkin(): SkinId {
      return currentSkin;
    },
    getMode(): ThemeMode {
      return currentMode;
    },
  };
}

export interface BrowserEnvMetrics {
  userAgent: string;
  screenWidth: number;
  screenHeight: number;
  innerWidth: number;
  innerHeight: number;
  coarsePointer: boolean;
  maxTouchPoints: number;
}

export const DEFAULT_CAR_BOTTOM_DOCK_PX = 96;

/**
 * Detects car infotainment head-unit browsers (NIO Banyan/Cedar, Tesla, Android Automotive,
 * Linux car browsers, or large-screen touch head units).
 */
export function detectCarBrowserEnv(env: BrowserEnvMetrics): boolean {
  const ua = env.userAgent || "";
  if (/NioBrowser|\bNIO\b|Banyan|Cedar|CarBrowser|AutoBrowser|Tesla|QtCarBrowser|Automotive|CarOS/i.test(ua)) {
    return true;
  }
  if (
    /\bLinux\b/i.test(ua) &&
    !/Android/i.test(ua) &&
    !/Windows|Macintosh|CrOS/i.test(ua)
  ) {
    return true;
  }
  const minScreen = Math.min(env.screenWidth || 0, env.screenHeight || 0);
  const minInner = Math.min(env.innerWidth || 0, env.innerHeight || 0);
  // Android Automotive / NIO Banyan Chromium often reports standard Android UA on a large display
  if (/\bAndroid\b/i.test(ua) && (minScreen >= 560 || minInner >= 560)) {
    return true;
  }
  // Large non-desktop coarse-pointer touchscreen (excludes desktop mice and small handheld phones)
  if (
    env.coarsePointer &&
    env.maxTouchPoints > 0 &&
    !/Macintosh|Windows/i.test(ua) &&
    minInner >= 560 &&
    Math.max(env.innerWidth, env.innerHeight) >= 700
  ) {
    return true;
  }
  return false;
}

/**
 * Computes bottom clearance in CSS px so app window control bars and the left sidebar
 * always sit above permanent car infotainment bottom docks (e.g. NIO climate/home bar).
 */
export function computeBottomDockClearancePx(params: {
  isCarEnv: boolean;
  queryBottomInset?: string | null;
  storedBottomInset?: string | null;
}): number {
  const parseInset = (raw?: string | null): number | null => {
    if (raw === undefined || raw === null || raw.trim() === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(240, Math.round(n)));
  };

  const fromQuery = parseInset(params.queryBottomInset);
  if (fromQuery !== null) return fromQuery;

  const fromStorage = parseInset(params.storedBottomInset);
  if (fromStorage !== null) return fromStorage;

  return params.isCarEnv ? DEFAULT_CAR_BOTTOM_DOCK_PX : 0;
}

export function isCarBrowser(): boolean {
  const coarsePointer =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  return detectCarBrowserEnv({
    userAgent: navigator.userAgent || "",
    screenWidth: window.screen?.width || window.innerWidth || 0,
    screenHeight: window.screen?.height || window.innerHeight || 0,
    innerWidth: window.innerWidth || 0,
    innerHeight: window.innerHeight || 0,
    coarsePointer,
    maxTouchPoints: navigator.maxTouchPoints || 0,
  });
}

/**
 * Keeps `--app-height`, `data-car-env`, and `--bottom-dock-clearance` synchronized with
 * real visualViewport dimensions on car infotainment and mobile browsers.
 */
export function initViewportLayout(onViewportChange?: () => void): () => void {
  const docEl = document.documentElement;

  const update = () => {
    const carEnv = isCarBrowser();
    docEl.setAttribute("data-car-env", carEnv ? "true" : "false");

    const params = new URLSearchParams(location.search);
    const queryInset = params.get("bottomInset");
    let storedInset: string | null = null;
    try {
      storedInset = localStorage.getItem("niocast_bottom_inset");
    } catch {
      // ignore storage errors
    }
    const bottomPx = computeBottomDockClearancePx({
      isCarEnv: carEnv,
      queryBottomInset: queryInset,
      storedBottomInset: storedInset,
    });
    if (bottomPx > 0) {
      docEl.style.setProperty(
        "--bottom-dock-clearance",
        `max(env(safe-area-inset-bottom, 0px), ${bottomPx}px)`,
      );
    } else {
      docEl.style.setProperty(
        "--bottom-dock-clearance",
        "env(safe-area-inset-bottom, 0px)",
      );
    }

    const vvHeight = window.visualViewport?.height ?? window.innerHeight;
    if (vvHeight > 0) {
      docEl.style.setProperty("--app-height", `${Math.round(vvHeight)}px`);
    }
    onViewportChange?.();
  };

  update();
  window.addEventListener("resize", update);
  window.addEventListener("orientationchange", update);
  window.visualViewport?.addEventListener("resize", update);
  window.visualViewport?.addEventListener("scroll", update);
  document.addEventListener("fullscreenchange", update);
  document.addEventListener("webkitfullscreenchange", update);

  return () => {
    window.removeEventListener("resize", update);
    window.removeEventListener("orientationchange", update);
    window.visualViewport?.removeEventListener("resize", update);
    window.visualViewport?.removeEventListener("scroll", update);
    document.removeEventListener("fullscreenchange", update);
    document.removeEventListener("webkitfullscreenchange", update);
  };
}

export function getDeviceLabel(): string {
  const ua = navigator.userAgent || "";
  if (/NioBrowser/i.test(ua)) return "NIO-CarBrowser";
  if (/Tesla|QtCarBrowser/i.test(ua)) return "Tesla-Browser";
  if (/CarBrowser|AutoBrowser/i.test(ua)) return "Car-Browser";
  if (/Edg\//i.test(ua)) return "Edge-Web";
  if (/Chrome\//i.test(ua)) return "Chrome-Web";
  if (/Safari\//i.test(ua)) return "Safari-Web";
  return "Web-Client";
}

export interface FullscreenCapableDocument {
  fullscreenElement?: Element | null;
  webkitFullscreenElement?: Element | null;
  exitFullscreen?: () => Promise<void> | void;
  webkitExitFullscreen?: () => Promise<void> | void;
}

export interface FullscreenCapableElement {
  requestFullscreen?: (options?: FullscreenOptions) => Promise<void> | void;
  webkitRequestFullscreen?: () => Promise<void> | void;
}

export function getNativeFullscreenElement(
  doc: FullscreenCapableDocument = document,
): Element | null {
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

export function isNativeFullscreenSupported(
  target: FullscreenCapableElement | null | undefined =
    typeof document !== "undefined" ? document.documentElement : null,
): boolean {
  if (!target) return false;
  return (
    typeof target.requestFullscreen === "function" ||
    typeof target.webkitRequestFullscreen === "function"
  );
}

export async function requestNativeFullscreen(
  target: FullscreenCapableElement | null | undefined =
    typeof document !== "undefined" ? document.documentElement : null,
  doc: FullscreenCapableDocument = document,
): Promise<boolean> {
  if (getNativeFullscreenElement(doc)) return true;
  if (!target) return false;

  if (typeof target.requestFullscreen === "function") {
    try {
      await target.requestFullscreen({ navigationUI: "hide" });
      return true;
    } catch {
      try {
        await target.requestFullscreen();
        return true;
      } catch {
        // Fallback to WebKit-prefixed API below if available
      }
    }
  }

  if (typeof target.webkitRequestFullscreen === "function") {
    try {
      await target.webkitRequestFullscreen();
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export async function exitNativeFullscreen(
  doc: FullscreenCapableDocument = document,
): Promise<boolean> {
  if (!getNativeFullscreenElement(doc)) return false;

  if (typeof doc.exitFullscreen === "function") {
    try {
      await doc.exitFullscreen();
      return true;
    } catch {
      // Fallback to WebKit-prefixed exit if available
    }
  }

  if (typeof doc.webkitExitFullscreen === "function") {
    try {
      await doc.webkitExitFullscreen();
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export function setupCarFullscreenBanner(): void {
  const rootEl = document.documentElement as unknown as FullscreenCapableElement;
  if (!isCarBrowser() || !isNativeFullscreenSupported(rootEl)) return;
  let banner: HTMLButtonElement | null = null;
  let timer: number | null = null;

  const hide = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (banner) banner.style.display = "none";
  };

  const enterFs = async () => {
    const ok = await requestNativeFullscreen(rootEl, document);
    if (ok) hide();
  };

  const show = () => {
    if (!banner) {
      banner = document.createElement("button");
      banner.className = "fs-banner";
      banner.type = "button";
      banner.addEventListener("click", () => void enterFs());
      document.body.appendChild(banner);
    }
    let remain = 8;
    banner.textContent = `进入车机全屏 (${remain}s)`;
    banner.style.display = "inline-flex";
    if (timer !== null) clearInterval(timer);
    timer = window.setInterval(() => {
      remain -= 1;
      if (remain <= 0) {
        hide();
      } else if (banner) {
        banner.textContent = `进入车机全屏 (${remain}s)`;
      }
    }, 1000);
  };

  const handleFullscreenChange = () => {
    if (getNativeFullscreenElement(document)) {
      hide();
    } else if (document.getElementById("cast-view")?.style.display === "none") {
      show();
    }
  };

  show();
  document.addEventListener("fullscreenchange", handleFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
}
