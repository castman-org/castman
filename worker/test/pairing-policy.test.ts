import assert from "node:assert/strict";
import test from "node:test";
import { resolvePairingRoomId, sanitizeLabel } from "../src/pairing-policy.ts";

test("resolvePairingRoomId generates a new roomId when none is requested", () => {
  let calls = 0;
  const gen = () => `room_generated_${++calls}`;

  assert.deepEqual(resolvePairingRoomId(undefined, gen), {
    ok: true,
    roomId: "room_generated_1",
    reused: false,
  });
  assert.deepEqual(resolvePairingRoomId(null, gen), {
    ok: true,
    roomId: "room_generated_2",
    reused: false,
  });
  assert.deepEqual(resolvePairingRoomId("   ", gen), {
    ok: true,
    roomId: "room_generated_3",
    reused: false,
  });
});

test("resolvePairingRoomId reuses valid requested roomId without generating a new one", () => {
  let called = false;
  const gen = () => {
    called = true;
    return "room_should_not_be_used";
  };

  assert.deepEqual(resolvePairingRoomId("  room_a1b2c3d4e5f60708  ", gen), {
    ok: true,
    roomId: "room_a1b2c3d4e5f60708",
    reused: true,
  });
  assert.deepEqual(resolvePairingRoomId("mycar-2026_A", gen), {
    ok: true,
    roomId: "mycar-2026_A",
    reused: true,
  });
  assert.equal(called, false);
});

test("resolvePairingRoomId rejects malformed or non-string roomIds as INVALID_ROOM_ID", () => {
  const gen = () => "room_unused";

  for (const invalid of ["abc", "bad room", "房间号123", "a".repeat(65), 12345, {}]) {
    const res = resolvePairingRoomId(invalid, gen);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, "INVALID_ROOM_ID");
    }
  }
});

test("sanitizeLabel strips control characters, trims whitespace, and enforces max length", () => {
  assert.equal(sanitizeLabel(undefined), undefined);
  assert.equal(sanitizeLabel(123), undefined);
  assert.equal(sanitizeLabel("  \u0000\n\t "), undefined);
  assert.equal(sanitizeLabel("  蔚来 ES8\u0007 · 我的车  "), "蔚来 ES8 · 我的车");
  assert.equal(sanitizeLabel("a".repeat(80), 16), "a".repeat(16));
});
