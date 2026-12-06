// SPDX-License-Identifier: MIT
// Shared test helpers. Tests never call the real agy.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, "..");
export const PLUGIN_ROOT = path.join(REPO_ROOT, "plugins", "antigravity");
export const BRIDGE = path.join(PLUGIN_ROOT, "scripts", "antigravity-bridge.mjs");
export const FIXTURES = path.join(TESTS_DIR, "fixtures");
export const PRINT_FIXTURES = path.join(FIXTURES, "print");
export const FAKE_AGY = path.join(TESTS_DIR, "fake-agy.mjs");

/** Environment that makes git ignore the machine's global and system config. */
export function isolatedGitEnv(extra = {}) {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    ...extra
  };
}

export function makeTempDir(prefix = "agy-plugin-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function git(cwd, args, env = isolatedGitEnv()) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A temp git repo with one commit (README.md, calc.py). */
export function makeTempGitRepo({ files = { "README.md": "# demo\n", "calc.py": "def add(a, b):\n    return a + b\n" } } = {}) {
  const root = makeTempDir("agy-plugin-repo-");
  git(root, ["init", "-q", "-b", "main"]);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  return root;
}

export function readFixture(name, part = "stdout.ndjson") {
  return fs.readFileSync(path.join(PRINT_FIXTURES, `${name}.${part}`), "utf8");
}

export function readLogFixture(name) {
  return fs.readFileSync(path.join(FIXTURES, "logs", `${name}.agy.log`), "utf8");
}

export function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}
