import assert from "node:assert/strict";
import test from "node:test";
import { shouldSubmitOnEnterKey } from "../src/core/inputController.ts";
import {
  computeBottomDockClearancePx,
  DEFAULT_CAR_BOTTOM_DOCK_PX,
  detectCarBrowserEnv,
} from "../src/core/themeAndEnv.ts";

test("shouldSubmitOnEnterKey blocks Chinese IME composition commits and Shift+Enter", () => {
  // Normal Enter submits
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    true,
  );

  // Shift+Enter inserts newline instead of submitting
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: true,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    false,
  );

  // Active IME composition (standard flag, manual tracker, or keyCode 229) must NOT submit
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: true,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    false,
  );
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: true,
      msSinceCompositionEnd: -1,
    }),
    false,
  );
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 229,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: -1,
    }),
    false,
  );

  // WebKit/Safari fires Enter keydown right after compositionend when confirming Pinyin
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: 25,
    }),
    false,
  );

  // Subsequent Enter after composition settles DOES submit
  assert.equal(
    shouldSubmitOnEnterKey({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      isComposing: false,
      trackerComposing: false,
      msSinceCompositionEnd: 250,
    }),
    true,
  );
});

test("detectCarBrowserEnv identifies NIO/Android Automotive/Linux car browsers without flagging desktop or phones", () => {
  // NIO Banyan Android Automotive browser
  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 12; NIO) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36",
      screenWidth: 1920,
      screenHeight: 1200,
      innerWidth: 960,
      innerHeight: 860,
      coarsePointer: true,
      maxTouchPoints: 5,
    }),
    true,
  );

  // Generic Android Automotive Chromium (no NIO token in UA, large screen)
  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36",
      screenWidth: 1920,
      screenHeight: 1080,
      innerWidth: 960,
      innerHeight: 820,
      coarsePointer: true,
      maxTouchPoints: 10,
    }),
    true,
  );

  // Desktop-site mode on NIO / Linux car browser
  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/114.0.0.0 Safari/537.36",
      screenWidth: 1920,
      screenHeight: 1080,
      innerWidth: 1000,
      innerHeight: 860,
      coarsePointer: true,
      maxTouchPoints: 5,
    }),
    true,
  );

  // Standard macOS desktop browser -> false
  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36",
      screenWidth: 1512,
      screenHeight: 982,
      innerWidth: 1400,
      innerHeight: 860,
      coarsePointer: false,
      maxTouchPoints: 0,
    }),
    false,
  );

  // Handheld Android phone -> false
  assert.equal(
    detectCarBrowserEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Xiaomi 15 Pro) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36",
      screenWidth: 412,
      screenHeight: 915,
      innerWidth: 412,
      innerHeight: 800,
      coarsePointer: true,
      maxTouchPoints: 5,
    }),
    false,
  );
});

test("computeBottomDockClearancePx applies default car clearance and respects overrides", () => {
  assert.equal(computeBottomDockClearancePx({ isCarEnv: true }), DEFAULT_CAR_BOTTOM_DOCK_PX);
  assert.equal(computeBottomDockClearancePx({ isCarEnv: false }), 0);
  assert.equal(
    computeBottomDockClearancePx({ isCarEnv: false, queryBottomInset: "110" }),
    110,
  );
  assert.equal(
    computeBottomDockClearancePx({ isCarEnv: true, queryBottomInset: "0" }),
    0,
  );
  assert.equal(
    computeBottomDockClearancePx({ isCarEnv: true, storedBottomInset: "80" }),
    80,
  );
});
