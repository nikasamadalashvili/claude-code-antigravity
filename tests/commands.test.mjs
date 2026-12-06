// SPDX-License-Identifier: MIT
// Command-level behaviour of the bridge CLI with the fake agy (T7).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BRIDGE, FAKE_AGY, isolatedGitEnv, makeTempDir, makeTempGitRepo, rmrf } from "./helpers.mjs";

function setup(t, extra = {}) {
  const repo = makeTempGitRepo();
  const state = makeTempDir("agy-plugin-state-");
  t.after(() => {
    rmrf(repo);
    const locked = path.join(state, "locked");
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    rmrf(state);
  });
  const env = isolatedGitEnv({
    ANTIGRAVITY_AGY_BIN: FAKE_AGY,
    ANTIGRAVITY_BRIDGE_STATE: path.join(state, "state"),
    ANTIGRAVITY_AGY_SETTINGS_DIR: path.join(state, "agy-settings"),
    ANTIGRAVITY_BRIDGE_LOG_WAIT_MS: "500",
    ANTIGRAVITY_BRIDGE_SESSION_ID: "",
    ...extra
  });
  return { repo, state, env };
}

function bridge(cwd, env, args, input) {
  const r = spawnSync(process.execPath, [BRIDGE, ...args], { cwd, env, encoding: "utf8", input, timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function runDirs(state) {
  const repos = path.join(state, "state", "repos");
  if (!fs.existsSync(repos)) return [];
  return fs.readdirSync(repos).flatMap((r) => {
    const runs = path.join(repos, r, "runs");
    return fs.existsSync(runs) ? fs.readdirSync(runs).map((n) => path.join(runs, n)) : [];
  });
}

test("review of a clean tree refuses with nothing to review and starts no run (E15)", (t) => {
  const { repo, state, env } = setup(t);
  const r = bridge(repo, env, ["review"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Nothing to review/);
  assert.equal(runDirs(state).length, 0);
});

test("review of a small diff completes; denials of the read-only policy do not count (E14)", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "deny-rule-error-default" });
  fs.appendFileSync(path.join(repo, "calc.py"), "\ndef sub(a, b):\n    return a - b\n");
  const r = bridge(repo, env, ["review", "--json"]);
  const record = JSON.parse(r.stdout);
  assert.equal(record.status, "completed");
  assert.equal(record.result.denials.length, 0);
  assert.ok(record.result.policyBlocked.length >= 2);
  const text = bridge(repo, env, ["show", record.id]).stdout;
  assert.match(text, /Blocked by read-only policy/);
});

test("review passes --json-schema and keeps the diff in the prompt, not argv", (t) => {
  const recordFile = path.join(makeTempDir("agy-rec-"), "rec.ndjson");
  const { repo, env } = setup(t, { FAKE_AGY_RECORD: recordFile });
  fs.appendFileSync(path.join(repo, "calc.py"), "\n# UNIQUE_MARKER_123\n");
  bridge(repo, env, ["review", "--json"]);
  const call = JSON.parse(fs.readFileSync(recordFile, "utf8").trim().split("\n").at(-1));
  assert.ok(call.argv.includes("--json-schema"));
  assert.ok(!call.argv.join(" ").includes("UNIQUE_MARKER_123"), "diff never in argv");
  assert.ok(call.stdin.includes("UNIQUE_MARKER_123"), "diff goes to stdin");
  assert.ok(call.argv.includes("--sandbox") && call.argv.includes("--disable-slash-commands"));
  const settings = JSON.parse(call.argv[call.argv.indexOf("--settings") + 1]);
  assert.equal(settings.agentMode, "");
  assert.equal(settings.useG1Credits, false);
  assert.deepEqual(settings.permissions.allow, []);
  assert.equal("ask" in settings.permissions, false);
});

test("a diff over 256 KB is truncated and the result says how many files were not inlined (E15)", (t) => {
  const { repo, state, env } = setup(t);
  for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(repo, `big${i}.txt`), `${"x".repeat(99)}\n`.repeat(600));
  const r = bridge(repo, env, ["review"]);
  assert.match(r.stdout, /Diff truncated: \d+ file\(s\) not inlined/);
  const prompt = fs.readFileSync(path.join(runDirs(state)[0], "prompt.txt"), "utf8");
  assert.ok(Buffer.byteLength(prompt) < 300 * 1024);
  assert.match(prompt, /big\d\.txt/);
});

test("a read-only run whose agy writes an already-modified file shows the breach (R2-17)", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "write-file" });
  const target = path.join(repo, "calc.py");
  fs.appendFileSync(target, "\n# user edit\n");
  const r = bridge(repo, { ...env, FAKE_AGY_WRITE_PATH: target }, ["review"]);
  assert.match(r.stdout, /READ-ONLY BREACH/);
  // review M1: the breach changes the status, not only the banner
  assert.match(r.stdout, /# Antigravity review: FAILED/);
  assert.equal(r.code, 1, "the bridge exits 1 for a failed run");
  const id = /Run (\S+) started/.exec(r.stdout)[1];
  const record = JSON.parse(bridge(repo, env, ["show", id, "--json"]).stdout);
  assert.equal(record.status, "failed");
  assert.match(record.result.reasons.join("\n"), /read-only breach: agy changed files during a read-only run/);
  assert.equal(record.result.readOnly.breach, true);
});

