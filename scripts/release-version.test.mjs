import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ANDROID_RELEASE_NOTES_TEMPLATE,
  bumpNextVersion,
  checkRepoVersions,
  compareSemver,
  nextPatchSemver,
  readAndroidNotesInfo,
  readAndroidVersion,
  readWebVersion,
  resolveAndroidNotes,
  verifyChannelTag,
  writeAndroidVersion,
  writeWebVersion,
} from "./release-version.mjs";

function createFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "castman-ver-test-"));
  fs.mkdirSync(path.join(dir, "web"), { recursive: true });
  fs.mkdirSync(path.join(dir, "android"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "web", "package.json"),
    JSON.stringify({ name: "@castman/web", version: "1.1.2" }, null, 2) + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify(
      {
        name: "castman",
        packages: {
          "": { name: "castman" },
          web: { name: "@castman/web", version: "1.1.2" },
        },
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "android", "version.properties"),
    "versionName=1.0.6\nversionCode=7\n",
  );
  fs.writeFileSync(
    path.join(dir, "android", "release-notes.txt"),
    ANDROID_RELEASE_NOTES_TEMPLATE,
  );
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("checkRepoVersions validates web, lockfile sync, and android version.properties", (t) => {
  const dir = createFixtureRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ok = checkRepoVersions(dir);
  assert.equal(ok.webVersion, "1.1.2");
  assert.deepEqual(ok.android, { versionName: "1.0.6", versionCode: 7 });

  // Lockfile mismatch fails
  const lockPath = path.join(dir, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.packages.web.version = "1.0.0";
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  assert.throws(() => checkRepoVersions(dir), /does not match/);

  // writeWebVersion repairs both web/package.json and package-lock.json
  writeWebVersion(dir, "1.2.0");
  assert.equal(checkRepoVersions(dir).webVersion, "1.2.0");

  // Invalid semver or versionCode fails
  fs.writeFileSync(
    path.join(dir, "android", "version.properties"),
    "versionName=1.0.6-beta\nversionCode=7\n",
  );
  assert.throws(() => checkRepoVersions(dir), /Invalid SemVer/);

  fs.writeFileSync(
    path.join(dir, "android", "version.properties"),
    "versionName=1.0.6\nversionCode=0\n",
  );
  assert.throws(() => checkRepoVersions(dir), /Invalid android versionCode/);
});

test("verifyChannelTag matches web-v* and castman-v* tags strictly", (t) => {
  const dir = createFixtureRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(verifyChannelTag(dir, "web", "refs/tags/web-v1.1.2"), {
    tag: "web-v1.1.2",
    versionName: "1.1.2",
  });
  assert.throws(() => verifyChannelTag(dir, "web", "web-v1.1.3"), /does not match/);
  assert.throws(() => verifyChannelTag(dir, "web", "v1.1.2"), /Invalid web release tag/);

  const androidRes = verifyChannelTag(dir, "android", "refs/tags/castman-v1.0.6");
  assert.equal(androidRes.tag, "castman-v1.0.6");
  assert.equal(androidRes.versionName, "1.0.6");
  assert.equal(androidRes.versionCode, 7);
  assert.equal(androidRes.releaseNotesHash.length, 64);

  assert.throws(() => verifyChannelTag(dir, "android", "castman-v1.0.5"), /does not match/);
});

test("resolveAndroidNotes strips comment lines or summarizes git commits since previous castman-v* tag", (t) => {
  const dir = createFixtureRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "chore: initial");
  git(dir, "tag", "castman-v1.0.5");

  fs.writeFileSync(path.join(dir, "a.txt"), "1");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-m", "chore(release): bump android to v1.0.6 (7)");

  fs.writeFileSync(path.join(dir, "b.txt"), "2");
  git(dir, "add", "b.txt");
  git(dir, "commit", "-m", "docs: update readme");

  fs.writeFileSync(path.join(dir, "c.txt"), "3");
  git(dir, "add", "c.txt");
  git(dir, "commit", "-m", "fix(android): improve reconnect stability");

  fs.writeFileSync(path.join(dir, "d.txt"), "4");
  git(dir, "add", "d.txt");
  git(dir, "commit", "-m", "feat(android): optimize frame pacing");

  // Empty template -> auto-summarizes non-docs/non-release commits since castman-v1.0.5
  const autoNotes = resolveAndroidNotes(dir, { currentTag: "castman-v1.0.6" });
  assert.equal(
    autoNotes,
    "• feat(android): optimize frame pacing\n• fix(android): improve reconnect stability",
  );

  // Explicit notes with comments -> ignores # lines
  fs.writeFileSync(
    path.join(dir, "android", "release-notes.txt"),
    "# comment\n\n优化热点重连与冷启动稳定性。\n# another comment\n",
  );
  assert.equal(
    resolveAndroidNotes(dir, { currentTag: "castman-v1.0.6" }),
    "优化热点重连与冷启动稳定性。",
  );
});

test("bumpNextVersion enforces monotonic semver/code and protects edited release-notes.txt", (t) => {
  const dir = createFixtureRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Normal web bump: 1.1.2 -> 1.1.3
  const webBump = bumpNextVersion(dir, { channel: "web", releasedVersion: "1.1.2" });
  assert.deepEqual(webBump, { changed: true, versionName: "1.1.3" });
  assert.equal(readWebVersion(dir), "1.1.3");

  // Idempotent / non-downgrading when main already moved to 1.2.0
  writeWebVersion(dir, "1.2.0");
  const webNoop = bumpNextVersion(dir, { channel: "web", releasedVersion: "1.1.2" });
  assert.deepEqual(webNoop, { changed: false, versionName: "1.2.0" });
  assert.equal(readWebVersion(dir), "1.2.0");

  // Android bump with matching notes hash resets notes to template
  fs.writeFileSync(
    path.join(dir, "android", "release-notes.txt"),
    "本次发布的说明\n",
  );
  const hashBefore = readAndroidNotesInfo(dir).hash;
  const androidBump = bumpNextVersion(dir, {
    channel: "android",
    releasedVersion: "1.0.6",
    releasedCode: 7,
    releasedNotesHash: hashBefore,
  });
  assert.equal(androidBump.changed, true);
  assert.equal(androidBump.versionName, "1.0.7");
  assert.equal(androidBump.versionCode, 8);
  assert.equal(androidBump.notesReset, true);
  assert.deepEqual(readAndroidVersion(dir), { versionName: "1.0.7", versionCode: 8 });
  assert.equal(readAndroidNotesInfo(dir).clean, "");

  // If release-notes.txt was edited on main after tag, do not clobber it
  writeAndroidVersion(dir, "1.0.6", 7);
  fs.writeFileSync(
    path.join(dir, "android", "release-notes.txt"),
    "提前准备的 1.0.7 更新说明\n",
  );
  const androidProtected = bumpNextVersion(dir, {
    channel: "android",
    releasedVersion: "1.0.6",
    releasedCode: 7,
    releasedNotesHash: "0000000000000000",
  });
  assert.equal(androidProtected.notesReset, false);
  assert.equal(readAndroidNotesInfo(dir).clean, "提前准备的 1.0.7 更新说明");
  assert.equal(compareSemver("1.10.0", "1.2.0") > 0, true);
  assert.equal(nextPatchSemver("1.2.9"), "1.2.10");
});
