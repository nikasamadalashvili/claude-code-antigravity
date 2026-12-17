// SPDX-License-Identifier: Apache-2.0
// Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), tests/bump-version.test.mjs. Modified for antigravity-plugin-cc.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");
const PLUGIN_JSON = path.join("plugins", "antigravity", ".claude-plugin", "plugin.json");
const MARKETPLACE_JSON = path.join(".claude-plugin", "marketplace.json");
const CURSOR_PLUGIN_JSON = path.join(".cursor-plugin", "plugin.json");
const CODEX_PLUGIN_JSON = path.join(".codex-plugin", "plugin.json");
const PLUGIN_CODEX_JSON = path.join("plugins", "antigravity", ".codex-plugin", "plugin.json");
const GEMINI_EXTENSION_JSON = "gemini-extension.json";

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
  writeJson(path.join(root, CURSOR_PLUGIN_JSON), {
    name: "antigravity",
    version: "0.1.0"
  });
  writeJson(path.join(root, CODEX_PLUGIN_JSON), {
    name: "antigravity",
    version: "0.1.0"
  });
  writeJson(path.join(root, PLUGIN_CODEX_JSON), {
    name: "antigravity",
    version: "0.1.0"
  });
  writeJson(path.join(root, GEMINI_EXTENSION_JSON), {
    name: "antigravity",
    version: "0.1.0"
  });

  return root;
}

test("bump-version updates all 7 release manifests", (t) => {
  const root = makeVersionFixture(t);

  const result = runScript(["--root", root, "1.2.3"]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, PLUGIN_JSON)).version, "1.2.3");
  assert.equal(readJson(path.join(root, MARKETPLACE_JSON)).metadata.version, "1.2.3");
  assert.equal(readJson(path.join(root, MARKETPLACE_JSON)).plugins[0].version, "1.2.3");
  assert.equal(readJson(path.join(root, CURSOR_PLUGIN_JSON)).version, "1.2.3");
  assert.equal(readJson(path.join(root, CODEX_PLUGIN_JSON)).version, "1.2.3");
  assert.equal(readJson(path.join(root, PLUGIN_CODEX_JSON)).version, "1.2.3");
  assert.equal(readJson(path.join(root, GEMINI_EXTENSION_JSON)).version, "1.2.3");

  const check = runScript(["--root", root, "--check", "1.2.3"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /All version metadata matches 1\.2\.3\./);
});

test("bump-version check mode reports stale metadata across all manifests", (t) => {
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
  assert.match(result.stderr, /\.cursor-plugin\/plugin\.json version/);
  assert.match(result.stderr, /\.codex-plugin\/plugin\.json version/);
  assert.match(result.stderr, /plugins\/antigravity\/\.codex-plugin\/plugin\.json version/);
  assert.match(result.stderr, /gemini-extension\.json version/);
});

test("bump-version check mode catches drift in any single harness manifest", (t) => {
  for (const [relPath, expectedPattern] of [
    [CURSOR_PLUGIN_JSON, /\.cursor-plugin\/plugin\.json version/],
    [CODEX_PLUGIN_JSON, /^\.codex-plugin\/plugin\.json version/m],
    [PLUGIN_CODEX_JSON, /plugins\/antigravity\/\.codex-plugin\/plugin\.json version/],
    [GEMINI_EXTENSION_JSON, /gemini-extension\.json version/]
  ]) {
    const root = makeVersionFixture(t);
    writeJson(path.join(root, relPath), {
      name: "antigravity",
      version: "0.0.9"
    });

    const result = runScript(["--root", root, "--check"]);
    assert.notEqual(result.status, 0, `expected --check to fail when ${relPath} drifts`);
    assert.match(result.stderr, expectedPattern);
  }
});

test("a version with a prerelease or build part is refused, and nothing is changed", (t) => {
  for (const version of ["0.2.0-rc.1", "0.2.0+build.5", "0.2.0-rc.1+build.5"]) {
    const root = makeVersionFixture(t);
    for (const args of [[version], ["--check", version]]) {
      const result = runScript(["--root", root, ...args]);
      assert.equal(result.status, 1, `${args.join(" ")}: ${result.stdout}`);
      assert.ok(result.stderr.includes(`without a prerelease or build part, got: ${version}`), result.stderr);
    }
    assert.equal(readJson(path.join(root, "package.json")).version, "0.1.0");
  }
});

test("repo manifests are in sync", () => {
  const version = readJson(path.join(ROOT, "package.json")).version;
  assert.equal(readJson(path.join(ROOT, PLUGIN_JSON)).version, version);
  assert.equal(readJson(path.join(ROOT, MARKETPLACE_JSON)).metadata.version, version);
  const entry = readJson(path.join(ROOT, MARKETPLACE_JSON)).plugins.find((plugin) => plugin.name === "antigravity");
  assert.equal(entry?.version, version);
  assert.equal(readJson(path.join(ROOT, CURSOR_PLUGIN_JSON)).version, version);
  assert.equal(readJson(path.join(ROOT, CODEX_PLUGIN_JSON)).version, version);
  assert.equal(readJson(path.join(ROOT, GEMINI_EXTENSION_JSON)).version, version);

  const result = runScript(["--check"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`All version metadata matches ${version.replaceAll(".", "\\.")}\\.`));
});
