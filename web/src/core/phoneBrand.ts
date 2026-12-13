export type PhoneBrandId =
  | "xiaomi"
  | "huawei"
  | "honor"
  | "oppo"
  | "oneplus"
  | "realme"
  | "vivo"
  | "iqoo"
  | "samsung"
  | "google"
  | "meizu"
  | "motorola"
  | "nothing"
  | "nubia"
  | "sony"
  | "generic";

export interface ResolvedPhoneBrand {
  id: PhoneBrandId;
  label: string;
  svg: string;
}

const GENERIC_PHONE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="11" y1="18" x2="13" y2="18"/></svg>`;

const XIAOMI_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="6.2" fill="currentColor" stroke="none"/><path d="M6.8 15.8V8.8h3.7c1.6 0 2.5.85 2.5 2.35v4.65h-1.85V11.3c0-.6-.35-.9-.95-.9H8.65v5.4H6.8Zm3.15 0v-3.55h1.65v3.55H9.95Zm4.7 0V8.8h1.9v7h-1.9Z" fill="#ffffff" stroke="none"/></svg>`;

const HUAWEI_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor" stroke="none"><path d="M12 13.8c-.75-2.95-1.15-5.9-.55-8.55.35-.75.75-.75 1.1 0 .6 2.65.2 5.6-.55 8.55Z"/><path d="M10.7 14.35c-2.05-2.2-3.75-4.65-4.3-7.3-.05-.75.3-.95.9-.45 1.85 1.8 2.9 4.55 3.4 7.75Z"/><path d="M13.3 14.35c2.05-2.2 3.75-4.65 4.3-7.3.05-.75-.3-.95-.9-.45-1.85 1.8-2.9 4.55-3.4 7.75Z"/><path d="M9.6 15.25c-2.8-1.15-5.3-2.65-6.85-4.8-.3-.6-.1-.95.6-.75 2.45.8 4.45 2.75 6.25 5.55Z"/><path d="M14.4 15.25c2.8-1.15 5.3-2.65 6.85-4.8.3-.6.1-.95-.6-.75-2.45.8-4.45 2.75-6.25 5.55Z"/><path d="M9.15 16.4c-2.65-.15-5.15-.65-7.15-1.85-.5-.4-.4-.8.25-.85 2.35-.15 4.6.85 6.9 2.7Z"/><path d="M14.85 16.4c2.65-.15 5.15-.65 7.15-1.85.5-.4.4-.8-.25-.85-2.35-.15-4.6.85-6.9 2.7Z"/><path d="M9.4 17.55c-2 .75-4.1 1.05-6.15.65-.5-.15-.5-.5.05-.75 1.9-.75 3.95-.7 6.1.1Z"/><path d="M14.6 17.55c2 .75 4.1 1.05 6.15.65.5-.15.5-.5-.05-.75-1.9-.75-3.95-.7-6.1.1Z"/></g></svg>`;

const HONOR_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 5v14M18.5 5v14M5.5 12h13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.3" opacity="0.32"/></svg>`;

const ONEPLUS_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 6.5h9.5v2M19.5 11.5v8h-15v-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M17.5 4.5v5M15 7h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M10.4 9.6v7.4M8.5 11.2l1.9-1.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const REALME_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5.5" fill="currentColor" stroke="none"/><path d="M9.2 16.5V9.8c0-1.45 1.15-2.4 2.75-2.4h2.5v1.9h-2.15c-.65 0-1.05.35-1.05.95v6.25H9.2Z" fill="#181a1f" stroke="none"/></svg>`;

const OPPO_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.8"><ellipse cx="7.2" cy="12" rx="3.7" ry="2.8"/><ellipse cx="16.8" cy="12" rx="3.7" ry="2.8"/></g></svg>`;

const IQOO_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5.5" width="19" height="13" rx="4" fill="currentColor" stroke="none"/><text x="12" y="14.6" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="7.4" font-weight="800" letter-spacing="-0.2" fill="#181a1f" stroke="none">iQOO</text></svg>`;

