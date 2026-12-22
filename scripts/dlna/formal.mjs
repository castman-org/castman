import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const adb = (...args) =>
  execFileSync("adb", ["-e", ...args], { encoding: "utf8", timeout: 25_000 });
const shell = (cmd) => adb("shell", "-T", cmd);

const browser = await chromium.launch({
  channel: "chrome",
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--disable-features=WebRtcHideLocalIpsWithMdns",
  ],
});
const page = await browser.newPage({
  viewport: { width: 1440, height: 820 },
  colorScheme: "dark",
});
const origin = "http://127.0.0.1:5173";

let pageErrors = 0;
const consoleErrors = [];
const failedRequests = [];
page.on("pageerror", (err) => {
  pageErrors++;
  consoleErrors.push(`pageerror: ${err.message}`);
});
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});
page.on("requestfailed", (req) => {
  const err = req.failure()?.errorText || "unknown";
  if (err === "net::ERR_ABORTED") return;
  failedRequests.push(`${req.method()} ${req.url()} (${err})`);
});

await page.addInitScript(() => {
  window.testChannels = [];
  const Peer = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Peer {
    constructor(...args) {
      super(...args);
      const channels = [];
      window.testChannels.push(channels);
      this.addEventListener("datachannel", (e) => channels.push(e.channel.label));
    }
  };
});

