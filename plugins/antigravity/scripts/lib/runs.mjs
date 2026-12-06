// SPDX-License-Identifier: MIT
//
// Run lifecycle (design "Architecture", "Diagrams"; eng review E7, E10, E18,
// E27, E28; spike S3, S5).
//
//   launcher --(queued, once)--> run.json
//      | spawn detached worker (own process group), unref, print run id + stop command, exit
//      v
//   worker: version, models, quota (E10) -> saved denies, workspace config (E4) -> policy
//      -> guard.before (fingerprint, or write snapshot E5/E30)
//      -> spawn agy detached (pinned mode, generated --settings, --log-file)
//      -> wait for init -> check the effective-settings line (S3) -> prompt on stdin, close
//      -> stream -> run model; descendants tracked every second (S5), saved to descendants.json
//      <- stop request / SessionEnd / wall clock: SIGTERM agy's group, SIGKILL after 5 s
//      -> first result + 10 s grace, then kill if agy is still alive
//      -> after any exit: stop recorded descendants still alive (S5)
//      -> guard.after (a read-only breach fails the run) -> classify -> run.json (final)
//   runs/show/stop: running record + dead worker -> failed: worker lost (compare-and-set),
//      then stop agy's group and the processes in descendants.json (review L4)
//   SessionEnd: stop request; a dead worker gets the same treatment as above
//   every launch: delete finished runs beyond the newest KEEP_RUNS of the repo (review L2)
//   agy never gets the Gemini API key variables (review L1, agyEnv)

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildAgyArgs,
  createStreamParser,
  parseEffectiveSettings,
  parseModels,
  parseUsage,
  usageGroupForModel,
  userEvent,
  versionVerdict
} from "./agy.mjs";
import { classify } from "./classify.mjs";
import { checkWriteAfter, compareFingerprints, fingerprint, restoreCommands, takeWriteSnapshot } from "./guard.mjs";
import { buildPolicy, findWorkspaceConfig, readSavedPermissions, resolveModelEffort, verifyEffectiveSettings } from "./policy.mjs";
import {
  DescendantTracker,
  descendantsOf,
  processStartTime,
  processState,
  runCommand,
  signalGroup,
  sleep,
  sweepRecorded,
  terminateGroup
} from "./process.mjs";
import {
  ACTIVE_STATUSES,
  cacheDir,
  compareAndSetRun,
  createRunRecord,
  KEEP_RUNS,
  listAllRuns,
  listRuns,
  nowIso,
  patchRun,
  probeWritable,
  pruneRuns,
  readJson,
  readRun,
  resolveStateRoot,
  runDir,
  TERMINAL_STATUSES,
  writeJsonAtomic
} from "./state.mjs";

export const SESSION_ENV = "ANTIGRAVITY_BRIDGE_SESSION_ID";
export const DEFAULT_MAX_MINUTES = 30;
// agy keeps its settings here (install.md). ANTIGRAVITY_AGY_SETTINGS_DIR is a test knob only.
export const AGY_SETTINGS_DIR = process.env.ANTIGRAVITY_AGY_SETTINGS_DIR || path.join(os.homedir(), ".gemini", "antigravity-cli");
export const AGY_SETTINGS_FILE = path.join(AGY_SETTINGS_DIR, "settings.json");

const ms = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};
// Test knobs; defaults are the design's [estimated] values.
const KILL_GRACE_MS = () => ms("ANTIGRAVITY_BRIDGE_KILL_GRACE_MS", 5000);
const RESULT_GRACE_MS = () => ms("ANTIGRAVITY_BRIDGE_RESULT_GRACE_MS", 10000);
const INIT_TIMEOUT_MS = () => ms("ANTIGRAVITY_BRIDGE_INIT_TIMEOUT_MS", 120000);
// agy logs with glog-style buffering [inferred]; 15 s [estimated] tells a late line from a missing one
const LOG_WAIT_MS = () => ms("ANTIGRAVITY_BRIDGE_LOG_WAIT_MS", 15000);
const KEEP_RUNS_LIMIT = () => Math.max(1, Math.floor(ms("ANTIGRAVITY_BRIDGE_KEEP_RUNS", KEEP_RUNS)));
const QUOTA_CACHE_MS = 5 * 60 * 1000;
const DESCENDANTS_FILE = "descendants.json";

