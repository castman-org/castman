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
  assert.deepEqual(webProtocol.versions, [contract.wireVersion]);
  assert.deepEqual(webProtocol.capabilities, contract.capabilities);
  for (const c of contract.negotiation.highestCommonCases) {
    assert.equal(highestCommon(c.local, c.remote), c.expected);
  }
});
