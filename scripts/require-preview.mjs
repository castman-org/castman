import { execFileSync } from "node:child_process";
import { parseSemver } from "./release-version.mjs";

const [channel, current, target, code] = process.argv.slice(2);
if (!["android", "web"].includes(channel)) throw Error("Invalid release channel");
parseSemver(current);
parseSemver(target);
const line = v => v.split(".").slice(0, 2).join(".");
if (line(current) !== line(target)) {
  const sha = process.env.GITHUB_SHA;
  const res = await fetch("https://preview.castman.org/preview-proof.json", { cache: "no-store" });
  if (!res.ok) throw Error("Preview deployment required");
  const proof = await res.json();
  if (!sha || proof.commit !== sha || proof[channel] !== target ||
      (channel === "android" && proof.code !== Number(code))) {
    throw Error("Deploy this exact commit and version to Preview before a major/minor release");
  }
  const runs = execFileSync("gh", ["run", "list", "--workflow", "preview.yml", "--commit", sha,
    "--status", "success", "--json", "databaseId"], { encoding: "utf8" });
  if (!JSON.parse(runs).length) throw Error("Preview verification has not passed");
}
