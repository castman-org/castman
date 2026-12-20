import { acceptsChannel, channelUrl } from "../src/core/channel.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { highestCommon, protocolLabel, selectOfferProtocol, webProtocol } from "../src/core/wireNegotiation.ts";

test("highest mutual version is independent of order and enforces the four-bit domain", () => {
  assert.equal(highestCommon([3, 1, 2], [2, 1, 4]), 2);
  for (const remote of [null, [], [0, 1], [1, 16], [1.5], [2]]) {
    assert.equal(highestCommon([1], remote), null);
  }
});

test("diagnostics distinguish pending, legacy and current sessions", () => {
  assert.equal(protocolLabel(null), "待协商");
  assert.equal(protocolLabel(selectOfferProtocol(undefined)), "v1 · 兼容模式");
  assert.equal(protocolLabel(selectOfferProtocol({ versions: [1], selected: 1 })), "v1");
});

test("web wire negotiation matches cross-language protocol-contract.json", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../../shared/protocol-contract.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(contract.releaseChannels, ["stable", "preview"]);
  assert.equal(acceptsChannel(undefined, "preview"), false);
  assert.equal(acceptsChannel("stable", "preview"), false);
  assert.equal(acceptsChannel("preview", "preview"), true);
  assert.equal(acceptsChannel(null), false);
  assert.equal(selectOfferProtocol({ versions: [1], selected: 1, channel: "preview" }), null);
  assert.deepEqual(webProtocol.versions, [contract.wireVersion]);
  assert.deepEqual(webProtocol.capabilities, contract.capabilities);
  for (const c of contract.negotiation.highestCommonCases) {
    assert.equal(highestCommon(c.local, c.remote), c.expected);
  }
});

test("preview channel accompanies start, poll, unpair and health probes", () => {
  for (const path of ["/api/pairing/start", "/api/pairing/poll?code=123456", "/api/room/abcdef/unpair", "/api/room/abcdef/health"]) {
    const url = new URL(channelUrl(path, "preview"), "https://preview.castman.org");
    assert.equal(url.searchParams.get("channel"), "preview");
    if (path.includes("poll")) assert.equal(url.searchParams.get("code"), "123456");
    assert.equal(channelUrl(path, "stable"), path);
  }
});