const VIVO_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><text x="12" y="15" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="9.5" font-weight="700" letter-spacing="-0.3" fill="currentColor" stroke="none">vivo</text></svg>`;

const SAMSUNG_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="12" rx="10.2" ry="6.2" transform="rotate(-11 12 12)" fill="currentColor" stroke="none"/><text x="12" y="13.7" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="4.6" font-weight="800" letter-spacing="0.2" fill="#ffffff" stroke="none">SAMSUNG</text></svg>`;

const GOOGLE_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.4 12.2c0-.65-.06-1.28-.17-1.88H12v3.56h4.7a4.02 4.02 0 0 1-1.74 2.64v2.19h2.82c1.65-1.52 2.62-3.76 2.62-6.51Z" fill="currentColor" stroke="none"/><path d="M12 20.8c2.36 0 4.35-.78 5.8-2.11l-2.82-2.19c-.78.53-1.79.84-2.98.84-2.29 0-4.24-1.55-4.93-3.63H4.15v2.26A8.78 8.78 0 0 0 12 20.8Z" fill="currentColor" opacity="0.78" stroke="none"/><path d="M7.07 13.71a5.28 5.28 0 0 1 0-3.42V8.03H4.15a8.79 8.79 0 0 0 0 7.94l2.92-2.26Z" fill="currentColor" opacity="0.62" stroke="none"/><path d="M12 6.66c1.29 0 2.44.44 3.35 1.31l2.51-2.51C16.34 4.05 14.36 3.2 12 3.2A8.78 8.78 0 0 0 4.15 8.03l2.92 2.26C7.76 8.21 9.71 6.66 12 6.66Z" fill="currentColor" opacity="0.9" stroke="none"/></svg>`;

const MEIZU_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 17V7.5L9.2 13 12 9.6 14.8 13 20 7.5V17" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const MOTOROLA_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="currentColor" stroke="none"/><path d="M6.4 17.1 9.5 6.8l2.5 5.4 2.5-5.4 3.1 10.3h-1.85l-1.45-5.1-2.3 4.35L9.7 12l-1.45 5.1H6.4Z" fill="#ffffff" stroke="none"/></svg>`;

const NOTHING_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="6.5" cy="6.5" r="1.45"/><circle cx="6.5" cy="10.2" r="1.45"/><circle cx="6.5" cy="13.8" r="1.45"/><circle cx="6.5" cy="17.5" r="1.45"/><circle cx="10.1" cy="9.8" r="1.45"/><circle cx="13.9" cy="14.2" r="1.45"/><circle cx="17.5" cy="6.5" r="1.45"/><circle cx="17.5" cy="10.2" r="1.45"/><circle cx="17.5" cy="13.8" r="1.45"/><circle cx="17.5" cy="17.5" r="1.45"/></g></svg>`;

const NUBIA_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" stroke-width="2.4"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/></svg>`;

