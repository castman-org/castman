import assert from "node:assert/strict";
import test from "node:test";
import { isLegacyPhone, reminderDue, migrationDelay } from "../src/core/legacyMigration.ts";

test("only matching legacy release pairs trigger migration", () => {
  assert.ok(isLegacyPhone("1.0.54", 154));
  assert.ok(isLegacyPhone("1.0.55", 155));
  assert.ok(!isLegacyPhone("1.0.0", 1));
  assert.ok(!isLegacyPhone("1.0.54", 55));
  assert.ok(!isLegacyPhone("2.0.0", 154));
  assert.ok(!isLegacyPhone("1.0.56", 156));
  assert.ok(!isLegacyPhone());
});

test("dismissal expires at 24 hours and invalid timestamps recover", () => {
  const time = Date.now();
  assert.ok(!reminderDue(time, time + migrationDelay - 1));
  assert.ok(reminderDue(time, time + 86_400_000));
  assert.ok(reminderDue(NaN, time));
  assert.ok(reminderDue(time + 1, time));
});
