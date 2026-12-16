#!/usr/bin/env node
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SEMVER_RE = /^\d+\.\d+\.\d+$/;
export const ANDROID_RELEASE_NOTES_TEMPLATE = [
  "# 在推送 castman-v* 标签发版前按需填写本次 Android 更新说明（以 # 开头的行会被忽略）。",
  "# 若留空，GitHub Actions 发布时将自动汇总自上一个 castman-v* 标签以来的提交说明，并在发版后重置本文件。",
  "",
].join("\n");

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export function parseSemver(raw) {
  const value = String(raw ?? "").trim();
  if (!SEMVER_RE.test(value)) {
    throw new Error(`Invalid SemVer "${raw}" (expected X.Y.Z)`);
  }
  const [major, minor, patch] = value.split(".").map((n) => Number.parseInt(n, 10));
  return { major, minor, patch, raw: value };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  return pa.patch - pb.patch;
}

export function nextPatchSemver(raw) {
  const p = parseSemver(raw);
  return `${p.major}.${p.minor}.${p.patch + 1}`;
}

export function stripTagRef(tagOrRef) {
  return String(tagOrRef ?? "")
    .trim()
    .replace(/^refs\/tags\//, "");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function readWebVersion(rootDir = DEFAULT_ROOT) {
  const pkgPath = path.join(rootDir, "web", "package.json");
  const pkg = readJson(pkgPath);
  const parsed = parseSemver(pkg.version);
  return parsed.raw;
}

export function writeWebVersion(rootDir, versionName) {
  const normalized = parseSemver(versionName).raw;
  const pkgPath = path.join(rootDir, "web", "package.json");
  const pkg = readJson(pkgPath);
  pkg.version = normalized;
  writeJson(pkgPath, pkg);

  const lockPath = path.join(rootDir, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = readJson(lockPath);
    if (lock?.packages && typeof lock.packages.web === "object" && lock.packages.web) {
      lock.packages.web.version = normalized;
      writeJson(lockPath, lock);
    }
  }
  return normalized;
}

export function parseProperties(content) {
  const out = {};
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1).trim();
    out[key] = value;
  }
  return out;
}

export function readAndroidVersion(rootDir = DEFAULT_ROOT) {
  const propPath = path.join(rootDir, "android", "version.properties");
  if (!fs.existsSync(propPath)) {
    throw new Error(`Missing ${propPath}`);
  }
  const props = parseProperties(fs.readFileSync(propPath, "utf8"));
  const versionName = parseSemver(props.versionName).raw;
  const codeRaw = String(props.versionCode ?? "").trim();
  if (!/^[1-9]\d*$/.test(codeRaw)) {
    throw new Error(`Invalid android versionCode "${codeRaw}" (expected positive integer)`);
  }
  const versionCode = Number.parseInt(codeRaw, 10);
  return { versionName, versionCode };
}

export function writeAndroidVersion(rootDir, versionName, versionCode) {
  const normalizedName = parseSemver(versionName).raw;
  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new Error(`Invalid versionCode "${versionCode}"`);
  }
  const propPath = path.join(rootDir, "android", "version.properties");
  fs.mkdirSync(path.dirname(propPath), { recursive: true });
  fs.writeFileSync(
    propPath,
    `versionName=${normalizedName}\nversionCode=${versionCode}\n`,
    "utf8",
  );
  return { versionName: normalizedName, versionCode };
}

export function readAndroidNotesInfo(rootDir = DEFAULT_ROOT) {
  const notesPath = path.join(rootDir, "android", "release-notes.txt");
  if (!fs.existsSync(notesPath)) {
    return { raw: "", hash: sha256Text(""), clean: "" };
  }
  const raw = fs.readFileSync(notesPath, "utf8");
  const lines = raw
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"));
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return {
    raw,
    hash: sha256Text(raw),
    clean: lines.join("\n").trim(),
  };
}

export function checkRepoVersions(rootDir = DEFAULT_ROOT) {
  const webVersion = readWebVersion(rootDir);
  const lockPath = path.join(rootDir, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = readJson(lockPath);
    const lockWebVersion = lock?.packages?.web?.version;
    if (lockWebVersion !== webVersion) {
      throw new Error(
        `package-lock.json packages["web"].version (${lockWebVersion ?? "missing"}) does not match web/package.json (${webVersion})`,
      );
    }
  }
  const android = readAndroidVersion(rootDir);
  return { webVersion, android };
}

