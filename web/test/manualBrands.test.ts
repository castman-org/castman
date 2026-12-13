import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatTouchDiagnostics } from "../src/core/touchDiagnostics.ts";

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const mainCss = readFileSync(new URL("../src/styles/main.css", import.meta.url), "utf8");
const readmeMd = readFileSync(new URL("../../README.md", import.meta.url), "utf8");

test("manual links touch setup to the observable result and distinguishes wired activation", () => {
  assert.match(indexHtml, /模拟点击<\/span><strong id="diag-touch"/);
  const brands = extractBrandsPanelSlice(extractManualModalSlice(indexHtml));
  for (const tip of [
    "USB 调试（安全设置）", "开启「禁止权限监控」", "若名称为「权限监控」，则关闭",
    "USB 模拟点击", "最近按下已受理", "不能用于判断模拟点击权限",
  ]) assert.ok(brands.includes(tip), tip);
  assert.doesNotMatch(indexHtml, /必先关闭「自动拦截程序」|关闭.*Flyme 支付保护/);
});

test("touch diagnostics distinguish OEM settings, Android acceptance and unknown reports", () => {
  const connected = {
    readiness: { brand: "REDMI", miuiInputAllowed: true },
    readinessAgeMs: 100, telemetryAgeMs: 200, phoneOnline: true,
    casting: true, transportHealthy: true,
  };
  assert.match(formatTouchDiagnostics(connected), /按下结果未知.*已开/);
  assert.match(formatTouchDiagnostics({ ...connected, touchAccepted: false }), /未受理.*已开/);
  assert.match(formatTouchDiagnostics({
    ...connected, readiness: { brand: "poco", miuiInputAllowed: false },
  }), /未开/);
  assert.match(formatTouchDiagnostics({
    ...connected, readiness: { brand: "xiaomi", miuiInputAllowed: null },
  }), /待核对/);
  for (const brand of ["oppo", "oneplus", "realme"]) {
    assert.match(formatTouchDiagnostics({ ...connected, readiness: { brand } }), /核对权限监控/);
  }
  for (const brand of ["vivo", "iQOO"]) {
    assert.match(formatTouchDiagnostics({ ...connected, readiness: { brand } }), /核对 USB 模拟点击/);
  }
});

test("touch diagnostics expire independently on signaling loss, stale telemetry and cast closure", () => {
  const ok = {
    readiness: { brand: "Xiaomi", miuiInputAllowed: true }, touchAccepted: true,
    readinessAgeMs: 1000, telemetryAgeMs: 200, phoneOnline: true,
    casting: true, transportHealthy: true,
  };
  assert.match(formatTouchDiagnostics(ok), /已受理.*已开/);
  assert.match(formatTouchDiagnostics({ ...ok, phoneOnline: false }), /已受理.*待核对/);
  assert.match(formatTouchDiagnostics({ ...ok, readinessAgeMs: 55_000 }), /已受理.*待核对/);
  assert.match(formatTouchDiagnostics({ ...ok, transportHealthy: false }), /等待手机投屏数据/);
  assert.match(formatTouchDiagnostics({ ...ok, telemetryAgeMs: 5000 }), /等待手机投屏数据/);
  assert.match(formatTouchDiagnostics({ ...ok, casting: false }), /待投屏验证.*已开/);
  assert.equal(formatTouchDiagnostics({ ...ok, casting: false, phoneOnline: false }), "手机未连接");
});

type BrandKey =
  | "pixel_aosp"
  | "xiaomi"
  | "honor"
  | "oppo"
  | "vivo"
  | "samsung"
  | "meizu_nubia"
  | "huawei_2_4"
  | "huawei_next";

const EXPECTED_BRAND_TIERS: Record<BrandKey, { tier: string; badgeClass: string }> = {
  pixel_aosp: { tier: "完整支持", badgeClass: "support-badge full" },
  xiaomi: { tier: "需额外设置", badgeClass: "support-badge conditional" },
  honor: { tier: "需额外设置", badgeClass: "support-badge conditional" },
  oppo: { tier: "需额外设置", badgeClass: "support-badge conditional" },
  vivo: { tier: "需额外设置", badgeClass: "support-badge conditional" },
  samsung: { tier: "需额外设置", badgeClass: "support-badge conditional" },
  meizu_nubia: { tier: "需额外设置", badgeClass: "support-badge conditional" },
  huawei_2_4: { tier: "有限支持", badgeClass: "support-badge partial" },
  huawei_next: { tier: "不支持", badgeClass: "support-badge unsupported" },
};

