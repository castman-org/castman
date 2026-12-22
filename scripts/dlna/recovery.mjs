// Run with the local Vite server on :5173. No Android device or account required.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const segment = execFileSync("ffmpeg", [
  "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
  "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1", "-c:v", "libx264",
  "-preset", "ultrafast", "-c:a", "aac", "-f", "mpegts", "pipe:1",
]);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 720, height: 480 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/player-test", async route => {
    const html = await (await page.request.get("http://127.0.0.1:5173/")).text();
    await route.fulfill({ contentType: "text/html", body: html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "") });
  });
  await page.goto("http://127.0.0.1:5173/player-test");
  const result = await page.evaluate(async base64 => {
    const { createDlnaStageController } = await import("/src/dlna/dlnaPlayer.ts");
    const { WebRtcManager } = await import("/src/core/webrtc.ts");
    const stage = document.querySelector("#dlna-stage");
    document.body.replaceChildren(stage);
    stage.style.display = "block";
    const player = createDlnaStageController(stage);
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    function connect(capabilities) {
      const channel = {
        label: "nc.dlna", readyState: "open", sent: [],
        close() { this.readyState = "closed"; },
        send(message) {
          this.sent.push(message);
          if (message.startsWith("seg ")) {
            queueMicrotask(() => {
              this.receive(bytes.slice().buffer);
              this.receive("seg-end " + message.slice(4) + " " + bytes.length + " 206");
            });
          }
        },
        receive(data) { return this.onmessage?.({ data }); },
      };
      const manager = Object.assign(Object.create(WebRtcManager.prototype), {
        answerSent: true, negotiation: { protocol: { capabilities } },
        callbacks: { onDlnaChannel: dc => player.attachChannel(dc) },
      });
      manager.attachDataChannel(channel);
      return channel;
    }
    const unsupported = connect([]);
    const first = connect(["dlna_video"]);
    await first.receive("seek 50");
    await first.receive("seek 105");
    await first.receive('hls {"durations":[100,100]}');
    const seek = document.querySelector("#dlna-seek").value;
    await first.receive("hls-end 9");
    const broken = connect(["dlna_video"]);
    await broken.receive("hls-end 9");
    const failed = connect(["dlna_video"]);
    const decoder = window.VideoDecoder;
    try {
      window.VideoDecoder = class { constructor() { throw Error("decoder unavailable"); } };
      await failed.receive("play");
      await failed.receive('hls {"durations":[1]}');
      if (failed.readyState !== "closed") throw Error("decoder setup failure left a channel open");
    } finally {
      window.VideoDecoder = decoder;
    }
    const next = connect(["dlna_video"]);
    await next.receive("play");
    await next.receive("hls " + JSON.stringify({ durations: Array(35).fill(1) }));
    return [unsupported.readyState, seek, first.readyState, broken.sent, broken.readyState, next.sent[1]];
  }, segment.toString("base64"));
  assert.deepEqual(result, ["closed", "105", "closed", ["hello 1", "state STOPPED 0 0"], "closed", "state TRANSITIONING 0 35"]);
  const cdp = await page.context().newCDPSession(page);
  const samples = [];
  for (const target of [8, 30]) {
    await page.waitForFunction(t => {
      const m = JSON.parse(document.querySelector("#dlna-stage").dataset.metrics);
      return m.pos >= t && m.drawn > 0 && m.peak > 0;
    }, target, { timeout: 40000 });
    await cdp.send("HeapProfiler.collectGarbage");
    samples.push((await cdp.send("Runtime.getHeapUsage")).backingStorageSize);
  }
  console.log("Chrome backing storage bytes", samples, "segment bytes", segment.length);
  assert.ok(samples[1] - samples[0] < segment.length * 10, "Consumed HLS payloads retained");
  assert.deepEqual(errors, []);
  console.log("DLNA capability, early seek, recovery and HLS playback passed");
} finally {
  await browser.close();
}
