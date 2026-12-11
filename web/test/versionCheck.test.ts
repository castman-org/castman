import assert from "node:assert/strict";
import test from "node:test";
import type { WebBuildInfo } from "../src/core/buildInfo.ts";
import {
  buildForceReloadUrl,
  buildInfoFingerprint,
  createWebUpdateChecker,
  fetchRemoteBuildInfo,
  isNewerWebBuild,
  parseRemoteBuildInfo,
  prepareAndReloadForUpdate,
  stripForceReloadParam,
} from "../src/core/versionCheck.ts";

const CURRENT_PROD: WebBuildInfo = {
  version: "1.0.10",
  commit: "aaaa111",
  branch: "main",
  dirty: false,
  buildTime: "2026-12-10T10:00:00.000Z",
  mode: "production",
};

test("parseRemoteBuildInfo validates shape and trims fields", () => {
  assert.equal(parseRemoteBuildInfo(null), null);
  assert.equal(parseRemoteBuildInfo("<html></html>"), null);
  assert.equal(parseRemoteBuildInfo({ version: 123, commit: "abc" }), null);

  const parsed = parseRemoteBuildInfo({
    version: " 1.0.11 ",
    commit: " bbbb222 ",
    branch: "main",
    dirty: false,
    buildTime: "2026-12-10T11:00:00.000Z",
    mode: "production",
  });
  assert.deepEqual(parsed, {
    version: "1.0.11",
    commit: "bbbb222",
    branch: "main",
    dirty: false,
    buildTime: "2026-12-10T11:00:00.000Z",
    mode: "production",
  });
});

test("isNewerWebBuild detects strictly newer production builds only", () => {
  assert.equal(isNewerWebBuild(CURRENT_PROD, { ...CURRENT_PROD }), false);

  // Newer buildTime + new commit
  assert.equal(
    isNewerWebBuild(CURRENT_PROD, {
      ...CURRENT_PROD,
      version: "1.0.11",
      commit: "bbbb222",
      buildTime: "2026-12-10T11:00:00.000Z",
    }),
    true,
  );

  // Older buildTime (stale CDN edge) must NOT prompt downgrade
  assert.equal(
    isNewerWebBuild(CURRENT_PROD, {
      ...CURRENT_PROD,
      version: "1.0.9",
      commit: "9999999",
      buildTime: "2026-12-10T09:00:00.000Z",
    }),
    false,
  );

  // Development mode never prompts
  assert.equal(
    isNewerWebBuild(
      { ...CURRENT_PROD, mode: "development" },
      { ...CURRENT_PROD, version: "1.0.11", buildTime: "2026-12-10T12:00:00.000Z" },
    ),
    false,
  );
  assert.equal(
    isNewerWebBuild(CURRENT_PROD, {
      ...CURRENT_PROD,
      mode: "development",
      version: "1.0.11",
      buildTime: "2026-12-10T12:00:00.000Z",
    }),
    false,
  );

  // Missing buildTime falls back to version/commit comparison
  assert.equal(
    isNewerWebBuild(
      { ...CURRENT_PROD, buildTime: "" },
      { ...CURRENT_PROD, commit: "cccc333", buildTime: "" },
    ),
    true,
  );
});

