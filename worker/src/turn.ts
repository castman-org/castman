import type { IceServerEntry, IceServersResponse } from "@niocast/shared";
import type { Env } from "./env.ts";

const DEFAULT_STUN_SERVERS: IceServerEntry[] = [
  {
    urls: [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
    ],
  },
];

const DEFAULT_TURN_TTL_SECONDS = 21_600; // 6 hours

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

/**
 * Generates short-lived Cloudflare Realtime TURN credentials so phone and
 * car head-unit can connect across public internet / AP client isolation /
 * symmetric carrier NAT via UDP 3478/443 or TLS TCP 443.
 */
export async function resolveIceServers(
  env: Pick<
    Env,
    | "TURN_KEY_ID"
    | "TURN_KEY_API_TOKEN"
    | "CUSTOM_TURN_URL"
    | "CUSTOM_TURN_USERNAME"
    | "CUSTOM_TURN_CREDENTIAL"
  >,
  customIdentifier: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IceServersResponse> {
  const keyId = env.TURN_KEY_ID?.trim();
  const apiToken = env.TURN_KEY_API_TOKEN?.trim();

  if (keyId && apiToken) {
    const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
      keyId,
    )}/credentials/generate-ice-servers`;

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
    });

    if (resp.ok) {
      const data = (await resp.json()) as {
        iceServers?: IceServerEntry | IceServerEntry[];
      };
      const list = Array.isArray(data.iceServers)
        ? data.iceServers
        : data.iceServers
          ? [data.iceServers]
          : [];
      if (list.length > 0) {
        return {
          iceServers: list,
          hasTurn: true,
          provider: "cloudflare-turn",
          ttl: DEFAULT_TURN_TTL_SECONDS,
        };
      }
    } else {
      console.error(
        JSON.stringify({
          level: "error",
          event: "cloudflare_turn_error",
          status: resp.status,
        }),
      );
    }
  }

  const customUrl = env.CUSTOM_TURN_URL?.trim();
  if (customUrl) {
    const urls = customUrl
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const turnEntry: IceServerEntry = {
      urls,
      ...(env.CUSTOM_TURN_USERNAME ? { username: env.CUSTOM_TURN_USERNAME } : {}),
      ...(env.CUSTOM_TURN_CREDENTIAL
        ? { credential: env.CUSTOM_TURN_CREDENTIAL }
        : {}),
    };
    return {
      iceServers: [...DEFAULT_STUN_SERVERS, turnEntry],
      hasTurn: true,
      provider: "custom-turn",
    };
  }

  return {
    iceServers: DEFAULT_STUN_SERVERS,
    hasTurn: false,
    provider: "stun-only",
  };
}
