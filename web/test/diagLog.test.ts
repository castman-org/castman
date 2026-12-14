import test from "node:test";
import assert from "node:assert/strict";
import { DiagnosticLogStore } from "../src/core/diagLog.ts";

test("rolling history survives reload, uploads every retained entry, and respects byte and count caps", async (t) => {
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
  const log = new DiagnosticLogStore();
  log.info("APP", "before midnight");
  now += 120_000;
  const restored = new DiagnosticLogStore();
  assert.equal(restored.getEvents().length, 1);
  restored.info("APP", "after midnight");
  now += 86_400_000 - 120_000;
  assert.deepEqual(restored.getEvents().map(e => e.msg), ["after midnight"]);
  for (let i = 0; i < 510; i++) restored.info("APP", String(i));
  assert.equal(restored.getEvents().length, 500);
  assert.equal(restored.getEvents()[0].msg, "10");
  for (let i = 0; i < 5; i++) restored.info("RTC", "字".repeat(40000));
  assert.ok(Buffer.byteLength(saved) <= 384 * 1024);
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init.body)).events, JSON.parse(saved));
    return Response.json({ ok: true, id: "W-234567" });
  });
  assert.equal((await new DiagnosticLogStore().upload({})).ok, true);
  restored.clear();
  assert.equal(new DiagnosticLogStore().getEvents().length, 0);
});
