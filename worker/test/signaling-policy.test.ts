import assert from "node:assert/strict";
import test from "node:test";
import {
  PENDING_CAST_TTL_MS,
  computePendingCastWindow,
  evaluatePhonePairingAccess,
  isPendingCastActive,
  isRelayableSignalingMessage,
  isSameClientReconnect,
  parsePairEpochParam,
  shouldNotifyPeerOffline,
} from "../src/signaling-policy.ts";

test("isSameClientReconnect allows seamless reconnect for identical web clientId", () => {
  assert.equal(
    isSameClientReconnect("web", "tab-abc", [
      { role: "web", clientId: "tab-abc" },
    ]),
    true,
  );
  assert.equal(
    isSameClientReconnect("web", "tab-xyz", [
      { role: "web", clientId: "tab-abc" },
    ]),
    false,
  );
  assert.equal(
    isSameClientReconnect("web", "", [{ role: "web", clientId: "tab-abc" }]),
    false,
  );
  assert.equal(
    isSameClientReconnect("phone", "phone-1", [
      { role: "phone", clientId: "phone-1" },
    ]),
    false,
  );
});

test("shouldNotifyPeerOffline suppresses peer.offline when same role still has an active socket", () => {
  assert.equal(
    shouldNotifyPeerOffline("phone", [
      { role: "web", clientId: "w1" },
      { role: "phone" },
    ]),
    false,
  );
  assert.equal(
    shouldNotifyPeerOffline("phone", [{ role: "web", clientId: "w1" }]),
    true,
  );
  assert.equal(
    shouldNotifyPeerOffline("web", [
      { role: "web", clientId: "w1" },
      { role: "phone" },
    ]),
    false,
  );
  assert.equal(shouldNotifyPeerOffline("web", [{ role: "phone" }]), true);
});

test("isRelayableSignalingMessage accepts only offer, answer, candidate, and command", () => {
  assert.equal(isRelayableSignalingMessage({ type: "offer" }), true);
  assert.equal(isRelayableSignalingMessage({ type: "answer" }), true);
  assert.equal(isRelayableSignalingMessage({ type: "candidate" }), true);
  assert.equal(isRelayableSignalingMessage({ type: "command" }), true);

  assert.equal(isRelayableSignalingMessage({ type: "ping" }), false);
  assert.equal(isRelayableSignalingMessage({ type: "pong" }), false);
  assert.equal(isRelayableSignalingMessage({ type: "session.joined" }), false);
  assert.equal(isRelayableSignalingMessage({ type: "host.occupied" }), false);
  assert.equal(isRelayableSignalingMessage({ type: "host.superseded" }), false);
  assert.equal(
    isRelayableSignalingMessage({ type: "web:takeover-request" }),
    false,
  );
  assert.equal(isRelayableSignalingMessage({ type: "signal" }), false);
  assert.equal(isRelayableSignalingMessage({ type: "cmd" }), false);
  assert.equal(isRelayableSignalingMessage(null), false);
});

test("parsePairEpochParam parses non-negative integer epochs and ignores invalid values", () => {
  assert.equal(parsePairEpochParam(null), null);
  assert.equal(parsePairEpochParam(""), null);
  assert.equal(parsePairEpochParam("   "), null);
  assert.equal(parsePairEpochParam("-1"), null);
  assert.equal(parsePairEpochParam("1.5"), null);
  assert.equal(parsePairEpochParam("abc"), null);
  assert.equal(parsePairEpochParam("0"), 0);
  assert.equal(parsePairEpochParam(" 3 "), 3);
});

test("evaluatePhonePairingAccess enforces pairing revocation and epoch matching while preserving legacy compatibility", () => {
  // Legacy phone client (no pairEpoch param) remains allowed
  assert.deepEqual(
    evaluatePhonePairingAccess({
      roomPaired: false,
      roomPairEpoch: 2,
      clientPairEpoch: null,
    }),
    { allowed: true },
  );

  // Pre-migration / uninitialized room (roomPairEpoch === 0) remains allowed
  assert.deepEqual(
    evaluatePhonePairingAccess({
      roomPaired: false,
      roomPairEpoch: 0,
      clientPairEpoch: 1,
    }),
    { allowed: true },
  );

  // Unpaired room rejects epoch-aware phone
  assert.deepEqual(
    evaluatePhonePairingAccess({
      roomPaired: false,
      roomPairEpoch: 2,
      clientPairEpoch: 1,
    }),
    { allowed: false, reason: "unpaired" },
  );

  // Stale epoch phone rejected after re-pairing
  assert.deepEqual(
    evaluatePhonePairingAccess({
      roomPaired: true,
      roomPairEpoch: 3,
      roomPairedPhoneId: "phone-new",
      clientPairEpoch: 1,
      clientPhoneId: "phone-old",
    }),
    { allowed: false, reason: "epoch_mismatch" },
  );

  // Different phoneId claiming matching epoch rejected
  assert.deepEqual(
    evaluatePhonePairingAccess({
      roomPaired: true,
      roomPairEpoch: 3,
      roomPairedPhoneId: "phone-new",
      clientPairEpoch: 3,
      clientPhoneId: "phone-imposter",
    }),
    { allowed: false, reason: "phone_mismatch" },
  );

  // Matching epoch and phoneId allowed
  assert.deepEqual(
    evaluatePhonePairingAccess({
      roomPaired: true,
      roomPairEpoch: 3,
      roomPairedPhoneId: "phone-new",
      clientPairEpoch: 3,
      clientPhoneId: "phone-new",
    }),
    { allowed: true },
  );
});

test("computePendingCastWindow and isPendingCastActive enforce TTL bounds", () => {
  const now = 1_700_000_000_000;
  const win = computePendingCastWindow(now);
  assert.equal(win.requestedAt, now);
  assert.equal(win.expiresAt, now + PENDING_CAST_TTL_MS);
  assert.equal(isPendingCastActive(win.expiresAt, now), true);
  assert.equal(isPendingCastActive(win.expiresAt, win.expiresAt - 1), true);
  assert.equal(isPendingCastActive(win.expiresAt, win.expiresAt), false);
  assert.equal(isPendingCastActive(null, now), false);
  assert.equal(isPendingCastActive(undefined, now), false);
});
