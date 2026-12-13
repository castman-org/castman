import test from "node:test";
import assert from "node:assert/strict";
import { StaticContentProbe } from "../src/core/staticContent.ts";

test("only the window with five seconds of matching samples reduces its live rate", () => {
  const still = new StaticContentProbe();
  const motion = new StaticContentProbe();
  const tile = new Uint8ClampedArray(4096);
  for (let i = 0; i <= 10; ++i) {
    still.compare(i * 500, tile);
    motion.compare(i * 500, new Uint8ClampedArray(4096).fill(i * 12));
    assert.equal(still.idle, i === 10);
    assert.equal(motion.idle, false);
  }
  still.compare(5500, new Uint8ClampedArray(4096).fill(100));
  assert.equal(still.idle, false);
});

test("stale samples, input and failed pixel reads never hold the reduced rate", () => {
  const probe = new StaticContentProbe();
  const tile = new Uint8ClampedArray(4096);
  probe.compare(0, tile);
  probe.compare(10000, tile);
  assert.equal(probe.idle, false);
  for (let i = 1; i <= 10; ++i) probe.compare(10000 + i * 500, tile);
  assert.equal(probe.idle, true);
  probe.reset();
  assert.equal(probe.idle, false);
  for (let i = 0; i <= 10; ++i) probe.compare(20000 + i * 500, tile);
  assert.equal(probe.idle, true);
  probe.observe(26000, {} as CanvasImageSource);
  assert.equal(probe.idle, false);
});
