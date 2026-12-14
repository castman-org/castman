import assert from "node:assert/strict";
import test from "node:test";
import {
  DIAG_LOG_ID_RE,
  handleGetDiagnosticLog,
  handleUploadDiagnosticLog,
} from "../src/diagnostics.ts";

function createMockKv() {
  const store = new Map<string, ArrayBuffer>();
  return {
    store,
    kv: {
      async put(key: string, value: ArrayBuffer) {
        store.set(key, value);
      },
      async get(key: string, type?: string) {
        const val = store.get(key);
        if (val === undefined) return null;
        assert.equal(type, "arrayBuffer");
        return val;
      },
    } as unknown as KVNamespace,
  };
}

test("gzip roundtrip retains all saved events and legacy uncompressed logs remain readable", async () => {
  const { kv, store } = createMockKv();
  const events = Array.from({ length: 500 }, (_, i) => ({
    ts: Date.now(), level: "info", tag: "APP", msg: i === 0 ? "日志".repeat(1200) : "event " + i,
  }));
  const body = JSON.stringify({ events });
  const res = await handleUploadDiagnosticLog(new Request("https://example.org/", { method: "POST", body }), { APK_RELEASES: kv }, {});
  const { id } = await res.json() as { id: string };
  const bytes = new Uint8Array(store.get("diaglog:" + id)!);
  assert.deepEqual([...bytes.slice(0, 2)], [31, 139]);
  assert.ok(bytes.byteLength < body.length);
  const get = () => handleGetDiagnosticLog(id, null, { APK_RELEASES: kv }, {}).then(r => r.json());
  const saved = await get() as { events: unknown[] };
  assert.deepEqual(saved.events, events);
  store.set("diaglog:" + id, await new Response(JSON.stringify(saved)).arrayBuffer());
  assert.deepEqual(await get(), saved);
});

test("diagnostic log upload stores record in KV and supports JSON and plain-text retrieval", async () => {
  const { kv } = createMockKv();
  const req = new Request("https://nio-cast.wnli.cc/api/diagnostics/logs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "android",
      roomId: "room_test1234",
      appVersion: "1.0.17 (20)",
      deviceInfo: "OnePlus 13",
      summary: { wifiIp: "192.168.205.58" },
      events: [
        { ts: 1700000000000, level: "info", tag: "ICE", msg: "local cand ok", data: { ip: "192.168.205.58" } },
      ],
    }),
  });

  const uploadRes = await handleUploadDiagnosticLog(req, { APK_RELEASES: kv }, {});
  assert.equal(uploadRes.status, 200);
  const uploadJson = (await uploadRes.json()) as { ok: boolean; id: string; url: string };
  assert.equal(uploadJson.ok, true);
  assert.match(uploadJson.id, DIAG_LOG_ID_RE);
  assert.equal(uploadJson.id.startsWith("A-"), true);

  const jsonRes = await handleGetDiagnosticLog(uploadJson.id, null, { APK_RELEASES: kv }, {});
  assert.equal(jsonRes.status, 200);
  const record = (await jsonRes.json()) as { id: string; source: string; events: unknown[] };
  assert.equal(record.id, uploadJson.id);
  assert.equal(record.source, "android");
  assert.equal(record.events.length, 1);

  const textRes = await handleGetDiagnosticLog(uploadJson.id.toLowerCase(), "text", { APK_RELEASES: kv }, {});
  assert.equal(textRes.status, 200);
  const text = await textRes.text();
  assert.match(text, /NIO Cast Diagnostic Log/);
  assert.match(text, /local cand ok/);
});

test("diagnostic log retrieval rejects invalid IDs and missing records cleanly", async () => {
  const { kv } = createMockKv();
  const badRes = await handleGetDiagnosticLog("../etc/passwd", null, { APK_RELEASES: kv }, {});
  assert.equal(badRes.status, 400);

  const missingRes = await handleGetDiagnosticLog("W-234567", null, { APK_RELEASES: kv }, {});
  assert.equal(missingRes.status, 404);
});
