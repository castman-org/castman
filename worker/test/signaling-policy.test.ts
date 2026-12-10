import assert from "node:assert/strict";
import test from "node:test";
import {
  isRelayableSignalingMessage,
  isSameClientReconnect,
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
