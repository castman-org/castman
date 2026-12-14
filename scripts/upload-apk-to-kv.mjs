#!/usr/bin/env node
/**
 * Splits a built Android APK into <= 20 MiB chunks and atomically publishes it
 * to Cloudflare Workers KV (`APK_RELEASES`) with content-addressed chunk keys.
 *
 * Usage:
 *   node scripts/upload-apk-to-kv.mjs \
 *     --apk android/app/build/outputs/apk/release/app-release.apk \
 *     --version-name 1.0.0 \
 *     --version-code 1 \
 *     --abi "arm64-v8a / armeabi-v7a" \
 *     --notes "Release notes"
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const APK_LATEST_KEY = "apk:latest";
const DEFAULT_CHUNK_MB = 20; // 20 MiB (safely below KV 25 MiB limit; keeps <=20 MiB APKs single-chunk)

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = "true";
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function runWrangler(args, { allowFailure = false, capture = false } = {}) {
  const res = spawnSync("npx", ["--workspace=worker", "wrangler", ...args], {
    stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
    encoding: "utf8",
    env: process.env,
  });
  if (res.status !== 0 && !allowFailure) {
    const errText = capture ? (res.stderr || res.stdout || "").trim() : "";
    throw new Error(
      `wrangler ${args.slice(0, 3).join(" ")} failed (exit ${res.status})${errText ? `: ${errText}` : ""}`,
    );
  }
  return res;
}

function readPreviousManifest() {
  const res = runWrangler(
    ["kv", "key", "get", APK_LATEST_KEY, "--binding", "APK_RELEASES", "--remote"],
    { allowFailure: true, capture: true },
  );
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout.trim());
    if (
      parsed &&
      typeof parsed.chunkPrefix === "string" &&
      typeof parsed.chunkCount === "number"
    ) {
      return parsed;
    }
  } catch {
    // ignore invalid previous manifest
  }
  return null;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const apkPath = args.apk;
  if (!apkPath) {
    console.error("Error: --apk <path> is required");
    process.exit(1);
  }
  const absApkPath = path.resolve(apkPath);
  if (!fs.existsSync(absApkPath)) {
    console.error(`Error: APK file not found: ${absApkPath}`);
    process.exit(1);
  }

  const versionName = (args["version-name"] || "1.0.0").trim();
  const versionCode = Number.parseInt(args["version-code"] || "1", 10) || 1;
  const minVersionCode = Number.parseInt(args["min-version-code"] || "0", 10) || 0;
  const abi = (args.abi || "arm64-v8a / armeabi-v7a").trim();
  const releaseNotes = (args.notes || "").trim();
  const chunkSize =
    (Number.parseInt(args["chunk-mb"] || String(DEFAULT_CHUNK_MB), 10) ||
      DEFAULT_CHUNK_MB) *
    1024 *
    1024;
  if (chunkSize <= 0 || chunkSize > 24 * 1024 * 1024) {
    console.error("Error: --chunk-mb must be between 1 and 24");
    process.exit(1);
  }

  const fileName = (
    args["file-name"] || `castman-v${versionName.replace(/[^A-Za-z0-9._-]/g, "_")}.apk`
  ).trim();

  const stat = fs.statSync(absApkPath);
  const totalSize = stat.size;
  if (totalSize <= 0) {
    console.error("Error: APK file is empty");
    process.exit(1);
  }

  // Compute SHA-256 while streaming the file
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absApkPath, "r");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "castman-apk-kv-"));

  try {
    const readBuf = Buffer.allocUnsafe(1024 * 1024);
    let pos = 0;
    while (pos < totalSize) {
      const n = fs.readSync(fd, readBuf, 0, Math.min(readBuf.length, totalSize - pos), pos);
      if (n <= 0) break;
      hash.update(readBuf.subarray(0, n));
      pos += n;
    }
    const sha256 = hash.digest("hex");
    const chunkCount = Math.ceil(totalSize / chunkSize);
    const chunkPrefix = `apk:blob:${sha256.slice(0, 16)}:`;

    console.log(
      `Publishing ${fileName} (v${versionName} / code ${versionCode}, ${(totalSize / 1024 / 1024).toFixed(2)} MB, ${chunkCount} chunk(s), sha256=${sha256.slice(0, 12)}...)`,
    );

    const prevManifest = readPreviousManifest();
    if (prevManifest && prevManifest.versionCode >= versionCode) {
      if (prevManifest.versionCode === versionCode && prevManifest.sha256 === sha256) return;
      throw new Error("Published versionCode must increase");
    }

    // 1. Write and upload all binary chunks FIRST (atomic cutover)
    for (let idx = 0; idx < chunkCount; idx++) {
      const offset = idx * chunkSize;
      const len = Math.min(chunkSize, totalSize - offset);
      const chunkFile = path.join(tmpDir, `chunk-${idx}.bin`);
      const chunkBuf = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const n = fs.readSync(fd, chunkBuf, readTotal, len - readTotal, offset + readTotal);
        if (n <= 0) throw new Error(`Unexpected EOF at offset ${offset + readTotal}`);
        readTotal += n;
      }
      fs.writeFileSync(chunkFile, chunkBuf);

      const kvKey = `${chunkPrefix}${idx}`;
      console.log(`Uploading chunk ${idx + 1}/${chunkCount}: ${kvKey} (${(len / 1024 / 1024).toFixed(2)} MB)`);
      runWrangler([
        "kv",
        "key",
        "put",
        kvKey,
        "--path",
        chunkFile,
        "--binding",
        "APK_RELEASES",
        "--remote",
      ]);
      fs.rmSync(chunkFile, { force: true });
    }

    // 2. Atomically switch apk:latest manifest to the newly uploaded chunks
    const manifest = {
      versionName,
      versionCode,
      ...(minVersionCode > 0 ? { minVersionCode } : {}),
      fileName,
      abi,
      size: totalSize,
      sha256,
      chunkSize,
      chunkCount,
      chunkPrefix,
      releaseNotes,
      updatedAt: new Date().toISOString(),
    };
    const manifestFile = path.join(tmpDir, "manifest.json");
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    console.log(`Updating manifest key: ${APK_LATEST_KEY}`);
    runWrangler([
      "kv",
      "key",
      "put",
      APK_LATEST_KEY,
      "--path",
      manifestFile,
      "--binding",
      "APK_RELEASES",
      "--remote",
    ]);

    // 3. Clean up superseded chunks from the previous version
    if (prevManifest && prevManifest.chunkPrefix !== chunkPrefix) {
      console.log(
        `Cleaning up ${prevManifest.chunkCount} superseded chunk(s) (${prevManifest.chunkPrefix}*)...`,
      );
      for (let i = 0; i < prevManifest.chunkCount; i++) {
        runWrangler(
          [
            "kv",
            "key",
            "delete",
            `${prevManifest.chunkPrefix}${i}`,
            "--binding",
            "APK_RELEASES",
            "--remote",
          ],
          { allowFailure: true, capture: true },
        );
      }
    }

    console.log("Done! APK is live on Cloudflare Workers KV.");
  } finally {
    fs.closeSync(fd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