/**
 * Environment variables agy must never see (review L1). agy bills a Gemini API
 * key instead of the signed-in subscription when settings.json has
 * `modelProvider: "gemini"` and GEMINI_API_KEY is set (install.md "Using a
 * Gemini API key", settings.md `modelProvider`). GOOGLE_API_KEY is not read by
 * agy 1.5.x (install.md troubleshooting table) and is dropped as well, so no
 * key reaches agy or the commands it runs. With the key gone, an API-key setup
 * makes agy exit at startup instead of billing the key.
 */
export const AGY_DROPPED_ENV = Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);

/** The environment for every agy process the bridge starts: the caller's, minus AGY_DROPPED_ENV. */
export function agyEnv(env = process.env) {
  const out = { ...env };
  for (const name of AGY_DROPPED_ENV) delete out[name];
  return out;
}

/** The model saved in agy settings (read only; never edited). */
export function readSavedModel(file = AGY_SETTINGS_FILE) {
  const settings = readJson(file);
  return typeof settings?.model === "string" && settings.model ? settings.model : null;
}

export function agyBin() {
  return process.env.ANTIGRAVITY_AGY_BIN || "agy";
}

// ---------------------------------------------------------------- launcher

/**
 * Sandbox self-test (E28): a bridge running inside Claude Code's Bash sandbox
 * cannot write the state dir or agy's own settings dir.
 */
export function sandboxSelfTest() {
  return probeWritable([resolveStateRoot(), AGY_SETTINGS_DIR]);
}

/**
 * Create the record (queued) and spawn the detached worker. The worker is not
 * a descendant of the Bash command that ran the launcher, so Claude Code
 * killing that command's tree cannot reach it.
 */
export function launchRun({ repoRoot, kind, write, roots, options = {}, prompt, jsonSchema = null, bridgePath, meta = {} }) {
  const id = options.runId;
  const record = {
    id,
    kind,
    write: Boolean(write),
    repoRoot,
    roots,
    sessionId: process.env[SESSION_ENV] || null,
    status: "queued",
    phase: "queued",
    createdAt: nowIso(),
    options: {
      model: options.model ?? null,
      effort: options.effort ?? null,
      addDirs: options.addDirs ?? [],
      allowNet: options.allowNet ?? [],
      maxMinutes: options.maxMinutes ?? DEFAULT_MAX_MINUTES,
      allowWorkspaceConfig: Boolean(options.allowWorkspaceConfig),
      acceptSavedAllows: Boolean(options.acceptSavedAllows),
      resumeConversationId: options.resumeConversationId ?? null,
      jsonSchema
    },
    meta
  };
  createRunRecord(repoRoot, record);
  const dir = runDir(repoRoot, id);
  fs.writeFileSync(path.join(dir, "prompt.txt"), prompt);
  const logFd = fs.openSync(path.join(dir, "worker.log"), "a");
  const child = spawn(process.execPath, [bridgePath, "_worker", id, "--repo", repoRoot, "--state-dir", resolveStateRoot()], {
    cwd: repoRoot,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env
  });
  child.unref();
  fs.closeSync(logFd);
  writeJsonAtomic(path.join(dir, "worker.json"), { pid: child.pid, start: processStartTime(child.pid), spawnedAt: nowIso() });
  pruneOldRuns(repoRoot);
  return record;
}

/**
 * Review L2: keep the newest KEEP_RUNS runs of this repository and delete
 * older finished run dirs (prompt, transcripts, write-run tarball). A run that
 * a caller marked lost while its worker may still be alive (E7) is kept until
 * the worker is gone. Never throws: pruning must not fail a launch.
 */
export function pruneOldRuns(repoRoot, { keep = KEEP_RUNS_LIMIT() } = {}) {
  try {
    return pruneRuns(repoRoot, {
      keep,
      keepIf: (record) => {
        if (!record.lostAt) return false;
        const identity = workerIdentity(repoRoot, record);
        return Boolean(identity) && processState(identity.pid, identity.start) !== "dead";
      }
    });
  } catch {
    return { removed: [] };
  }
}

// ------------------------------------------------------------ lost workers

function workerIdentity(repoRoot, record) {
  if (record.workerPid) return { pid: record.workerPid, start: record.workerStart ?? null };
  const spawned = readJson(path.join(runDir(repoRoot, record.id), "worker.json"));
  return spawned ? { pid: spawned.pid, start: spawned.start ?? null, spawnedAt: spawned.spawnedAt } : null;
}

