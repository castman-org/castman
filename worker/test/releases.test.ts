import assert from "node:assert/strict";
import test from "node:test";
import {
  APK_LATEST_KEY,
  handleApkDownload,
  handleLatestApkMetadata,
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

test("handleLatestApkMetadata reports unavailable when KV has no release", async () => {
  const res = await handleLatestApkMetadata({}, { "Cache-Control": "no-store" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { available: boolean; downloadUrl: string };
  assert.equal(body.available, false);
  assert.equal(body.downloadUrl, "/download/castman-latest.apk");
});

test("handleApkDownload streams multi-chunk APK byte-for-byte with ETag and HEAD support", async () => {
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
  );
  assert.equal(notModRes.status, 304);

  // Full multi-chunk GET stream
  const getRes = await handleApkDownload(
    new Request("https://example.com/download/castman-latest.apk"),
    { APK_RELEASES: kv },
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
