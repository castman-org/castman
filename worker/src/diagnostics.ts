import type { Env } from "./env.ts";

export const DIAG_LOG_KEY_PREFIX = "diaglog:";
export const DIAG_LOG_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const DIAG_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const DIAG_LOG_ID_RE = /^[WA]-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;

export interface DiagnosticLogEvent {
  ts: number;
  firstTs?: number;
  count?: number;
  level: string;
  tag: string;
  msg: string;
  data?: unknown;
}

export interface DiagnosticLogRecord {
  id: string;
  source: "web" | "android";
  uploadedAt: string;
  roomId?: string;
  appVersion?: string;
  deviceInfo?: string;
  summary?: Record<string, unknown>;
  events: DiagnosticLogEvent[];
  rawText?: string;
}

function generateDiagnosticLogId(source: "web" | "android"): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (let i = 0; i < bytes.length; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `${source === "android" ? "A" : "W"}-${suffix}`;
}

function formatTime(ts: number): string {
  return Number.isFinite(ts) && Math.abs(ts) <= 8.64e15 ? new Date(ts).toISOString() : String(ts);
}

async function readBounded(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw new RangeError("report too large");
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export function formatDiagnosticLogText(record: DiagnosticLogRecord): string {
  const lines: string[] = [
    `=== NIO Cast Diagnostic Log ${record.id} ===`,
    `source: ${record.source}`,
    `uploadedAt: ${record.uploadedAt}`,
    `roomId: ${record.roomId ?? "-"}`,
    `appVersion: ${record.appVersion ?? "-"}`,
    `deviceInfo: ${record.deviceInfo ?? "-"}`,
  ];
  if (record.summary && Object.keys(record.summary).length > 0) {
    lines.push("summary: " + JSON.stringify(record.summary, null, 2));
  }
  lines.push(`--- events (${record.events.length}) ---`);
  for (const ev of record.events) {
    const iso = formatTime(ev.ts);
    const repeated = ev.count && ev.count > 1 ? ` ×${ev.count} (from ${formatTime(ev.firstTs ?? ev.ts)})` : "";
    const dataStr = ev.data !== undefined ? ` | ${JSON.stringify(ev.data)}` : "";
    lines.push(`[${iso}] [${ev.level}] [${ev.tag}] ${ev.msg}${repeated}${dataStr}`);
  }
  if (record.rawText) {
    lines.push("--- rawText ---");
    lines.push(record.rawText);
  }
  return lines.join("\n") + "\n";
}

export async function handleUploadDiagnosticLog(
  request: Request,
  env: Pick<Env, "APK_RELEASES">,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.APK_RELEASES) {
    return Response.json(
      { ok: false, error: "KV_NOT_CONFIGURED", message: "Diagnostic log storage is not configured" },
      { status: 503, headers: corsHeaders },
    );
  }

  const gzip = request.headers.get("content-type")?.split(";")[0].trim() === "application/gzip";
  let parsed: unknown;
  let wire: Uint8Array;
  try {
    if (!request.body) throw new Error("missing body");
    // Allow gzip framing overhead but bound decompression independently.
    wire = await readBounded(request.body, DIAG_LOG_MAX_BYTES + (gzip ? 8192 : 0));
    const raw = gzip ? await readBounded(
      new Response(wire).body!.pipeThrough(new DecompressionStream("gzip")), DIAG_LOG_MAX_BYTES,
    ) : wire;
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    const tooLarge = err instanceof RangeError;
    return Response.json(
      tooLarge ? { ok: false, error: "PAYLOAD_TOO_LARGE", message: "Diagnostic log exceeds 4 MiB" }
        : { ok: false, error: "INVALID_JSON", message: "Invalid diagnostic report" },
      { status: tooLarge ? 413 : 400, headers: corsHeaders },
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return Response.json(
      { ok: false, error: "INVALID_PAYLOAD", message: "Expected JSON object" },
      { status: 400, headers: corsHeaders },
    );
  }

  const obj = parsed as Record<string, unknown>;
  const source: "web" | "android" = obj.source === "android" ? "android" : "web";
  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  if (rawEvents.length > 10_000) {
    return Response.json({ ok: false, error: "TOO_MANY_EVENTS" }, { status: 413, headers: corsHeaders });
  }
  if (!Array.isArray(obj.events) || rawEvents.some(ev => !ev || typeof ev !== "object" ||
      !Number.isFinite(ev.ts) || typeof ev.msg !== "string" || typeof ev.tag !== "string" ||
      typeof ev.level !== "string")) {
    return Response.json({ ok: false, error: "INVALID_EVENTS" }, { status: 400, headers: corsHeaders });
  }
  const id = generateDiagnosticLogId(source);
  const uploadedAt = new Date().toISOString();
  // New clients gzip once. Stamp trusted server fields in KV metadata on the same write.
  const value = gzip ? wire : await new Response(
    new Response(wire).body!.pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  await env.APK_RELEASES.put(`${DIAG_LOG_KEY_PREFIX}${id}`, value, {
    expirationTtl: DIAG_LOG_TTL_SECONDS,
    metadata: { uploadedAt, source },
  });

  return Response.json(
    {
      ok: true,
      id,
      uploadedAt,
      expiresInSec: DIAG_LOG_TTL_SECONDS,
      url: `/api/diagnostics/logs/${id}`,
    },
    { status: 200, headers: corsHeaders },
  );
}

export async function handleGetDiagnosticLog(
  idRaw: string,
  format: string | null,
  env: Pick<Env, "APK_RELEASES">,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.APK_RELEASES) {
    return Response.json(
      { ok: false, error: "KV_NOT_CONFIGURED", message: "Diagnostic log storage is not configured" },
      { status: 503, headers: corsHeaders },
    );
  }

  const id = idRaw.trim().toUpperCase();
  if (!DIAG_LOG_ID_RE.test(id)) {
    return Response.json(
      { ok: false, error: "INVALID_LOG_ID", message: "Invalid diagnostic log ID format" },
      { status: 400, headers: corsHeaders },
    );
  }

  const { value: stored, metadata } = await env.APK_RELEASES.getWithMetadata<{ uploadedAt: string; source: "web" | "android" }>(`${DIAG_LOG_KEY_PREFIX}${id}`, "arrayBuffer");
  if (!stored) {
    return Response.json(
      { ok: false, error: "NOT_FOUND", message: "Diagnostic log not found or expired" },
      { status: 404, headers: corsHeaders },
    );
  }

  // Existing IDs point to uncompressed JSON until their seven-day TTL expires.
  const bytes = new Uint8Array(stored);
  const body = bytes[0] === 0x1f && bytes[1] === 0x8b
    ? new Response(stored).body!.pipeThrough(new DecompressionStream("gzip"))
    : stored;
  const record = await new Response(body).json<DiagnosticLogRecord>();
  if (metadata) {
    record.id = id;
    record.source = metadata.source;
    record.uploadedAt = metadata.uploadedAt;
  }
  if (format === "text" || format === "txt") {
    return new Response(formatDiagnosticLogText(record), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  return Response.json(record, { status: 200, headers: corsHeaders });
}
