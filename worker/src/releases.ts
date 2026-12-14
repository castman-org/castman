import type { Env } from "./env.ts";

export const APK_LATEST_KEY = "apk:latest";
export const APK_LATEST_DOWNLOAD_PATH = "/download/castman-latest.apk";

export interface ApkReleaseManifest {
  versionName: string;
  versionCode: number;
  minVersionCode?: number;
  fileName: string;
  abi?: string;
  size: number;
  sha256: string;
  chunkSize: number;
  chunkCount: number;
  chunkPrefix: string;
  releaseNotes?: string;
  updatedAt: string;
}

export interface ApkLatestApiResponse {
  available: boolean;
  versionName?: string;
  versionCode?: number;
  minVersionCode?: number;
  fileName?: string;
  abi?: string;
  size?: number;
  sha256?: string;
  releaseNotes?: string;
  updatedAt?: string;
  downloadUrl: string;
  versionedDownloadUrl?: string;
}

function isValidManifest(raw: unknown): raw is ApkReleaseManifest {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Record<string, unknown>;
  return (
    typeof m.versionName === "string" &&
    m.versionName.length > 0 &&
    typeof m.versionCode === "number" &&
    typeof m.fileName === "string" &&
    m.fileName.length > 0 &&
    typeof m.size === "number" &&
    m.size > 0 &&
    typeof m.sha256 === "string" &&
    m.sha256.length > 0 &&
    typeof m.chunkSize === "number" &&
    m.chunkSize > 0 &&
    typeof m.chunkCount === "number" &&
    Number.isInteger(m.chunkCount) &&
    m.chunkCount >= 1 &&
    typeof m.chunkPrefix === "string" &&
    m.chunkPrefix.length > 0 &&
    typeof m.updatedAt === "string"
  );
}

function sanitizeDownloadFilename(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.endsWith(".apk") ? cleaned : `${cleaned}.apk`;
}

export async function readLatestApkManifest(
  kv: KVNamespace | undefined,
): Promise<ApkReleaseManifest | null> {
  if (!kv) return null;
  try {
    const raw = await kv.get(APK_LATEST_KEY, "json");
    return isValidManifest(raw) ? raw : null;
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "apk_manifest_read_failed",
        error: String(err),
      }),
    );
    return null;
  }
}

export async function handleLatestApkMetadata(
  env: Pick<Env, "APK_RELEASES">,
  corsHeaders: Record<string, string>,
  options?: { fresh?: boolean },
): Promise<Response> {
  const manifest = await readLatestApkManifest(env.APK_RELEASES);
  if (!manifest) {
    const emptyBody: ApkLatestApiResponse = {
      available: false,
      downloadUrl: APK_LATEST_DOWNLOAD_PATH,
    };
    return Response.json(emptyBody, { status: 200, headers: corsHeaders });
  }

  const safeName = sanitizeDownloadFilename(manifest.fileName);
  const body: ApkLatestApiResponse = {
    available: true,
    versionName: manifest.versionName,
    versionCode: manifest.versionCode,
    ...(typeof manifest.minVersionCode === "number" && manifest.minVersionCode > 0
      ? { minVersionCode: manifest.minVersionCode }
      : {}),
    fileName: safeName,
    abi: manifest.abi,
    size: manifest.size,
    sha256: manifest.sha256,
    releaseNotes: manifest.releaseNotes,
    updatedAt: manifest.updatedAt,
    downloadUrl: APK_LATEST_DOWNLOAD_PATH,
    versionedDownloadUrl: `/download/${encodeURIComponent(safeName)}`,
  };
  return Response.json(body, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Cache-Control": options?.fresh
        ? "no-store"
        : "public, max-age=60, s-maxage=120, stale-while-revalidate=300",
    },
  });
}

function getEdgeCache(): Cache | null {
  try {
    const cacheStorage = (globalThis as { caches?: CacheStorage & { default?: Cache } })
      .caches;
    return cacheStorage?.default ?? null;
  } catch {
    return null;
  }
}

function buildKvApkBody(
  kv: KVNamespace,
  manifest: ApkReleaseManifest,
  firstChunk: ReadableStream<Uint8Array>,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): ReadableStream<Uint8Array> {
  if (manifest.chunkCount === 1) {
    return firstChunk;
  }

  // Use Cloudflare's native FixedLengthStream + pipeTo so multi-chunk KV blobs stream
  // in native C++ (near-zero JS CPU time) while preserving exact Content-Length.
  const { readable, writable } =
    typeof FixedLengthStream === "function"
      ? new FixedLengthStream(manifest.size)
      : new TransformStream<Uint8Array, Uint8Array>();

  const pipePromise = (async () => {
    try {
      await firstChunk.pipeTo(writable, { preventClose: true });
      for (let idx = 1; idx < manifest.chunkCount; idx++) {
        const nextStream = await kv.get(
          `${manifest.chunkPrefix}${idx}`,
          "stream",
        );
        if (!nextStream) {
          throw new Error(`Missing APK chunk ${idx}`);
        }
        await nextStream.pipeTo(writable, {
          preventClose: idx < manifest.chunkCount - 1,
        });
      }
    } catch (err) {
      try {
        await writable.abort(err);
      } catch {
        // ignore abort failures on already-errored stream
      }
    }
  })();

  ctx?.waitUntil(pipePromise);
  return readable;
}

