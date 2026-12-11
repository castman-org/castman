import type { WebBuildInfo } from "./buildInfo.ts";

export const SW_MSG_SHELL_UPDATED = "NIOCAST_SHELL_UPDATED";
export const SW_MSG_PREPARE_RELOAD = "NIOCAST_PREPARE_RELOAD";
export const FORCE_RELOAD_PARAM = "_nc_r";

export function buildForceReloadUrl(
  currentHref: string,
  now = Date.now(),
): string {
  const url = new URL(currentHref, "http://localhost");
  url.searchParams.set(FORCE_RELOAD_PARAM, String(now));
  if (/^https?:\/\//i.test(currentHref)) {
    return url.toString();
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

export function stripForceReloadParam(currentHref: string): string | null {
  const url = new URL(currentHref, "http://localhost");
  if (!url.searchParams.has(FORCE_RELOAD_PARAM)) {
    return null;
  }
  url.searchParams.delete(FORCE_RELOAD_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function buildInfoFingerprint(info: WebBuildInfo): string {
  return [
    info.version?.trim() || "",
    info.commit?.trim() || "",
    info.buildTime?.trim() || "",
    info.dirty ? "1" : "0",
  ].join("|");
}

export function parseRemoteBuildInfo(raw: unknown): WebBuildInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== "string" || typeof obj.commit !== "string") {
    return null;
  }
  const version = obj.version.trim();
  const commit = obj.commit.trim();
  if (!version && !commit) return null;

  return {
    version,
    commit,
    branch: typeof obj.branch === "string" ? obj.branch.trim() : "",
    dirty: Boolean(obj.dirty),
    buildTime: typeof obj.buildTime === "string" ? obj.buildTime.trim() : "",
    mode: typeof obj.mode === "string" ? obj.mode.trim() : "production",
  };
}

/**
 * Returns true when `remote` represents a strictly newer production web build
 * than `current`. Never triggers in development mode or for older build times.
 */
export function isNewerWebBuild(
  current: WebBuildInfo,
  remote: WebBuildInfo,
): boolean {
  if (current.mode === "development" || remote.mode === "development") {
    return false;
  }
  if (!remote.version.trim() && !remote.commit.trim()) {
    return false;
  }
  if (buildInfoFingerprint(current) === buildInfoFingerprint(remote)) {
    return false;
  }

  const currentMs = current.buildTime ? Date.parse(current.buildTime) : Number.NaN;
  const remoteMs = remote.buildTime ? Date.parse(remote.buildTime) : Number.NaN;
  if (Number.isFinite(currentMs) && Number.isFinite(remoteMs)) {
    if (remoteMs < currentMs) return false;
    if (remoteMs > currentMs) return true;
  }

  return (
    remote.version.trim() !== current.version.trim() ||
    remote.commit.trim() !== current.commit.trim()
  );
}

export async function fetchRemoteBuildInfo(
  fetchImpl: typeof fetch = fetch,
  baseUrl = "/version.json",
): Promise<WebBuildInfo | null> {
  try {
    const sep = baseUrl.includes("?") ? "&" : "?";
    const resp = await fetchImpl(`${baseUrl}${sep}t=${Date.now()}`, {
      cache: "no-store",
      headers: {
        "Cache-Control": "no-cache",
      },
    });
    if (!resp.ok) return null;
    const contentType = resp.headers?.get?.("content-type") ?? "";
    if (contentType && !contentType.toLowerCase().includes("json")) {
      return null;
    }
    const data: unknown = await resp.json();
    return parseRemoteBuildInfo(data);
  } catch {
    return null;
  }
}

export function collectCurrentPageAssetUrls(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): string[] {
  if (!doc) return [];
  const baseOrigin =
    typeof location !== "undefined" ? location.origin : "http://localhost";
  const urls = new Set<string>();
  const elements = doc.querySelectorAll("script[src], link[href]");
  for (const el of Array.from(elements)) {
    const raw = el.getAttribute("src") ?? el.getAttribute("href");
    if (!raw) continue;
    try {
      const parsed = new URL(raw, baseOrigin);
      if (parsed.origin === baseOrigin && parsed.pathname.startsWith("/assets/")) {
        urls.add(`${parsed.pathname}${parsed.search}`);
      }
    } catch {
      // ignore invalid URLs
    }
  }
  return Array.from(urls);
}

export async function clearCachedShellEntries(
  cachesImpl: CacheStorage | undefined = typeof caches !== "undefined"
    ? caches
    : undefined,
): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return;
  }
  if (!cachesImpl) return;
  try {
    const keys = await cachesImpl.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith("niocast-shell-"))
        .map(async (key) => {
          const cache = await cachesImpl.open(key);
          await Promise.all([cache.delete("/"), cache.delete("/index.html")]);
        }),
    );
  } catch {
    // ignore CacheStorage access failures
  }
}

