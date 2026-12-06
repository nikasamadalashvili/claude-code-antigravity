// SPDX-License-Identifier: MIT
// State directory: run pruning (review L2) and the run lock (review U2).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  breakStaleLock,
  createRunRecord,
  KEEP_RUNS,
  pruneRuns,
  runsDir,
  setStateDirOverride,
  withRunLock
} from "../plugins/antigravity/scripts/lib/state.mjs";
import { makeTempDir, rmrf } from "./helpers.mjs";

function withState(t) {
  const state = makeTempDir("agy-plugin-state-");
  const repo = makeTempDir("agy-plugin-repo-");
  setStateDirOverride(state);
  t.after(() => {
    setStateDirOverride(null);
    rmrf(state);
    rmrf(repo);
  });
  return { state, repo };
}

function addRun(repo, id, minute, status) {
  createRunRecord(repo, { id, status, createdAt: `2026-12-07T10:${String(minute).padStart(2, "0")}:00.000Z` });
  fs.writeFileSync(path.join(runsDir(repo), id, "prompt.txt"), "code");
}

test("the run limit is 50 per repository (review L2)", () => {
  assert.equal(KEEP_RUNS, 50);
});

test("pruneRuns keeps the newest runs and deletes only older finished ones (review L2)", (t) => {
  const { state, repo } = withState(t);
  addRun(repo, "run-a", 1, "completed");
  addRun(repo, "run-b", 2, "running"); // old but active: never deleted
  addRun(repo, "run-c", 3, "queued"); // old but active: never deleted
  addRun(repo, "run-d", 4, "failed");
  addRun(repo, "run-e", 5, "cancelled"); // kept by keepIf
  addRun(repo, "run-f", 6, "completed");
  addRun(repo, "run-g", 7, "partial");
  fs.mkdirSync(path.join(runsDir(repo), "run-norecord")); // no run.json: left alone
  const { removed } = pruneRuns(repo, { keep: 2, keepIf: (r) => r.id === "run-e" });
  assert.deepEqual(removed.sort(), ["run-a", "run-d"]);
  assert.deepEqual(fs.readdirSync(runsDir(repo)).sort(), ["run-b", "run-c", "run-e", "run-f", "run-g", "run-norecord"]);
  // within the limit nothing goes
  assert.deepEqual(pruneRuns(repo, { keep: 50 }).removed, []);
  // a missing runs dir is not an error
  assert.deepEqual(pruneRuns(path.join(state, "no-such-repo")).removed, []);
});

test("withRunLock breaks a lock left by a dead holder and cleans up (review U2)", (t) => {
  const { state } = withState(t);
  const dir = path.join(state, "lockdir");
  fs.mkdirSync(dir);
  const lock = path.join(dir, "run.lock");
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const started = Date.now();
  assert.equal(withRunLock(dir, () => "ran"), "ran");
  assert.ok(Date.now() - started < 5000, "the stale lock was broken at once");
  assert.deepEqual(fs.readdirSync(dir), [], "no lock and no renamed lock left behind");
});

test("breakStaleLock never removes a fresh lock another waiter just took (review U2 race)", (t) => {
  const { state } = withState(t);
  const lock = path.join(state, "run.lock");
  // waiter B saw a stale lock (this stat), then waiter A broke it and took a fresh one
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const seenByB = fs.statSync(lock);
  fs.rmSync(lock);
  fs.writeFileSync(lock, "A");
  const fresh = fs.statSync(lock);
  assert.equal(breakStaleLock(lock, seenByB), false);
  assert.equal(fs.statSync(lock).ino, fresh.ino, "A's lock is back under the lock name");
  assert.deepEqual(fs.readdirSync(state), ["run.lock"], "the renamed copy is gone");
  // the same inode number reused for the fresh lock is caught by its age
  assert.equal(breakStaleLock(lock, { ino: fresh.ino, mtimeMs: seenByB.mtimeMs }), false);
  assert.ok(fs.existsSync(lock));
  // two waiters that both saw the same stale lock: only one removes it
  fs.utimesSync(lock, old, old);
  const stale = fs.statSync(lock);
  assert.equal(breakStaleLock(lock, stale), true);
  assert.equal(breakStaleLock(lock, stale), false);
  assert.equal(fs.existsSync(lock), false);
});
