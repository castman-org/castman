import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NC_CMD, type PhoneNotificationItem } from "@castman/shared";
import {
  buildNotificationDismissCommand,
  countNotificationsByPackage,
  formatNotificationBadgeCount,
  normalizeNotificationKeys,
  removeNotificationByKey,
} from "../src/core/notifications.ts";

function sampleNotification(
  key: string,
  packageName = "com.tencent.mm",
  appName = "微信",
): PhoneNotificationItem {
  return {
    key,
    packageName,
    appName,
    title: "林晓雨",
    text: `消息 ${key}`,
    postTime: 1_700_000_000_000,
    category: "msg",
    hasContentIntent: true,
  };
}

test("normalizeNotificationKeys trims, drops blanks, and deduplicates preserving order", () => {
  assert.deepEqual(normalizeNotificationKeys("  k1  "), ["k1"]);
  assert.deepEqual(normalizeNotificationKeys("   "), []);
  assert.deepEqual(
    normalizeNotificationKeys([" k1 ", "", "k2", "k1", "  ", "k3", "k2"]),
    ["k1", "k2", "k3"],
  );
  assert.deepEqual(normalizeNotificationKeys([]), []);
});

test("removeNotificationByKey removes matching notification and reports whether list changed", () => {
  const list = [
    sampleNotification("k1"),
    sampleNotification("k2"),
    sampleNotification("k3"),
  ];

  const removed = removeNotificationByKey(list, "k2");
  assert.equal(removed.removed, true);
  assert.deepEqual(
    removed.next.map((n) => n.key),
    ["k1", "k3"],
  );
  // Original array remains untouched
  assert.equal(list.length, 3);

  const unchanged = removeNotificationByKey(list, "missing");
  assert.equal(unchanged.removed, false);
  assert.deepEqual(
    unchanged.next.map((n) => n.key),
    ["k1", "k2", "k3"],
  );
});

test("buildNotificationDismissCommand builds single, batch, or null commands", () => {
  assert.equal(buildNotificationDismissCommand(""), null);
  assert.equal(buildNotificationDismissCommand(["   ", ""]), null);

  assert.deepEqual(buildNotificationDismissCommand("  notif-1 "), {
    cmd: NC_CMD.NOTIFICATION_DISMISS,
    key: "notif-1",
  });

  assert.deepEqual(buildNotificationDismissCommand(["notif-1", "notif-1"]), {
    cmd: NC_CMD.NOTIFICATION_DISMISS,
    key: "notif-1",
  });

  assert.deepEqual(
    buildNotificationDismissCommand([" notif-1 ", "notif-2", "", "notif-1", "notif-3"]),
    {
      cmd: NC_CMD.NOTIFICATION_DISMISS,
      keys: ["notif-1", "notif-2", "notif-3"],
    },
  );
});

test("formatNotificationBadgeCount formats zero, integers, fractions, and 99+ cap", () => {
  assert.equal(formatNotificationBadgeCount(0), "");
  assert.equal(formatNotificationBadgeCount(-3), "");
  assert.equal(formatNotificationBadgeCount(Number.NaN), "");
  assert.equal(formatNotificationBadgeCount(0.5), "");
  assert.equal(formatNotificationBadgeCount(1), "1");
  assert.equal(formatNotificationBadgeCount(9.8), "9");
  assert.equal(formatNotificationBadgeCount(42), "42");
  assert.equal(formatNotificationBadgeCount(99), "99");
  assert.equal(formatNotificationBadgeCount(100), "99+");
  assert.equal(formatNotificationBadgeCount(999), "99+");
});

test("countNotificationsByPackage aggregates active notifications per trimmed packageName", () => {
  assert.deepEqual(Array.from(countNotificationsByPackage([]).entries()), []);

  const counts = countNotificationsByPackage([
    sampleNotification("k1", "com.tencent.mm"),
    sampleNotification("k2", " com.tencent.mm "),
    sampleNotification("k3", "com.eg.android.AlipayGphone", "支付宝"),
    sampleNotification("k4", "   ", "未知"),
    sampleNotification("k5", "com.tencent.mm"),
  ]);

  assert.equal(counts.get("com.tencent.mm"), 3);
  assert.equal(counts.get("com.eg.android.AlipayGphone"), 1);
  assert.equal(counts.size, 2);
});

test("web main and styles wire per-item dismissal, synced clear-all, and app icon badges", () => {
  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const mainTs = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const mainCss = readFileSync(
    new URL("../src/styles/main.css", import.meta.url),
    "utf8",
  );

  assert.equal(indexHtml.includes('id="btn-notif-center"'), false);
  assert.match(
    indexHtml,
    /id="btn-dock-notif"[\s\S]*?class="notif-count-badge"[\s\S]*?id="notif-unread-badge"[\s\S]*?<\/button>/,
  );
  assert.doesNotMatch(mainTs, /btn-notif-center|btnNotifCenter|has-badge/);
  assert.doesNotMatch(mainCss, /\.sb-action-btn\.has-badge::after/);
  assert.match(mainCss, /\.notif-count-badge\b/);

  assert.match(mainTs, /dismissPhoneNotification/);
  assert.match(mainTs, /clearAllPhoneNotifications/);
  assert.match(mainTs, /buildNotificationDismissCommand/);
  assert.match(mainTs, /createNotificationItemElement/);
  assert.match(mainTs, /countNotificationsByPackage/);
  assert.match(mainTs, /syncElementNotificationBadge/);
  assert.match(mainTs, /syncAppNotificationBadges/);
  assert.match(mainCss, /\.notif-item-dismiss\b/);
  assert.match(mainCss, /\.app-notif-badge\b/);
  assert.match(
    mainCss,
    /\.sidebar\.dock-unpin-mode\s+\.dock-item-wrap\.pinned-dock-item\s*>\s*\.app-notif-badge\s*\{/,
  );
});