/** True when an active record's worker is gone (pid plus start time). */
export function workerLost(repoRoot, record) {
  if (!ACTIVE_STATUSES.has(record.status)) return false;
  const identity = workerIdentity(repoRoot, record);
  if (!identity) {
    // queued with no spawn record: lost only after a while
    return Date.now() - Date.parse(record.createdAt) > 30_000;
  }
  // only on evidence: a ps failure or timeout is "unknown", not lost
  return processState(identity.pid, identity.start) === "dead";
}

/**
 * Review L4: stop what a dead worker left behind. `extra` holds agy's
 * descendants seen just now (agy may have started more after the worker
 * died). Only processes whose start time still matches are signalled, never
 * the caller's own group (process.sweepRecorded). Never throws.
 */
export function sweepDescendants(repoRoot, runId, { extra = [], graceMs = 1000 } = {}) {
  try {
    const saved = readJson(path.join(runDir(repoRoot, runId), DESCENDANTS_FILE));
    const rows = [...(Array.isArray(saved?.processes) ? saved.processes : []), ...extra];
    return sweepRecorded(rows, { graceMs });
  } catch {
    return { stopped: 0, pids: [] };
  }
}

/**
 * E7 exception: mark an active record whose worker is gone (compare-and-set).
 * A stop request that the worker never got to handle (signal before its
 * handler existed) is recorded as cancelled with its reason; anything else
 * is failed: worker lost. Then agy's group is gone and the processes the
 * worker recorded in descendants.json are stopped (review L4).
 */
export function reconcileLost(repoRoot, record, { sweepGraceMs = 1000 } = {}) {
  if (!workerLost(repoRoot, record)) return record;
  let agyChildren = [];
  if (record.agyPgid && record.agyStart && processState(record.agyPgid, record.agyStart) === "alive") {
    try {
      agyChildren = descendantsOf(record.agyPid ?? record.agyPgid);
    } catch {
      // ps failed: the saved records still get swept
    }
    signalGroup(record.agyPgid, "SIGKILL");
  }
  const stopRequest = readJson(path.join(runDir(repoRoot, record.id), "stop.json"));
  const patch = stopRequest
    ? {
        status: "cancelled",
        result: {
          ...(record.result ?? {}),
          status: "cancelled",
          stopReason: stopRequest.reason ?? "stop",
          reasons: [`stopped (${stopRequest.reason ?? "stop"}) before the worker recorded a result`],
          warnings: record.write ? ["a write run may have changed files before it stopped; check `git status`"] : []
        }
      }
    : {
        status: "failed",
        result: {
          ...(record.result ?? {}),
          status: "failed",
          reasons: ["worker lost: the bridge worker exited without recording a result (killed, crashed, or the machine slept)"],
          warnings: record.write ? ["a write run may have changed files before the worker was lost; check `git status`"] : []
        }
      };
  // The expensive liveness check ran outside the lock; under the lock only
  // confirm the record has not changed since (no ps while holding it).
  const { record: next } = compareAndSetRun(
    repoRoot,
    record.id,
    (current) => ACTIVE_STATUSES.has(current.status) && current.updatedAt === record.updatedAt && current.status === record.status,
    { ...patch, phase: "done", finishedAt: nowIso(), lostAt: nowIso() }
  );
  // the worker is dead (evidence above), so its records are final
  sweepDescendants(repoRoot, record.id, { extra: agyChildren, graceMs: sweepGraceMs });
  return next ?? readRun(repoRoot, record.id) ?? record;
}

export function listRunsReconciled(repoRoot) {
  return listRuns(repoRoot).map((record) => reconcileLost(repoRoot, record));
}

// -------------------------------------------------------------------- stop

/**
 * Ask a run to stop: write the stop request and signal the worker, which
 * records `cancelled` (E7). Returns the record after waiting up to waitMs.
 */
