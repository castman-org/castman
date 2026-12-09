import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STUN_URLS } from "@niocast/shared";
import {
  generateHmacTurnCredentials,
  resolveIceServers,
  verifyPasscode,
} from "../src/turn.ts";

test("verifyPasscode allows access when unset and enforces constant-time match when set", async () => {
  assert.equal(await verifyPasscode(null, undefined), true);
  assert.equal(await verifyPasscode("", ""), true);
  assert.equal(await verifyPasscode("secret123", "secret123"), true);
  assert.equal(await verifyPasscode("wrong", "secret123"), false);
  assert.equal(await verifyPasscode(null, "secret123"), false);
});

test("resolveIceServers merges Mainland China STUNs + deduplicated CF STUN ahead of Cloudflare TURN", async () => {
  let calledUrl = "";
  let calledAuth = "";
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calledUrl = String(input);
    const headers = init?.headers as Record<string, string>;
    calledAuth = headers.Authorization;
    // Matches Cloudflare Calls real response shape (single object mixing stun + turn)
    return Response.json({
      iceServers: {
        urls: [
          "stun:stun.cloudflare.com:3478",
          "turn:turn.cloudflare.com:3478?transport=udp",
          "turns:turn.cloudflare.com:443?transport=tcp",
        ],
        username: "cf_user",
        credential: "cf_cred",
      },
    });
  }) as typeof fetch;

  const res = await resolveIceServers(
    { TURN_KEY_ID: "key_123", TURN_KEY_API_TOKEN: "tok_abc" },
    "cast:room1",
    mockFetch,
  );

  assert.equal(
    calledUrl,
    "https://rtc.live.cloudflare.com/v1/turn/keys/key_123/credentials/generate-ice-servers",
  );
  assert.equal(calledAuth, "Bearer tok_abc");
  assert.equal(res.hasTurn, true);
  assert.equal(res.provider, "cloudflare-turn");
  assert.equal(res.iceServers.length, 2);

  const stunUrls = res.iceServers[0].urls as string[];
  assert.deepEqual(stunUrls, [...DEFAULT_STUN_URLS]);
  assert.equal(
    stunUrls.some((u) => u.includes("google.com")),
    false,
  );
  assert.equal(
    stunUrls.filter((u) => u === "stun:stun.cloudflare.com:3478").length,
    1,
  );

  const turnEntry = res.iceServers[1];
  assert.deepEqual(turnEntry.urls, [
    "turn:turn.cloudflare.com:3478?transport=udp",
    "turns:turn.cloudflare.com:443?transport=tcp",
  ]);
  assert.equal(turnEntry.username, "cf_user");
  assert.equal(turnEntry.credential, "cf_cred");
});

test("resolveIceServers prioritizes CUSTOM_TURN ahead of Cloudflare TURN in hybrid mode and supports HMAC secret", async () => {
  const mockFetch = (async () =>
    Response.json({
      iceServers: [
        { urls: ["stun:stun.cloudflare.com:3478"] },
        {
          urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
          username: "cf_u",
          credential: "cf_p",
        },
      ],
    })) as unknown as typeof fetch;

  const res = await resolveIceServers(
    {
      TURN_KEY_ID: "key_123",
      TURN_KEY_API_TOKEN: "tok_abc",
      CUSTOM_TURN_URL: "turn:cn-turn.example:3478,turns:cn-turn.example:5349",
      CUSTOM_TURN_SECRET: "super-secret-key",
    },
    "cast:room_cn",
    mockFetch,
  );

  assert.equal(res.hasTurn, true);
  assert.equal(res.provider, "hybrid-turn");
  assert.equal(res.iceServers.length, 3);
  assert.deepEqual(res.iceServers[1].urls, [
    "turn:cn-turn.example:3478",
    "turns:cn-turn.example:5349",
  ]);
  assert.match(res.iceServers[1].username ?? "", /^\d+:cast:room_cn$/);
  assert.ok((res.iceServers[1].credential ?? "").length > 10);
  assert.deepEqual(res.iceServers[2].urls, [
    "turn:turn.cloudflare.com:3478?transport=udp",
  ]);
});

test("generateHmacTurnCredentials produces deterministic RFC/coturn HMAC-SHA1 credentials", async () => {
  const credsA = await generateHmacTurnCredentials(
    "my-secret",
    "cast:car1",
    3600,
    1_700_000_000_000,
  );
  const credsB = await generateHmacTurnCredentials(
    "my-secret",
    "cast:car1",
    3600,
    1_700_000_000_000,
  );
  assert.equal(credsA.username, "1700003600:cast:car1");
  assert.equal(credsA.credential, credsB.credential);
  assert.match(credsA.credential, /^[A-Za-z0-9+/]+=*$/);
});

test("resolveIceServers degrades gracefully on Cloudflare fetch error, custom TURN, and STUN-only", async () => {
  const failingFetch = (async () => {
    throw new Error("network_timeout");
  }) as unknown as typeof fetch;

  const degraded = await resolveIceServers(
    { TURN_KEY_ID: "key_123", TURN_KEY_API_TOKEN: "tok_abc" },
    "cast:room_err",
    failingFetch,
  );
  assert.equal(degraded.hasTurn, false);
  assert.equal(degraded.provider, "stun-only");
  assert.deepEqual(degraded.iceServers[0].urls, [...DEFAULT_STUN_URLS]);

  const custom = await resolveIceServers(
    {
      CUSTOM_TURN_URL: "turn:my.turn.example:3478,turns:my.turn.example:443",
      CUSTOM_TURN_USERNAME: "u1",
      CUSTOM_TURN_CREDENTIAL: "p1",
    },
    "cast:room2",
  );
  assert.equal(custom.hasTurn, true);
  assert.equal(custom.provider, "custom-turn");
  assert.equal(custom.iceServers.length, 2);

  const stunOnly = await resolveIceServers({}, "cast:room3");
  assert.equal(stunOnly.hasTurn, false);
  assert.equal(stunOnly.provider, "stun-only");
  assert.equal(stunOnly.iceServers.length, 1);
  assert.deepEqual(stunOnly.iceServers[0].urls, [...DEFAULT_STUN_URLS]);
});
