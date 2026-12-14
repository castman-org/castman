import type { Env } from "./env.ts";

export const DIAG_LOG_KEY_PREFIX = "diaglog:";
export const DIAG_LOG_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const DIAG_LOG_MAX_BYTES = 512 * 1024; // 512 KB
export const DIAG_LOG_ID_RE = /^[WA]-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;

export interface DiagnosticLogEvent {
  ts: number;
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
    const iso = Number.isFinite(ev.ts) ? new Date(ev.ts).toISOString() : String(ev.ts);
    const dataStr = ev.data !== undefined ? ` | ${JSON.stringify(ev.data)}` : "";
    lines.push(`[${iso}] [${ev.level}] [${ev.tag}] ${ev.msg}${dataStr}`);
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

  const rawBody = await request.text();
  if (!rawBody.trim()) {
    return Response.json(
      { ok: false, error: "EMPTY_BODY", message: "Request body is empty" },
      { status: 400, headers: corsHeaders },
    );
  }
  if (new TextEncoder().encode(rawBody).length > DIAG_LOG_MAX_BYTES) {
    return Response.json(
      { ok: false, error: "PAYLOAD_TOO_LARGE", message: "Diagnostic log exceeds 512 KB limit" },
      { status: 413, headers: corsHeaders },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { ok: false, error: "INVALID_JSON", message: "Malformed JSON body" },
      { status: 400, headers: corsHeaders },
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
  if (rawEvents.length > 800) {
    return Response.json({ ok: false, error: "TOO_MANY_EVENTS" }, { status: 413, headers: corsHeaders });
  }
  const events: DiagnosticLogEvent[] = rawEvents.map((item) => {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    return {
      ts: typeof rec.ts === "number" && Number.isFinite(rec.ts) ? rec.ts : Date.now(),
      level: typeof rec.level === "string" ? rec.level : "info",
      tag: typeof rec.tag === "string" ? rec.tag : "diag",
      msg: typeof rec.msg === "string" ? rec.msg : String(item ?? ""),
      ...(rec.data !== undefined ? { data: rec.data } : {}),
    };
  });

  const id = generateDiagnosticLogId(source);
  const uploadedAt = new Date().toISOString();
  const record: DiagnosticLogRecord = {
    id,
    source,
    uploadedAt,
    ...(typeof obj.roomId === "string" && obj.roomId.trim() ? { roomId: obj.roomId.trim().slice(0, 128) } : {}),
    ...(typeof obj.appVersion === "string" && obj.appVersion.trim() ? { appVersion: obj.appVersion.trim().slice(0, 128) } : {}),
    ...(typeof obj.deviceInfo === "string" && obj.deviceInfo.trim() ? { deviceInfo: obj.deviceInfo.trim().slice(0, 512) } : {}),
    ...(obj.summary && typeof obj.summary === "object" && !Array.isArray(obj.summary)
      ? { summary: obj.summary as Record<string, unknown> }
      : {}),
    events,
    ...(typeof obj.rawText === "string" && obj.rawText.trim() ? { rawText: obj.rawText.slice(0, 64_000) } : {}),
  };

  const compressed = new Response(JSON.stringify(record)).body!.pipeThrough(new CompressionStream("gzip"));
  await env.APK_RELEASES.put(`${DIAG_LOG_KEY_PREFIX}${id}`, await new Response(compressed).arrayBuffer(), {
    expirationTtl: DIAG_LOG_TTL_SECONDS,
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

  const stored = await env.APK_RELEASES.get(`${DIAG_LOG_KEY_PREFIX}${id}`, "arrayBuffer");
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
