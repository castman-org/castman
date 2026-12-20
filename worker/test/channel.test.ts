import test from "node:test";
import assert from "node:assert/strict";
import { channelMatches } from "../src/channel.ts";

test("pairing and signaling fail closed on mixed or duplicate channels", () => {
  for (const path of ["/api/pairing/start", "/api/pairing/approve", "/ws/room/test", "/ws/wake/test"]) {
    const url = new URL(path, "https://preview.castman.org");
    assert.equal(channelMatches(url, true), false);
    assert.equal(channelMatches(url, false), true);
    url.searchParams.set("channel", "preview");
    assert.equal(channelMatches(url, true), true);
    assert.equal(channelMatches(url, false), false);
    url.searchParams.append("channel", "stable");
    assert.equal(channelMatches(url, true), false);
    assert.equal(channelMatches(url, false), false);
  }
});