export function verifyChannelTag(rootDir, channel, tagOrRef) {
  const checked = checkRepoVersions(rootDir);
  const tag = stripTagRef(tagOrRef);
  if (channel === "web") {
    const match = /^web-v(\d+\.\d+\.\d+)$/.exec(tag);
    if (!match) {
      throw new Error(`Invalid web release tag "${tag}" (expected web-vX.Y.Z)`);
    }
    const tagVersion = match[1];
    if (tagVersion !== checked.webVersion) {
      throw new Error(
        `Tag version (${tagVersion}) does not match web/package.json (${checked.webVersion})`,
      );
    }
    return { tag, versionName: checked.webVersion };
  }
  if (channel === "android") {
    const match = /^castman-v(\d+\.\d+\.\d+)$/.exec(tag);
    if (!match) {
      throw new Error(`Invalid android release tag "${tag}" (expected castman-vX.Y.Z)`);
    }
    const tagVersion = match[1];
    if (tagVersion !== checked.android.versionName) {
      throw new Error(
        `Tag version (${tagVersion}) does not match android/version.properties (${checked.android.versionName})`,
      );
    }
    const notesInfo = readAndroidNotesInfo(rootDir);
    return {
      tag,
      versionName: checked.android.versionName,
      versionCode: checked.android.versionCode,
      releaseNotesHash: notesInfo.hash,
    };
  }
  throw new Error(`Unsupported channel "${channel}"`);
}

