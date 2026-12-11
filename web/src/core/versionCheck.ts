import type { WebBuildInfo } from "./buildInfo.ts";

export const SW_MSG_SHELL_UPDATED = "NIOCAST_SHELL_UPDATED";
export const SW_MSG_PREPARE_RELOAD = "NIOCAST_PREPARE_RELOAD";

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

function waitForSwPrepareReload(timeoutMs = 2_500): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return Promise.resolve();
  }

  const tasks: Promise<unknown>[] = [];

  const controller = navigator.serviceWorker.controller;
  if (controller && typeof MessageChannel !== "undefined") {
    tasks.push(
      new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        try {
          controller.postMessage({ type: SW_MSG_PREPARE_RELOAD }, [
            channel.port2,
          ]);
        } catch {
          resolve();
        }
      }),
    );
  }

  if (typeof navigator.serviceWorker.getRegistration === "function") {
    tasks.push(
      navigator.serviceWorker
        .getRegistration("/")
        .then((reg) => reg?.update())
        .catch(() => {}),
    );
  }

  if (tasks.length === 0) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const timer = globalThis.setTimeout(resolve, timeoutMs);
    void Promise.allSettled(tasks).finally(() => {
      globalThis.clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Ensures the App-Shell Service Worker refreshes its cached HTML/assets before
 * reloading, so a single click always lands on the newly deployed build.
 */
export async function prepareAndReloadForUpdate(): Promise<void> {
  await waitForSwPrepareReload(2_500);
  window.location.reload();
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
