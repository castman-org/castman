import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, GITHUB_SHA: commit,
  VERSION_CODE, VERSION_NAME, STABLE_VERSION } = process.env;
if (!account || !token || !commit || !VERSION_NAME || !STABLE_VERSION || !Number.isInteger(+VERSION_CODE))
  throw Error("Missing preview deployment inputs");

const base = JSON.parse(readFileSync("worker/wrangler.jsonc", "utf8"));
const name = "castman-preview";
const title = name + "-storage";
async function kv(method, suffix, body) {
  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + "/storage/kv/namespaces" + suffix, {
    method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.success) throw Error(JSON.stringify(data.errors));
  return data.result;
}
let namespace;
for (let page = 1; !namespace; page++) {
  const items = await kv("GET", "?per_page=100&page=" + page);
  namespace = items.find(item => item.title === title);
  if (items.length < 100) break;
}
namespace ??= await kv("POST", "", { title });
if (!namespace.id || base.kv_namespaces.some(item => item.id === namespace.id))
  throw Error("Missing or shared KV namespace");

const root = "web/dist/";
const read = path => readFileSync(root + path, "utf8");
const save = (path, value) => writeFileSync(root + path, value);
const updatedAt = new Date().toISOString();
function apk(channel, versionName, fileName) {
  const path = "download/" + fileName;
  const bytes = readFileSync(root + path);
  if (bytes.length > 25 * 1024 * 1024) throw Error("APK exceeds the static asset limit");
  const downloadUrl = "https://preview-download.castman.org/" + path;
  return JSON.stringify({
    available: true, channel, versionName, versionCode: +VERSION_CODE, updatedAt,
    fileName, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    downloadUrl, versionedDownloadUrl: downloadUrl + "?build=" + VERSION_CODE,
    releaseNotes: channel === "preview" ? "预览版 · 支持按应用切换原生和车载界面" : "返回正式渠道，保留原有正式版配对记录",
  });
}
const manifest = JSON.parse(read("manifest.webmanifest"));
manifest.name = manifest.short_name = "castman 预览版";
save("manifest.webmanifest", JSON.stringify(manifest));
save("favicon.svg", read("favicon.svg").replace("</svg>", `<g transform="rotate(45 54 54)">
  <rect x="24" y="22" width="60" height="14" fill="#ffbf47"/>
  <path fill="#352000" fill-rule="evenodd" d="M43 25h6v5h-4v3h-2zM45 27v1.5h2V27zM51 25h6v5h-1.4l2 3h-2.5l-2-3v3H51zM53 27v1.5h2V27zM59 25h6v2h-4v1h3.5v2H61v1h4v2h-6z"/>
</g></svg>`));
for (const [size,path] of [[192,"icons/icon-192.png"],[512,"icons/icon-512.png"],[180,"apple-touch-icon.png"]]) {
  execFileSync("rsvg-convert", ["-w", String(size), "-h", String(size), "-o", root + path, root + "favicon.svg"]);
}
save("index.html", read("index.html").replace("<title>castman</title>", "<title>[预览版] castman</title>")
  .replace(/<link rel="icon" href="\/favicon.ico"[^>]*>/, "")
  .replaceAll("https://download.castman.org/", "https://preview-download.castman.org/"));
save("preview-proof.json", JSON.stringify({commit, web: JSON.parse(read("version.json")).version,
  android: VERSION_NAME, code: +VERSION_CODE, updatedAt}));
const config = {
  ...base, name,
  routes: ["preview.castman.org","preview-download.castman.org"].map(pattern => ({ pattern, custom_domain: true })),
  kv_namespaces: [{binding:"APK_RELEASES", id:namespace.id}],
  ratelimits: base.ratelimits.map(limit => ({...limit, namespace_id:"4033"})),
  vars: { CHANNEL:"preview", PREVIEW_APK:apk("preview", VERSION_NAME, "castman-latest.apk"),
    STABLE_APK:apk("stable", STABLE_VERSION, "castman-stable.apk") },
};
writeFileSync("worker/preview.generated.json", JSON.stringify(config, null, 2));
