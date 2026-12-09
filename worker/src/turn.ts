import {
  DEFAULT_STUN_URLS,
  type IceServerEntry,
  type IceServersResponse,
} from "@niocast/shared";
import type { Env } from "./env.ts";

const DEFAULT_TURN_TTL_SECONDS = 21_600; // 6 hours
const CLOUDFLARE_TURN_TIMEOUT_MS = 6_000;

/**
 * Constant-time string comparison using Web Crypto SHA-256 + timingSafeEqual.
 */
export async function verifyPasscode(
  provided: string | null | undefined,
  expected: string | undefined,
): Promise<boolean> {
  if (!expected || expected.trim() === "") {
    return true;
  }
  if (!provided) {
    return false;
  }
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function parseUrlList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function isStunUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.startsWith("stun:") || lower.startsWith("stuns:");
}

function resolveBaseStunUrls(customStunUrls?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of [...parseUrlList(customStunUrls), ...DEFAULT_STUN_URLS]) {
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Generates coturn-compatible HMAC-SHA1 ephemeral TURN REST API credentials
 * (`use-auth-secret` in turnserver.conf).
 */
export async function generateHmacTurnCredentials(
  secret: string,
  customIdentifier: string,
  ttlSeconds = DEFAULT_TURN_TTL_SECONDS,
  nowMs = Date.now(),
): Promise<{ username: string; credential: string }> {
  const expiryEpoch = Math.floor(nowMs / 1000) + ttlSeconds;
  const safeId =
    customIdentifier.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 48) || "cast";
  const username = `${expiryEpoch}:${safeId}`;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(username));
  return {
    username,
    credential: bytesToBase64(new Uint8Array(signature)),
  };
}

/**
 * Normalizes and merges STUN + TURN entries:
 * - Domestic Mainland China STUN servers come first, followed by Cloudflare STUN fallback
 * - Deduplicates any STUN URLs returned inline by TURN providers
 * - Keeps TURN entries in priority order with their credentials intact
 */
function mergeStunAndTurnEntries(
  baseStunUrls: string[],
  providerEntries: IceServerEntry[],
): IceServerEntry[] {
  const stunSet = new Set<string>(baseStunUrls);
  const turnEntries: IceServerEntry[] = [];

  for (const entry of providerEntries) {
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    const nonStunUrls: string[] = [];
    for (const u of rawUrls) {
      const clean = u.trim();
      if (!clean) continue;
      if (isStunUrl(clean)) {
        stunSet.add(clean);
      } else {
        nonStunUrls.push(clean);
      }
    }
    if (nonStunUrls.length > 0) {
      turnEntries.push({
        ...entry,
        urls: nonStunUrls,
      });
    }
  }

  return [{ urls: Array.from(stunSet) }, ...turnEntries];
}

async function fetchCloudflareTurnEntries(
  keyId: string,
  apiToken: string,
  customIdentifier: string,
  fetchImpl: typeof fetch,
): Promise<IceServerEntry[] | null> {
  const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
    keyId,
  )}/credentials/generate-ice-servers`;

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    CLOUDFLARE_TURN_TIMEOUT_MS,
  );

  try {
    const resp = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ttl: DEFAULT_TURN_TTL_SECONDS,
        customIdentifier: customIdentifier.slice(0, 64),
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "cloudflare_turn_error",
          status: resp.status,
        }),
      );
      return null;
    }

    const data = (await resp.json()) as {
      iceServers?: IceServerEntry | IceServerEntry[];
    };
    const list = Array.isArray(data.iceServers)
      ? data.iceServers
      : data.iceServers
        ? [data.iceServers]
        : [];
    return list.length > 0 ? list : null;
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "cloudflare_turn_fetch_failed",
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Generates short-lived TURN + STUN ICE configuration optimized for Mainland China:
 * - Always includes Mainland China reachable STUN servers + Cloudflare STUN fallback
 * - Prioritizes CUSTOM_TURN_URL (static or HMAC dynamic secret) ahead of Cloudflare TURN
 *   and returns both when both are configured so ICE picks the lowest-RTT path
 * - Bounds upstream Cloudflare TURN API calls with a timeout and degrades gracefully
 */
export async function resolveIceServers(
  env: Pick<
    Env,
    | "TURN_KEY_ID"
    | "TURN_KEY_API_TOKEN"
    | "CUSTOM_STUN_URLS"
    | "CUSTOM_TURN_URL"
    | "CUSTOM_TURN_USERNAME"
    | "CUSTOM_TURN_CREDENTIAL"
    | "CUSTOM_TURN_SECRET"
  >,
  customIdentifier: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IceServersResponse> {
  const baseStunUrls = resolveBaseStunUrls(env.CUSTOM_STUN_URLS);

  const customUrls = parseUrlList(env.CUSTOM_TURN_URL);
  let customTurnEntry: IceServerEntry | null = null;
  if (customUrls.length > 0) {
    const secret = env.CUSTOM_TURN_SECRET?.trim();
    if (secret) {
      const dynamicCreds = await generateHmacTurnCredentials(
        secret,
        customIdentifier,
        DEFAULT_TURN_TTL_SECONDS,
      );
      customTurnEntry = {
        urls: customUrls,
        username: dynamicCreds.username,
        credential: dynamicCreds.credential,
      };
    } else {
      customTurnEntry = {
        urls: customUrls,
        ...(env.CUSTOM_TURN_USERNAME
          ? { username: env.CUSTOM_TURN_USERNAME }
          : {}),
        ...(env.CUSTOM_TURN_CREDENTIAL
          ? { credential: env.CUSTOM_TURN_CREDENTIAL }
          : {}),
      };
    }
  }

  const keyId = env.TURN_KEY_ID?.trim();
  const apiToken = env.TURN_KEY_API_TOKEN?.trim();
  const cfEntries =
    keyId && apiToken
      ? await fetchCloudflareTurnEntries(
          keyId,
          apiToken,
          customIdentifier,
          fetchImpl,
        )
      : null;

  if (customTurnEntry && cfEntries) {
    return {
      iceServers: mergeStunAndTurnEntries(baseStunUrls, [
        customTurnEntry,
        ...cfEntries,
      ]),
      hasTurn: true,
      provider: "hybrid-turn",
      ttl: DEFAULT_TURN_TTL_SECONDS,
    };
  }

  if (customTurnEntry) {
    return {
      iceServers: mergeStunAndTurnEntries(baseStunUrls, [customTurnEntry]),
      hasTurn: true,
      provider: "custom-turn",
      ttl: DEFAULT_TURN_TTL_SECONDS,
    };
  }

  if (cfEntries) {
    return {
      iceServers: mergeStunAndTurnEntries(baseStunUrls, cfEntries),
      hasTurn: true,
      provider: "cloudflare-turn",
      ttl: DEFAULT_TURN_TTL_SECONDS,
    };
  }

  return {
    iceServers: [{ urls: baseStunUrls }],
    hasTurn: false,
    provider: "stun-only",
  };
}