async function populateEdgeCache(
  edgeCache: Cache,
  cacheKeyReq: Request,
  kv: KVNamespace,
  manifest: ApkReleaseManifest,
  baseHeaders: Headers,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  try {
    const firstChunk = await kv.get(`${manifest.chunkPrefix}0`, "stream");
    if (!firstChunk) return;
    const body = buildKvApkBody(kv, manifest, firstChunk, ctx);
    const cacheHeaders = new Headers(baseHeaders);
    cacheHeaders.set("Cache-Control", "public, max-age=604800, immutable");
    cacheHeaders.delete("X-APK-Cache");
    const cacheable = new Response(body, { status: 200, headers: cacheHeaders });
    await edgeCache.put(cacheKeyReq, cacheable);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "warn",
        event: "apk_edge_cache_put_failed",
        error: String(err),
      }),
    );
  }
}

/**
 * Streams a chunked APK directly from Cloudflare Workers KV and populates Cloudflare's
 * Edge CDN Cache (`caches.default`) keyed by `manifest.sha256` on custom domains.
 * Subsequent downloads in the same POP are served directly from Cloudflare Edge Cache
 * with automatic HTTP Range (`206 Partial Content`) resumable download support.
 */
export async function handleApkDownload(
  request: Request,
  env: Pick<Env, "APK_RELEASES">,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const kv = env.APK_RELEASES;
  const manifest = await readLatestApkManifest(kv);
  if (!kv || !manifest) {
    return Response.json(
      {
        error: "APK_NOT_AVAILABLE",
        message: "APK 安装包尚未发布，请稍后再试或等待 GitHub Action 构建完成。",
      },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  const url = new URL(request.url);
  const safeName = sanitizeDownloadFilename(manifest.fileName);
  const etag = `"${manifest.sha256}"`;
  const isVersionedUrl = url.pathname !== APK_LATEST_DOWNLOAD_PATH;
  if (isVersionedUrl && url.pathname !== `/download/${safeName}`) {
    return new Response("Version unavailable", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const clientCacheControl = isVersionedUrl
    ? "public, max-age=86400, s-maxage=604800"
    : "public, max-age=300, s-maxage=3600";

  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": clientCacheControl,
        "X-APK-Version": manifest.versionName,
      },
    });
  }

  // Content-addressed CDN cache key: auto-invalidates immediately when a new APK SHA-256 is published
  const edgeCache = url.protocol === "https:" ? getEdgeCache() : null;
  const cacheKeyUrl = new URL(
    `/__apk_cache/${encodeURIComponent(manifest.sha256)}/${encodeURIComponent(safeName)}`,
    url.origin,
  ).toString();
  const cacheKeyReq = new Request(cacheKeyUrl, { method: "GET" });

  // Serve directly from Cloudflare Edge CDN cache when warm (supports Range / 206 Partial Content!)
  if (edgeCache && request.method === "GET") {
    try {
      const rangeHeader = request.headers.get("Range");
      const lookupReq = rangeHeader
        ? new Request(cacheKeyUrl, {
            method: "GET",
            headers: { Range: rangeHeader },
          })
        : cacheKeyReq;
      const cached = await edgeCache.match(lookupReq);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set("Cache-Control", clientCacheControl);
        hitHeaders.set(
          "Content-Disposition",
          `attachment; filename="${safeName}"`,
        );
        hitHeaders.set("X-APK-Cache", "HIT");
        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: hitHeaders,
        });
      }
    } catch {
      // Fall through to KV origin on cache lookup error
    }
  }

  const headers = new Headers({
    "Content-Type": "application/vnd.android.package-archive",
    "Content-Length": String(manifest.size),
    "Content-Disposition": `attachment; filename="${safeName}"`,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": clientCacheControl,
    "X-APK-Version": manifest.versionName,
    "X-APK-SHA256": manifest.sha256,
    "X-APK-Cache": "MISS",
  });

  if (request.method === "HEAD") {
    // Warm the edge cache in the background on HEAD miss so subsequent GET/Range requests hit CDN
    if (edgeCache && ctx) {
      ctx.waitUntil(
        edgeCache.match(cacheKeyReq).then((hit) => {
          if (!hit) {
            return populateEdgeCache(edgeCache, cacheKeyReq, kv, manifest, headers, ctx);
          }
        }).catch(() => {}),
      );
    }
    return new Response(null, { status: 200, headers });
  }

  // Verify first chunk exists before returning HTTP 200
  const firstChunk = await kv.get(`${manifest.chunkPrefix}0`, "stream");
  if (!firstChunk) {
    return Response.json(
      { error: "APK_BLOB_MISSING", message: "APK 文件块缺失，请重新发布构建。" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const body = buildKvApkBody(kv, manifest, firstChunk, ctx);

  // Populate Cloudflare Edge CDN cache via an independent KV stream (never backpressured by client)
  if (edgeCache && ctx) {
    ctx.waitUntil(
      populateEdgeCache(edgeCache, cacheKeyReq, kv, manifest, headers, ctx),
    );
  }

  return new Response(body, { status: 200, headers });
}
