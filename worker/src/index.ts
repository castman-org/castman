import {
  isValidRoomId,
  PAIR_CODE_RE,
  WAKE_SOCKET_PREFIX,
  type HealthResponse,
} from "@castman/shared";
import { verifyPasscode } from "./auth.ts";
import { channelMatches } from "./channel.ts";
import type { Env } from "./env.ts";
import { resolvePairingRoomId, sanitizeLabel } from "./pairing-policy.ts";
import { handleApkDownload, handleLatestApkMetadata } from "./releases.ts";
import {
  handleGetDiagnosticLog,
  handleUploadDiagnosticLog,
} from "./diagnostics.ts";

export { SignalingRoom } from "./signaling-room.ts";
export { PairingGrant } from "./pairing-grant.ts";

/**
 * Hint Cloudflare to place newly created Durable Objects in Asia-Pacific
 * to minimize signaling & pairing latency for Mainland China users.
 */
const DO_LOCATION_HINT = { locationHint: "apac" } as const;

function generatePairingCode(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // Omit ambiguous 0/O/1/I
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function generateRoomId(): string {
  return `room_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": origin ?? "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Access-Passcode, Cache-Control",
    "Cache-Control": "no-store",
  };
}

function jsonResponse(
  request: Request,
  body: unknown,
  status = 200,
): Response {
  return Response.json(body, {
    status,
    headers: corsHeaders(request),
  });
}

function extractPasscode(request: Request, url: URL): string | null {
  return (
    request.headers.get("X-Access-Passcode") ??
    url.searchParams.get("passcode")
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const preview = env.CHANNEL === "preview";
    if (preview && ["/api/app/latest", "/api/app/preview", "/api/app/stable"].includes(url.pathname)) {
      const manifest = url.pathname === "/api/app/stable" ? env.STABLE_APK : env.PREVIEW_APK;
      return new Response(manifest || '{"available":false}', {
        headers: { ...corsHeaders(request), "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    if (preview && url.pathname.startsWith("/download/")) {
      if (!env.ASSETS || !/^\/download\/castman-(latest|stable)\.apk$/.test(url.pathname)) {
        return new Response("Not found", { status: 404 });
      }
      const file = await env.ASSETS.fetch(request);
      const headers = new Headers(file.headers);
      headers.set("Content-Type", "application/vnd.android.package-archive");
      headers.set("Cache-Control", "no-store");
      return new Response(file.body, { status: file.status, headers });
    }
    if (url.hostname === "preview-download.castman.org") return new Response("Not found", { status: 404 });
    if (/^\/(ws\/|api\/(pairing|room)\/)/.test(url.pathname) && !channelMatches(url, preview)) {
      return new Response("Channel mismatch", { status: 403 });
    }
    if (url.hostname === "download.castman.org" && !url.pathname.startsWith("/download/") && url.pathname !== "/api/app/latest") {
      return new Response("Not found", { status: 404 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // 1. Health check (public)
    if (url.pathname === "/api/health" && request.method === "GET") {
      const body: HealthResponse = {
        ok: true,
        service: "castman-app",
        transportMode: "hotspot-lan",
        passcodeRequired: Boolean(env.ACCESS_PASSCODE?.trim()),
        ts: Date.now(),
      };
      return jsonResponse(request, body);
    }

    // 1b. Android APK release metadata & direct Cloudflare KV download (public)
    if (url.pathname === "/api/app/latest" && request.method === "GET") {
      const fresh =
        url.searchParams.get("fresh") === "1" ||
        (request.headers.get("Cache-Control") ?? "").toLowerCase().includes("no-cache");
      return handleLatestApkMetadata(env, corsHeaders(request), { fresh });
    }

    if (
      url.pathname === "/download/castman-latest.apk" ||
      (url.pathname.startsWith("/download/") && url.pathname.endsWith(".apk"))
    ) {
      return handleApkDownload(request, env, ctx);
    }

    if (url.pathname.startsWith("/api/diagnostics/") && env.LOG_LIMIT) {
      const result = await env.LOG_LIMIT.limit({ key: request.headers.get("CF-Connecting-IP") ?? "local" });
      if (!result.success) return new Response(null, { status: 429 });
    }
    // 1c. Diagnostic log upload & retrieval (KV-backed, 7-day TTL)
    if (url.pathname === "/api/diagnostics/logs" && request.method === "POST") {
      return handleUploadDiagnosticLog(request, env, corsHeaders(request));
    }
    if (
      url.pathname.startsWith("/api/diagnostics/logs/") &&
      request.method === "GET"
    ) {
      const logId = decodeURIComponent(
        url.pathname.slice("/api/diagnostics/logs/".length),
      );
      return handleGetDiagnosticLog(
        logId,
        url.searchParams.get("format"),
        env,
        corsHeaders(request),
      );
    }

    // Optional passcode check for API and WS routes
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/")) {
      const ok = await verifyPasscode(
        extractPasscode(request, url),
        env.ACCESS_PASSCODE,
      );
      if (!ok) {
        return jsonResponse(
          request,
          { error: "INVALID_PASSCODE", message: "访问口令错误或缺失" },
          401,
        );
      }
    }

    // 2. Pairing flow: start -> QR / 6-digit code (reuses valid requested roomId when provided)
    if (url.pathname === "/api/pairing/start" && request.method === "POST") {
      let requestedRoomId: unknown = undefined;
      let browserId: string | undefined;
      let browserLabel: string | undefined;
      const rawBody = (await request.text()).trim();
      if (rawBody.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return jsonResponse(
            request,
            { error: "INVALID_JSON", message: "Malformed JSON body" },
            400,
          );
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as {
            roomId?: unknown;
            browserId?: unknown;
            browserLabel?: unknown;
          };
          requestedRoomId = obj.roomId;
          browserId = sanitizeLabel(obj.browserId, 64);
          browserLabel = sanitizeLabel(obj.browserLabel, 64);
        }
      }
      const resolved = resolvePairingRoomId(requestedRoomId, generateRoomId);
      if (!resolved.ok) {
        return jsonResponse(
          request,
          { error: resolved.error, message: resolved.message },
          400,
        );
      }
      const code = generatePairingCode();
      const stub = env.PAIRING_GRANT.getByName(code, DO_LOCATION_HINT);
      const state = await stub.start(
        code,
        resolved.roomId,
        browserId,
        browserLabel,
      );
      return jsonResponse(request, state);
    }

    // 2b. Remote room unpair (supports web or offline/online phone unpairing)
    if (
      url.pathname.startsWith("/api/room/") &&
      url.pathname.endsWith("/unpair") &&
      request.method === "POST"
    ) {
      const encodedRoomId = url.pathname.slice(
        "/api/room/".length,
        -"/unpair".length,
      );
      let roomId = "";
      try {
        roomId = decodeURIComponent(encodedRoomId).trim();
      } catch {
        return jsonResponse(
          request,
          {
            ok: false,
            error: "INVALID_ROOM_ID",
            message: "Invalid roomId encoding",
          },
          400,
        );
      }
      if (!isValidRoomId(roomId)) {
        return jsonResponse(
          request,
          {
            ok: false,
            error: "INVALID_ROOM_ID",
            message: "Invalid roomId format",
          },
          400,
        );
      }

      let by: "web" | "phone" | undefined;
      let expectedPairEpoch: number | undefined;
      let reason: string | undefined;
      const rawBody = (await request.text()).trim();
      if (rawBody.length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return jsonResponse(
            request,
            { ok: false, error: "INVALID_JSON", message: "Malformed JSON body" },
            400,
          );
        }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as {
            by?: unknown;
            pairEpoch?: unknown;
            reason?: unknown;
          };
          if (obj.by === "web" || obj.by === "phone") {
            by = obj.by;
          }
          if (
            typeof obj.pairEpoch === "number" &&
            Number.isInteger(obj.pairEpoch) &&
            obj.pairEpoch >= 0
          ) {
            expectedPairEpoch = obj.pairEpoch;
          }
          reason = sanitizeLabel(obj.reason, 128);
        }
      }

      const stub = env.SIGNALING_ROOM.getByName(roomId, DO_LOCATION_HINT);
      const result = await stub.unpairRoom({
        roomId,
        by,
        expectedPairEpoch,
        reason,
      });
      if (!result.ok) {
        return jsonResponse(
          request,
          {
            ok: false,
            reason: result.stale ? "pair_epoch_mismatch" : "unpair_rejected",
            pairing: result.pairing,
          },
          409,
        );
      }
      return jsonResponse(request, { ok: true, pairing: result.pairing });
    }

    // 2b. Room Durable Object health check (distinguishes unrecoverable room DO errors from network issues)
    if (
      url.pathname.startsWith("/api/room/") &&
      url.pathname.endsWith("/health") &&
      request.method === "GET"
    ) {
      const encodedRoomId = url.pathname.slice(
        "/api/room/".length,
        -"/health".length,
      );
      let roomId = "";
      try {
        roomId = decodeURIComponent(encodedRoomId).trim();
      } catch {
        return jsonResponse(
          request,
          {
            ok: false,
            error: "INVALID_ROOM_ID",
            message: "Invalid roomId encoding",
          },
          400,
        );
      }
      if (!isValidRoomId(roomId)) {
        return jsonResponse(
          request,
          {
            ok: false,
            error: "INVALID_ROOM_ID",
            message: "Invalid roomId format",
          },
          400,
        );
      }
      try {
        const stub = env.SIGNALING_ROOM.getByName(roomId, DO_LOCATION_HINT);
        const probeRes = await stub.probe();
        if (!probeRes.ok) {
          return jsonResponse(
            request,
            {
              ok: false,
              roomId,
              error: probeRes.error ?? "ROOM_UNRECOVERABLE",
              message: probeRes.message ?? "Signaling room unavailable",
            },
            500,
          );
        }
        return jsonResponse(request, { ok: true, roomId });
      } catch (err) {
        return jsonResponse(
          request,
          {
            ok: false,
            roomId,
            error: "ROOM_UNRECOVERABLE",
            message:
              err instanceof Error ? err.message : "Signaling room unavailable",
          },
          500,
        );
      }
    }

    // 3. Pairing flow: phone scans QR / enters 6-digit code to approve
    if (url.pathname === "/api/pairing/approve" && request.method === "POST") {
      let body: {
        code?: string;
        deviceName?: string;
        deviceModel?: string;
        phoneId?: string;
      };
      try {
        body = (await request.json()) as {
          code?: string;
          deviceName?: string;
          deviceModel?: string;
          phoneId?: string;
        };
      } catch {
        return jsonResponse(request, { ok: false, reason: "invalid_json" }, 400);
      }
      const code = (body.code ?? "").trim().toUpperCase();
      if (!PAIR_CODE_RE.test(code)) {
        return jsonResponse(request, { ok: false, reason: "invalid_code" }, 400);
      }
      const deviceName = sanitizeLabel(body.deviceName, 64) ?? "Android";
      const deviceModel = sanitizeLabel(body.deviceModel, 64) ?? "";
      const phoneId = sanitizeLabel(body.phoneId, 64);

      const stub = env.PAIRING_GRANT.getByName(code, DO_LOCATION_HINT);
      const res = await stub.approve(deviceName, deviceModel, phoneId);
      if (!res.ok || !res.roomId) {
        return jsonResponse(request, res, 404);
      }

      const roomStub = env.SIGNALING_ROOM.getByName(res.roomId, DO_LOCATION_HINT);
      const pairing = await roomStub.commitPairing({
        roomId: res.roomId,
        browserId: res.browserId,
        browserLabel: res.browserLabel,
        phoneId,
        phoneName: deviceName,
        phoneModel: deviceModel,
      });
      await stub.setPairEpoch(pairing.pairEpoch);

      return jsonResponse(request, {
        ok: true,
        roomId: res.roomId,
        pairEpoch: pairing.pairEpoch,
        browserId: pairing.browserId,
        browserLabel: pairing.browserLabel,
      });
    }

    // 4. Pairing flow: web polls status until phone approves
    if (url.pathname === "/api/pairing/poll" && request.method === "GET") {
      const code = (url.searchParams.get("code") ?? "").trim().toUpperCase();
      if (!PAIR_CODE_RE.test(code)) {
        return jsonResponse(request, { status: "invalid" }, 400);
      }
      const stub = env.PAIRING_GRANT.getByName(code, DO_LOCATION_HINT);
      const state = await stub.poll();
      if (!state) {
        return jsonResponse(request, { status: "expired" }, 404);
      }
      return jsonResponse(request, state);
    }

    // 5. WebSocket Signaling Room (Durable Object per roomId)
    const socketPrefix = url.pathname.startsWith(WAKE_SOCKET_PREFIX)
      ? WAKE_SOCKET_PREFIX : "/ws/room/";
    if (url.pathname.startsWith(socketPrefix)) {
      let roomId = "";
      try {
        roomId = decodeURIComponent(
          url.pathname.slice(socketPrefix.length),
        ).trim();
      } catch {
        return jsonResponse(
          request,
          { error: "INVALID_ROOM_ID", message: "Invalid roomId encoding" },
          400,
        );
      }
      if (!isValidRoomId(roomId)) {
        return jsonResponse(
          request,
          { error: "INVALID_ROOM_ID", message: "Invalid roomId format" },
          400,
        );
      }
      const stub = env.SIGNALING_ROOM.getByName(roomId, DO_LOCATION_HINT);
      const forwardUrl = new URL(request.url);
      forwardUrl.searchParams.set("roomId", roomId);
      return stub.fetch(new Request(forwardUrl.toString(), request));
    }

    // 6. Static frontend assets (Vite SPA)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
