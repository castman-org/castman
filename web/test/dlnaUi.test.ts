import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  clampSeekSeconds,
  clampVolume,
  formatDlnaBadge,
  formatDlnaStatePayload,
  formatDlnaTime,
} from "../src/dlna/dlnaUiHelpers.ts";

test("formatDlnaTime formats sub-hour, hour+, and invalid durations cleanly", () => {
  assert.equal(formatDlnaTime(0), "0:00");
  assert.equal(formatDlnaTime(-5), "0:00");
  assert.equal(formatDlnaTime(Number.NaN), "0:00");
  assert.equal(formatDlnaTime(9), "0:09");
  assert.equal(formatDlnaTime(65), "1:05");
  assert.equal(formatDlnaTime(3661), "1:01:01");
});

test("clampSeekSeconds clamps bounds to [0, duration - 0.1]", () => {
  assert.equal(clampSeekSeconds(-10, 120), 0);
  assert.equal(clampSeekSeconds(Number.NaN, 120), 0);
  assert.equal(clampSeekSeconds(45, 120), 45);
  assert.equal(clampSeekSeconds(200, 120), 119.9);
  assert.equal(clampSeekSeconds(15, 0), 15);
});

test("clampVolume bounds and rounds volume values to [0, 100]", () => {
  assert.equal(clampVolume(-5), 0);
  assert.equal(clampVolume(150), 100);
  assert.equal(clampVolume(63.6), 64);
  assert.equal(clampVolume(Number.NaN), 100);
});

test("formatDlnaBadge maps badge kind and transport state consistently", () => {
  assert.equal(formatDlnaBadge("idle", "PLAYING"), "DLNA · 待命");
  assert.equal(formatDlnaBadge("loading", "TRANSITIONING"), "DLNA · 加载中");
  assert.equal(formatDlnaBadge("mp4", "PLAYING"), "DLNA · MP4");
  assert.equal(formatDlnaBadge("hls", "PLAYING"), "DLNA · HLS");
  assert.equal(formatDlnaBadge("mp4", "PAUSED_PLAYBACK"), "DLNA · MP4 · 已暂停");
  assert.equal(formatDlnaBadge("hls", "STOPPED"), "DLNA · 已停止");
  assert.equal(formatDlnaBadge("error", "PLAYING"), "DLNA · 异常");
});

test("formatDlnaStatePayload matches Android DlnaCastBridge parser contract", () => {
  assert.equal(formatDlnaStatePayload("PLAYING", 24.9, 125.7), "state PLAYING 24 125");
  assert.equal(formatDlnaStatePayload("PAUSED_PLAYBACK", 300, 120), "state PAUSED_PLAYBACK 120 120");
  assert.equal(formatDlnaStatePayload("STOPPED", -3, 120), "state STOPPED 0 120");
  assert.equal(formatDlnaStatePayload("TRANSITIONING", 10, 100000), "state TRANSITIONING 10 86400");
});

test("Candidate B DLNA docked stage DOM and CSS tokens are wired in web shell", () => {
  const indexHtml = readFileSync(path.resolve(import.meta.dirname, "../index.html"), "utf8");
  const mainCss = readFileSync(path.resolve(import.meta.dirname, "../src/styles/main.css"), "utf8");
  const cockpitCss = readFileSync(path.resolve(import.meta.dirname, "../src/styles/cockpit.css"), "utf8");

  for (const id of [
    'id="btn-dock-dlna"',
    'id="dlna-stage"',
    'id="dlna-canvas"',
    'id="dlna-overlay"',
    'id="btn-dlna-audio-unlock"',
    'id="dlna-badge"',
    'id="dlna-title"',
    'id="dlna-meta"',
    'id="dlna-time"',
    'id="dlna-seek"',
    'id="btn-dlna-play"',
    'id="btn-dlna-back15"',
    'id="btn-dlna-fwd15"',
    'id="btn-dlna-mute"',
    'id="dlna-volume"',
    'id="btn-dlna-stop"',
    'id="btn-dlna-fullscreen"',
  ]) {
    assert.ok(indexHtml.includes(id), `web/index.html missing ${id}`);
  }

  assert.ok(!indexHtml.includes('id="btn-dlna-mirror"'));
  assert.ok(indexHtml.indexOf('id="btn-dlna-stop"') > indexHtml.indexOf('id="btn-dlna-fullscreen"'));
  assert.ok(mainCss.includes(".dlna-stage"), "main.css missing .dlna-stage");
  assert.ok(mainCss.includes(".dlna-deck"), "main.css missing .dlna-deck");
  assert.ok(mainCss.includes("[data-immersive=\"true\"] .dlna-stage"), "main.css missing immersive dlna rule");
  assert.ok(cockpitCss.includes(".dlna-deck"), "cockpit.css missing cockpit .dlna-deck scaling");
});