const EXPECTED_BRAND_COUNT = Object.keys(EXPECTED_BRAND_TIERS).length;

function extractModalSlice(html: string, modalId: string, endMarker: string): string {
  const startToken = `<div class="modal-overlay" id="${modalId}"`;
  const start = html.indexOf(startToken);
  assert.notEqual(start, -1, `#${modalId} overlay should exist in web/index.html`);
  const end = html.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Expected marker "${endMarker}" after #${modalId}`);
  return html.slice(start, end);
}

function extractManualModalSlice(html: string): string {
  return extractModalSlice(html, "manual-modal", "<!-- Toast notification -->");
}

function extractDownloadModalSlice(html: string): string {
  return extractModalSlice(html, "download-modal", "<!-- User Manual & Activation Guide Modal -->");
}

function extractWebusbModalSlice(html: string): string {
  return extractModalSlice(html, "webusb-modal", "<!-- Download Android App Modal -->");
}

function extractBrandsPanelSlice(manualHtml: string): string {
  const start = manualHtml.indexOf('data-manual-panel="brands"');
  assert.notEqual(start, -1, "brands manual panel should exist");
  const end = manualHtml.indexOf('data-manual-panel="faq"', start);
  assert.notEqual(end, -1, "faq manual panel should follow brands panel");
  return manualHtml.slice(start, end);
}

function classifyBrand(label: string): BrandKey {
  if (/HarmonyOS NEXT 5\.0\+/i.test(label)) return "huawei_next";
  if (/HarmonyOS 2[–-]4/i.test(label)) return "huawei_2_4";
  if (/Pixel|AOSP/i.test(label)) return "pixel_aosp";
  if (/小米|HyperOS|MIUI/i.test(label)) return "xiaomi";
  if (/荣耀|MagicOS/i.test(label)) return "honor";
  if (/OPPO|一加|ColorOS/i.test(label)) return "oppo";
  if (/vivo|iQOO|OriginOS/i.test(label)) return "vivo";
  if (/三星|Samsung|One UI/i.test(label)) return "samsung";
  if (/魅族|努比亚|Flyme|MyOS/i.test(label)) return "meizu_nubia";
  assert.fail(`Unrecognized brand row/card label: ${label}`);
}

