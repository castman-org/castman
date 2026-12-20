import assert from "node:assert/strict";
import test from "node:test";
import { AppUiPreferences } from "../src/core/appUi.ts";

const app = { name: "百度地图", packageName: "com.baidu.BaiduMap", carUi: true };

test("UI modes require an explicit app capability and are scoped to phone and package", () => {
  const prefs = new AppUiPreferences();
  assert.equal(prefs.mode("one", app), "native");
  prefs.set("one", app, "car");
  assert.equal(prefs.mode("one", app), "car");
  assert.equal(prefs.mode("two", app), "native");
  assert.equal(prefs.mode("one", { ...app, packageName: "other" }), "native");
  assert.equal(prefs.mode("one", { ...app, carUi: undefined }), "native");
  prefs.set("one", app, "native");
  assert.equal(prefs.mode("one", app), "native");
});
