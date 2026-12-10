import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("./package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version?.trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function runGit(args: string): string {
  try {
    return execSync(`git ${args}`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function resolveWebVersion(): string {
  const explicit = process.env.WEB_VERSION?.trim().replace(/^v/i, "");
  if (explicit) return explicit;

  const pkgVersion = readPackageVersion();
  const runNumber = process.env.GITHUB_RUN_NUMBER?.trim();
  if (runNumber && /^\d+$/.test(runNumber)) {
    const [major = "1", minor = "0"] = pkgVersion.split(".");
    return `${major}.${minor}.${runNumber}`;
  }
  return pkgVersion;
}

function resolveBuildInfo(mode: string) {
  const version = resolveWebVersion();
  const commit =
    runGit("rev-parse --short HEAD") ||
    process.env.GITHUB_SHA?.slice(0, 7) ||
    "dev";
  const branch =
    runGit("rev-parse --abbrev-ref HEAD") ||
    process.env.GITHUB_REF_NAME ||
    "";
  const dirty = runGit("status --porcelain").length > 0;
  const buildTime = new Date().toISOString();

  return {
    version,
    commit,
    branch,
    dirty,
    buildTime,
    mode,
  };
}

export default defineConfig(({ mode }) => ({
  define: {
    __WEB_BUILD_INFO__: JSON.stringify(resolveBuildInfo(mode)),
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/download": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/ws": {
        target: "ws://127.0.0.1:8787",
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    target: "es2022",
  },
}));
