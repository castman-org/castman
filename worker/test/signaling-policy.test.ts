import assert from "node:assert/strict";
import test from "node:test";
import {
  isSameClientReconnect,
  shouldNotifyPeerLeft,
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

test("shouldNotifyPeerLeft suppresses peerLeft when same role still has an active socket", () => {
  assert.equal(
    shouldNotifyPeerLeft("phone", [
      { role: "web", clientId: "w1" },
      { role: "phone" },
    ]),
    false,
  );
  assert.equal(
    shouldNotifyPeerLeft("phone", [{ role: "web", clientId: "w1" }]),
    true,
  );
  assert.equal(
    shouldNotifyPeerLeft("web", [
      { role: "web", clientId: "w1" },
      { role: "phone" },
    ]),
    false,
  );
  assert.equal(shouldNotifyPeerLeft("web", [{ role: "phone" }]), true);
});