const SONY_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><text x="12" y="14.4" text-anchor="middle" font-family="Georgia,serif" font-size="7.2" font-weight="700" letter-spacing="0.4" fill="currentColor" stroke="none">SONY</text></svg>`;

export function resolvePhoneBrand(input: {
  brand?: string;
  model?: string;
  deviceName?: string;
}): ResolvedPhoneBrand {
  const combined = `${input.brand ?? ""} ${input.model ?? ""} ${input.deviceName ?? ""}`
    .trim()
    .toLowerCase();

  if (!combined) {
    return { id: "generic", label: "Android 手机", svg: GENERIC_PHONE_SVG };
  }

  if (/\b(xiaomi|redmi|poco|blackshark)\b/.test(combined) || /xiaomi|redmi|poco|\bmi\s?\d/.test(combined)) {
    return { id: "xiaomi", label: "小米", svg: XIAOMI_SVG };
  }
  if (/honor|\bmagic\b/.test(combined)) {
    return { id: "honor", label: "荣耀", svg: HONOR_SVG };
  }
  if (/huawei|\bmate\b|\bpura\b|\bnova\b/.test(combined)) {
    return { id: "huawei", label: "华为", svg: HUAWEI_SVG };
  }
  if (/oneplus|1\+/.test(combined)) {
    return { id: "oneplus", label: "一加", svg: ONEPLUS_SVG };
  }
  if (/realme/.test(combined)) {
    return { id: "realme", label: "真我", svg: REALME_SVG };
  }
  if (/oppo|find\s?x|\breno\b/.test(combined)) {
    return { id: "oppo", label: "OPPO", svg: OPPO_SVG };
  }
  if (/iqoo/.test(combined)) {
    return { id: "iqoo", label: "iQOO", svg: IQOO_SVG };
  }
  if (/vivo|\bx\d{2,3}\s?pro\b/.test(combined)) {
    return { id: "vivo", label: "vivo", svg: VIVO_SVG };
  }
  if (/samsung|galaxy|\bsm-[a-z0-9]/.test(combined)) {
    return { id: "samsung", label: "三星", svg: SAMSUNG_SVG };
  }
  if (/pixel|google/.test(combined)) {
    return { id: "google", label: "Google", svg: GOOGLE_SVG };
  }
  if (/meizu/.test(combined)) {
    return { id: "meizu", label: "魅族", svg: MEIZU_SVG };
  }
  if (/motorola|\bmoto\b/.test(combined)) {
    return { id: "motorola", label: "摩托罗拉", svg: MOTOROLA_SVG };
  }
  if (/nothing/.test(combined)) {
    return { id: "nothing", label: "Nothing", svg: NOTHING_SVG };
  }
  if (/nubia|redmagic/.test(combined)) {
    return { id: "nubia", label: "努比亚", svg: NUBIA_SVG };
  }
  if (/sony|xperia/.test(combined)) {
    return { id: "sony", label: "索尼", svg: SONY_SVG };
  }

  return { id: "generic", label: "Android 手机", svg: GENERIC_PHONE_SVG };
}

function parseVersionSegments(version?: string): number[] {
  const clean = (version ?? "").trim().replace(/^v/i, "");
  if (!clean) return [];
  const core = clean.split(/[-+]/)[0] ?? "";
  return core
    .split(".")
    .map((part) => {
      const digits = part.match(/^\d+/)?.[0];
      return digits ? Number.parseInt(digits, 10) : 0;
    });
}

export function compareVersionNames(a?: string, b?: string): number {
  const segA = parseVersionSegments(a);
  const segB = parseVersionSegments(b);
  const len = Math.max(segA.length, segB.length);
  for (let i = 0; i < len; i++) {
    const va = segA[i] ?? 0;
    const vb = segB[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function evaluatePhoneAppVersion(
  phone: { appVersionName?: string; appVersionCode?: number } | null | undefined,
  latestApk:
    | { available?: boolean; versionName?: string; versionCode?: number }
    | null
    | undefined,
): {
  installedLabel: string | null;
  hasUpdate: boolean;
  latestLabel: string | null;
} {
  const rawPhoneVer = phone?.appVersionName?.trim().replace(/^v/i, "") ?? "";
  const installedLabel = rawPhoneVer ? `App v${rawPhoneVer}` : null;

  const rawLatestVer = latestApk?.versionName?.trim().replace(/^v/i, "") ?? "";
  const latestLabel =
    latestApk?.available && rawLatestVer ? `v${rawLatestVer}` : null;

  if (!latestApk?.available) {
    return { installedLabel, hasUpdate: false, latestLabel: null };
  }

  const phoneCode = phone?.appVersionCode;
  const latestCode = latestApk.versionCode;
  if (
    typeof phoneCode === "number" &&
    Number.isFinite(phoneCode) &&
    phoneCode > 0 &&
    typeof latestCode === "number" &&
    Number.isFinite(latestCode) &&
    latestCode > 0
  ) {
    return {
      installedLabel,
      hasUpdate: latestCode > phoneCode,
      latestLabel,
    };
  }

  if (rawPhoneVer && rawLatestVer) {
    return {
      installedLabel,
      hasUpdate: compareVersionNames(rawLatestVer, rawPhoneVer) > 0,
      latestLabel,
    };
  }

  return { installedLabel, hasUpdate: false, latestLabel };
}
