// SPDX-License-Identifier: Apache-2.0
// Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), tests/bump-version.test.mjs. Modified for antigravity-plugin-cc.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");
const PLUGIN_JSON = path.join("plugins", "antigravity", ".claude-plugin", "plugin.json");
const MARKETPLACE_JSON = path.join(".claude-plugin", "marketplace.json");

// Local helpers: this test does not depend on the shared tests/helpers.mjs.
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-bump-version-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runScript(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });
}

function writeJson(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function makeVersionFixture(t) {
  const root = makeTempDir(t);

  writeJson(path.join(root, "package.json"), {
    name: "antigravity-plugin-cc",
    version: "0.1.0"
  });
  writeJson(path.join(root, PLUGIN_JSON), {
    name: "antigravity",
    version: "0.1.0"
  });
  writeJson(path.join(root, MARKETPLACE_JSON), {
    metadata: {
      version: "0.1.0"
    },
    plugins: [
      {
        name: "antigravity",
        version: "0.1.0"
      }
    ]
  });

  return root;
}

test("bump-version updates every release manifest", (t) => {
  const root = makeVersionFixture(t);

  const result = runScript(["--root", root, "1.2.3"]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, PLUGIN_JSON)).version, "1.2.3");
  assert.equal(readJson(path.join(root, MARKETPLACE_JSON)).metadata.version, "1.2.3");
  assert.equal(readJson(path.join(root, MARKETPLACE_JSON)).plugins[0].version, "1.2.3");
});

test("bump-version check mode reports stale metadata", (t) => {
  const root = makeVersionFixture(t);
  writeJson(path.join(root, "package.json"), {
    name: "antigravity-plugin-cc",
    version: "0.2.0"
  });

  const result = runScript(["--root", root, "--check"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/antigravity\/\.claude-plugin\/plugin\.json version/);
  assert.match(result.stderr, /\.claude-plugin\/marketplace\.json metadata\.version/);
  assert.match(result.stderr, /\.claude-plugin\/marketplace\.json plugins\[antigravity\]\.version/);
});

test("repo manifests are in sync", () => {
  const version = readJson(path.join(ROOT, "package.json")).version;
  assert.equal(readJson(path.join(ROOT, PLUGIN_JSON)).version, version);
  assert.equal(readJson(path.join(ROOT, MARKETPLACE_JSON)).metadata.version, version);
  const entry = readJson(path.join(ROOT, MARKETPLACE_JSON)).plugins.find((plugin) => plugin.name === "antigravity");
  assert.equal(entry?.version, version);

  const result = runScript(["--check"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`All version metadata matches ${version.replaceAll(".", "\\.")}\\.`));
});