function runGit(rootDir, args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function findPreviousAndroidTag(rootDir, currentTag = "") {
  const normalizedCurrent = stripTagRef(currentTag);
  const currentMatch = /^castman-v(\d+\.\d+\.\d+)$/.exec(normalizedCurrent);
  const currentVer = currentMatch ? currentMatch[1] : null;

  let tagsRaw = "";
  try {
    tagsRaw = runGit(rootDir, ["tag", "--list", "castman-v*"]);
  } catch {
    return null;
  }
  const candidates = [];
  for (const rawTag of tagsRaw.split(/\r?\n/)) {
    const tag = rawTag.trim();
    const m = /^castman-v(\d+\.\d+\.\d+)$/.exec(tag);
    if (!m) continue;
    if (currentVer && compareSemver(m[1], currentVer) >= 0) continue;
    candidates.push({ tag, version: m[1] });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates[0].tag;
}

export function resolveAndroidNotes(rootDir, options = {}) {
  const notesInfo = readAndroidNotesInfo(rootDir);
  if (notesInfo.clean) {
    return notesInfo.clean;
  }

  const prevTag = options.prevTag
    ? stripTagRef(options.prevTag)
    : findPreviousAndroidTag(rootDir, options.currentTag || "");

  let logRaw = "";
  try {
    const args = prevTag
      ? ["log", `${prevTag}..HEAD`, "--no-merges", "--pretty=format:%s"]
      : ["log", "-n", "10", "--no-merges", "--pretty=format:%s"];
    logRaw = runGit(rootDir, args);
  } catch {
    logRaw = "";
  }

  const allSubjects = logRaw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^chore\(release\):/i.test(s));

  if (allSubjects.length === 0) {
    return "常规体验优化与问题修复。";
  }

  const nonMeta = allSubjects.filter((s) => !/^(docs|test|ci)(\(|:)/i.test(s));
  const selected = (nonMeta.length > 0 ? nonMeta : allSubjects).slice(0, 8);
  if (selected.length === 1) {
    return selected[0];
  }
  return selected.map((msg) => `• ${msg}`).join("\n");
}

export function bumpNextVersion(rootDir, options) {
  const { channel, releasedVersion, releasedCode, releasedNotesHash } = options;
  const nextPatch = nextPatchSemver(releasedVersion);

  if (channel === "web") {
    const current = readWebVersion(rootDir);
    if (compareSemver(nextPatch, current) > 0) {
      writeWebVersion(rootDir, nextPatch);
      return { changed: true, versionName: nextPatch };
    }
    return { changed: false, versionName: current };
  }

  if (channel === "android") {
    const current = readAndroidVersion(rootDir);
    const targetName =
      compareSemver(nextPatch, current.versionName) > 0
        ? nextPatch
        : current.versionName;
    const minNextCode =
      Number.isInteger(releasedCode) && releasedCode > 0
        ? releasedCode + 1
        : current.versionCode + 1;
    const targetCode = Math.max(current.versionCode, minNextCode);

    let changed = false;
    if (
      targetName !== current.versionName ||
      targetCode !== current.versionCode
    ) {
      writeAndroidVersion(rootDir, targetName, targetCode);
      changed = true;
    }

    const notesPath = path.join(rootDir, "android", "release-notes.txt");
    const currentNotes = readAndroidNotesInfo(rootDir);
    let notesReset = false;
    const shouldResetNotes =
      !releasedNotesHash || currentNotes.hash === releasedNotesHash;
    if (shouldResetNotes && currentNotes.raw !== ANDROID_RELEASE_NOTES_TEMPLATE) {
      fs.mkdirSync(path.dirname(notesPath), { recursive: true });
      fs.writeFileSync(notesPath, ANDROID_RELEASE_NOTES_TEMPLATE, "utf8");
      changed = true;
      notesReset = true;
    }

    return {
      changed,
      versionName: targetName,
      versionCode: targetCode,
      notesReset,
    };
  }

  throw new Error(`Unsupported channel "${channel}"`);
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  }
  return { command, flags };
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const rootDir = flags.root ? path.resolve(String(flags.root)) : DEFAULT_ROOT;

  if (command === "check") {
    const result = checkRepoVersions(rootDir);
    if (flags.json) {
      console.log(JSON.stringify(result));
    } else {
      console.log(
        `OK: web=${result.webVersion}, android=${result.android.versionName} (${result.android.versionCode})`,
      );
    }
    return;
  }

  if (command === "get") {
    const channel = String(flags.channel ?? "");
    if (channel === "web") {
      const versionName = readWebVersion(rootDir);
      console.log(flags.json ? JSON.stringify({ versionName }) : versionName);
      return;
    }
    if (channel === "android") {
      const { versionName, versionCode } = readAndroidVersion(rootDir);
      const notes = readAndroidNotesInfo(rootDir);
      const payload = {
        versionName,
        versionCode,
        releaseNotes: notes.clean,
        releaseNotesHash: notes.hash,
      };
      console.log(
        flags.json ? JSON.stringify(payload) : `${versionName} (${versionCode})`,
      );
      return;
    }
    throw new Error(`Unsupported --channel "${channel}"`);
  }

  if (command === "set") {
    const channel = String(flags.channel ?? "");
    const versionName = String(flags.version ?? "");
    if (channel === "web") {
      const updated = writeWebVersion(rootDir, versionName);
      console.log(`Updated web version to ${updated}`);
      return;
    }
    if (channel === "android") {
      const current = fs.existsSync(path.join(rootDir, "android", "version.properties"))
        ? readAndroidVersion(rootDir)
        : { versionCode: 0 };
      const code = flags.code
        ? Number.parseInt(String(flags.code), 10)
        : current.versionCode + 1;
      const updated = writeAndroidVersion(rootDir, versionName, code);
      console.log(
        `Updated android version to ${updated.versionName} (${updated.versionCode})`,
      );
      return;
    }
    throw new Error(`Unsupported --channel "${channel}"`);
  }

  if (command === "verify-tag") {
    const channel = String(flags.channel ?? "");
    const tag = String(flags.tag ?? "");
    const result = verifyChannelTag(rootDir, channel, tag);
    console.log(flags.json ? JSON.stringify(result) : JSON.stringify(result));
    return;
  }

  if (command === "check-not-downgrade") {
    const current = String(flags.current ?? "");
    const target = String(flags.target ?? "");
    const cmp = compareSemver(target, current);
    const allowEqual = Boolean(flags["allow-equal"]);
    if (cmp < 0 || (!allowEqual && cmp === 0)) {
      throw new Error(
        `Target version ${target} cannot be ${cmp < 0 ? "lower than" : "equal to"} current version ${current}`,
      );
    }
    console.log(`OK: ${target} >= ${current}`);
    return;
  }

  if (command === "resolve-android-notes") {
    const notes = resolveAndroidNotes(rootDir, {
      currentTag: flags["current-tag"] ? String(flags["current-tag"]) : "",
      prevTag: flags["prev-tag"] ? String(flags["prev-tag"]) : "",
    });
    process.stdout.write(notes);
    return;
  }

  if (command === "bump-next") {
    const channel = String(flags.channel ?? "");
    const releasedVersion = String(flags["released-version"] ?? "");
    const releasedCode = flags["released-code"]
      ? Number.parseInt(String(flags["released-code"]), 10)
      : undefined;
    const releasedNotesHash = flags["released-notes-hash"]
      ? String(flags["released-notes-hash"])
      : undefined;
    const result = bumpNextVersion(rootDir, {
      channel,
      releasedVersion,
      releasedCode,
      releasedNotesHash,
    });
    console.log(JSON.stringify(result));
    return;
  }

  throw new Error(`Unknown command "${command ?? ""}"`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