export function waitForSwPrepareReload(timeoutMs = 8_000): Promise<boolean> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return Promise.resolve(false);
  }

  const controller = navigator.serviceWorker.controller;
  if (!controller) {
    if (typeof navigator.serviceWorker.getRegistration === "function") {
      void navigator.serviceWorker
        .getRegistration("/")
        .then((reg) => reg?.update())
        .catch(() => {});
    }
    return Promise.resolve(false);
  }

  if (typeof MessageChannel === "undefined") {
    return Promise.resolve(false);
  }

  const currentAssets = collectCurrentPageAssetUrls();

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (refreshed: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      resolve(refreshed);
    };

    const timer = globalThis.setTimeout(() => finish(false), timeoutMs);
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent<{ refreshed?: unknown }>) => {
      finish(event.data?.refreshed === true);
    };

    try {
      controller.postMessage(
        { type: SW_MSG_PREPARE_RELOAD, currentAssets },
        [channel.port2],
      );
    } catch {
      finish(false);
    }
  });
}

export interface PrepareReloadOptions {
  timeoutMs?: number;
  prepareSw?: () => Promise<boolean>;
  clearShellCache?: () => Promise<void>;
  reload?: () => void;
  navigate?: (url: string) => void;
  getHref?: () => string;
  now?: () => number;
}

/**
 * Ensures the App-Shell Service Worker refreshes its cached HTML/assets before
 * reloading, so a single click always lands on the newly deployed build.
 */
export async function prepareAndReloadForUpdate(
  options: PrepareReloadOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 8_000;
  const prepareSw =
    options.prepareSw ?? (() => waitForSwPrepareReload(timeoutMs));
  const clearShellCache =
    options.clearShellCache ?? (() => clearCachedShellEntries());
  const reload = options.reload ?? (() => window.location.reload());
  const navigate =
    options.navigate ?? ((url: string) => window.location.replace(url));
  const getHref = options.getHref ?? (() => window.location.href);
  const now = options.now ?? (() => Date.now());

  const refreshed = await prepareSw();
  if (refreshed) {
    reload();
    return;
  }

  await clearShellCache();
  navigate(buildForceReloadUrl(getHref(), now()));
}

export interface WebUpdateCheckerOptions {
  currentBuild: WebBuildInfo;
  onUpdateAvailable: (remote: WebBuildInfo) => void;
  initialDelayMs?: number;
  pollIntervalMs?: number;
  minCheckGapMs?: number;
  fetchImpl?: typeof fetch;
  versionUrl?: string;
}

export interface WebUpdateChecker {
  start(): void;
  stop(): void;
  checkNow(force?: boolean): Promise<WebBuildInfo | null>;
  dismiss(remote?: WebBuildInfo): void;
  getLatestRemote(): WebBuildInfo | null;
}

export function createWebUpdateChecker(
  options: WebUpdateCheckerOptions,
): WebUpdateChecker {
  const initialDelayMs = options.initialDelayMs ?? 4_000;
  const pollIntervalMs = options.pollIntervalMs ?? 5 * 60 * 1000;
  const minCheckGapMs = options.minCheckGapMs ?? 30_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const versionUrl = options.versionUrl ?? "/version.json";

  let started = false;
  let inFlight: Promise<WebBuildInfo | null> | null = null;
  let lastCheckAt = 0;
  let latestRemote: WebBuildInfo | null = null;
  let notifiedFingerprint = "";
  let dismissedFingerprint = "";
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const checkNow = async (force = false): Promise<WebBuildInfo | null> => {
    if (options.currentBuild.mode === "development") {
      return null;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return latestRemote;
    }
    const now = Date.now();
    if (!force && lastCheckAt > 0 && now - lastCheckAt < minCheckGapMs) {
      return latestRemote;
    }
    if (inFlight) return inFlight;

    lastCheckAt = now;
    inFlight = (async () => {
      const remote = await fetchRemoteBuildInfo(fetchImpl, versionUrl);
      if (remote && isNewerWebBuild(options.currentBuild, remote)) {
        const fp = buildInfoFingerprint(remote);
        latestRemote = remote;
        if (fp !== dismissedFingerprint && fp !== notifiedFingerprint) {
          notifiedFingerprint = fp;
          options.onUpdateAvailable(remote);
        }
        return remote;
      }
      return latestRemote;
    })().finally(() => {
      inFlight = null;
    });

    return inFlight;
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      void checkNow(false);
    }
  };

  const onOnline = () => {
    void checkNow(false);
  };

  const onSwMessage = (event: MessageEvent) => {
    const data = event.data as { type?: string } | null;
    if (data?.type === SW_MSG_SHELL_UPDATED) {
      void checkNow(true);
    }
  };

  const start = () => {
    if (started || options.currentBuild.mode === "development") return;
    started = true;

    if (typeof window !== "undefined") {
      initialTimer = setTimeout(() => {
        void checkNow(true);
      }, initialDelayMs);

      pollTimer = setInterval(() => {
        if (
          typeof document === "undefined" ||
          document.visibilityState === "visible"
        ) {
          void checkNow(false);
        }
      }, pollIntervalMs);

      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
      window.addEventListener("online", onOnline);
    }

    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", onSwMessage);
    }
  };

  const stop = () => {
    if (!started) return;
    started = false;
    if (initialTimer !== null) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onOnline);
    }
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    }
  };

  const dismiss = (remote?: WebBuildInfo) => {
    const target = remote ?? latestRemote;
    if (target) {
      dismissedFingerprint = buildInfoFingerprint(target);
    }
  };

  return {
    start,
    stop,
    checkNow,
    dismiss,
    getLatestRemote: () => latestRemote,
  };
}