test("critique carries the focus text, apostrophes included", (t) => {
  const { repo, state, env } = setup(t);
  fs.appendFileSync(path.join(repo, "calc.py"), "\n# change\n");
  const r = bridge(repo, env, ["critique", "don't trust the cache"]);
  assert.equal(r.code, 0, r.stderr);
  const prompt = fs.readFileSync(path.join(runDirs(state)[0], "prompt.txt"), "utf8");
  assert.match(prompt, /don't trust the cache/);
});

test("import refuses a brief over 32 KB and spends nothing", (t) => {
  const { repo, state, env } = setup(t);
  const r = bridge(repo, env, ["import"], "x".repeat(33 * 1024));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /limit is 32768 bytes \(32 KB\)/);
  assert.equal(runDirs(state).length, 0);
});

test("import opens a read-only conversation and prints how to continue in agy", (t) => {
  const { repo, env } = setup(t);
  const r = bridge(repo, env, ["import"], "Goal: ship it.\nDecisions: none.\n");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /# Antigravity import: completed/);
  assert.match(r.stdout, /Continue in agy: cd .* && agy -r [0-9a-f-]{36}/);
});

test("a bridge that cannot write its state refuses with the sandbox message (E28)", (t) => {
  const { repo, state, env } = setup(t);
  fs.mkdirSync(path.join(state, "locked"));
  fs.chmodSync(path.join(state, "locked"), 0o500);
  const r = bridge(repo, { ...env, ANTIGRAVITY_BRIDGE_STATE: path.join(state, "locked", "state") }, ["delegate", "x"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /seems to run inside a sandbox/);
  assert.match(r.stderr, /Running outside Claude Code's sandbox/);
});

test("--allow-net needs --write, and bad flags are refused before any run", (t) => {
  const { repo, state, env } = setup(t);
  assert.match(bridge(repo, env, ["delegate", "--allow-net", "example.com", "x"]).stderr, /--allow-net applies to write delegates only/);
  assert.match(bridge(repo, env, ["delegate", "--bogus", "x"]).stderr, /Unknown option --bogus/);
  assert.match(bridge(repo, env, ["nope"]).stderr, /unknown command: nope/);
  assert.equal(runDirs(state).length, 0);
});

test("--effort is checked against agy models (E16)", (t) => {
  const { repo, env } = setup(t);
  const r = bridge(repo, env, ["delegate", "--model", "gemini-pro-orchestrator", "--effort", "high", "--json", "x"]);
  const record = JSON.parse(r.stdout);
  assert.equal(record.status, "failed");
  assert.match(record.result.reasons.join(" "), /effort/i);
});

test("check reports ready with the fake agy and warns about global git includes (S6)", (t) => {
  const { repo, state, env } = setup(t);
  const gitconfig = path.join(state, "gitconfig");
  fs.writeFileSync(gitconfig, '[includeIf "hasconfig:remote.*.url:https://example.com/**"]\n\tpath = ~/.config/git/work.inc\n');
  const r = bridge(repo, { ...env, GIT_CONFIG_GLOBAL: gitconfig }, ["check"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /# Antigravity check: READY/);
  assert.match(r.stdout, /global git config includes other files/);
  const json = JSON.parse(bridge(repo, env, ["check", "--json"]).stdout);
  assert.equal(json.ready, true);
  assert.ok(!json.warnings.some((w) => w.includes("global git config")));
});

test("check is not ready when agy is signed out or too old", (t) => {
  const { repo, env } = setup(t);
  const signedOut = bridge(repo, { ...env, FAKE_AGY_USAGE_FAIL: "1" }, ["check"]);
  assert.equal(signedOut.code, 1);
  assert.match(signedOut.stdout, /\[FAIL\] sign-in: not signed in/);
  const old = bridge(repo, { ...env, FAKE_AGY_VERSION: "1.5.20" }, ["check"]);
  assert.match(old.stdout, /\[FAIL\] agy: agy 1\.5\.20 is older than the supported floor 1\.5\.24/);
  const missing = bridge(repo, { ...env, ANTIGRAVITY_AGY_BIN: "/nonexistent/agy" }, ["check"]);
  assert.match(missing.stdout, /\[FAIL\] agy: not found/);
});

test("usage lists quota and models without starting a run", (t) => {
  const { repo, state, env } = setup(t);
  const r = bridge(repo, env, ["usage"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Gemini Models, weekly: 97\.0% left/);
  assert.match(r.stdout, /gemini-4-hydrogen-low/);
  assert.equal(runDirs(state).length, 0);
});
