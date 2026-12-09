import assert from "node:assert/strict";
import test from "node:test";
import { resolveIceServers, verifyPasscode } from "../src/turn.ts";

test("verifyPasscode allows access when unset and enforces constant-time match when set", async () => {
  assert.equal(await verifyPasscode(null, undefined), true);
  assert.equal(await verifyPasscode("", ""), true);
  assert.equal(await verifyPasscode("secret123", "secret123"), true);
  assert.equal(await verifyPasscode("wrong", "secret123"), false);
  assert.equal(await verifyPasscode(null, "secret123"), false);
});

test("resolveIceServers calls Cloudflare TURN endpoint when credentials are provided", async () => {
  let calledUrl = "";
  let calledAuth = "";
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calledUrl = String(input);
    const headers = init?.headers as Record<string, string>;
    calledAuth = headers.Authorization;
    return Response.json({
      iceServers: [
        { urls: ["stun:stun.cloudflare.com:3478"] },
        {
          urls: [
            "turn:turn.cloudflare.com:3478?transport=udp",
            "turns:turn.cloudflare.com:443?transport=tcp",
          ],
          username: "cf_user",
          credential: "cf_cred",
        },
      ],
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
});

test("resolveIceServers falls back to custom TURN and STUN-only gracefully", async () => {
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
});