export async function requestStop(repoRoot, runId, { reason = "stop", waitMs = 8000 } = {}) {
  let record = readRun(repoRoot, runId);
  if (!record) throw new Error(`no run ${runId} in this repository`);
  const identity = workerIdentity(repoRoot, record);
  const workerAlive = identity && processState(identity.pid, identity.start) === "alive";
  // a terminal record with a live worker still gets the signal: the record
  // may have been marked lost by mistake while agy keeps running
  if (TERMINAL_STATUSES.has(record.status) && !workerAlive) return { record, alreadyDone: true };
  const dir = runDir(repoRoot, runId);
  writeJsonAtomic(path.join(dir, "stop.json"), { reason, requestedAt: nowIso(), by: process.pid });
  if (workerAlive) {
    try {
      process.kill(identity.pid, "SIGTERM");
    } catch {
      // gone between the check and the signal
    }
  }
  const wasTerminal = TERMINAL_STATUSES.has(record.status) ? record.updatedAt : null;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    record = readRun(repoRoot, runId);
    if (TERMINAL_STATUSES.has(record.status) && record.updatedAt !== wasTerminal) return { record, alreadyDone: false };
    if (wasTerminal && identity && processState(identity.pid, identity.start) === "dead") return { record, alreadyDone: false };
    if (workerLost(repoRoot, record)) return { record: reconcileLost(repoRoot, record), alreadyDone: false };
    await sleep(200);
  }
  return { record: readRun(repoRoot, runId), alreadyDone: false, pending: true };
}

/** SessionEnd: request stop for this session's active runs; never waits. */
export function stopSessionRuns(sessionId) {
  if (!sessionId) return 0;
  let count = 0;
  for (const record of listAllRuns()) {
    if (record.sessionId !== sessionId || !ACTIVE_STATUSES.has(record.status)) continue;
    try {
      const dir = runDir(record.repoRoot, record.id);
      writeJsonAtomic(path.join(dir, "stop.json"), { reason: "session-end", requestedAt: nowIso() });
      const identity = workerIdentity(record.repoRoot, record);
      const state = identity ? processState(identity.pid, identity.start) : null;
      if (state === "alive") process.kill(identity.pid, "SIGTERM");
      // review L4: a dead worker cannot stop agy; record the stop and stop agy and
      // what it left (no grace wait: the hook has about 1.5 s)
      else if (state === "dead") reconcileLost(record.repoRoot, record, { sweepGraceMs: 0 });
      count += 1;
    } catch {
      // best effort; the hook must stay fast and silent
    }
  }
  return count;
}

// -------------------------------------------------------------------- wait

export async function waitForRun(repoRoot, runId, { waitSeconds, pollMs = 1000, onTick } = {}) {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let record = readRun(repoRoot, runId);
  while (true) {
    if (!record) throw new Error(`run ${runId} disappeared`);
    if (TERMINAL_STATUSES.has(record.status)) return { record, done: true };
    if (workerLost(repoRoot, record)) {
      record = reconcileLost(repoRoot, record);
      return { record, done: true };
    }
    if (Date.now() >= deadline) return { record, done: false };
    onTick?.(record);
    await sleep(Math.min(pollMs, Math.max(50, deadline - Date.now())));
    record = readRun(repoRoot, runId);
  }
}

// ------------------------------------------------------------------- quota

/** E10: agy usage --json, cached 5 minutes in the state dir. */
export function readUsage({ force = false } = {}) {
  const file = path.join(cacheDir(), "usage.json");
  const cached = readJson(file);
  if (!force && cached && Date.now() - cached.fetchedAt < QUOTA_CACHE_MS) return { usage: cached.usage, cached: true, error: null };
  const result = runCommand(agyBin(), ["usage", "--json"], { timeoutMs: 30000, env: agyEnv() });
  if (result.error || result.status !== 0) {
    return { usage: null, cached: false, error: (result.stderr || result.stdout || result.error?.message || `exit ${result.status}`).trim() };
  }
  try {
    const usage = parseUsage(result.stdout);
    writeJsonAtomic(file, { fetchedAt: Date.now(), usage });
    return { usage, cached: false, error: null };
  } catch (error) {
    return { usage: null, cached: false, error: `could not parse agy usage: ${error.message}` };
  }
}

export function quotaVerdict(usage, model, models) {
  // With no model chosen, agy's default is a Gemini model [inferred: every
  // default seen in the spike was a Gemini model], so check the Gemini group.
  const group =
    usageGroupForModel(usage, model, models) ?? usage.groups.find((g) => /gemini/i.test(g.name)) ?? null;
  if (!group) return { exhausted: false, group: null };
  const empty = group.buckets.find((bucket) => bucket.remainingFraction <= 0);
  return empty ? { exhausted: true, group: group.name, resetTime: empty.resetTime, bucket: empty.window } : { exhausted: false, group: group.name };
}

// ------------------------------------------------------------------ worker

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

