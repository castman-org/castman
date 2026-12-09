import assert from "node:assert/strict";
import test from "node:test";
import { getAppSortLetter, groupAppsAlphabetically } from "../src/core/appSort.ts";

test("getAppSortLetter maps Chinese Pinyin and English names accurately", () => {
  assert.equal(getAppSortLetter("微信"), "W");
  assert.equal(getAppSortLetter("网易云音乐"), "W");
  assert.equal(getAppSortLetter("蔚来"), "W");
  assert.equal(getAppSortLetter("高德地图"), "G");
  assert.equal(getAppSortLetter("抖音"), "D");
  assert.equal(getAppSortLetter("支付宝"), "Z");
  assert.equal(getAppSortLetter("饿了么"), "E");
  assert.equal(getAppSortLetter("鹅厂"), "E");
  assert.equal(getAppSortLetter("阿里云盘"), "A");
  assert.equal(getAppSortLetter("哔哩哔哩"), "B");
  assert.equal(getAppSortLetter("Chrome"), "C");
  assert.equal(getAppSortLetter("qq音乐"), "Q");
  assert.equal(getAppSortLetter("12306"), "#");
});

test("groupAppsAlphabetically produces A-Z then # sections with sorted apps", () => {
  const groups = groupAppsAlphabetically([
    { packageName: "com.tencent.mm", name: "微信" },
    { packageName: "com.netease", name: "网易云音乐" },
    { packageName: "com.android.chrome", name: "Chrome" },
    { packageName: "com.railway", name: "12306" },
    { packageName: "com.autonavi", name: "高德地图" },
    { packageName: "com.alibaba", name: "阿里云盘" },
    { packageName: "com.wps", name: "WPS Office" },
  ]);

  assert.deepEqual(
    groups.map((g) => g.letter),
    ["A", "C", "G", "W", "#"],
  );
  assert.deepEqual(
    groups.find((g) => g.letter === "W")!.apps.map((a) => a.name),
    ["网易云音乐", "微信", "WPS Office"],
  );
});
