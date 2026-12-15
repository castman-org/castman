import test from "node:test";
import assert from "node:assert/strict";
import { VideoHealth } from "../src/core/videoHealth.ts";

test("distinguishes receive progress from rendering and logs recovery once", () => {
  const h = new VideoHealth(0);
  assert.equal(h.draw(100)?.event, "first draw");
  h.receive(4000, true);
  const gap = h.sample(4100);
  assert.equal(gap?.receiveAgeMs, 100);
  assert.equal(gap?.gaps, 1);
  assert.equal(gap?.event, "draw quiet");
  assert.equal(h.sample(5100), undefined);
  assert.equal(h.draw(5200)?.waitMs, 5100);
  assert.equal(h.draw(5300), undefined);
  assert.equal(h.sample(65200)?.rendered, 1);
});

test("detects draw gap even if browser timers were suspended", () => {
  const h = new VideoHealth(0);
  h.draw(10);
  assert.equal(h.draw(5010)?.event, "draw resumed");
});

test("records only the first draw after a recovery request", () => {
  const h = new VideoHealth(0);
  h.draw(50);
  h.recovering("channels ready", 100);
  assert.equal(h.draw(230)?.recoveryMs, 130);
  assert.equal(h.draw(250), undefined);
});
