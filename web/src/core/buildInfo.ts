export interface WebBuildInfo {
  version: string;
  commit: string;
  branch: string;
  dirty: boolean;
  buildTime: string;
  mode: string;
}

declare const __WEB_BUILD_INFO__: WebBuildInfo | undefined;

const FALLBACK_BUILD_INFO: WebBuildInfo = {
  version: "0.0.0",
  commit: "dev",
  branch: "",
  dirty: false,
  buildTime: "",
  mode: "development",
};

export function getWebBuildInfo(): WebBuildInfo {
  if (typeof __WEB_BUILD_INFO__ !== "undefined" && __WEB_BUILD_INFO__) {
    return __WEB_BUILD_INFO__;
  }
  return FALLBACK_BUILD_INFO;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Formats an ISO-8601 build timestamp into a readable local date-time string.
 * Pass `utcOffsetMinutes` (e.g. 480 for UTC+8) in unit tests for deterministic output.
 */
export function formatBuildTime(
  iso: string,
  options?: { short?: boolean; utcOffsetMinutes?: number },
): string {
  if (!iso) return "--";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;

  const useFixedOffset = typeof options?.utcOffsetMinutes === "number";
  const d = useFixedOffset
    ? new Date(ms + options.utcOffsetMinutes! * 60_000)
    : new Date(ms);

  const year = useFixedOffset ? d.getUTCFullYear() : d.getFullYear();
  const month = pad2((useFixedOffset ? d.getUTCMonth() : d.getMonth()) + 1);
  const day = pad2(useFixedOffset ? d.getUTCDate() : d.getDate());
  const hour = pad2(useFixedOffset ? d.getUTCHours() : d.getHours());
  const minute = pad2(useFixedOffset ? d.getUTCMinutes() : d.getMinutes());

  if (options?.short) {
    return `${month}-${day} ${hour}:${minute}`;
  }
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

export function formatCommitRef(info: WebBuildInfo): string {
  const commit = info.commit?.trim() || "dev";
  return info.dirty ? `${commit}*` : commit;
}

/** Compact label for the topbar pill: e.g. `v1.0.0 · aa9ba96` */
export function formatCompactBuildBadge(info: WebBuildInfo): string {
  const ver = info.version ? `v${info.version}` : "v0.0.0";
  return `${ver} · ${formatCommitRef(info)}`;
}

/** Pairing-card badge showing version + commit + short build time */
export function formatPairingBuildBadge(
  info: WebBuildInfo,
  utcOffsetMinutes?: number,
): string {
  const parts = [formatCompactBuildBadge(info)];
  const shortTime = formatBuildTime(info.buildTime, {
    short: true,
    utcOffsetMinutes,
  });
  if (shortTime !== "--") {
    parts.push(shortTime);
  }
  if (info.mode === "development") {
    parts.push("dev");
  }
  return parts.join(" · ");
}

/** Full diagnostic string for tooltip and Diagnostics modal */
export function formatDetailedBuildInfo(
  info: WebBuildInfo,
  utcOffsetMinutes?: number,
): string {
  const ver = info.version ? `v${info.version}` : "v0.0.0";
  return `${ver} · ${formatBuildDetails(info, utcOffsetMinutes)}`;
}

export function formatBuildDetails(info: WebBuildInfo, utcOffsetMinutes?: number): string {
  const commitRef = formatCommitRef(info);
  const branchSuffix =
    info.branch && info.branch !== "HEAD" ? ` (${info.branch})` : "";
  const fullTime = formatBuildTime(info.buildTime, { utcOffsetMinutes });
  const parts = [`${commitRef}${branchSuffix}`];
  if (fullTime !== "--") {
    parts.push(fullTime);
  }
  if (info.dirty) {
    parts.push("含本地未提交改动");
  }
  if (info.mode === "development") {
    parts.push("开发模式");
  }
  return parts.join(" · ");
}
