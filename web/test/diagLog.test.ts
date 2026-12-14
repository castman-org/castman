import test from "node:test";
import assert from "node:assert/strict";
import { DiagnosticLogStore } from "../src/core/diagLog.ts";

test("rolling history imports legacy logs, uploads every retained entry, and respects byte and count caps", async (t) => {
  let saved = "";
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => saved, setItem: (_: string, value: string) => { saved = value; },
    removeItem: () => { saved = ""; },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  let now = new Date("2026-12-13T23:59:00").getTime();
  t.mock.method(Date, "now", () => now);
  saved = JSON.stringify([{ ts: now, tag: "APP", level: "info", msg: "before midnight" }]);
  now += 120_000;
  const restored = new DiagnosticLogStore();
  await restored.ready;
  assert.equal(restored.getEvents().length, 1);
  restored.info("APP", "after midnight");
  now += 86_400_000 - 120_000;
  assert.deepEqual(restored.getEvents().map(e => e.msg), ["after midnight"]);
  for (let i = 0; i < 10010; i++) restored.info("APP", String(i));
  assert.equal(restored.getEvents().length, 10000);
  assert.equal(restored.getEvents()[0].msg, "10");
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => {
    const stream = (init.body as Blob).stream().pipeThrough(new DecompressionStream("gzip"));
    assert.deepEqual((await new Response(stream).json()).events, restored.getEvents());
    return Response.json({ ok: true, id: "W-234567" });
  });
  assert.equal((await restored.upload({})).ok, true);
  for (let i = 0; i < 30; i++) restored.info("RTC", "字".repeat(40000) + i);
  assert.equal(restored.getEvents().length, 26);
  assert.ok(Buffer.byteLength(JSON.stringify(restored.getEvents())) <= 3 * 1024 * 1024);
  restored.clear();
  assert.equal(restored.getEvents().length, 0);
  const firstTs = now;
  for (let i = 0; i < 100; i++, now++) restored.warn("RTC", "offline", { code: 1 });
  restored.warn("RTC", "offline", { code: 2 });
  restored.error("RTC", "offline", { code: 2 });
  const rows = restored.getEvents();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].count, 100);
  assert.equal(rows[0].firstTs, firstTs);
  assert.equal(rows[0].ts, firstTs + 99);
});
