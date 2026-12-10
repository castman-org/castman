import assert from "node:assert/strict";
import test from "node:test";
import { verifyPasscode } from "../src/auth.ts";

test("verifyPasscode allows access when unset or blank", async () => {
  assert.equal(await verifyPasscode(null, undefined), true);
  assert.equal(await verifyPasscode(undefined, ""), true);
  assert.equal(await verifyPasscode("", "   "), true);
});

test("verifyPasscode enforces constant-time exact match when configured", async () => {
  assert.equal(await verifyPasscode("secret123", "secret123"), true);
  assert.equal(await verifyPasscode("蔚来口令-2026", "蔚来口令-2026"), true);
  assert.equal(await verifyPasscode("secret124", "secret123"), false);
  assert.equal(await verifyPasscode("wrong", "secret123"), false);
  assert.equal(await verifyPasscode("", "secret123"), false);
  assert.equal(await verifyPasscode(null, "secret123"), false);
  assert.equal(await verifyPasscode(undefined, "secret123"), false);
});