try {
  await page.goto(origin + "/");
  await page.evaluate(async () => {
    const fake = await navigator.mediaDevices.getUserMedia({ audio: true });
    fake.getTracks().forEach((track) => track.stop());
  });
  await page.waitForFunction(
    () => document.querySelector("#pairing-code-value")?.textContent?.length === 6,
    null,
    { timeout: 15_000 },
  );
  const codeEl = page.locator("#pairing-code-value");
  const grant = (await codeEl.textContent())?.trim() ?? "";
  assert.ok(/^[A-Z0-9]{6}$/.test(grant), `Unexpected grant code: ${grant}`);

  shell("am force-stop org.castman");
  shell("run-as org.castman mkdir -p files");
  execFileSync(
    "adb",
    ["-e", "shell", "-T", "run-as org.castman tee files/emulator-pair.code >/dev/null"],
    { input: grant },
  );
  shell("am start -n org.castman/.ui.MainActivity");
  console.log("grant submitted");

  await page.locator("#btn-standby-start-cast").click({ timeout: 22_000 });
  console.log("standby accepted");
  await page.locator("#cast-view").waitFor({ state: "visible", timeout: 25_000 });
  console.log("cast view ready");

  const phone = (command) =>
    shell(`CLASSPATH=/data/local/tmp/castman-controller.jar app_process / Controller name=CastMan ${command}`).trim();

  const waitRendererReady = async () => {
    let lastErr;
    for (let i = 0; i < 25; i++) {
      try {
        return phone("status");
      } catch (e) {
        lastErr = e;
        await page.waitForTimeout(300);
      }
    }
    throw lastErr || new Error("Renderer not discoverable");
  };

  const dlnaStage = page.locator("#dlna-stage");
  const dockDlnaBtn = page.locator("#btn-dock-dlna");
  const metric = () => dlnaStage.evaluate((el) => JSON.parse(el.dataset.metrics || "null"));

  const waitMedia = async (low, high) => {
    for (let i = 0; i < 120; i++) {
      const m = await metric();
      if (m && m.pos >= low && m.pos <= high && m.drawn > 0 && m.peak > 0) {
        assert.equal(m.kind, "206");
        console.log("Web", m.pos.toFixed(2), "frames", m.drawn, "audio", m.peak.toFixed(3), "ranges", m.requests);
        return m;
      }
      await page.waitForTimeout(200);
    }
    throw new Error(`Media clock timeout waiting for ${low}..${high}`);
  };

  const state = async (expected, pos) => {
    for (let i = 0; i < 15; i++) {
      const value = phone("status");
      const [actual, time, total] = value.split(" ");
      if (actual === expected && (!pos || time === pos)) {
        console.log("DLNA", value);
        if (expected !== "STOPPED") assert.equal(total, "00:34:15");
        return time;
      }
      await page.waitForTimeout(200);
    }
    throw new Error(`Feedback timeout: ${expected} ${pos ?? ""}`);
  };

  await waitRendererReady();
  await state("STOPPED");
  assert.equal(phone("scpd"), "OK");
  assert.equal(phone("load"), "OK");

  await dlnaStage.waitFor({ state: "visible", timeout: 15_000 });
  assert.equal(await dockDlnaBtn.isVisible(), true);
  assert.ok(await dockDlnaBtn.evaluate((el) => el.classList.contains("active")));

  await waitMedia(2, 20);
  await state("PLAYING");
  assert.ok((await page.locator("#dlna-title").textContent())?.includes("CastMan Stage5 测试视频"));
  assert.ok(
    await page.evaluate(() =>
      window.testChannels.some((group) => group.includes("nc.control") && group.includes("nc.dlna")),
    ),
  );
  console.log("Shared PeerConnection + nc.dlna confirmed");

  const ensureMode = async (mode) => {
    const cur = await page.evaluate(() => document.documentElement.getAttribute("data-mode"));
    if (cur !== mode) {
      await page.locator("#btn-theme").click();
      await page.waitForFunction(
        (m) => document.documentElement.getAttribute("data-mode") === m,
        mode,
        { timeout: 5_000 },
      );
      await page.waitForTimeout(250);
    }
  };

  await ensureMode("dark");
  await page.screenshot({ path: "/tmp/cast6-formal-dark.png" });
  console.log("Saved /tmp/cast6-formal-dark.png");

  await ensureMode("light");
  await page.screenshot({ path: "/tmp/cast6-formal-light.png" });
  console.log("Saved /tmp/cast6-formal-light.png");

  await ensureMode("dark");

  assert.equal(phone("vol 40"), "OK");
  assert.equal(phone("getvol"), "40");
  await page.waitForFunction(() => {
    const m = JSON.parse(document.querySelector("#dlna-stage")?.dataset?.metrics || "null");
    return m && m.volume === 40 && m.muted === false;
  }, null, { timeout: 5_000 });

  assert.equal(phone("mute 1"), "OK");
  assert.equal(phone("getmute"), "1");
  await page.waitForFunction(() => {
    const m = JSON.parse(document.querySelector("#dlna-stage")?.dataset?.metrics || "null");
    return m && m.muted === true;
  }, null, { timeout: 5_000 });

  assert.equal(phone("mute 0"), "OK");
  assert.equal(phone("vol 100"), "OK");

  assert.equal(phone("Pause"), "OK");
  await page.waitForFunction(
    () => document.querySelector("#dlna-play-text")?.textContent?.trim() === "继续",
    null,
    { timeout: 5_000 },
  );
  const frozen = await state("PAUSED_PLAYBACK");
  await page.waitForTimeout(1100);
  await state("PAUSED_PLAYBACK", frozen);

  assert.equal(phone("Seek 00:01:45"), "OK");
  await state("PAUSED_PLAYBACK", "00:01:45");
  assert.equal(await page.locator("#dlna-seek").inputValue(), "105");

  assert.equal(phone("Play"), "OK");
  await waitMedia(106, 118);
  await state("PLAYING");

  await page.locator("#btn-dlna-play").click();
  await state("PAUSED_PLAYBACK");
  await page.locator("#dlna-seek").evaluate((el) => {
    el.value = "312";
    el.dispatchEvent(new Event("change"));
  });
  await state("PAUSED_PLAYBACK", "00:05:12");
  await page.locator("#btn-dlna-play").click();
  await waitMedia(313, 326);
  await state("PLAYING");

  assert.equal(phone("Seek 00:00:18"), "OK");
  await waitMedia(19, 30);
  await page.locator("#btn-dlna-fwd15").click();
  const fwdMetric = await waitMedia(33, 52);
  await page.locator("#btn-dlna-back15").click();
  await waitMedia(18, Math.min(28, fwdMetric.pos - 5));

  await page.locator("#btn-dlna-fullscreen").click();
  assert.equal(
    await page.evaluate(() => document.documentElement.getAttribute("data-immersive")),
    "true",
  );
  assert.equal((await page.locator("#dlna-fullscreen-text").textContent())?.trim(), "退出全屏");
  await page.locator("#btn-dlna-fullscreen").click();
  assert.equal(
    await page.evaluate(() => document.documentElement.getAttribute("data-immersive")),
    "false",
  );

  await page.locator("#btn-launcher-toggle").click();
  await dlnaStage.waitFor({ state: "hidden", timeout: 5_000 });
  await state("PAUSED_PLAYBACK");
  await dockDlnaBtn.click();
  await dlnaStage.waitFor({ state: "visible", timeout: 5_000 });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
    "Page horizontal overflow at 390x844",
  );
  assert.ok(
    await dlnaStage.evaluate((el) => el.scrollWidth <= el.clientWidth),
    "dlna-stage horizontal overflow at 390x844",
  );
  await page.screenshot({ path: "/tmp/cast6-formal-narrow.png" });
  console.log("Saved /tmp/cast6-formal-narrow.png");
  const stop = dlnaStage.getByRole("button", { name: "停止投屏", exact: true });
  await stop.click();
  await dlnaStage.waitFor({ state: "hidden", timeout: 6000 });
  await state("STOPPED");
  await page.setViewportSize({ width: 1440, height: 820 });

  assert.equal(phone("load"), "OK");
  await waitMedia(1, 15);
  await state("PLAYING");

  assert.equal(phone("Stop"), "OK");
  await dlnaStage.waitFor({ state: "hidden", timeout: 6_000 });
  assert.equal(await dockDlnaBtn.isVisible(), false);
  assert.equal(await page.locator("#btn-launcher-stop-cast").isVisible(), true);
  assert.equal(await metric(), null);
  await state("STOPPED");

  await page.locator("#btn-home-view").click();
  const closeSlot = page.locator('.display-slot:not(.empty) [data-act="close"]').first();
  await closeSlot.waitFor({ state: "visible", timeout: 6000 });
  assert.equal(phone("Play"), "OK");
  await waitMedia(1, 20);
  await page.locator("#btn-dlna-fullscreen").click();
  await stop.click();
  await state("STOPPED");
  await dlnaStage.waitFor({ state: "hidden", timeout: 6000 });
  await closeSlot.waitFor({ state: "visible", timeout: 6000 });
  assert.equal(await dockDlnaBtn.isVisible(), false);
  assert.equal(await page.locator("html").getAttribute("data-immersive"), "false");
  await closeSlot.click();
  if (!(await page.locator("#btn-launcher-stop-cast").isVisible())) {
    await page.locator("#btn-launcher-toggle").click();
  }
  await page.locator("#btn-launcher-stop-cast").click();
  await page.locator("#btn-standby-start-cast").waitFor({ state: "visible", timeout: 10_000 });
  await page.waitForTimeout(1500);
  assert.throws(
    () => phone("status"),
    (e) => e.stdout?.includes("ERROR discover SocketTimeoutException"),
  );
  console.log("Formal DLNA renderer removed after session ended");

  await page.locator("#btn-standby-unpair").click();
  await page.locator("#btn-unpair-confirm").click();
  await codeEl.waitFor({ state: "visible", timeout: 10_000 });

  assert.equal(pageErrors, 0, `Unexpected page errors: ${consoleErrors.join("; ")}`);
  assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join("; ")}`);
  assert.equal(failedRequests.length, 0, `Unexpected failed requests: ${failedRequests.join("; ")}`);
  console.log("Formal DLNA E2E verified successfully");
} catch (e) {
  console.log(e?.name, e?.message, e?.stdout?.toString?.().slice(0, 120));
  if (consoleErrors.length) console.log("Console errors:", consoleErrors);
  if (failedRequests.length) console.log("Failed requests:", failedRequests);
  process.exitCode = 1;
} finally {
  await browser.close();
  shell("run-as org.castman rm -f files/emulator-pair.code");
}
