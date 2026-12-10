import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBuildTime,
  formatCompactBuildBadge,
  formatDetailedBuildInfo,
  formatPairingBuildBadge,
  getWebBuildInfo,
  type WebBuildInfo,
} from "../src/core/buildInfo.ts";

const SAMPLE_PROD: WebBuildInfo = {
  version: "1.0.0",
  commit: "aa9ba96",
  branch: "main",
  dirty: false,
  buildTime: "2026-12-10T15:30:00.000Z",
  mode: "production",
};

test("formatBuildTime renders full and short timestamps with fixed offset", () => {
  assert.equal(
    formatBuildTime("2026-12-10T15:30:00.000Z", { utcOffsetMinutes: 480 }),
    "2026-12-10 23:30",
  );
  assert.equal(
    formatBuildTime("2026-12-10T15:30:00.000Z", {
      short: true,
      utcOffsetMinutes: 480,
    }),
    "12-10 23:30",
  );
  assert.equal(formatBuildTime(""), "--");
});

test("formatCompactBuildBadge and formatPairingBuildBadge format clean prod builds", () => {
  assert.equal(formatCompactBuildBadge(SAMPLE_PROD), "v1.0.0 · aa9ba96");
  assert.equal(
    formatPairingBuildBadge(SAMPLE_PROD, 480),
    "v1.0.0 · aa9ba96 · 12-10 23:30",
  );
  assert.equal(
    formatDetailedBuildInfo(SAMPLE_PROD, 480),
    "v1.0.0 · aa9ba96 (main) · 2026-12-10 23:30",
  );
});

test("dirty and development builds include clear indicators", () => {
  const devDirty: WebBuildInfo = {
    ...SAMPLE_PROD,
    dirty: true,
    mode: "development",
    branch: "HEAD",
  };
  assert.equal(formatCompactBuildBadge(devDirty), "v1.0.0 · aa9ba96*");
  assert.equal(
    formatPairingBuildBadge(devDirty, 480),
    "v1.0.0 · aa9ba96* · 12-10 23:30 · dev",
  );
  assert.equal(
    formatDetailedBuildInfo(devDirty, 480),
    "v1.0.0 · aa9ba96* · 2026-12-10 23:30 · 含本地未提交改动 · 开发模式",
  );
});

test("getWebBuildInfo safely falls back outside Vite runtime", () => {
  const info = getWebBuildInfo();
  assert.equal(info.commit, "dev");
  assert.equal(info.mode, "development");
});
