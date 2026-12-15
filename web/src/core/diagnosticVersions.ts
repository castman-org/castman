import type { DeviceReadinessPayload } from "@castman/shared";

export function getDiagnosticVersions(
  webVersion: string,
  wireVersion: number | null,
  online: boolean,
  check: "checking" | "unresponsive" | null,
  readiness: Pick<DeviceReadinessPayload, "appVersionName" | "appVersionCode"> | null,
) {
  const name = online ? readiness?.appVersionName : null;
  const code = online ? readiness?.appVersionCode : null;
  return {
    webVersion,
    wireVersion,
    phoneState: online ? "online" : check ?? "offline",
    androidVersion: typeof name === "string" ? name.trim() || null : null,
    androidVersionCode: typeof code === "number" && Number.isSafeInteger(code) && code > 0 ? code : null,
  };
}

export function formatAndroidVersion(versions: ReturnType<typeof getDiagnosticVersions>): string {
  const { phoneState, androidVersion: name, androidVersionCode: code } = versions;
  if (phoneState === "checking") return "确认中";
  if (phoneState === "unresponsive") return "未响应";
  if (phoneState === "offline") return "手机离线";
  if (!name) return code ? `构建号 ${code}` : "未上报";
  return `v${name.replace(/^v(?=\d)/i, "")}${code ? ` (${code})` : ""}`;
}
