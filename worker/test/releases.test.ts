import assert from "node:assert/strict";
import test from "node:test";
import {
  APK_LATEST_KEY,
  handleApkDownload,
  handleLatestApkMetadata,
  isAllowedApkUpstreamUrl,
  type ApkReleaseManifest,
} from "../src/releases.ts";

function createMockKv(store: Map<string, Uint8Array | string>): KVNamespace {
  return {
    async get(key: string, type?: string) {
      const val = store.get(key);
      if (val === undefined) return null;
      if (type === "json") {
        return typeof val === "string"
          ? JSON.parse(val)
          : JSON.parse(new TextDecoder().decode(val));
      }
      if (type === "stream") {
        const bytes =
          typeof val === "string" ? new TextEncoder().encode(val) : val;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });
      }
      return typeof val === "string" ? val : new TextDecoder().decode(val);
    },
  } as unknown as KVNamespace;
}

function createMockEdgeCache(): Cache {
  const entries = new Map<string, { body: Uint8Array; headers: Headers }>();
  return {
    async match(req: RequestInfo | URL) {
      const request = req instanceof Request ? req : new Request(String(req));
      const hit = entries.get(request.url);
      if (!hit) return undefined;
      const rangeHeader = request.headers.get("Range");
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (m) {
          const start = Number.parseInt(m[1], 10);
          const end = m[2]
            ? Math.min(Number.parseInt(m[2], 10), hit.body.length - 1)
            : hit.body.length - 1;
          const slice = hit.body.subarray(start, end + 1);
          const headers = new Headers(hit.headers);
          headers.set("Content-Length", String(slice.length));
          headers.set(
            "Content-Range",
            `bytes ${start}-${end}/${hit.body.length}`,
          );
          return new Response(slice, { status: 206, headers });
        }
      }
      return new Response(hit.body, {
        status: 200,
        headers: new Headers(hit.headers),
      });
    },
    async put(req: RequestInfo | URL, res: Response) {
      const request = req instanceof Request ? req : new Request(String(req));
      const body = new Uint8Array(await res.arrayBuffer());
      entries.set(request.url, { body, headers: new Headers(res.headers) });
    },
    async delete(req: RequestInfo | URL) {
      const request = req instanceof Request ? req : new Request(String(req));
      return entries.delete(request.url);
    },
  } as unknown as Cache;
}

function createMockCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx: Pick<ExecutionContext, "waitUntil"> = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
  };
  return {
    ctx,
    async flush() {
      await Promise.all(pending.splice(0, pending.length));
    },
  };
}

