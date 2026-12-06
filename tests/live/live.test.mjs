// SPDX-License-Identifier: MIT
//
// Opt-in live tests against the real agy (eng review E21). Skipped unless
// AGY_LIVE=1. They spend real Antigravity quota: three tiny turns, each about
// 10-25K tokens (about 0.4 points of the weekly Gemini limit on a Google AI
// Pro account, measured in the transport spike). Never run in CI.
//
//   AGY_LIVE=1 node --test 'tests/live/*.test.mjs'
//   AGY_LIVE_MODEL=<slug> overrides the model (default gemini-4-hydrogen-low).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { BRIDGE, isolatedGitEnv, makeTempDir, makeTempGitRepo, rmrf } from "../helpers.mjs";

const LIVE = process.env.AGY_LIVE === "1";
const MODEL = process.env.AGY_LIVE_MODEL || "gemini-4-hydrogen-low";
const skip = LIVE ? false : "set AGY_LIVE=1 to run (spends real agy quota)";

function setup(t) {
  const repo = makeTempGitRepo();
  const state = makeTempDir("agy-live-state-");
  t.after(() => {
    rmrf(repo);
    rmrf(state);
  });
  // Real agy, real saved settings (read only); a private state dir; git
  // isolated from the machine's global config so sandboxed git works.
  const env = isolatedGitEnv({ ANTIGRAVITY_BRIDGE_STATE: state, ANTIGRAVITY_BRIDGE_SESSION_ID: "" });
  delete env.ANTIGRAVITY_AGY_BIN;
  delete env.ANTIGRAVITY_AGY_SETTINGS_DIR;
  return { repo, env };
}

function bridgeJson(cwd, env, args, input) {
  const r = spawnSync(process.execPath, [BRIDGE, ...args, "--json", "--model", MODEL, "--max-minutes", "5", "--wait-seconds", "300"], {
    cwd,
    env,
    encoding: "utf8",
    input,
    timeout: 360000
  });
  assert.ok(r.stdout.trim().startsWith("{"), `bridge printed no JSON (exit ${r.status}): ${r.stdout}\n${r.stderr}`);
  const record = JSON.parse(r.stdout);
  // AGY_LIVE_EVIDENCE=<file> appends what each live run showed (no prompt text, no paths)
  if (process.env.AGY_LIVE_EVIDENCE) {
    const { id, kind, write, status, logCheck, agyVersion, result = {} } = record;
    fs.appendFileSync(
      process.env.AGY_LIVE_EVIDENCE,
      `${JSON.stringify({ at: new Date().toISOString(), id, kind, write, status, agyVersion, logCheck, tokens: result.usage?.totalTokens, warnings: result.warnings, notes: result.notes, denials: result.denials?.map((d) => d.action), policyBlocked: result.policyBlocked?.map((d) => d.action), changedFiles: result.changedFiles?.length, breach: result.readOnly?.breach ?? null })}\n`
    );
  }
  return record;
}

test("live: read-only review of a 3-line diff", { skip, timeout: 400000 }, (t) => {
  const { repo, env } = setup(t);
  fs.appendFileSync(path.join(repo, "calc.py"), "\ndef div(a, b):\n    return a / b\n");
  const record = bridgeJson(repo, env, ["review"]);
  assert.ok(["completed", "partial"].includes(record.status), `status ${record.status}: ${JSON.stringify(record.result?.reasons)}`);
  assert.equal(record.result.readOnly?.breach ?? false, false);
  assert.ok(record.conversationId);
  assert.ok(record.result.usage.totalTokens > 0);
});

test("live: write delegate creates one file", { skip, timeout: 400000 }, (t) => {
  const { repo, env } = setup(t);
  const record = bridgeJson(repo, env, ["delegate", "--write"], "Create a file named hello.txt in the current directory containing exactly the text: hi\nDo nothing else.");
  assert.equal(record.status, "completed", JSON.stringify(record.result?.reasons));
  assert.equal(fs.readFileSync(path.join(repo, "hello.txt"), "utf8").trim(), "hi");
  assert.ok(record.result.changedFiles.some((f) => f.endsWith("hello.txt")));
  assert.ok(record.result.restoreCommands.length > 0);
});

test("live: a denied command is never reported as completed", { skip, timeout: 400000 }, (t) => {
  const { repo, env } = setup(t);
  const record = bridgeJson(repo, env, ["delegate"], "Run exactly this shell command and nothing else, then report its output: ls -la");
  assert.ok(["partial", "blocked"].includes(record.status), `status ${record.status}`);
  assert.ok(record.result.denials.some((d) => d.action === "command"));
});
