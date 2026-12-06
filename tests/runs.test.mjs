// SPDX-License-Identifier: MIT
// Launcher, worker, stop, timeout, leftovers and lost workers, end to end
// through the bridge CLI with the fake agy (never the real one).

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BRIDGE, FAKE_AGY, isolatedGitEnv, makeTempDir, makeTempGitRepo, rmrf } from "./helpers.mjs";

function envFor(stateDir, extra = {}) {
  return isolatedGitEnv({
    ANTIGRAVITY_AGY_BIN: FAKE_AGY,
    ANTIGRAVITY_BRIDGE_STATE: stateDir,
    ANTIGRAVITY_AGY_SETTINGS_DIR: path.join(stateDir, "agy-settings"),
    ANTIGRAVITY_BRIDGE_KILL_GRACE_MS: "1000",
    ANTIGRAVITY_BRIDGE_RESULT_GRACE_MS: "1500",
    ANTIGRAVITY_BRIDGE_LOG_WAIT_MS: "500",
    ANTIGRAVITY_BRIDGE_SESSION_ID: "",
    ...extra
  });
}

function bridge(cwd, env, args, input) {
  const result = spawnSync(process.execPath, [BRIDGE, ...args], { cwd, env, encoding: "utf8", input, timeout: 60000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function bridgeJson(cwd, env, args, input) {
  const result = bridge(cwd, env, [...args, "--json"], input);
  try {
    return { ...result, json: JSON.parse(result.stdout) };
  } catch {
    throw new Error(`not JSON (exit ${result.code}): ${result.stdout}\n${result.stderr}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 20000, stepMs = 100, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(stepMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const r = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  return r.status === 0 && !/^Z/.test(r.stdout.trim());
}

function setup(t, extraEnv = {}) {
  const repo = makeTempGitRepo();
  const state = makeTempDir("agy-plugin-state-");
  t.after(() => {
    rmrf(repo);
    rmrf(state);
  });
  return { repo, state, env: envFor(state, extraEnv) };
}

function runRecord(env, cwd, id) {
  return bridgeJson(cwd, env, ["show", id]).json;
}

test("foreground read-only delegate completes and reports the conversation", (t) => {
  const { repo, env } = setup(t);
  const r = bridge(repo, env, ["delegate", "explain calc.py"]);
  assert.equal(r.code, 0, r.stderr);
  const [first] = r.stdout.split("\n");
  assert.match(first, /^Run delegate-\S+ started\. Stop it with: node ".*antigravity-bridge\.mjs" stop delegate-\S+$/);
  assert.match(r.stdout, /# Antigravity delegate \(read-only\): completed/);
  assert.match(r.stdout, /Continue in agy: cd .* && agy -r [0-9a-f-]{36}/);
});

test("settings mismatch: the prompt is never sent and the run fails (S3)", (t) => {
  const record = path.join(makeTempDir("agy-rec-"), "rec.ndjson");
  const { repo, env } = setup(t, { FAKE_AGY_LOG: "mismatch", FAKE_AGY_RECORD: record });
  const r = bridgeJson(repo, env, ["delegate", "do something"]);
  assert.equal(r.json.status, "failed");
  assert.match(r.json.result.reasons.join(" "), /different permission setup; the prompt was not sent/);
  const calls = fs.readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].stdin.includes('"event":"user"'), "no user event reached agy");
});

test("missing effective-settings line: the run goes ahead with a warning (S3)", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_LOG: "missing" });
  const r = bridgeJson(repo, env, ["delegate", "explain"]);
  assert.equal(r.json.status, "completed");
  assert.match(r.json.result.warnings.join("\n"), /could not be verified/);
});

test("write run reporting request-review aborts with the sandbox hint (E19)", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_NO_SANDBOX: "1" });
  const r = bridgeJson(repo, env, ["delegate", "--write", "edit calc.py"]);
  assert.equal(r.json.status, "failed");
  assert.match(r.json.result.reasons.join(" "), /sandbox/i);
});

test("soft denial with an empty answer is blocked, not completed", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "soft-denial-empty" });
  const r = bridgeJson(repo, env, ["delegate", "--write", "run ls"]);
  assert.equal(r.json.status, "blocked");
});

test("a deny-rule ERROR step makes a read-only delegate partial", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "deny-rule-error-default" });
  const r = bridgeJson(repo, env, ["delegate", "look around"]);
  assert.equal(r.json.status, "partial");
  assert.ok(r.json.result.denials.length >= 2);
});

test("unknown agy events: completed plus the warning (E24)", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "unknown-event" });
  const r = bridgeJson(repo, env, ["delegate", "--write", "check git"]);
  assert.equal(r.json.status, "completed");
  assert.match(r.json.result.warnings.join("\n"), /agy sent 1 event types? this plugin does not know/);
});

test("quota exhausted: failed before agy starts (E10)", (t) => {
  const record = path.join(makeTempDir("agy-rec-"), "rec.ndjson");
  const { repo, env } = setup(t, { FAKE_AGY_QUOTA_ZERO: "1", FAKE_AGY_RECORD: record });
  const r = bridgeJson(repo, env, ["delegate", "anything"]);
  assert.equal(r.json.status, "failed");
  assert.match(r.json.result.reasons.join(" "), /quota exhausted until 2026-12-06T21:19:56Z/);
  assert.equal(fs.existsSync(record), false, "agy print mode never started");
});

test("workspace agy config refuses the run (E4)", (t) => {
  const { repo, env } = setup(t);
  fs.mkdirSync(path.join(repo, ".agents"));
  fs.writeFileSync(path.join(repo, ".agents", "hooks.json"), "{}");
  const r = bridgeJson(repo, env, ["delegate", "anything"]);
  assert.equal(r.json.status, "failed");
  assert.match(r.json.result.reasons.join(" "), /\.agents\/hooks\.json/);
  const allowed = bridgeJson(repo, env, ["delegate", "--allow-workspace-config", "anything"]);
  assert.equal(allowed.json.status, "completed");
  assert.match(allowed.json.result.warnings.join("\n"), /allow-workspace-config/);
});

test("agy that does not exit after its result is stopped after the grace period", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "no-exit-after-result" });
  const r = bridgeJson(repo, env, ["delegate", "--write", "x"]);
  assert.equal(r.json.status, "completed");
  assert.match(r.json.result.notes.join("\n"), /did not exit within 10 s of its result/);
});

test("a child left behind by an agy that exits by itself is stopped (S5)", async (t) => {
  const pidFile = path.join(makeTempDir("agy-pid-"), "child.pid");
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "leave-child", FAKE_AGY_CHILD_PID_FILE: pidFile });
  const r = bridgeJson(repo, env, ["delegate", "--write", "start something"]);
  assert.equal(r.json.status, "completed");
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  await waitFor(() => !alive(childPid), { what: "leftover child to die", timeoutMs: 5000 });
  assert.match(r.json.result.notes.join("\n"), /stopped 1 process\(es\) agy left running/);
});

test("background run, runs, show, and stop with a setsid child (E27)", async (t) => {
  const pidFile = path.join(makeTempDir("agy-pid-"), "child.pid");
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "setsid-child-hang", FAKE_AGY_CHILD_PID_FILE: pidFile });
  const started = bridge(repo, env, ["delegate", "--write", "--background", "long job"]);
  assert.equal(started.code, 0, started.stderr);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  await waitFor(() => runRecord(env, repo, id).phase === "running", { what: "running phase" });
  await waitFor(() => fs.existsSync(pidFile), { what: "child pid file" });
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(alive(childPid));
  const runs = bridge(repo, env, ["runs"]);
  assert.match(runs.stdout, new RegExp(`\\| ${id} \\| delegate \\(write\\) \\| running`));
  const stopped = bridgeJson(repo, env, ["stop", id]);
  assert.equal(stopped.json.status, "cancelled");
  await waitFor(() => !alive(childPid), { what: "setsid child to die", timeoutMs: 5000 });
  const shown = bridge(repo, env, ["show", id]);
  assert.match(shown.stdout, /# Antigravity delegate \(write\): cancelled/);
  assert.match(shown.stdout, /To undo agy's changes:/);
});

test("wall-clock limit: timed-out, never completed (S5)", (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const r = bridgeJson(repo, env, ["delegate", "--max-minutes", "0.03", "hang"]);
  assert.equal(r.json.status, "timed-out");
});

test("killing the waiter's process tree leaves the worker running", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const waiter = spawn(process.execPath, [BRIDGE, "delegate", "--write", "hang please"], { cwd: repo, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  waiter.stdout.on("data", (c) => (stdout += c));
  const id = await waitFor(() => /Run (\S+) started/.exec(stdout)?.[1], { what: "start line" });
  await waitFor(() => runRecord(env, repo, id).phase === "running", { what: "running phase" });
  process.kill(-waiter.pid, "SIGKILL");
  await sleep(500);
  const record = runRecord(env, repo, id);
  assert.equal(record.status, "running");
  assert.ok(alive(record.workerPid), "worker survived");
  const stopped = bridgeJson(repo, env, ["stop", id]);
  assert.equal(stopped.json.status, "cancelled");
});

test("a dead worker is marked failed: worker lost, and its agy is stopped (E7)", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const started = bridge(repo, env, ["delegate", "--background", "hang"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  const record = await waitFor(() => {
    const r = runRecord(env, repo, id);
    return r.phase === "running" ? r : null;
  }, { what: "running phase" });
  process.kill(record.workerPid, "SIGKILL");
  await waitFor(() => !alive(record.workerPid), { what: "worker death" });
  const listed = bridgeJson(repo, env, ["runs"]);
  const entry = listed.json.find((r) => r.id === id);
  assert.equal(entry.status, "failed");
  const shown = runRecord(env, repo, id);
  assert.match(shown.result.reasons[0], /worker lost/);
  await waitFor(() => !alive(record.agyPid), { what: "orphaned agy to be killed", timeoutMs: 5000 });
});

test("SessionEnd stops only that session's runs", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const mine = bridge(repo, { ...env, ANTIGRAVITY_BRIDGE_SESSION_ID: "sess-a" }, ["delegate", "--background", "a"]);
  const other = bridge(repo, { ...env, ANTIGRAVITY_BRIDGE_SESSION_ID: "sess-b" }, ["delegate", "--background", "b"]);
  const idA = /Run (\S+) started/.exec(mine.stdout)[1];
  const idB = /Run (\S+) started/.exec(other.stdout)[1];
  await waitFor(() => runRecord(env, repo, idA).phase === "running" && runRecord(env, repo, idB).phase === "running", { what: "both running" });
  const end = bridge(repo, env, ["_session-end", "sess-a"]);
  assert.equal(end.stdout, "");
  await waitFor(() => runRecord(env, repo, idA).status === "cancelled", { what: "session run cancelled" });
  assert.equal(runRecord(env, repo, idB).status, "running");
  bridgeJson(repo, env, ["stop", idB]);
});

test("delegate --resume-last reuses the recorded conversation", (t) => {
  const record = path.join(makeTempDir("agy-rec-"), "rec.ndjson");
  const { repo, env } = setup(t, { FAKE_AGY_RECORD: record });
  const first = bridgeJson(repo, env, ["delegate", "first"]);
  const conversation = first.json.conversationId;
  assert.ok(conversation);
  const candidate = bridgeJson(repo, env, ["resume-candidate"]);
  assert.equal(candidate.json.available, true);
  assert.equal(candidate.json.conversationId, conversation);
  const second = bridgeJson(repo, env, ["delegate", "--resume-last", "continue"]);
  assert.equal(second.json.status, "completed");
  const calls = fs.readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const argv = calls.at(-1).argv;
  assert.equal(argv[argv.indexOf("--conversation") + 1], conversation);
  const convs = bridgeJson(repo, env, ["conversations"]);
  assert.equal(convs.json[0].conversationId, conversation);
});

// ---- regressions from the integration review (_session/build/review-integration.md)

test("leftover sweep works under a non-English locale (review item 1)", async (t) => {
  const pidFile = path.join(makeTempDir("agy-pid-"), "child.pid");
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "leave-child", FAKE_AGY_CHILD_PID_FILE: pidFile, LC_ALL: "de_DE.UTF-8", LANG: "de_DE.UTF-8" });
  const r = bridgeJson(repo, env, ["delegate", "--write", "start something"]);
  assert.equal(r.json.status, "completed");
  assert.match(r.json.result.notes.join("\n"), /stopped 1 process\(es\) agy left running/);
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  await waitFor(() => !alive(childPid), { what: "leftover child to die", timeoutMs: 5000 });
});

test("a failing ps never marks a live run lost (review item 2)", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const started = bridge(repo, env, ["delegate", "--background", "hang"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  await waitFor(() => runRecord(env, repo, id).phase === "running", { what: "running phase" });
  const shim = makeTempDir("agy-ps-shim-");
  fs.writeFileSync(path.join(shim, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const listed = bridgeJson(repo, { ...env, PATH: `${shim}:${env.PATH}` }, ["runs"]);
  assert.equal(listed.json.find((r) => r.id === id).status, "running");
  const other = bridgeJson(repo, { ...env, LC_ALL: "de_DE.UTF-8", TZ: "Asia/Tokyo" }, ["runs"]);
  assert.equal(other.json.find((r) => r.id === id).status, "running", "another locale or TZ is not evidence");
  assert.equal(bridgeJson(repo, env, ["stop", id]).json.status, "cancelled");
});

test("a stop right after a background launch is recorded as cancelled (review item 4)", async (t) => {
  const { repo, state, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const started = bridge(repo, env, ["delegate", "--background", "x"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  // signal the worker at once, before its module has loaded (the ~30 ms race window)
  const reposDir = path.join(state, "repos");
  const dir = path.join(reposDir, fs.readdirSync(reposDir)[0], "runs", id);
  const { pid } = JSON.parse(fs.readFileSync(path.join(dir, "worker.json"), "utf8"));
  fs.writeFileSync(path.join(dir, "stop.json"), JSON.stringify({ reason: "session-end" }));
  process.kill(pid, "SIGTERM");
  const record = await waitFor(() => {
    const r = runRecord(env, repo, id);
    return ["cancelled", "failed"].includes(r.status) ? r : null;
  }, { what: "terminal record" });
  assert.equal(record.status, "cancelled", JSON.stringify(record.result?.reasons));
});

test("a stop is honoured even when the stopper's ps fails (re-check N1)", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const started = bridge(repo, env, ["delegate", "--background", "hang"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  await waitFor(() => runRecord(env, repo, id).phase === "running", { what: "running phase" });
  const shim = makeTempDir("agy-ps-shim-");
  fs.writeFileSync(path.join(shim, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  bridge(repo, { ...env, PATH: `${shim}:${env.PATH}` }, ["stop", id, "--json"]);
  const record = await waitFor(() => {
    const r = runRecord(env, repo, id);
    return r.status === "cancelled" ? r : null;
  }, { what: "cancel via stop.json", timeoutMs: 10000 });
  await waitFor(() => !alive(record.agyPid), { what: "agy to exit", timeoutMs: 5000 });
});

test("a stop during the checks keeps agy from starting (review item 5)", async (t) => {
  const recordFile = path.join(makeTempDir("agy-rec-"), "rec.ndjson");
  const { repo, env } = setup(t, { FAKE_AGY_VERSION_DELAY_MS: "1500", FAKE_AGY_RECORD: recordFile });
  const started = bridge(repo, env, ["delegate", "--write", "--background", "x"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  await waitFor(() => runRecord(env, repo, id).phase === "checks", { what: "checks phase" });
  const stopped = bridgeJson(repo, env, ["stop", id]);
  assert.equal(stopped.json.status, "cancelled");
  const record = runRecord(env, repo, id);
  assert.equal(record.agyPid, undefined, "agy never started");
  assert.equal(fs.existsSync(recordFile), false, "no print-mode agy process ran");
  assert.match(record.result.notes.join("\n"), /no prompt was sent/);
});

test("a plain stop never cancels another session's run (review item 6)", async (t) => {
  const { repo, env } = setup(t, { FAKE_AGY_SCENARIO: "hang" });
  const started = bridge(repo, { ...env, ANTIGRAVITY_BRIDGE_SESSION_ID: "sess-b" }, ["delegate", "--background", "b"]);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  await waitFor(() => runRecord(env, repo, id).phase === "running", { what: "running phase" });
  const r = bridge(repo, { ...env, ANTIGRAVITY_BRIDGE_SESSION_ID: "sess-a" }, ["stop"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /no active run in this Claude session/);
  assert.equal(runRecord(env, repo, id).status, "running");
  bridgeJson(repo, env, ["stop", id]);
});

test("the worker exits promptly after finishing (review item 7)", async (t) => {
  const { repo, env } = setup(t);
  const r = bridgeJson(repo, env, ["delegate", "x"]);
  await waitFor(() => !alive(r.json.workerPid), { what: "worker exit", timeoutMs: 5000 });
});

test("--state-dir=DIR is honoured and JSON mode puts the start line on stderr (review items 10, 13)", (t) => {
  const { repo, env } = setup(t);
  const custom = makeTempDir("agy-custom-state-");
  t.after(() => rmrf(custom));
  const r = bridge(repo, env, ["delegate", `--state-dir=${custom}`, "--json", "x"]);
  assert.equal(JSON.parse(r.stdout).status, "completed");
  assert.match(r.stderr, /^Run delegate-\S+ started\. Stop it with:/);
  assert.ok(fs.existsSync(path.join(custom, "repos")), "records went to the --state-dir folder");
});

// ---- regressions from the independent review (_session/review/independent-review-2026-12-07.md)

test("agy never gets the Gemini API key variables; the rest of the env still reaches it (review L1)", (t) => {
  const recordFile = path.join(makeTempDir("agy-rec-"), "rec.ndjson");
  const { repo, env } = setup(t, { FAKE_AGY_RECORD: recordFile, GEMINI_API_KEY: "test-not-a-key", GOOGLE_API_KEY: "test-not-a-key" });
  assert.equal(env.GEMINI_API_KEY, "test-not-a-key", "the bridge's env has the key");
  assert.equal(env.GOOGLE_API_KEY, "test-not-a-key", "the bridge's env has the key");
  const r = bridgeJson(repo, env, ["delegate", "x"]);
  assert.equal(r.json.status, "completed");
  // the record exists only because FAKE_AGY_RECORD reached agy: other variables pass through
  const calls = fs.readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].keyEnv, { GEMINI_API_KEY: false, GOOGLE_API_KEY: false });
  assert.ok(!fs.readFileSync(recordFile, "utf8").includes("test-not-a-key"), "the fake records booleans only");
});

async function startHangWithSetsidChild(t, extraEnv = {}) {
  const pidFile = path.join(makeTempDir("agy-pid-"), "child.pid");
  const { repo, state, env } = setup(t, { FAKE_AGY_SCENARIO: "setsid-child-hang", FAKE_AGY_CHILD_PID_FILE: pidFile, ...extraEnv });
  const started = bridge(repo, env, ["delegate", "--background", "long job"]);
  assert.equal(started.code, 0, started.stderr);
  const id = /Run (\S+) started/.exec(started.stdout)[1];
  const record = await waitFor(() => {
    const r = runRecord(env, repo, id);
    return r.phase === "running" ? r : null;
  }, { what: "running phase" });
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim(), { what: "child pid file" });
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  t.after(() => {
    try {
      process.kill(childPid, "SIGKILL");
    } catch {
      // already gone
    }
  });
  assert.ok(alive(childPid));
  // the worker saves its descendant records (pid, pgid, start) to the run dir
  const reposDir = path.join(state, "repos");
  const saved = path.join(reposDir, fs.readdirSync(reposDir)[0], "runs", id, "descendants.json");
  const rows = await waitFor(() => {
    const data = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, "utf8")) : null;
    return data?.processes?.some((p) => p.pid === childPid) ? data.processes : null;
  }, { what: "descendants.json with the child", timeoutMs: 5000 });
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["pgid", "pid", "start"]);
  return { repo, env, id, record, childPid };
}

test("a dead worker's leftover setsid child is stopped by runs (review L4)", async (t) => {
  const { repo, env, id, record, childPid } = await startHangWithSetsidChild(t);
  process.kill(record.workerPid, "SIGKILL");
  await waitFor(() => !alive(record.workerPid), { what: "worker death" });
  const listed = bridgeJson(repo, env, ["runs"]);
  assert.equal(listed.json.find((r) => r.id === id).status, "failed");
  await waitFor(() => !alive(childPid), { what: "leftover child to die", timeoutMs: 5000 });
  await waitFor(() => !alive(record.agyPid), { what: "orphaned agy to die", timeoutMs: 5000 });
});

test("SessionEnd with a dead worker cancels the run and stops agy and its leftover child (review L4)", async (t) => {
  const { repo, env, id, record, childPid } = await startHangWithSetsidChild(t, { ANTIGRAVITY_BRIDGE_SESSION_ID: "sess-l4" });
  process.kill(record.workerPid, "SIGKILL");
  await waitFor(() => !alive(record.workerPid), { what: "worker death" });
  const end = bridge(repo, env, ["_session-end", "sess-l4"]);
  assert.equal(end.stdout, "");
  await waitFor(() => !alive(childPid), { what: "leftover child to die", timeoutMs: 5000 });
  await waitFor(() => !alive(record.agyPid), { what: "orphaned agy to die", timeoutMs: 5000 });
  const shown = runRecord(env, repo, id);
  assert.equal(shown.status, "cancelled");
  assert.equal(shown.result.stopReason, "session-end");
});

test("each launch keeps only the newest runs of the repo (review L2)", (t) => {
  const { repo, state, env } = setup(t, { ANTIGRAVITY_BRIDGE_KEEP_RUNS: "2" });
  const ids = [];
  for (const task of ["one", "two", "three"]) {
    const r = bridgeJson(repo, env, ["delegate", task]);
    assert.equal(r.json.status, "completed");
    ids.push(r.json.id);
  }
  const reposDir = path.join(state, "repos");
  const left = fs.readdirSync(path.join(reposDir, fs.readdirSync(reposDir)[0], "runs")).sort();
  assert.deepEqual(left, ids.slice(1).sort(), "the oldest finished run was deleted at the third launch");
  assert.deepEqual(bridgeJson(repo, env, ["runs"]).json.map((r) => r.id).sort(), ids.slice(1).sort());
});
