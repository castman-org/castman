import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = new URL("..", import.meta.url);

function readRepoFile(relPath) {
  return readFileSync(new URL(relPath, ROOT), "utf8");
}

function collectFiles(dirUrl, ext) {
  const results = [];
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const childUrl = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dirUrl);
    if (entry.isDirectory()) {
      results.push(...collectFiles(childUrl, ext));
    } else if (entry.name.endsWith(ext)) {
      results.push(childUrl);
    }
  }
  return results;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
}

test("CastmanSessionService foregroundServiceType stays mediaPlayback without dataSync", () => {
  const manifest = readRepoFile("android/app/src/main/AndroidManifest.xml");
  const serviceMatch = manifest.match(/<service\b[^>]*CastmanSessionService[^>]*>/);
  assert.ok(serviceMatch, "CastmanSessionService declaration missing from AndroidManifest.xml");
  const tag = serviceMatch[0];
  assert.match(tag, /android:foregroundServiceType="[^"]*mediaPlayback[^"]*"/);
  assert.equal(tag.includes("dataSync"), false, "CastmanSessionService must not include dataSync");
});

test("Zero-TURN / Zero-STUN invariant holds in Web and Android source", () => {
  const targets = [
    ...collectFiles(new URL("web/src/", ROOT), ".ts"),
    ...collectFiles(new URL("android/app/src/main/", ROOT), ".kt"),
  ];
  assert.ok(targets.length > 0, "Expected Web and Android source files");
  for (const fileUrl of targets) {
    const code = stripComments(readFileSync(fileUrl, "utf8"));
    assert.equal(
      /\b(?:stun|turn):/i.test(code),
      false,
      `Unexpected stun:/turn: reference in ${fileUrl.pathname}`,
    );
  }
});

test("AGENTS.md, docs/INVARIANTS.md, and live-ui-visual-test skill stay concise and current", () => {
  const agents = readRepoFile("AGENTS.md");
  const invariants = readRepoFile("docs/INVARIANTS.md");
  const skill = readRepoFile(".agents/skills/live-ui-visual-test/SKILL.md");

  assert.ok(agents.trimEnd().split("\n").length <= 100, "AGENTS.md must stay <= 100 lines");
  assert.ok(invariants.trimEnd().split("\n").length <= 80, "docs/INVARIANTS.md must stay <= 80 lines");

  for (const stale of ["com.niocast", "NioCastSvc", "android-screen-cast"]) {
    assert.equal(skill.includes(stale), false, `Stale reference '${stale}' in live-ui-visual-test SKILL.md`);
  }
  assert.ok(skill.includes("org.castman"), "live-ui-visual-test SKILL.md must reference org.castman");
  assert.ok(skill.includes("CastmanSvc"), "live-ui-visual-test SKILL.md must reference CastmanSvc");
});

test("shared/protocol-contract.json is valid and complete", () => {
  const contract = JSON.parse(readRepoFile("shared/protocol-contract.json"));
  assert.equal(typeof contract.wireVersion, "number");
  assert.ok(Object.keys(contract.commands).length > 0);
  assert.ok(Array.isArray(contract.capabilities) && contract.capabilities.length > 0);
  assert.ok(contract.frames?.nv?.expectedHex);
  assert.ok(contract.frames?.na?.expectedHex);
  assert.ok(Array.isArray(contract.negotiation?.highestCommonCases) && contract.negotiation.highestCommonCases.length > 0);
});
