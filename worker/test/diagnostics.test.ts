import assert from "node:assert/strict";
import test from "node:test";
import {
  DIAG_LOG_ID_RE,
  handleGetDiagnosticLog,
  handleUploadDiagnosticLog,
} from "../src/diagnostics.ts";

function createMockKv() {
  const store = new Map<string, ArrayBuffer>();
  const metadata = new Map<string, unknown>();
  return {
    store, metadata,
    kv: {
      async put(key: string, value: ArrayBuffer | Uint8Array, options: { metadata: unknown; expirationTtl: number }) {
        assert.equal(options.expirationTtl, 604800);
        metadata.set(key, options.metadata);
        if (value instanceof Uint8Array) value = new Uint8Array(value).buffer;
        store.set(key, value);
      },
      async getWithMetadata(key: string, type?: string) {
        const val = store.get(key);
        if (val === undefined) return { value: null, metadata: null };
        assert.equal(type, "arrayBuffer");
        return { value: val, metadata: metadata.get(key) };
      },
    } as unknown as KVNamespace,
  };
}

test("gzip roundtrip retains all saved events and legacy uncompressed logs remain readable", async () => {
  const { kv, store, metadata } = createMockKv();
  const events = Array.from({ length: 10_000 }, (_, i) => ({
    ts: Date.now(), level: "info", tag: "APP", msg: i === 0 ? "日志".repeat(1200) : "event " + i,
  }));
  const body = JSON.stringify({ events });
  const wire = await new Response(new Response(body).body!.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const res = await handleUploadDiagnosticLog(new Request("https://example.org/", {
    method: "POST", body: wire, headers: { "Content-Type": "application/gzip" },
  }), { APK_RELEASES: kv }, {});
  const { id } = await res.json() as { id: string };
  const bytes = new Uint8Array(store.get("diaglog:" + id)!);
  assert.deepEqual([...bytes.slice(0, 2)], [31, 139]);
  assert.ok(bytes.byteLength < body.length);
  assert.deepEqual(bytes, new Uint8Array(wire));
  const get = () => handleGetDiagnosticLog(id, null, { APK_RELEASES: kv }, {}).then(r => r.json());
  const saved = await get() as { events: unknown[] };
  assert.deepEqual(saved.events, events);
  metadata.clear();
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

test("malformed gzip and over-limit reports never reach KV", async () => {
  const { kv, store } = createMockKv();
  const post = (body: ArrayBuffer | string) => handleUploadDiagnosticLog(new Request("https://example.org/", {
    method: "POST", body, headers: { "Content-Type": typeof body === "string" ? "application/json" : "application/gzip" },
  }), { APK_RELEASES: kv }, {});
  assert.equal((await post(new ArrayBuffer(10))).status, 400);
  assert.equal((await post(JSON.stringify({ events: Array(10001).fill({}) }))).status, 413);
  const large = "x".repeat(4 * 1024 * 1024 + 1);
  assert.equal((await post(large)).status, 413);
  const compressed = new Response(large).body!.pipeThrough(new CompressionStream("gzip"));
  assert.equal((await post(await new Response(compressed).arrayBuffer())).status, 413);
  assert.equal(store.size, 0);
});
