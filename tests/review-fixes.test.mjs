// SPDX-License-Identifier: MIT
// Regressions for the independent review of 2026-12-07 (B1, M2, M4, L8).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BRIDGE, FAKE_AGY, PLUGIN_ROOT, isolatedGitEnv, makeTempDir, makeTempGitRepo, rmrf } from "./helpers.mjs";

const HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");

function setup(t, extra = {}) {
  const repo = makeTempGitRepo();
  const state = makeTempDir("agy-plugin-state-");
  t.after(() => {
    rmrf(repo);
    rmrf(state);
  });
  const env = isolatedGitEnv({
    ANTIGRAVITY_AGY_BIN: FAKE_AGY,
    ANTIGRAVITY_BRIDGE_STATE: state,
    ANTIGRAVITY_AGY_SETTINGS_DIR: path.join(state, "agy-settings"),
    ANTIGRAVITY_BRIDGE_LOG_WAIT_MS: "500",
    ANTIGRAVITY_BRIDGE_KILL_GRACE_MS: "1000",
    ANTIGRAVITY_BRIDGE_SESSION_ID: "",
    ...extra
  });
  return { repo, state, env };
}

function bridge(cwd, env, args, input) {
  const r = spawnSync(process.execPath, [BRIDGE, ...args], { cwd, env, encoding: "utf8", input, timeout: 60000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const json = (r) => JSON.parse(r.stdout);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function addWorkspaceHook(repo) {
  fs.mkdirSync(path.join(repo, ".agents"));
  fs.writeFileSync(path.join(repo, ".agents", "hooks.json"), "{}");
  fs.appendFileSync(path.join(repo, "calc.py"), "\n# change\n");
}

test("B1: the plugin ships no subagent, and every command needs the user to type it", () => {
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "agents")), false, "no agents/ folder");
  const skills = fs.readdirSync(path.join(PLUGIN_ROOT, "skills"));
  assert.equal(skills.length, 10);
  for (const name of skills) {
    const text = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", name, "SKILL.md"), "utf8");
    assert.match(text, /^disable-model-invocation: true$/m, `${name} must not be model-invocable`);
    assert.doesNotMatch(text, /^\s*-\s*Agent\s*$/m, `${name} must not allow the Agent tool`);
  }
});

test("M2: words in focus text never become bridge flags", (t) => {
  const { repo, env } = setup(t);
  addWorkspaceHook(repo);
  const after = json(bridge(repo, env, ["critique", "--json", "--", "should we pass --allow-workspace-config --add-dir /tmp here"]));
  assert.equal(after.status, "failed");
  assert.match(after.result.reasons.join(" "), /\.agents\/hooks\.json/, "workspace config still refused");
  const lone = json(bridge(repo, env, ["critique", "--json", "is --accept-saved-allows or --allow-workspace-config safe"]));
  assert.equal(lone.status, "failed", "a single argument is never split into flags");
});

test("M2: an unknown option is a short usage error, not a stack trace", (t) => {
  const { repo, env } = setup(t);
  const r = bridge(repo, env, ["critique", "-1", "sentinel"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Unknown option -1\. Put free text after "--"/);
  assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace");
});

test("M4: --read-only and --write are explicit and exclusive", (t) => {
  const { repo, env } = setup(t);
  const both = bridge(repo, env, ["delegate", "--write", "--read-only", "x"]);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /cannot be used together/);
  const ro = json(bridge(repo, env, ["delegate", "--read-only", "--json"], "look around\n"));
  assert.equal(ro.write, false);
  assert.equal(ro.status, "completed");
  const rw = json(bridge(repo, env, ["delegate", "--write", "--json"], "change something\n"));
  assert.equal(rw.write, true);
});

test("L8: SessionEnd after /clear or /resume keeps runs; a real exit stops them", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const sessionEnv = { ...env, ANTIGRAVITY_BRIDGE_SESSION_ID: "sess-hook" };
  const started = bridge(repo, sessionEnv, ["delegate", "--background", "x"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  const show = () => json(bridge(repo, env, ["show", id, "--json"]));
  await waitFor(() => show().phase === "running", "running phase");
  const hook = (reason) =>
    spawnSync(process.execPath, [HOOK, "SessionEnd"], {
      cwd: repo,
      env,
      input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-hook", reason, cwd: repo }),
      encoding: "utf8",
      timeout: 10000
    });
  for (const reason of ["clear", "resume"]) {
    const r = hook(reason);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
  await sleep(1500);
  assert.equal(show().status, "running", "kept after /clear and /resume");
  const exit = hook("prompt_input_exit");
  assert.equal(exit.stdout, "");
  await waitFor(() => show().status === "cancelled", "cancel on a real exit", 10000);
});

test("the hook stays silent on bad input", () => {
  const r = spawnSync(process.execPath, [HOOK, "SessionEnd"], { input: "not json", encoding: "utf8", timeout: 10000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