test("fetchRemoteBuildInfo rejects non-JSON fallback responses cleanly", async () => {
  const htmlFetch = (async () =>
    new Response("<!DOCTYPE html><html></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as unknown as typeof fetch;

  assert.equal(await fetchRemoteBuildInfo(htmlFetch), null);

  const jsonFetch = (async () =>
    new Response(
      JSON.stringify({
        version: "1.0.12",
        commit: "cccc333",
        branch: "main",
        dirty: false,
        buildTime: "2026-12-10T12:00:00.000Z",
        mode: "production",
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    )) as unknown as typeof fetch;

  const info = await fetchRemoteBuildInfo(jsonFetch);
  assert.equal(info?.version, "1.0.12");
  assert.equal(info?.commit, "cccc333");
});

test("createWebUpdateChecker notifies once per version and respects dismiss until a newer build arrives", async () => {
  let remotePayload: WebBuildInfo = { ...CURRENT_PROD };
  const mockFetch = (async () =>
    new Response(JSON.stringify(remotePayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const notified: string[] = [];
  const checker = createWebUpdateChecker({
    currentBuild: CURRENT_PROD,
    fetchImpl: mockFetch,
    minCheckGapMs: 0,
    onUpdateAvailable: (remote) => {
      notified.push(buildInfoFingerprint(remote));
    },
  });

  // Same version: no notification
  await checker.checkNow(true);
  assert.equal(notified.length, 0);

  // v1.0.11 deployed: notifies once
  remotePayload = {
    ...CURRENT_PROD,
    version: "1.0.11",
    commit: "bbbb222",
    buildTime: "2026-12-10T11:00:00.000Z",
  };
  await checker.checkNow(true);
  assert.equal(notified.length, 1);

  // Repeated check for same v1.0.11: does not spam
  await checker.checkNow(true);
  assert.equal(notified.length, 1);

  // Dismiss v1.0.11, still does not re-notify
  checker.dismiss();
  await checker.checkNow(true);
  assert.equal(notified.length, 1);

  // v1.0.12 deployed: notifies again for the newer build
  remotePayload = {
    ...CURRENT_PROD,
    version: "1.0.12",
    commit: "cccc333",
    buildTime: "2026-12-10T12:00:00.000Z",
  };
  await checker.checkNow(true);
  assert.equal(notified.length, 2);
});

test("buildForceReloadUrl preserves existing params and hash while setting _nc_r", () => {
  assert.equal(
    buildForceReloadUrl(
      "https://nio-cast.wnli.cc/?room=room_abc&skin=cedar-obsidian&_nc_r=111#panel",
      999999,
    ),
    "https://nio-cast.wnli.cc/?room=room_abc&skin=cedar-obsidian&_nc_r=999999#panel",
  );
  assert.equal(
    buildForceReloadUrl("/?room=room_xyz#top", 12345),
    "/?room=room_xyz&_nc_r=12345#top",
  );
});

test("stripForceReloadParam removes only _nc_r and returns null when absent", () => {
  assert.equal(
    stripForceReloadParam("https://nio-cast.wnli.cc/?room=room_abc&skin=classic"),
    null,
  );
  assert.equal(
    stripForceReloadParam(
      "https://nio-cast.wnli.cc/?room=room_abc&_nc_r=12345&skin=classic#hash",
    ),
    "/?room=room_abc&skin=classic#hash",
  );
  assert.equal(
    stripForceReloadParam("https://nio-cast.wnli.cc/?_nc_r=12345"),
    "/",
  );
});

test("prepareAndReloadForUpdate reloads directly without clearing cache when SW confirms refresh", async () => {
  let cleared = false;
  let reloaded = false;
  let navigatedTo = "";

  await prepareAndReloadForUpdate({
    prepareSw: async () => true,
    clearShellCache: async () => {
      cleared = true;
    },
    reload: () => {
      reloaded = true;
    },
    navigate: (url) => {
      navigatedTo = url;
    },
    getHref: () => "https://nio-cast.wnli.cc/?room=room_abc",
    now: () => 1700000000000,
  });

  assert.equal(reloaded, true);
  assert.equal(cleared, false);
  assert.equal(navigatedTo, "");
});

test("prepareAndReloadForUpdate clears shell cache and navigates with _nc_r when SW did not refresh", async () => {
  const events: string[] = [];
  let reloaded = false;
  let navigatedTo = "";

  await prepareAndReloadForUpdate({
    prepareSw: async () => {
      events.push("prepare");
      return false;
    },
    clearShellCache: async () => {
      events.push("clear");
    },
    reload: () => {
      reloaded = true;
    },
    navigate: (url) => {
      events.push("navigate");
      navigatedTo = url;
    },
    getHref: () => "https://nio-cast.wnli.cc/?room=room_abc&skin=cedar-obsidian#main",
    now: () => 1700000000000,
  });

  assert.equal(reloaded, false);
  assert.deepEqual(events, ["prepare", "clear", "navigate"]);
  assert.equal(
    navigatedTo,
    "https://nio-cast.wnli.cc/?room=room_abc&skin=cedar-obsidian&_nc_r=1700000000000#main",
  );
});
