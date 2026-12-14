import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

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

function emitWebVersionPlugin(
  buildInfo: ReturnType<typeof resolveBuildInfo>,
): Plugin {
  const payload = JSON.stringify(buildInfo);
  return {
    name: "castman-emit-web-version",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: payload,
      });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = req.url?.split("?")[0];
        if (reqPath === "/version.json") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.end(payload);
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const buildInfo = resolveBuildInfo(mode);
  return {
    plugins: [emitWebVersionPlugin(buildInfo)],
    define: {
      __WEB_BUILD_INFO__: JSON.stringify(buildInfo),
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
  };
});