function assertBalancedTags(html: string, tagNames: string[], scopeLabel: string): void {
  for (const tag of tagNames) {
    const tokenRe = new RegExp(`<(/?)${tag}(?=[\\s>/])[^>]*>`, "gi");
    let depth = 0;
    let totalOpens = 0;
    for (const match of html.matchAll(tokenRe)) {
      if (match[1] === "/") {
        depth -= 1;
        assert.ok(depth >= 0, `Unexpected closing </${tag}> in ${scopeLabel}`);
      } else {
        depth += 1;
        totalOpens += 1;
      }
    }
    assert.ok(totalOpens > 0, `Expected at least one <${tag}> in ${scopeLabel}`);
    assert.equal(depth, 0, `Unclosed <${tag}> tag(s) in ${scopeLabel} (remaining depth: ${depth})`);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("manual modal preserves all 6 tab/panel pairs, button IDs, and valid jump targets", () => {
  const manualHtml = extractManualModalSlice(indexHtml);

  const tabMatches = [...manualHtml.matchAll(/data-manual-tab="([^"]+)"/g)].map((m) => m[1]);
  const panelMatches = [...manualHtml.matchAll(/data-manual-panel="([^"]+)"/g)].map((m) => m[1]);

  assert.deepEqual(tabMatches, ["quickstart", "cockpit", "wireless", "webusb", "brands", "faq"]);
  assert.deepEqual(panelMatches, ["quickstart", "cockpit", "wireless", "webusb", "brands", "faq"]);

  for (const preservedId of [
    "btn-manual-open-download",
    "btn-manual-open-webusb",
    "btn-manual-open-webusb-2",
  ]) {
    assert.ok(
      manualHtml.includes(`id="${preservedId}"`),
      `Preserved button ID #${preservedId} must remain in #manual-modal`,
    );
  }

  const validTabs = new Set(tabMatches);
  const jumpTargets = [...indexHtml.matchAll(/data-jump-manual="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(jumpTargets.length >= 3, "Expected cross-tab jump links including cockpit and brands");
  assert.ok(jumpTargets.includes("cockpit"), "Expected jump link to cockpit tab");
  assert.ok(jumpTargets.includes("brands"), "Expected quickstart jump link to brands tab");
  for (const target of jumpTargets) {
    assert.ok(validTabs.has(target), `Invalid data-jump-manual target: ${target}`);
  }
});

test("web/index.html has globally unique IDs and balanced structural tags in manual and download modals", () => {
  const seenIds = new Set<string>();
  const duplicateIds: string[] = [];
  for (const match of indexHtml.matchAll(/\bid="([^"]+)"/g)) {
    const id = match[1];
    if (seenIds.has(id)) {
      duplicateIds.push(id);
    } else {
      seenIds.add(id);
    }
  }
  assert.ok(seenIds.size > 0, "Expected IDs in web/index.html");
  assert.deepEqual(duplicateIds, [], `Duplicate HTML id attributes found: ${duplicateIds.join(", ")}`);

  const manualHtml = extractManualModalSlice(indexHtml);
  const downloadHtml = extractDownloadModalSlice(indexHtml);
  assertBalancedTags(manualHtml, ["div", "tr", "td"], "#manual-modal");
  assertBalancedTags(downloadHtml, ["div"], "#download-modal");
});

test("download modal retains static compatibility notice cleanly without removed caption or status subtitle", () => {
  const downloadHtml = extractDownloadModalSlice(indexHtml);

  assert.equal(downloadHtml.includes('id="apk-status-desc"'), false, "#apk-status-desc should be removed");
  assert.equal(downloadHtml.includes('class="apk-qr-caption"'), false, ".apk-qr-caption should be removed");

  const noticeMatch = downloadHtml.match(/<div[^>]*\bid="download-compat-notice"[^>]*>[\s\S]*?<\/div>/);
  assert.ok(noticeMatch, "Static #download-compat-notice callout must exist inside #download-modal");

  const noticeHtml = noticeMatch[0];
  for (const requiredPhrase of [
    "Android 11–15",
    "Android 8–10",
    "adb tcpip 5555",
    "HarmonyOS NEXT 5.0+",
    "不支持",
    "卓易通",
    "出境易",
  ]) {
    assert.ok(
      noticeHtml.includes(requiredPhrase),
      `#download-compat-notice missing required compatibility info: ${requiredPhrase}`,
    );
  }
});

test("compat-table, brand-card grid, and README table maintain strict 9-row parity and exact per-brand tiers", () => {
  const manualHtml = extractManualModalSlice(indexHtml);
  const brandsPanel = extractBrandsPanelSlice(manualHtml);

  // 1. Parse .compat-table tbody rows
  const tbodyMatch = brandsPanel.match(/<table class="compat-table">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/);
  assert.ok(tbodyMatch, "Expected .compat-table <tbody> in brands panel");
  const tableRows = [...tbodyMatch[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)];
  assert.equal(tableRows.length, EXPECTED_BRAND_COUNT, `Expected ${EXPECTED_BRAND_COUNT} rows in .compat-table`);

  const tableTiers = new Map<BrandKey, { tier: string; badgeClass: string }>();
  for (const row of tableRows) {
    const cells = [...row[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    assert.equal(cells.length, 4, "Each .compat-table row must contain 4 <td> cells");
    const brandKey = classifyBrand(cells[0]);
    assert.equal(tableTiers.has(brandKey), false, `Duplicate brand in .compat-table: ${brandKey}`);
    const badgeMatch = cells[1].match(/<span class="(support-badge [a-z]+)">([^<]+)<\/span>/);
    assert.ok(badgeMatch, `Missing .support-badge in .compat-table row for ${brandKey}`);
    tableTiers.set(brandKey, { badgeClass: badgeMatch[1], tier: badgeMatch[2].trim() });
  }

  // 2. Parse .brand-card items inside Tab 4
  const cardOpenCount = [...brandsPanel.matchAll(/<div class="brand-card(?:\s+[^"]*)?">/g)].length;
  assert.equal(cardOpenCount, EXPECTED_BRAND_COUNT, `Expected ${EXPECTED_BRAND_COUNT} .brand-card elements`);

  const cardHeaderMatches = [
    ...brandsPanel.matchAll(
      /<div class="brand-card(?:\s+[^"]*)?">\s*<div class="brand-card-header">\s*<h3>([^<]+)<\/h3>\s*<span class="(support-badge [a-z]+)">([^<]+)<\/span>\s*<\/div>/g,
    ),
  ];
  assert.equal(
    cardHeaderMatches.length,
    EXPECTED_BRAND_COUNT,
    `Expected all ${EXPECTED_BRAND_COUNT} .brand-card headers to carry <h3> and .support-badge`,
  );

  const cardTiers = new Map<BrandKey, { tier: string; badgeClass: string }>();
  for (const match of cardHeaderMatches) {
    const brandKey = classifyBrand(match[1]);
    assert.equal(cardTiers.has(brandKey), false, `Duplicate brand in .brand-card grid: ${brandKey}`);
    cardTiers.set(brandKey, { badgeClass: match[2], tier: match[3].trim() });
  }

  // 3. Parse README.md §二.3 support table rows
  const sectionStart = readmeMd.indexOf("### 3. 主流安卓机型与系统支持说明");
  assert.notEqual(sectionStart, -1, "README missing ### 3. 主流安卓机型与系统支持说明 section");
  const sectionEnd = readmeMd.indexOf("\n---", sectionStart);
  assert.notEqual(sectionEnd, -1, "Expected section divider after README device support table");
  const readmeSection = readmeMd.slice(sectionStart, sectionEnd);

  const readmeTableLines = readmeSection
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"));
  assert.ok(readmeTableLines.length >= 2, "Expected Markdown table header and separator in README");
  const readmeDataRows = readmeTableLines.slice(2);
  assert.equal(readmeDataRows.length, EXPECTED_BRAND_COUNT, `Expected ${EXPECTED_BRAND_COUNT} rows in README table`);

  const readmeTiers = new Map<BrandKey, string>();
  for (const line of readmeDataRows) {
    const cols = line
      .split("|")
      .slice(1, -1)
      .map((col) => col.trim());
    assert.equal(cols.length, 4, `Expected 4 columns in README row: ${line}`);
    const brandKey = classifyBrand(cols[0]);
    assert.equal(readmeTiers.has(brandKey), false, `Duplicate brand in README table: ${brandKey}`);
    const tierText = cols[1].replace(/^`|`$/g, "").trim();
    readmeTiers.set(brandKey, tierText);
  }

  // 4. Verify strict row-coupled tier & badge parity across all 3 surfaces
  for (const [brandKey, expected] of Object.entries(EXPECTED_BRAND_TIERS) as Array<
    [BrandKey, { tier: string; badgeClass: string }]
  >) {
    assert.deepEqual(
      tableTiers.get(brandKey),
      expected,
      `.compat-table tier/badge mismatch for ${brandKey}`,
    );
    assert.deepEqual(
      cardTiers.get(brandKey),
      expected,
      `.brand-card tier/badge mismatch for ${brandKey}`,
    );
    assert.equal(
      readmeTiers.get(brandKey),
      expected.tier,
      `README.md tier mismatch for ${brandKey}`,
    );
  }

  // 5. Key OEM guidance, Android version tiers, and cross-modal copy polish
  const requiredBrandKeywords = [
    "小米",
    "HyperOS",
    "USB 调试（安全设置）",
    "HarmonyOS 2–4",
    "HarmonyOS NEXT 5.0+",
    "卓易通",
    "出境易",
    "荣耀",
    "MagicOS",
    "仅充电模式下允许 ADB 调试",
    "OPPO",
    "ColorOS",
    "禁止权限监控",
    "vivo",
    "OriginOS",
    "USB 模拟点击",
    "三星",
    "One UI",
    "自动拦截程序",
    "Google Pixel",
    "AOSP",
    "停用子进程限制",
    "魅族",
    "Flyme",
    "努比亚",
    "MyOS",
  ];
  for (const keyword of requiredBrandKeywords) {
    assert.ok(brandsPanel.includes(keyword), `brands panel missing expected coverage: ${keyword}`);
  }
  for (const versionTier of ["Android 11–15", "Android 10", "Android 8–9", "Android 16"]) {
    assert.ok(brandsPanel.includes(versionTier), `brands panel missing Android version tier: ${versionTier}`);
  }

  const webusbModal = extractWebusbModalSlice(indexHtml);
  assert.ok(webusbModal.includes("自动拦截程序"), "#webusb-modal should mention Samsung Auto Blocker");
  assert.ok(
    manualHtml.includes("华为（HarmonyOS 2–4）/荣耀"),
    "#manual-modal FAQ should disambiguate Huawei (HarmonyOS 2–4) from HarmonyOS NEXT",
  );
  assert.ok(
    readmeMd.includes("华为（HarmonyOS 2–4）/荣耀"),
    "README.md WebUSB note should disambiguate Huawei (HarmonyOS 2–4) from HarmonyOS NEXT",
  );
});

test("every CSS class used in manual brands panel is defined in main.css without .badge collision", () => {
  const manualHtml = extractManualModalSlice(indexHtml);
  const brandsPanel = extractBrandsPanelSlice(manualHtml);
  const cssWithoutComments = mainCss.replace(/\/\*[\s\S]*?\*\//g, "");

  const usedClasses = new Set<string>();
  for (const match of brandsPanel.matchAll(/\bclass="([^"]+)"/g)) {
    for (const token of match[1].trim().split(/\s+/)) {
      if (token) usedClasses.add(token);
    }
  }

  assert.ok(usedClasses.size > 0, "Expected CSS classes inside Tab 4 (brands)");
  assert.equal(usedClasses.has("badge"), false, "Tab 4 must use .support-badge instead of topbar .badge");

  for (const token of usedClasses) {
    const selectorRe = new RegExp(`\\.${escapeRegExp(token)}(?![\\w-])`);
    assert.ok(
      selectorRe.test(cssWithoutComments),
      `CSS class ".${token}" used in #manual-modal Tab 4 is not defined in web/src/styles/main.css`,
    );
  }

  // Verify light-theme WCAG AA contrast overrides exist for all 4 support badge tiers
  for (const variant of ["full", "conditional", "partial", "unsupported"]) {
    const lightRuleRe = new RegExp(`\\[data-theme="light"\\]\\s+\\.support-badge\\.${variant}\\b`);
    assert.ok(
      lightRuleRe.test(cssWithoutComments),
      `Missing [data-theme="light"] override for .support-badge.${variant} in main.css`,
    );
  }
});

test("all user-facing modals and README strictly match implemented activation flows without unimplemented methods", () => {
  const surfaces: Array<[string, string]> = [
    ["#download-modal", extractDownloadModalSlice(indexHtml)],
    ["#webusb-modal", extractWebusbModalSlice(indexHtml)],
    ["#manual-modal", extractManualModalSlice(indexHtml)],
    ["README.md", readmeMd],
  ];

  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/Shizuku/i, "Shizuku"],
    [/MediaProjection/i, "MediaProjection"],
    [/无障碍服务/, "无障碍服务"],
    [/需要\s*Root|Root\s*激活/i, "Root activation"],
  ];

  for (const [surfaceName, content] of surfaces) {
    for (const [pattern, name] of forbiddenPatterns) {
      assert.equal(
        pattern.test(content),
        false,
        `${surfaceName} must not reference unimplemented activation mechanism: ${name}`,
      );
    }
  }
});

test("manual modal documents current cockpit & MD3 UI flows and drops retired legacy paths", () => {
  const manualHtml = extractManualModalSlice(indexHtml);

  const requiredCurrentPhrases = [
    "控制中心",
    "App Launcher",
    "全屏模式",
    "手机通知中心",
    "驾驶免打扰",
    "立即自动激活（图文向导）",
    "扫码配对车机",
    "一键重新激活",
    "接管到当前屏幕",
    "反向触控",
    "USB 调试（安全设置）",
  ];
  for (const phrase of requiredCurrentPhrases) {
    assert.ok(manualHtml.includes(phrase), `#manual-modal missing current UI term: ${phrase}`);
  }

  const retiredLegacyPhrases = [
    "沉浸全屏",
    "左侧「激活」",
    "左侧「网络",
    "🔊 输出: 车机网页",
    "📱 输出: 手机/蓝牙",
    "1. 虚拟屏与反控权限状态",
    "固定房间号书签",
  ];
  for (const legacyPhrase of retiredLegacyPhrases) {
    assert.equal(
      manualHtml.includes(legacyPhrase),
      false,
      `#manual-modal should not retain retired legacy UI phrase: ${legacyPhrase}`,
    );
  }
});

test("README.md documents mainstream Android support, HarmonyOS NEXT incompatibility, and accurate audio pipeline", () => {
  assert.ok(readmeMd.includes("### 3. 主流安卓机型与系统支持说明"), "README missing device support section");
  assert.ok(readmeMd.includes("HarmonyOS NEXT 5.0+"), "README missing HarmonyOS NEXT 5.0+ notice");
  assert.ok(readmeMd.includes("不支持"), "README missing unsupported tier for HarmonyOS NEXT");
  assert.ok(readmeMd.includes("docs/research/09-android-oem-compatibility.md"), "README missing link to Item 9 report");
  assert.ok(readmeMd.includes("REMOTE_SUBMIX"), "README should accurately document REMOTE_SUBMIX audio capture");
  assert.equal(
    readmeMd.includes("原生 WebRTC **Opus `AudioTrack`**") || readmeMd.includes("原生 WebRTC Opus AudioTrack"),
    false,
    "README should no longer contain outdated native WebRTC Opus AudioTrack claim",
  );
});
