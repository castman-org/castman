import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STUN_URLS, type IceServersResponse } from "@niocast/shared";
import {
  buildDefaultStunFallback,
  IceServerCache,
  MAX_ICE_CACHE_TTL_MS,
  STUN_FALLBACK_CACHE_TTL_MS,
} from "../src/core/iceCache.ts";

function makeTurnResponse(tag: string, ttl = 21_600): IceServersResponse {
  return {
    iceServers: [
      { urls: [...DEFAULT_STUN_URLS] },
      {
        urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
        username: `u_${tag}`,
        credential: `p_${tag}`,
      },
    ],
    hasTurn: true,
    provider: "cloudflare-turn",
    ttl,
  };
}

test("buildDefaultStunFallback uses domestic STUNs + CF STUN and excludes Google STUN", () => {
  const fb = buildDefaultStunFallback();
  assert.equal(fb.hasTurn, false);
  assert.equal(fb.provider, "stun-only");
  const urls = fb.iceServers[0].urls as string[];
  assert.deepEqual(urls, [...DEFAULT_STUN_URLS]);
  assert.equal(urls.some((u) => u.includes("google.com")), false);
  assert.equal(urls.includes("stun:stun.cloudflare.com:3478"), true);
});

test("IceServerCache deduplicates concurrent prefetch/getOrFetch and serves warm hits without refetching", async () => {
  let now = 1_000_000;
  let fetchCount = 0;
  let resolveFetch!: (val: IceServersResponse) => void;

  const cache = new IceServerCache(
    () => {
      fetchCount++;
      return new Promise<IceServersResponse>((resolve) => {
        resolveFetch = resolve;
      });
    },
    () => now,
  );

  cache.prefetch("room_a");
  const p1 = cache.getOrFetch("room_a");
  const p2 = cache.getOrFetch("room_a");
  assert.equal(fetchCount, 1);

  resolveFetch(makeTurnResponse("v1"));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.iceServers[1].username, "u_v1");
  assert.equal(r2.iceServers[1].username, "u_v1");

  // Warm hit within TTL does not trigger another fetch
  now += 60_000;
  const r3 = await cache.getOrFetch("room_a");
  assert.equal(fetchCount, 1);
  assert.equal(r3.iceServers[1].username, "u_v1");
});

test("IceServerCache performs soft background refresh and preserves grace TURN cache on timeout", async () => {
  let now = 1_000_000;
  let fetchCount = 0;
  let shouldHang = false;

  const cache = new IceServerCache(
    async () => {
      fetchCount++;
      if (shouldHang) {
        await new Promise((r) => setTimeout(r, 200));
      }
      return makeTurnResponse(`v${fetchCount}`, 21_600);
    },
    () => now,
  );

  const first = await cache.getOrFetch("room_b");
  assert.equal(first.iceServers[1].username, "u_v1");
  assert.equal(fetchCount, 1);

  // Move past soft refresh (60% of 4h = 2.4h) but before 4h expiry:
  // returns v1 immediately while refreshing to v2 in background
  now += Math.floor(MAX_ICE_CACHE_TTL_MS * 0.7);
  const softHit = await cache.getOrFetch("room_b");
  assert.equal(softHit.iceServers[1].username, "u_v1");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 2);
  assert.equal(cache.peek("room_b")?.iceServers[1].username, "u_v2");

  // Move past 4h usable expiry (but still within 95% of 6h = 5.7h hard grace window)
  // and simulate slow cross-border fetch timeout -> reuses grace TURN instead of degrading to STUN-only
  now += MAX_ICE_CACHE_TTL_MS + 60_000;
  shouldHang = true;
  const graceHit = await cache.getOrFetch("room_b", { waitTimeoutMs: 25 });
  assert.equal(graceHit.hasTurn, true);
  assert.equal(graceHit.iceServers[1].username, "u_v2");
});

test("IceServerCache falls back quickly to domestic STUN on cold timeout and invalidates cleanly", async () => {
  let now = 1_000_000;
  let mode: "fail" | "ok" = "fail";

  const cache = new IceServerCache(
    async () => {
      if (mode === "fail") {
        throw new Error("network_down");
      }
      return makeTurnResponse("recovered");
    },
    () => now,
  );

  const fb = await cache.getOrFetch("room_c");
  assert.equal(fb.hasTurn, false);
  assert.equal(fb.provider, "stun-only");

  // Recovery after short STUN fallback window or forceRefresh
  mode = "ok";
  now += STUN_FALLBACK_CACHE_TTL_MS + 1;
  const recovered = await cache.getOrFetch("room_c");
  assert.equal(recovered.hasTurn, true);
  assert.equal(recovered.iceServers[1].username, "u_recovered");

  cache.invalidate();
  assert.equal(cache.peek("room_c"), null);
});
