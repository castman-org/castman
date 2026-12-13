import { resolvePhoneBrand } from "./phoneBrand.ts";

interface TouchStatus {
  readiness: { brand?: string; model?: string; miuiInputAllowed?: boolean | null } | null;
  readinessAgeMs: number;
  telemetryAgeMs: number;
  touchAccepted?: boolean;
  phoneOnline: boolean;
  casting: boolean;
  transportHealthy: boolean;
}

/** Separate an OEM setting snapshot from the last user-initiated DOWN reported by Android. */
export function formatTouchDiagnostics(s: TouchStatus): string {
  const live = s.casting && s.transportHealthy && s.telemetryAgeMs < 5_000;
  if (s.casting && !live) return "等待手机投屏数据";
  if (!live && !s.phoneOnline) return "手机未连接";

  const result = !live
    ? "待投屏验证"
    : s.touchAccepted === true
      ? "最近按下已受理"
      : s.touchAccepted === false
        ? "最近按下未受理"
        : "按下结果未知";
  const brand = resolvePhoneBrand(s.readiness ?? {}).id;
  if (brand === "xiaomi") {
    // Active LAN sessions use a 45 s signaling probe interval plus a 10 s response deadline.
    const flag = s.phoneOnline && s.readinessAgeMs < 55_000 ? s.readiness?.miuiInputAllowed : null;
    const setting = flag === true ? "已开" : flag === false ? "未开" : "待核对";
    return `${result} · USB 调试（安全设置）${setting}`;
  }
  if (live && s.touchAccepted === true) return result;
  if (brand === "vivo" || brand === "iqoo") return `${result} · 核对 USB 模拟点击`;
  if (brand === "oppo" || brand === "oneplus" || brand === "realme") {
    return `${result} · 核对权限监控`;
  }
  return `${result} · 详见机型与品牌设置`;
}