async function waitForLog(logFile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let parsed = parseEffectiveSettings(readTextSafe(logFile));
  while (Date.now() < deadline && !(parsed.found && parsed.grants.found)) {
    await sleep(100);
    parsed = parseEffectiveSettings(readTextSafe(logFile));
  }
  return parsed;
}

/** A timer that never keeps the worker alive and can be cancelled. */
function delay(msValue) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, msValue);
    timer.unref?.();
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/** Let pending signal handlers run (the pre-agy checks are synchronous). */
const yieldToSignals = () => new Promise((resolve) => setImmediate(resolve));

/** The worker's whole job, for one run. Never throws: every outcome ends in run.json. */
export async function runWorker(repoRoot, runId) {
  const dir = runDir(repoRoot, runId);
  const files = {
    prompt: path.join(dir, "prompt.txt"),
    stdout: path.join(dir, "agy.stdout.ndjson"),
    stderr: path.join(dir, "agy.stderr.txt"),
    agyLog: path.join(dir, "agy.log"),
    stop: path.join(dir, "stop.json")
  };
  let stopReason = null;
  let stopAgy = null;
  const readStopRequest = () => {
    const request = readJson(files.stop);
    if (request) stopReason ??= request.reason === "session-end" ? "session-end" : "stop";
    return stopReason !== null;
  };
  const onStopSignal = () => {
    if (!readStopRequest()) stopReason = "stop";
    stopAgy?.();
  };
  process.on("SIGTERM", onStopSignal);
  process.on("SIGHUP", () => {});

  let record = readRun(repoRoot, runId);
  if (!record || record.status !== "queued") return;
  const startedAt = Date.now();
  record = patchRun(repoRoot, runId, {
    status: "running",
    phase: "checks",
    workerPid: process.pid,
    workerStart: processStartTime(process.pid),
    startedAt: new Date(startedAt).toISOString()
  });
  const { options } = record;
  const maxMs = (Number(options.maxMinutes) > 0 ? Number(options.maxMinutes) : DEFAULT_MAX_MINUTES) * 60_000;
  const warnings = [];
  const notes = [];
  let abort = null;
  let agy = null;
  let agyExited = null;
  let snapshot = null;
  let parser = createStreamParser();
  const timers = [];
  let tracker = null;
  // a stop that arrived while the synchronous checks ran
  const stopped = () => readStopRequest();

  const finalize = (patch) => {
    const current = readRun(repoRoot, runId);
    if (current && TERMINAL_STATUSES.has(current.status) && current.lostAt) {
      // E7: a caller marked the run lost while this worker was alive; the
      // worker's own result is the truth, and the result says so
      patch.result = { ...patch.result, notes: [...(patch.result?.notes ?? []), `an earlier check wrongly marked this run ${current.status}; this is the worker's own result`] };
    }
    return patchRun(repoRoot, runId, { phase: "done", finishedAt: nowIso(), ...patch });
  };

  try {
    // ---- checks before agy starts (no quota spent)
    if (!stopped()) {
      const version = runCommand(agyBin(), ["--version"], { timeoutMs: 30000, env: agyEnv() });
      if (version.error) {
        abort = { code: "agy-missing", message: `agy could not be started (${version.error.code ?? version.error.message}); install it and run the check command` };
      } else {
        const verdict = versionVerdict(version.stdout || version.stderr);
        if (!verdict.ok) abort = { code: "agy-version", message: verdict.error };
        else if (verdict.warning) warnings.push(verdict.warning);
        patchRun(repoRoot, runId, { agyVersion: verdict.version });
      }
    }

    let models = [];
    let resolved = { model: options.model, effort: options.effort, error: null };
    const saved = readSavedPermissions(AGY_SETTINGS_FILE);
    const savedModel = readSavedModel();
    if (saved.error) warnings.push(`could not read the saved agy settings: ${saved.error}`);
    if (!abort && !stopped()) {
      const listed = runCommand(agyBin(), ["models"], { timeoutMs: 30000, env: agyEnv() });
      models = listed.status === 0 ? parseModels(listed.stdout) : [];
      if (models.length === 0) warnings.push("could not list agy models; --model and --effort were not checked");
      else {
        resolved = resolveModelEffort({ model: options.model, effort: options.effort, models, savedModel });
        if (resolved.error) abort = { code: "bad-model", message: resolved.error };
      }
    }

    if (!abort && !stopped()) {
      const quota = readUsage();
      if (quota.error) warnings.push(`quota unknown (${quota.error.split("\n")[0]})`);
      else {
        const verdict = quotaVerdict(quota.usage, resolved.model ?? savedModel, models);
        if (verdict.exhausted) {
          abort = { code: "quota", message: `quota exhausted until ${verdict.resetTime} (${verdict.group}, ${verdict.bucket} limit)` };
        }
      }
    }

    if (!abort && !stopped()) {
      const configs = findWorkspaceConfig(record.roots);
      if (configs.length > 0) {
        if (options.allowWorkspaceConfig) {
          warnings.push(`workspace agy config ran anyway (--allow-workspace-config): ${configs.join(", ")}`);
        } else {
          abort = {
            code: "workspace-config",
            message: `refused: agy would run hooks or MCP servers from ${configs.join(", ")}, which --settings cannot turn off. Re-run with --allow-workspace-config to accept that.`
          };
        }
      }
    }

    const policy = buildPolicy({ write: record.write, roots: record.roots, allowNet: options.allowNet, savedDeny: saved.deny });
    let before = null;
    if (!abort && !stopped()) {
      patchRun(repoRoot, runId, { phase: record.write ? "snapshot" : "fingerprint", profile: policy.profile });
      if (record.write) {
        snapshot = takeWriteSnapshot(record.roots, { runId, runDir: dir });
        patchRun(repoRoot, runId, { snapshot: { roots: snapshot.roots?.map?.((r) => ({ root: r.root, ref: r.ref ?? r.stashRef ?? null, head: r.head ?? null })) ?? null } });
      } else {
        before = fingerprint(record.roots);
      }
    }

    await yieldToSignals();
    if (!abort && !stopped() && Date.now() - startedAt >= maxMs) {
      // the checks alone used up --max-minutes: do not start agy just to stop it
      stopReason = "timeout";
    }
    if (!abort && !stopped()) {
      // ---- agy
      let exit = null;
      let verification = null;
      const args = buildAgyArgs({
        profileArgs: policy.agyArgs,
        settingsJson: policy.settings,
        logFile: files.agyLog,
        model: resolved.model,
        effort: resolved.effort,
        addDirs: options.addDirs,
        conversationId: options.resumeConversationId,
        jsonSchema: options.jsonSchema
      });
      const stdoutFd = fs.openSync(files.stdout, "a");
      let stdoutClosed = false;
      const stderrChunks = [];
      agy = spawn(agyBin(), args, { cwd: repoRoot, detached: true, stdio: ["pipe", "pipe", "pipe"], env: agyEnv() });
      const stdoutEnded = new Promise((resolve) => agy.stdout.once("end", resolve));
      agyExited = new Promise((resolve) => agy.once("exit", (code, signal) => resolve({ code, signal })));
      agy.once("error", () => {});
      agy.stdin.on("error", () => {});
      const agyStart = processStartTime(agy.pid);
      patchRun(repoRoot, runId, { phase: "starting agy", agyPid: agy.pid, agyPgid: agy.pid, agyStart });
      // ps every 500 ms [estimated], on stdout activity, and right before any kill (E27, S5)
      // the records also go to descendants.json, so a caller can stop them if this worker dies (L4)
      const descendantsFile = path.join(dir, DESCENDANTS_FILE);
      const agyPid = agy.pid;
      tracker = new DescendantTracker(agy.pid, {
        intervalMs: 500,
        onGrow: (rows) =>
          writeJsonAtomic(descendantsFile, {
            agyPid,
            agyStart,
            updatedAt: nowIso(),
            processes: rows.map(({ pid, pgid, start }) => ({ pid, pgid, start }))
          })
      }).start();
      let lastPoll = Date.now();
      const pollTree = (minGapMs = 150) => {
        if (Date.now() - lastPoll < minGapMs) return;
        lastPoll = Date.now();
        try {
          tracker.poll();
        } catch {
          // ps failing must not stop the run
        }
      };

      let stopping = null;
      stopAgy = () => {
        if (!stopping) pollTree(0);
        stopping ??= terminateGroup(agy.pid, agyExited, { graceMs: KILL_GRACE_MS() });
        return stopping;
      };

      let buffer = "";
      agy.stdout.on("data", (chunk) => {
        if (!stdoutClosed) fs.writeSync(stdoutFd, chunk);
        pollTree();
        buffer += chunk.toString("utf8");
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          parser.push(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
      });
      agy.stderr.on("data", (chunk) => {
        stderrChunks.push(chunk);
        fs.appendFileSync(files.stderr, chunk);
      });

      // wall clock counts from run start, not from agy's start (design: "30 minutes from run start")
      const wallClock = setTimeout(() => {
        stopReason ??= "timeout";
        stopAgy();
      }, Math.max(1000, maxMs - (Date.now() - startedAt)));
      timers.push(wallClock);

      // a stop request is also read from stop.json every 500 ms [estimated]: when
      // the stopper's ps fails it cannot confirm the worker and does not signal it
      const stopWatch = setInterval(() => {
        if (!stopping && fs.existsSync(files.stop)) onStopSignal();
      }, 500);
      stopWatch.unref?.();
      timers.push(stopWatch);

      let killedAfterResult = false;
      let turnOver = false;
      parser.onResult(() => {
        if (turnOver) return;
        pollTree(0);
        const grace = setTimeout(async () => {
          killedAfterResult = true;
          notes.push("agy did not exit within 10 s of its result; the bridge stopped it");
          pollTree(0);
          await terminateGroup(agy.pid, agyExited, { graceMs: KILL_GRACE_MS() });
        }, RESULT_GRACE_MS());
        timers.push(grace);
      });
      if (stopReason) stopAgy();

      // init arrives before agy reads stdin (spike P2): check the setup first (S3)
      const initSeen = new Promise((resolve) => parser.onInit(() => resolve("init")));
      const initTimer = delay(INIT_TIMEOUT_MS());
      const first = await Promise.race([initSeen, agyExited.then(() => "exit"), initTimer.promise.then(() => "timeout")]);
      initTimer.cancel();
      if (first === "init" && !stopReason) {
        // agy is waiting on stdin, so waiting for its log costs no quota
        const logStart = Date.now();
        const parsed = await waitForLog(files.agyLog, LOG_WAIT_MS());
        patchRun(repoRoot, runId, { logCheck: { waitedMs: Date.now() - logStart, settingsLine: parsed.found, grantsLine: parsed.grants.found } });
        verification = verifyEffectiveSettings(policy.expected, parsed, parser.finish().init?.permissionMode ?? null, {
          acceptSavedAllows: options.acceptSavedAllows
        });
        warnings.push(...(verification.warnings ?? []));
        if (stopReason) {
          agy.stdin.end(); // a stop arrived while the log was read: never send the prompt
        } else if (!verification.ok) {
          abort = { code: "settings-mismatch", message: `agy reported a different permission setup; the prompt was not sent: ${verification.mismatches.join("; ")}` };
          agy.stdin.end();
        } else {
          patchRun(repoRoot, runId, { phase: "running", conversationId: parser.conversationId });
          agy.stdin.end(userEvent(readTextSafe(files.prompt)));
        }
      } else if (first === "timeout") {
        abort = { code: "no-init", message: `agy sent no init event within ${Math.round(INIT_TIMEOUT_MS() / 1000)} s` };
        agy.stdin.end();
        await stopAgy();
      } else {
        agy.stdin.end();
      }
      if (abort) {
        // agy exits by itself after init with no prompt; make sure it does
        const wait = delay(10_000);
        const done = await Promise.race([agyExited.then(() => true), wait.promise.then(() => false)]);
        wait.cancel();
        if (!done) await stopAgy();
      }

      exit = await agyExited;
      // 'exit' can fire before the last stdout chunk arrives; give the pipe a moment to drain
      const drain = delay(2000);
      await Promise.race([stdoutEnded, drain.promise]);
      drain.cancel();
      // the first result ends the turn (spike P2): a kill after it is the bridge's, not an agy failure
      if (killedAfterResult && !stopReason) exit = null;
      turnOver = true;
      for (const timer of timers) clearTimeout(timer);
      if (stopping) await stopping;
      if (buffer.trim()) parser.push(buffer);
      stdoutClosed = true;
      fs.closeSync(stdoutFd);
      tracker.poll();
      tracker.stop();
      const leftovers = tracker.sweep();
      tracker = null;
      const stderrText = Buffer.concat(stderrChunks).toString("utf8");
      const model = parser.finish(stderrText);

      // ---- after
      patchRun(repoRoot, runId, { phase: "checking changes", conversationId: model.conversationId });
      let guardResult = null;
      if (record.write && snapshot) {
        const overlapping = listRuns(repoRoot)
          .filter((r) => r.id !== runId && r.write && r.startedAt && (!r.finishedAt || r.finishedAt > record.startedAt))
          .map((r) => r.id);
        guardResult = { write: checkWriteAfter(snapshot, { overlappingRuns: overlapping }), restore: restoreCommands(snapshot) };
      } else if (before) {
        guardResult = { readOnly: compareFingerprints(before, fingerprint(record.roots), { model, roots: record.roots }) };
      }
      const readOnly = guardResult?.readOnly ?? null;
      const classification = classify({
        model,
        kind: record.kind,
        write: record.write,
        stop: stopReason ? { reason: stopReason } : null,
        abort,
        exit,
        // M1: a read-only breach fails the run (rule 3)
        breach: readOnly?.breach ? { reasons: readOnly.breachReasons ?? [] } : null
      });
      if (leftovers.stopped > 0) notes.push(`stopped ${leftovers.stopped} process(es) agy left running`);
      finalize({
        status: classification.status,
        conversationId: model.conversationId,
        result: buildResult({ classification, model, warnings, notes, guardResult, record, exit, abort, stopReason })
      });
      return;
    }

    // ---- no agy process (abort, or stop before agy started)
    const classification = classify({
      model: parser.finish(""),
      kind: record.kind,
      write: record.write,
      stop: stopReason ? { reason: stopReason } : null,
      abort,
      exit: null
    });
    if (stopReason) notes.push("stopped before agy started: no prompt was sent and no quota was spent");
    finalize({
      status: classification.status,
      result: buildResult({ classification, model: parser.finish(""), warnings, notes, guardResult: null, record, exit: null, abort, stopReason })
    });
  } catch (error) {
    for (const timer of timers) clearTimeout(timer);
    if (agy && agyExited) {
      try {
        await terminateGroup(agy.pid, agyExited, { graceMs: KILL_GRACE_MS() });
      } catch {
        // already gone
      }
    }
    let swept = 0;
    if (tracker) {
      try {
        tracker.stop();
        swept = tracker.sweep().stopped;
      } catch {
        // best effort
      }
    }
    const refusal = error?.name === "GuardRefusal" || error?.constructor?.name === "GuardRefusal";
    const model = parser.finish("");
    let restore = [];
    if (snapshot) {
      try {
        restore = restoreCommands(snapshot);
      } catch {
        // the snapshot itself may be what failed
      }
    }
    finalize({
      status: stopReason ? "cancelled" : "failed",
      conversationId: model.conversationId,
      result: {
        status: stopReason ? "cancelled" : "failed",
        reasons: [refusal ? error.message : `bridge error: ${error?.message ?? error}`],
        warnings,
        notes: [
          ...notes,
          ...(swept > 0 ? [`stopped ${swept} process(es) agy left running`] : []),
          ...(record.write && agy ? ["agy may have changed files before the error"] : [])
        ],
        denials: [],
        policyBlocked: [],
        response: model.response ?? "",
        usage: model.usage,
        conversationId: model.conversationId,
        restoreCommands: restore,
        error: error?.stack ?? String(error)
      }
    });
  } finally {
    process.removeListener("SIGTERM", onStopSignal);
  }
}

function buildResult({ classification, model, warnings, notes, guardResult, record, exit, abort, stopReason }) {
  const result = {
    status: classification.status,
    reasons: classification.reasons ?? [],
    warnings: [...new Set([...(classification.warnings ?? []), ...warnings])],
    notes,
    denials: classification.denials ?? [],
    policyBlocked: classification.policyBlocked ?? [],
    response: model.response ?? "",
    structuredOutput: model.structuredOutput ?? null,
    usage: model.usage,
    finishedReason: model.result?.finishedReason ?? null,
    agyStatus: model.result?.status ?? null,
    exit,
    stopReason,
    abort,
    conversationId: model.conversationId,
    unknownEvents: model.unknownEvents
  };
  if (guardResult?.readOnly) result.readOnly = guardResult.readOnly;
  if (guardResult?.write) {
    result.changedFiles = guardResult.write.changedFiles ?? [];
    result.warnings.push(...(guardResult.write.warnings ?? []));
    result.restoreCommands = guardResult.restore ?? [];
  }
  if (record.write) {
    result.notes.push("ignored files are not protected by the pre-run snapshot");
    if (classification.status === "failed") result.notes.push("the run failed, but agy may have changed files before it stopped");
  }
  return result;
}
