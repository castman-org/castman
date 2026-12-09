import type { Env } from "./env.ts";

export const APK_LATEST_KEY = "apk:latest";
export const APK_LATEST_DOWNLOAD_PATH = "/download/niocast-latest.apk";

export interface ApkReleaseManifest {
  versionName: string;
  versionCode: number;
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
      "Cache-Control": "public, max-age=60",
    },
  });
}

/**
 * Streams a chunked APK directly from Cloudflare Workers KV without buffering
 * the entire archive in Worker memory (respecting the 128 MB RAM and 25 MiB KV value limits).
 */
export async function handleApkDownload(
  request: Request,
  env: Pick<Env, "APK_RELEASES">,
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

  const safeName = sanitizeDownloadFilename(manifest.fileName);
  const etag = `"${manifest.sha256}"`;
  const headers = new Headers({
    "Content-Type": "application/vnd.android.package-archive",
    "Content-Length": String(manifest.size),
    "Content-Disposition": `attachment; filename="${safeName}"`,
    "Accept-Ranges": "none",
    ETag: etag,
    "Cache-Control": "public, max-age=300, s-maxage=3600",
    "X-APK-Version": manifest.versionName,
    "X-APK-SHA256": manifest.sha256,
  });

  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers });
  }

  if (request.method === "HEAD") {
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

  if (manifest.chunkCount === 1) {
    return new Response(firstChunk, { status: 200, headers });
  }

  let currentChunkIdx = 0;
  let currentReader: ReadableStreamDefaultReader<Uint8Array> | null =
    firstChunk.getReader();

  const bodyStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (!currentReader) {
          currentChunkIdx += 1;
          if (currentChunkIdx >= manifest.chunkCount) {
            controller.close();
            return;
          }
          const nextStream = await kv.get(
            `${manifest.chunkPrefix}${currentChunkIdx}`,
            "stream",
          );
          if (!nextStream) {
            controller.error(
              new Error(`Missing APK chunk ${currentChunkIdx}`),
            );
            return;
          }
          currentReader = nextStream.getReader();
        }

        const { done, value } = await currentReader.read();
        if (done) {
          currentReader.releaseLock();
          currentReader = null;
          continue;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
          return;
        }
      }
    },
    async cancel() {
      try {
        await currentReader?.cancel();
      } catch {
        // ignore cancel errors
      }
      currentReader = null;
    },
  });

  return new Response(bodyStream, { status: 200, headers });
}