test("handleLatestApkMetadata reports unavailable when KV has no release", async () => {
  const res = await handleLatestApkMetadata({}, { "Cache-Control": "no-store" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { available: boolean; downloadUrl: string };
  assert.equal(body.available, false);
  assert.equal(body.downloadUrl, "/download/castman-latest.apk");
});

test("handleApkDownload streams legacy multi-chunk APK byte-for-byte with ETag and HEAD support", async () => {
  const chunk0 = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
  const chunk1 = new Uint8Array([4, 5, 6, 7, 8]);
  const manifest: ApkReleaseManifest = {
    versionName: "1.2.3",
    versionCode: 12,
    fileName: "castman-v1.2.3.apk",
    abi: "arm64-v8a / armeabi-v7a",
    size: chunk0.length + chunk1.length,
    sha256: "deadbeef1234",
    chunkSize: 7,
    chunkCount: 2,
    chunkPrefix: "apk:blob:deadbeef:",
    releaseNotes: "Initial release",
    updatedAt: "2026-12-09T08:00:00.000Z",
  };
  const kv = createMockKv(
    new Map<string, Uint8Array | string>([
      [APK_LATEST_KEY, JSON.stringify(manifest)],
      ["apk:blob:deadbeef:0", chunk0],
      ["apk:blob:deadbeef:1", chunk1],
    ]),
  );

  const metaRes = await handleLatestApkMetadata({ APK_RELEASES: kv }, {});
  const meta = (await metaRes.json()) as {
    available: boolean;
    versionName: string;
    size: number;
    versionedDownloadUrl: string;
  };
  assert.equal(meta.available, true);
  assert.equal(meta.versionName, "1.2.3");
  assert.equal(meta.size, 12);
  assert.equal(meta.versionedDownloadUrl, "/download/castman-v1.2.3.apk");

  // HEAD request
  const headRes = await handleApkDownload(
    new Request("https://example.com/download/castman-latest.apk", {
      method: "HEAD",
    }),
    { APK_RELEASES: kv },
    undefined,
    { edgeCache: null },
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("Content-Length"), "12");
  assert.equal(headRes.headers.get("ETag"), '"deadbeef1234"');

  // 304 Not Modified
  const notModRes = await handleApkDownload(
    new Request("https://example.com/download/castman-latest.apk", {
      headers: { "If-None-Match": '"deadbeef1234"' },
    }),
    { APK_RELEASES: kv },
    undefined,
    { edgeCache: null },
  );
  assert.equal(notModRes.status, 304);

  // Full multi-chunk GET stream
  const getRes = await handleApkDownload(
    new Request("https://example.com/download/castman-latest.apk"),
    { APK_RELEASES: kv },
    undefined,
    { edgeCache: null },
  );
  assert.equal(getRes.status, 200);
  assert.equal(
    getRes.headers.get("Content-Type"),
    "application/vnd.android.package-archive",
  );
  assert.equal(getRes.headers.get("Accept-Ranges"), "bytes");
  assert.equal(getRes.headers.get("X-APK-Cache"), "MISS");
  const downloaded = new Uint8Array(await getRes.arrayBuffer());
  assert.deepEqual(
    Array.from(downloaded),
    [0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8],
  );
});

test("handleLatestApkMetadata exposes minVersionCode and honors fresh no-store checks", async () => {
  const manifest: ApkReleaseManifest = {
    versionName: "2.0.0",
    versionCode: 200,
    minVersionCode: 150,
    fileName: "castman-v2.0.0.apk",
    size: 1024,
    sha256: "abcdef0123456789",
    chunkSize: 1024,
    chunkCount: 1,
    chunkPrefix: "apk:blob:abcdef01:",
    releaseNotes: "Mandatory upgrade",
    updatedAt: "2026-12-09T12:00:00.000Z",
  };
  const kv = createMockKv(
    new Map<string, Uint8Array | string>([
      [APK_LATEST_KEY, JSON.stringify(manifest)],
    ]),
  );

  const wrongPackage = await handleApkDownload(
    new Request("https://download.castman.org/download/niocast-latest.apk"),
    { APK_RELEASES: kv },
  );
  assert.equal(wrongPackage.status, 404);
  const cachedRes = await handleLatestApkMetadata({ APK_RELEASES: kv }, {});
  assert.match(cachedRes.headers.get("Cache-Control") ?? "", /max-age=60/);

  const freshRes = await handleLatestApkMetadata(
    { APK_RELEASES: kv },
    {},
    { fresh: true },
  );
  assert.equal(freshRes.headers.get("Cache-Control"), "no-store");
  const body = (await freshRes.json()) as {
    available: boolean;
    versionCode: number;
    minVersionCode?: number;
  };
  assert.equal(body.available, true);
  assert.equal(body.versionCode, 200);
  assert.equal(body.minVersionCode, 150);
});

test("isAllowedApkUpstreamUrl only permits GitHub Release APK URLs", () => {
  assert.equal(
    isAllowedApkUpstreamUrl(
      "https://github.com/castman-org/castman/releases/download/castman-v1.0.6/castman-v1.0.6.apk",
    ),
    true,
  );
  assert.equal(
    isAllowedApkUpstreamUrl(
      "http://github.com/castman-org/castman/releases/download/castman-v1.0.6/castman-v1.0.6.apk",
    ),
    false,
  );
  assert.equal(
    isAllowedApkUpstreamUrl(
      "https://evil.example.com/castman-org/castman/releases/download/v1/app.apk",
    ),
    false,
  );
  assert.equal(
    isAllowedApkUpstreamUrl(
      "https://github.com/castman-org/castman/releases/download/v1/app.apk?token=1",
    ),
    false,
  );
  assert.equal(
    isAllowedApkUpstreamUrl(
      "https://github.com/castman-org/castman/releases/download/../app.apk",
    ),
    false,
  );
});

test("handleApkDownload proxies GitHub Release APK with Edge Cache, Range 206/416, and If-Range", async () => {
  const apkBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  const upstreamUrl =
    "https://github.com/castman-org/castman/releases/download/castman-v1.0.6/castman-v1.0.6.apk";
  const manifest: ApkReleaseManifest = {
    versionName: "1.0.6",
    versionCode: 7,
    fileName: "castman-v1.0.6.apk",
    abi: "arm64-v8a / armeabi-v7a",
    size: apkBytes.length,
    sha256: "feedface001122",
    upstreamUrl,
    releaseNotes: "Proxy release",
    updatedAt: "2026-12-16T08:00:00.000Z",
  };
  const kv = createMockKv(
    new Map<string, Uint8Array | string>([
      [APK_LATEST_KEY, JSON.stringify(manifest)],
    ]),
  );

  let upstreamCalls = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), upstreamUrl);
    assert.equal(init?.redirect, "follow");
    upstreamCalls++;
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number.parseInt(m[1], 10);
        if (start >= apkBytes.length) {
          return new Response(null, { status: 416 });
        }
        const end = m[2]
          ? Math.min(Number.parseInt(m[2], 10), apkBytes.length - 1)
          : apkBytes.length - 1;
        const slice = apkBytes.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${apkBytes.length}`,
            "Content-Length": String(slice.length),
          },
        });
      }
    }
    return new Response(apkBytes, {
      status: 200,
      headers: {
        "Content-Length": String(apkBytes.length),
        "Content-Type": "application/vnd.android.package-archive",
      },
    });
  };

  const edgeCache = createMockEdgeCache();
  const { ctx, flush } = createMockCtx();

  // 1. Cold Range GET -> 206 from upstream + background warm full cache
  const coldRangeRes = await handleApkDownload(
    new Request("https://download.castman.org/download/castman-v1.0.6.apk", {
      headers: { Range: "bytes=2-5", "If-Range": '"feedface001122"' },
    }),
    { APK_RELEASES: kv },
    ctx,
    { fetchImpl: mockFetch, edgeCache },
  );
  assert.equal(coldRangeRes.status, 206);
  assert.equal(coldRangeRes.headers.get("Content-Range"), "bytes 2-5/10");
  assert.equal(coldRangeRes.headers.get("X-APK-Cache"), "MISS");
  assert.deepEqual(Array.from(new Uint8Array(await coldRangeRes.arrayBuffer())), [
    30, 40, 50, 60,
  ]);
  await flush();
  assert.equal(upstreamCalls, 2); // 1 range + 1 background warm

  // 2. Warm Range GET -> served from Edge Cache (no upstream call)
  const warmRangeRes = await handleApkDownload(
    new Request("https://download.castman.org/download/castman-latest.apk", {
      headers: { Range: "bytes=6-9", "If-Range": '"feedface001122"' },
    }),
    { APK_RELEASES: kv },
    ctx,
    { fetchImpl: mockFetch, edgeCache },
  );
  assert.equal(warmRangeRes.status, 206);
  assert.equal(warmRangeRes.headers.get("X-APK-Cache"), "HIT");
  assert.deepEqual(Array.from(new Uint8Array(await warmRangeRes.arrayBuffer())), [
    70, 80, 90, 100,
  ]);
  assert.equal(upstreamCalls, 2);

  // 3. Stale If-Range ignores Range and serves full 200 from Edge Cache
  const staleIfRangeRes = await handleApkDownload(
    new Request("https://download.castman.org/download/castman-latest.apk", {
      headers: { Range: "bytes=6-9", "If-Range": '"oldsha"' },
    }),
    { APK_RELEASES: kv },
    ctx,
    { fetchImpl: mockFetch, edgeCache },
  );
  assert.equal(staleIfRangeRes.status, 200);
  assert.equal(staleIfRangeRes.headers.get("X-APK-Cache"), "HIT");
  assert.deepEqual(
    Array.from(new Uint8Array(await staleIfRangeRes.arrayBuffer())),
    Array.from(apkBytes),
  );

  // 4. Cold 416 Range & upstream 502 error handling
  const cold416 = await handleApkDownload(
    new Request("https://download.castman.org/download/castman-latest.apk", {
      headers: { Range: "bytes=999-" },
    }),
    { APK_RELEASES: kv },
    undefined,
    { fetchImpl: mockFetch, edgeCache: null },
  );
  assert.equal(cold416.status, 416);

  const failingFetch: typeof fetch = async () =>
    new Response("bad gateway", { status: 503 });
  const errRes = await handleApkDownload(
    new Request("https://download.castman.org/download/castman-latest.apk"),
    { APK_RELEASES: kv },
    undefined,
    { fetchImpl: failingFetch, edgeCache: null },
  );
  assert.equal(errRes.status, 502);
});
