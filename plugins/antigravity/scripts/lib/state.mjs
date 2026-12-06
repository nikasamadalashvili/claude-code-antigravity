// SPDX-License-Identifier: MIT
//
// Run records in the state directory (design "Architecture", eng review E7).
//
//   <state>/repos/<slug>-<hash>/runs/<run-id>/run.json     the record
//                                            /worker.log   worker stdout+stderr
//                                            /agy.stdout.ndjson, agy.stderr.txt, agy.log, prompt.txt
//                                            /stop.json    stop request (stop or SessionEnd)
//   <state>/cache/usage.json                                agy usage cache (E10)
//
// One writer: the launcher creates run.json once (queued); after that only
// the worker writes it. The one exception is "failed: worker lost", written
// by runs/show/stop with a compare-and-set under the record's lock. Every
// write is a temp file plus rename.

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sleepSync } from "./process.mjs";

export const STATE_ENV = "ANTIGRAVITY_BRIDGE_STATE";
export const TERMINAL_STATUSES = new Set(["completed", "partial", "blocked", "failed", "timed-out", "cancelled"]);
export const ACTIVE_STATUSES = new Set(["queued", "running"]);

let stateDirOverride = null;

/** Set by --state-dir. */
export function setStateDirOverride(dir) {
  stateDirOverride = dir ? path.resolve(dir) : null;
}

export function resolveStateRoot(env = process.env) {
  if (stateDirOverride) return stateDirOverride;
  if (env[STATE_ENV]) return path.resolve(env[STATE_ENV]);
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, "antigravity-bridge");
  return path.join(os.homedir(), ".local", "state", "antigravity-bridge");
}

function canonical(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function repoKey(repoRoot) {
  const root = canonical(repoRoot);
  const slug = (path.basename(root) || "repo").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return `${slug}-${hash}`;
}

export function repoDir(repoRoot) {
  return path.join(resolveStateRoot(), "repos", repoKey(repoRoot));
}

export function runsDir(repoRoot) {
  return path.join(repoDir(repoRoot), "runs");
}

export function runDir(repoRoot, runId) {
  if (!/^[a-z0-9-]+$/i.test(String(runId))) throw new Error(`invalid run id: ${runId}`);
  return path.join(runsDir(repoRoot), runId);
}

export function runFile(repoRoot, runId, name) {
  return path.join(runDir(repoRoot, runId), name);
}

export function cacheDir() {
  return path.join(resolveStateRoot(), "cache");
}

export function generateRunId(kind = "run") {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(2, 14);
  return `${kind}-${stamp}-${randomBytes(3).toString("hex")}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath, value) {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

/** Run fn while holding <dir>/run.lock (O_EXCL). Stale locks older than 30 s are broken. */
export function withRunLock(dir, fn) {
  const lock = path.join(dir, "run.lock");
  fs.mkdirSync(dir, { recursive: true });
  // waiters outlast the 30 s stale threshold, so a lock left by a killed process is always broken
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    let fd = null;
    try {
      fd = fs.openSync(lock, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        // no ps or other slow work runs under this lock, so 30 s means its holder died
        if (age > 30_000) fs.rmSync(lock, { force: true });
      } catch {
        // lock vanished between calls
      }
      sleepSync(50);
      continue;
    }
    try {
      return fn();
    } finally {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
  throw new Error(`could not lock ${dir}`);
}

/** Launcher only: create the record once. */
export function createRunRecord(repoRoot, record) {
  const dir = runDir(repoRoot, record.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "run.json");
  if (fs.existsSync(file)) throw new Error(`run ${record.id} already exists`);
  writeJsonAtomic(file, record);
  return file;
}

export function readRun(repoRoot, runId) {
  return readJson(runFile(repoRoot, runId, "run.json"));
}

/** Worker only: merge a patch into its own record. */
export function patchRun(repoRoot, runId, patch) {
  const dir = runDir(repoRoot, runId);
  return withRunLock(dir, () => {
    const file = path.join(dir, "run.json");
    const current = readJson(file);
    if (!current) throw new Error(`run ${runId} has no record`);
    const next = { ...current, ...patch, updatedAt: nowIso() };
    writeJsonAtomic(file, next);
    return next;
  });
}

/**
 * Compare-and-set used by runs/show/stop for a lost worker (E7): writes
 * `next` only if `predicate(current)` still holds under the lock.
 */
export function compareAndSetRun(repoRoot, runId, predicate, patch) {
  const dir = runDir(repoRoot, runId);
  return withRunLock(dir, () => {
    const file = path.join(dir, "run.json");
    const current = readJson(file);
    if (!current || !predicate(current)) return { changed: false, record: current };
    const next = { ...current, ...patch, updatedAt: nowIso() };
    writeJsonAtomic(file, next);
    return { changed: true, record: next };
  });
}

export function listRuns(repoRoot) {
  const dir = runsDir(repoRoot);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    const record = readJson(path.join(dir, name, "run.json"));
    if (record) records.push(record);
  }
  return records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** All repos' records (for SessionEnd, which may not know the repo). */
export function listAllRuns() {
  const root = path.join(resolveStateRoot(), "repos");
  let repos = [];
  try {
    repos = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const repo of repos) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, repo, "runs"));
    } catch {
      continue;
    }
    for (const name of names) {
      const record = readJson(path.join(root, repo, "runs", name, "run.json"));
      if (record) out.push(record);
    }
  }
  return out;
}

/** Writable-state self test (E28): write and delete a temp file in each dir. */
export function probeWritable(dirs) {
  const failures = [];
  for (const dir of dirs) {
    const probe = path.join(dir, `.antigravity-probe-${process.pid}-${randomBytes(3).toString("hex")}`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(probe, "ok");
      fs.rmSync(probe, { force: true });
    } catch (error) {
      failures.push({ dir, error: error.code ?? error.message });
    }
  }
  return failures;
}
