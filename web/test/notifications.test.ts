import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NC_CMD, type PhoneNotificationItem } from "@castman/shared";
import {
  buildNotificationDismissCommand,
  normalizeNotificationKeys,
  removeNotificationByKey,
} from "../src/core/notifications.ts";

function sampleNotification(key: string): PhoneNotificationItem {
  return {
    key,
    packageName: "com.tencent.mm",
    appName: "微信",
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

test("web main and styles wire per-item dismissal and synced clear-all", () => {
  const mainTs = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const mainCss = readFileSync(
    new URL("../src/styles/main.css", import.meta.url),
    "utf8",
  );

  assert.match(mainTs, /dismissPhoneNotification/);
  assert.match(mainTs, /clearAllPhoneNotifications/);
  assert.match(mainTs, /buildNotificationDismissCommand/);
  assert.match(mainTs, /createNotificationItemElement/);
  assert.match(mainCss, /\.notif-item-dismiss\b/);
});
