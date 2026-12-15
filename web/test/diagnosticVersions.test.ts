import assert from "node:assert/strict";
import test from "node:test";
import { formatAndroidVersion, getDiagnosticVersions } from "../src/core/diagnosticVersions.ts";

const phone = { appVersionName: "1.0.1", appVersionCode: 2 };

test("reports independent versions from the running clients and framing layer", () => {
  const versions = getDiagnosticVersions("1.0.2", 1, true, null, phone);
  assert.deepEqual(versions, {
    webVersion: "1.0.2", wireVersion: 1, phoneState: "online",
    androidBuild: null, androidVersion: "1.0.1", androidVersionCode: 2,
  });
  assert.equal(formatAndroidVersion(versions), "v1.0.1 (2)");
});

test("clears stale phone data and distinguishes missing fields", () => {
  const offline = getDiagnosticVersions("2", 3, false, null, phone);
  assert.equal(offline.androidVersion, null);
  assert.equal(offline.androidVersionCode, null);
  assert.equal(formatAndroidVersion(offline), "手机离线");
  assert.equal(formatAndroidVersion(getDiagnosticVersions("2", 3, false, "checking", phone)), "确认中");
  assert.equal(formatAndroidVersion(getDiagnosticVersions("2", 3, false, "unresponsive", phone)), "未响应");
  assert.equal(formatAndroidVersion(getDiagnosticVersions("2", 3, true, null, null)), "未上报");
  assert.equal(formatAndroidVersion(getDiagnosticVersions("2", 3, true, null, { appVersionCode: 2 })), "构建号 2");
  assert.equal(formatAndroidVersion(getDiagnosticVersions("2", 3, true, null, { appVersionName: "v1.3" })), "v1.3");
});

test("uses only current reported build details and tolerates older phones", () => {
  const appBuild = { commit: "a".repeat(40), buildTime: "2026-12-15T01:00:00Z", type: "release" };
  const current = { ...phone, appBuild };
  assert.deepEqual(getDiagnosticVersions("2", 1, true, null, current).androidBuild, appBuild);
  assert.equal(getDiagnosticVersions("2", 1, false, null, current).androidBuild, null);
  assert.equal(getDiagnosticVersions("2", 1, true, null, phone).androidBuild, null);
  assert.equal(getDiagnosticVersions("2", 1, true, null,
    { ...phone, appBuild: { ...appBuild, commit: "bad" } }).androidBuild, null);
});
