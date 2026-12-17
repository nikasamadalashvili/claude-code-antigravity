// SPDX-License-Identifier: MIT
//
// Durable XDG session state, Darwin confstr Unix socket path resolution,
// atomic 0600 file writes, inode-verified stale-lock recovery, append-only
// NDJSON event logs, descendants persistence, and closed-session pruning.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { createBridgeError } from "./errors.mjs";
import { toJsonLine } from "./ndjson.mjs";
import { processStartTime, processState, sleep, sleepSync } from "./process.mjs";

export const STATE_SCHEMA_VERSION = 2;
export const KEEP_CLOSED_SESSIONS = 50;
export const MAX_SUN_PATH_BYTES = 103;
export const STALE_LOCK_MS = 30_000;
export const MAX_EVENTS_BYTES = 20 * 1024 * 1024;
const KEEP_EVENTS_BYTES = 10 * 1024 * 1024;
export const STALE_SESSION_DAYS = 30;
const DEFAULT_MAX_TURN_SECONDS = 1800;

export const STATE_ENV = "ANTIGRAVITY_BRIDGE_STATE";
export const SOCKET_DIR_ENV = "AGY_BRIDGE_SOCKET_DIR";
export const SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export const SESSION_STATUSES = Object.freeze([
  "starting",
  "running",
  "waiting_permission",
  "waiting_question",
  "idle",
  "denied_turn_ended",
  "cancelling",
  "cancelled",
  "sleeping",
  "closed",
  "error"
]);

export const ACTIVE_TURN_STATUSES = Object.freeze([
  "starting",
  "running",
  "waiting_permission",
  "waiting_question",
  "cancelling"
]);

export const END_REASONS = Object.freeze([
  "child_exited",
  "daemon_restarted",
  "unattended",
  "max_turn",
  "prompt_error"
]);

export const ALLOWED_EVENT_TYPES = Object.freeze([
  "status",
  "text",
  "thought",
  "tool_call",
  "tool_update",
  "permission_requested",
  "permission_resolved",
  "question_requested",
  "question_resolved",
  "usage",
  "commands",
  "config",
  "title",
  "error"
]);

const ALLOWED_EVENT_TYPE_SET = new Set(ALLOWED_EVENT_TYPES);
const STALE_STATUS_SET = new Set(["sleeping", "error", "cancelled"]);
const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);

let cachedOwnPid = null;
let cachedOwnStart = null;

function getOwnStartTime() {
  if (cachedOwnPid === process.pid && cachedOwnStart !== null) {
    return cachedOwnStart;
  }
  const start = processStartTime(process.pid);
  if (start) {
    cachedOwnPid = process.pid;
    cachedOwnStart = start;
  }
  return start;
}

function nowIso() {
  return new Date().toISOString();
}

function stripTrailingSlashes(p) {
  const stripped = p.replace(/\/+$/, "");
  return stripped.length > 0 ? stripped : "/";
}

function readBridgeVersionSafe() {
  try {
    return readBridgeVersion();
  } catch {
    return "0.0.0";
  }
}

/**
 * Read the bridge version from plugins/antigravity/.claude-plugin/plugin.json
 * (self-contained inside ${CLAUDE_PLUGIN_ROOT}).
 */
export function readBridgeVersion() {
  const raw = fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed.version !== "string" || !parsed.version.trim()) {
    throw createBridgeError(
      "INVALID_STATE",
      "Plugin manifest is missing a valid version string",
      { manifest: PLUGIN_MANIFEST_URL.href }
    );
  }
  return parsed.version.trim();
}

/**
 * Canonicalize a filesystem path via fs.realpathSync.native with path.resolve
 * fallback so macOS /var vs /private/var and /tmp vs /private/tmp match.
 */
export function canonicalPath(p) {
  if (typeof p !== "string" || p.length === 0) {
    throw createBridgeError("INVALID_PARAMS", "Path must be a non-empty string", {
      field: "path",
      reason: "Path must be a non-empty string"
    });
  }
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Resolve durable state root:
 *   1. ANTIGRAVITY_BRIDGE_STATE
 *   2. $XDG_STATE_HOME/antigravity-bridge
 *   3. ~/.local/state/antigravity-bridge
 */
export function resolveStateRoot(env = process.env) {
  const e = env ?? process.env;
  if (typeof e[STATE_ENV] === "string" && e[STATE_ENV].trim()) {
    return path.resolve(e[STATE_ENV].trim());
  }
  if (typeof e.XDG_STATE_HOME === "string" && e.XDG_STATE_HOME.trim()) {
    return path.join(path.resolve(e.XDG_STATE_HOME.trim()), "antigravity-bridge");
  }
  const home = typeof e.HOME === "string" && e.HOME.trim() ? e.HOME.trim() : os.homedir();
  return path.join(home, ".local", "state", "antigravity-bridge");
}

function getRawTempBase({ env = process.env, execFileSyncFn } = {}) {
  const e = env ?? process.env;
  const hasOverride = typeof e[SOCKET_DIR_ENV] === "string" && e[SOCKET_DIR_ENV].length > 0;
  if (hasOverride) {
    return { raw: e[SOCKET_DIR_ENV].trim(), isOverride: true, source: SOCKET_DIR_ENV };
  }
  const execFn = execFileSyncFn ?? execFileSync;
  let stdout;
  try {
    stdout = execFn("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 4096,
      shell: false
    });
  } catch (err) {
    throw createBridgeError(
      "DAEMON_UNAVAILABLE",
      `Failed to resolve DARWIN_USER_TEMP_DIR via /usr/bin/getconf: ${err?.message ?? String(err)}`,
      { socket_path: null, cause: err?.code ?? err?.message ?? String(err), pid: null }
    );
  }
  return { raw: String(stdout ?? "").trim(), isOverride: false, source: "DARWIN_USER_TEMP_DIR" };
}

function validateTempBaseFormat(raw, source) {
  if (!raw || !raw.startsWith("/")) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `${source} must be a non-empty absolute path starting with '/' (got ${JSON.stringify(raw)})`,
      { field: source, reason: "Must be a non-empty absolute path starting with '/'" }
    );
  }
  return stripTrailingSlashes(raw);
}

function validateTempBaseDir(cleaned, source) {
  let st;
  try {
    st = fs.lstatSync(cleaned);
  } catch (err) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `${source} directory does not exist or is inaccessible: ${cleaned}`,
      { field: source, reason: err?.code ?? err?.message ?? "stat failed", path: cleaned }
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `${source} must be an existing directory (not a symlink or file): ${cleaned}`,
      { field: source, reason: "Must be a real directory", path: cleaned }
    );
  }
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  if (st.uid !== expectedUid) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `${source} directory ${cleaned} is owned by uid ${st.uid}, expected ${expectedUid}`,
      { field: source, reason: "Directory must be owned by current user", path: cleaned, uid: st.uid, expected_uid: expectedUid }
    );
  }
  return cleaned;
}

/**
 * Resolve and validate the Darwin per-user temp directory via
 * AGY_BRIDGE_SOCKET_DIR override or /usr/bin/getconf DARWIN_USER_TEMP_DIR.
 */
export function resolveDarwinUserTempDir({ env = process.env, execFileSyncFn } = {}) {
  const { raw, source } = getRawTempBase({ env, execFileSyncFn });
  const cleaned = validateTempBaseFormat(raw, source);
  return validateTempBaseDir(cleaned, source);
}

/**
 * Resolve ephemeral daemon IPC file paths under Darwin's per-user temp dir
 * (or AGY_BRIDGE_SOCKET_DIR override) and enforce the < 104-byte sun_path cap.
 */
export function resolveSocketPaths({
  env = process.env,
  uid = typeof process.getuid === "function" ? process.getuid() : 0,
  execFileSyncFn
} = {}) {
  const { raw, isOverride, source } = getRawTempBase({ env, execFileSyncFn });
  const cleaned = validateTempBaseFormat(raw, source);
  const socketDir = isOverride ? cleaned : path.join(cleaned, `agy-bridge-${uid}`);
  const socketPath = path.join(socketDir, "daemon.sock");

  const byteLength = Buffer.byteLength(socketPath, "utf8");
  if (byteLength > MAX_SUN_PATH_BYTES) {
    throw createBridgeError(
      "SOCKET_PATH_TOO_LONG",
      `Unix socket path exceeds macOS ${MAX_SUN_PATH_BYTES}-byte limit (${byteLength} bytes): ${socketPath}`,
      { socket_path: socketPath, byte_length: byteLength, max_bytes: MAX_SUN_PATH_BYTES }
    );
  }

  validateTempBaseDir(cleaned, source);

  return {
    socketDir,
    socketPath,
    lockPath: path.join(socketDir, "daemon.lock"),
    metaPath: path.join(socketDir, "daemon.json"),
    logPath: path.join(socketDir, "daemon.log")
  };
}

/**
 * Create a directory with mode 0700 and verify via lstatSync that it is a real
 * directory (not a symlink) owned by process.getuid() with no group/other bits.
 */
export function ensureSecureDir(dir) {
  if (typeof dir !== "string" || !dir.trim()) {
    throw createBridgeError("INVALID_PARAMS", "Directory path must be a non-empty string", {
      field: "dir",
      reason: "Must be a non-empty string"
    });
  }
  const target = stripTrailingSlashes(dir);
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;

  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }

  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw createBridgeError(
        "INVALID_PARAMS",
        `Secure directory path must be a real directory (not a symlink or file): ${target}`,
        { field: "dir", reason: "Not a real directory", path: target }
      );
    }
    if (expectedUid !== null && existing.uid !== expectedUid) {
      throw createBridgeError(
        "INVALID_PARAMS",
        `Secure directory ${target} is owned by uid ${existing.uid}, expected ${expectedUid}`,
        { field: "dir", reason: "Wrong owner", path: target, uid: existing.uid, expected_uid: expectedUid }
      );
    }
  } else {
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  }

  const beforeChmod = fs.lstatSync(target);
  if (beforeChmod.isSymbolicLink() || !beforeChmod.isDirectory()) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Secure directory path must be a real directory: ${target}`,
      { field: "dir", reason: "Not a real directory", path: target }
    );
  }
  if (expectedUid !== null && beforeChmod.uid !== expectedUid) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Secure directory ${target} is owned by uid ${beforeChmod.uid}, expected ${expectedUid}`,
      { field: "dir", reason: "Wrong owner", path: target, uid: beforeChmod.uid, expected_uid: expectedUid }
    );
  }

  fs.chmodSync(target, 0o700);

  const verified = fs.lstatSync(target);
  if (
    verified.isSymbolicLink() ||
    !verified.isDirectory() ||
    (expectedUid !== null && verified.uid !== expectedUid) ||
    (verified.mode & 0o077) !== 0
  ) {
    throw createBridgeError(
      "INVALID_STATE",
      `Failed to verify 0700 secure directory permissions on ${target}`,
      { field: "dir", reason: "Insecure permissions or owner mismatch", path: target, mode: verified.mode & 0o777 }
    );
  }

  return target;
}

/** Stable repo key: <slug>-<16-char sha256 of canonical path>. */
export function repoKey(dir) {
  const root = canonicalPath(dir);
  const slug =
    (path.basename(root) || "repo")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repo";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  return `${slug}-${hash}`;
}

function validateSessionId(sessionId) {
  if (
    typeof sessionId !== "string" ||
    !SESSION_ID_RE.test(sessionId) ||
    sessionId === "." ||
    sessionId === ".."
  ) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Invalid session_id: ${String(sessionId)}`,
      { field: "session_id", reason: "Must match /^[a-zA-Z0-9._-]{1,128}$/ and not be '.' or '..'" }
    );
  }
  return sessionId;
}

/** Return validated durable session directory: <stateRoot>/sessions/<sessionId>. */
export function sessionDir(sessionId, env = process.env) {
  const id = validateSessionId(sessionId);
  return path.join(resolveStateRoot(env), "sessions", id);
}

/** Atomically write a file via same-directory temp file + rename (default 0600). */
export function writeFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const writeOpts = typeof content === "string" ? { encoding: "utf8", mode } : { mode };
    fs.writeFileSync(tmp, content, writeOpts);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

export function writeJsonAtomic(filePath, value) {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}

export function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function isOwnerDead(meta, checkProcess) {
  if (!meta || typeof meta !== "object") return false;
  if (!Number.isInteger(meta.pid) || meta.pid <= 0) return false;
  const start = typeof meta.start === "string" && meta.start.length > 0 ? meta.start : null;
  return checkProcess(meta.pid, start) === "dead";
}

/**
 * Race-safe stale-lock breaker: renames lockPath to a unique sibling name,
 * verifies its inode still matches `seen.ino` and that it is genuinely stale
 * (age > staleMs OR recorded owner PID+lstart is "dead"), restoring via
 * linkSync if another waiter replaced it with a fresh lock in between.
 */
export function breakStaleLock(
  lockPath,
  seen,
  { staleMs = STALE_LOCK_MS, checkProcess = processState } = {}
) {
  if (!seen || typeof seen.ino !== "number") return false;
  const moved = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(lockPath, moved);
  } catch {
    return false;
  }

  let current = null;
  try {
    current = fs.statSync(moved);
  } catch {
    // vanished
  }

  let stale = false;
  if (current && current.ino === seen.ino) {
    const expired = Date.now() - current.mtimeMs > staleMs;
    const deadOwner = !expired && isOwnerDead(readJson(moved, null), checkProcess);
    stale = expired || deadOwner;
  }

  if (current && !stale) {
    try {
      fs.linkSync(moved, lockPath);
    } catch {
      // a third waiter already owns lockPath
    }
  }
  fs.rmSync(moved, { force: true });
  return Boolean(stale);
}

const activeAsyncLockPaths = new Set();

function tryAcquireFileLockOnce(
  lockPath,
  { staleMs = STALE_LOCK_MS, ownerMeta = null, checkProcess = processState } = {}
) {
  // Made before the file: a process that is killed while `ps` runs must not leave a lock without an owner.
  const meta = {
    pid: process.pid,
    start: getOwnStartTime() ?? null,
    bridge_version: readBridgeVersionSafe(),
    created_at: nowIso(),
    ...(ownerMeta ?? {})
  };
  let fd = null;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;

    let seen = null;
    try {
      seen = fs.statSync(lockPath);
    } catch {
      return { handle: null, retryImmediately: true };
    }

    const expired = Date.now() - seen.mtimeMs > staleMs;
    const deadOwner = !expired && isOwnerDead(readJson(lockPath, null), checkProcess);
    if ((expired || deadOwner) && breakStaleLock(lockPath, seen, { staleMs, checkProcess })) {
      return { handle: null, retryImmediately: true };
    }

    return { handle: null, retryImmediately: false };
  }

  let lockIno = null;
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${JSON.stringify(meta)}\n`, null, "utf8");
    lockIno = fs.fstatSync(fd).ino;
  } catch (writeErr) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
    throw writeErr;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      const current = fs.statSync(lockPath);
      if (current.ino === lockIno) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // already removed
    }
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  };

  return { handle: { lockPath, ino: lockIno, meta, release }, retryImmediately: false };
}

function lockTimeoutError(lockPath, timeoutMs) {
  return createBridgeError("DAEMON_UNAVAILABLE", `Timed out acquiring lock ${lockPath} after ${timeoutMs}ms`, {
    socket_path: null,
    lock_path: lockPath,
    cause: "ETIMEDOUT",
    pid: readJson(lockPath)?.pid ?? null
  });
}

function acquireFileLock(
  lockPath,
  {
    timeoutMs = 15_000,
    staleMs = STALE_LOCK_MS,
    ownerMeta = null,
    checkProcess = processState
  } = {}
) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);

  do {
    const attempt = tryAcquireFileLockOnce(lockPath, { staleMs, ownerMeta, checkProcess });
    if (attempt.handle) return attempt.handle;
    if (attempt.retryImmediately) continue;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    sleepSync(Math.min(25, remaining));
  } while (Date.now() < deadline);

  throw lockTimeoutError(lockPath, timeoutMs);
}

async function acquireFileLockAsync(
  lockPath,
  {
    timeoutMs = 15_000,
    staleMs = STALE_LOCK_MS,
    ownerMeta = null,
    checkProcess = processState
  } = {}
) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);

  do {
    const attempt = tryAcquireFileLockOnce(lockPath, { staleMs, ownerMeta, checkProcess });
    if (attempt.handle) return attempt.handle;
    if (attempt.retryImmediately) continue;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(25, remaining));
  } while (Date.now() < deadline);

  throw lockTimeoutError(lockPath, timeoutMs);
}

/**
 * Execute an async fn while holding an exclusive O_EXCL lockfile (mode 0600),
 * yielding to the event loop between retries so concurrent in-process callers
 * never self-deadlock on Atomics.wait.
 */
export async function withFileLockAsync(
  lockPath,
  fn,
  { timeoutMs = 15_000, staleMs = STALE_LOCK_MS, ownerMeta, checkProcess = processState } = {}
) {
  const resolvedLock = path.resolve(lockPath);
  const handle = await acquireFileLockAsync(lockPath, {
    timeoutMs,
    staleMs,
    ownerMeta,
    checkProcess
  });
  activeAsyncLockPaths.add(resolvedLock);
  try {
    return await fn();
  } finally {
    activeAsyncLockPaths.delete(resolvedLock);
    handle.release();
  }
}

/**
 * Execute fn while holding an exclusive O_EXCL lockfile (mode 0600).
 * Supports both synchronous and Promise-returning fn. Async functions use
 * non-blocking lock waits so concurrent in-process callers never deadlock.
 */
export function withFileLock(
  lockPath,
  fn,
  { timeoutMs = 15_000, staleMs = STALE_LOCK_MS, ownerMeta, checkProcess = processState } = {}
) {
  const resolvedLock = path.resolve(lockPath);
  if (fn?.constructor?.name === "AsyncFunction" || activeAsyncLockPaths.has(resolvedLock)) {
    return withFileLockAsync(lockPath, fn, { timeoutMs, staleMs, ownerMeta, checkProcess });
  }
  const handle = acquireFileLock(lockPath, { timeoutMs, staleMs, ownerMeta, checkProcess });
  let isAsync = false;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      isAsync = true;
      activeAsyncLockPaths.add(resolvedLock);
      return result.finally(() => {
        activeAsyncLockPaths.delete(resolvedLock);
        handle.release();
      });
    }
    return result;
  } finally {
    if (!isAsync) handle.release();
  }
}

/** Acquire the singleton daemon startup lock (<socketDir>/daemon.lock) synchronously. */
export function acquireDaemonLock(opts = {}) {
  const {
    env = process.env,
    uid = typeof process.getuid === "function" ? process.getuid() : 0,
    execFileSyncFn,
    timeoutMs = 15_000,
    staleMs = STALE_LOCK_MS,
    bridgeVersion,
    ownerMeta,
    checkProcess = processState
  } = opts;
  const { socketDir, lockPath } = resolveSocketPaths({ env, uid, execFileSyncFn });
  ensureSecureDir(socketDir);
  return acquireFileLock(lockPath, {
    timeoutMs,
    staleMs,
    checkProcess,
    ownerMeta: {
      bridge_version: bridgeVersion ?? readBridgeVersionSafe(),
      ...(ownerMeta ?? {})
    }
  });
}

/**
 * Acquire the singleton daemon startup lock (<socketDir>/daemon.lock) asynchronously,
 * yielding between retries so concurrent in-process callers never self-deadlock.
 */
export async function acquireDaemonLockAsync(opts = {}) {
  const {
    env = process.env,
    uid = typeof process.getuid === "function" ? process.getuid() : 0,
    execFileSyncFn,
    timeoutMs = 15_000,
    staleMs = STALE_LOCK_MS,
    bridgeVersion,
    ownerMeta,
    checkProcess = processState
  } = opts;
  const { socketDir, lockPath } = resolveSocketPaths({ env, uid, execFileSyncFn });
  ensureSecureDir(socketDir);
  return acquireFileLockAsync(lockPath, {
    timeoutMs,
    staleMs,
    checkProcess,
    ownerMeta: {
      bridge_version: bridgeVersion ?? readBridgeVersionSafe(),
      ...(ownerMeta ?? {})
    }
  });
}

function resolveMetaPath(opts = {}) {
  if (opts?.metaPath) return { socketDir: path.dirname(opts.metaPath), metaPath: opts.metaPath, ensureDir: false };
  const paths = resolveSocketPaths(opts);
  return { socketDir: paths.socketDir, metaPath: paths.metaPath, ensureDir: true };
}

export function readDaemonMeta(opts = {}) {
  const { metaPath } = resolveMetaPath(opts);
  return readJson(metaPath, null);
}

export function writeDaemonMeta(meta, opts = {}) {
  const { socketDir, metaPath, ensureDir } = resolveMetaPath(opts);
  if (ensureDir) ensureSecureDir(socketDir);
  writeJsonAtomic(metaPath, meta);
  return meta;
}

export function removeDaemonMetaIfOwner(expectedPid, opts = {}) {
  const { metaPath } = resolveMetaPath(opts);
  const current = readJson(metaPath, null);
  if (!current || current.pid !== expectedPid) return false;
  if (opts?.expectedStart !== undefined && current.start !== opts.expectedStart) return false;
  fs.rmSync(metaPath, { force: true });
  return true;
}

/** Create a new durable session state record under sessions/<session_id>/state.json. */
export function createSessionState(record, opts = {}) {
  if (!record || typeof record !== "object") {
    throw createBridgeError("INVALID_PARAMS", "Session record must be an object", {
      field: "record",
      reason: "Must be an object"
    });
  }
  const id = validateSessionId(record.session_id);
  const env = opts?.env ?? process.env;
  const dir = sessionDir(id, env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, "state.lock");
  const filePath = path.join(dir, "state.json");

  return withFileLock(lockPath, () => {
    if (fs.existsSync(filePath)) {
      throw createBridgeError("INVALID_STATE", `Session ${id} already exists`, {
        session_id: id,
        status: "exists",
        expected: "absent"
      });
    }

    const now = nowIso();
    const resolvedCwd = record.cwd ? canonicalPath(record.cwd) : record.repo_root ? canonicalPath(record.repo_root) : null;
    const resolvedRepoRoot = record.repo_root ? canonicalPath(record.repo_root) : resolvedCwd;
    const resolvedRepoKey = record.repo_key ?? (resolvedRepoRoot ? repoKey(resolvedRepoRoot) : null);

    const fullRecord = {
      ...record,
      schema_version: STATE_SCHEMA_VERSION,
      session_id: id,
      conversation_id: record.conversation_id ?? null,
      repo_key: resolvedRepoKey,
      repo_root: resolvedRepoRoot,
      checkout_roots: [...new Set(record.checkout_roots ?? (resolvedRepoRoot ? [resolvedRepoRoot] : []))],
      cwd: resolvedCwd,
      additional_directories: Array.isArray(record.additional_directories) ? [...record.additional_directories] : [],
      title: record.title ?? null,
      status: record.status ?? "starting",
      end_reason: record.end_reason ?? null,
      prompt_sent: record.prompt_sent ?? false,
      last_error: record.last_error ?? null,
      stop_reason: record.stop_reason ?? null,
      denied_actions: record.denied_actions ?? [],
      stopped_commands: record.stopped_commands ?? [],
      steer_not_sent: record.steer_not_sent ?? null,
      desired_config: {
        model: null,
        thought_level: null,
        mode: "accept-edits",
        ...(record.desired_config ?? {})
      },
      system_prompt_append_set: Boolean(record.system_prompt_append_set),
      session_allows: record.session_allows ?? [],
      active_plan: Boolean(record.active_plan),
      idle_ttl_seconds: record.idle_ttl_seconds ?? null,
      max_turn_seconds: record.max_turn_seconds ?? DEFAULT_MAX_TURN_SECONDS,
      last_cursor: Number.isInteger(record.last_cursor) ? record.last_cursor : 0,
      turn_start_cursor: record.turn_start_cursor ?? null,
      child_generation: record.child_generation ?? 0,
      child_pid: record.child_pid ?? null,
      child_start: record.child_start ?? null,
      usage: record.usage ?? { context_used: null, context_size: null, turn: null },
      created_at: record.created_at ?? now,
      updated_at: record.updated_at ?? now,
      closed_at: record.closed_at ?? (record.status === "closed" ? (record.updated_at ?? now) : null)
    };

    writeJsonAtomic(filePath, fullRecord);
    return fullRecord;
  });
}

/** Read a state file. Fields that a file of an earlier version does not have get their default. */
function readStateFile(filePath) {
  const record = readJson(filePath, null);
  if (!record || typeof record !== "object") return null;
  return {
    conversation_id: record.session_id,
    checkout_roots: record.repo_root ? [record.repo_root] : [],
    end_reason: null,
    prompt_sent: true,
    last_error: null,
    stop_reason: null,
    denied_actions: [],
    stopped_commands: [],
    steer_not_sent: null,
    active_plan: false,
    idle_ttl_seconds: null,
    max_turn_seconds: DEFAULT_MAX_TURN_SECONDS,
    turn_start_cursor: 0,
    child_generation: 1,
    child_pid: null,
    child_start: null,
    ...record,
    session_allows: (record.session_allows ?? []).map((allow) =>
      typeof allow === "string" ? { command: allow, cwd: null } : allow
    )
  };
}

export function readSessionState(sessionId, opts = {}) {
  const dir = sessionDir(sessionId, opts?.env ?? process.env);
  return readStateFile(path.join(dir, "state.json"));
}

/** Atomically read-modify-write sessions/<session_id>/state.json under state.lock. */
export function updateSessionState(sessionId, updaterFn, opts = {}) {
  const id = validateSessionId(sessionId);
  const env = opts?.env ?? process.env;
  const dir = sessionDir(id, env);
  const filePath = path.join(dir, "state.json");
  if (!fs.existsSync(dir)) {
    throw createBridgeError("SESSION_NOT_FOUND", `Session not found: ${id}`, { session_id: id });
  }
  const lockPath = path.join(dir, "state.lock");

  return withFileLock(lockPath, () => {
    const current = readStateFile(filePath);
    if (!current) {
      throw createBridgeError("SESSION_NOT_FOUND", `Session not found: ${id}`, { session_id: id });
    }
    const updated =
      typeof updaterFn === "function"
        ? updaterFn(structuredClone(current))
        : updaterFn && typeof updaterFn === "object"
          ? { ...current, ...updaterFn }
          : null;
    if (updated === null || updated === undefined) {
      return current;
    }

    const updatedAt =
      typeof updated.updated_at === "string" && updated.updated_at !== current.updated_at
        ? updated.updated_at
        : nowIso();

    const closedAt =
      updated.status === "closed"
        ? (typeof updated.closed_at === "string" && updated.closed_at ? updated.closed_at : updatedAt)
        : (updated.closed_at ?? null);

    const next = {
      ...updated,
      schema_version: updated.schema_version ?? STATE_SCHEMA_VERSION,
      session_id: current.session_id,
      created_at: updated.created_at ?? current.created_at,
      updated_at: updatedAt,
      closed_at: closedAt
    };

    writeJsonAtomic(filePath, next);
    return next;
  });
}

/** Every session folder that has a state file: [{ name, record }]. */
function readSessionFolders(env) {
  const sessionsRoot = path.join(resolveStateRoot(env), "sessions");
  let names;
  try {
    names = fs.readdirSync(sessionsRoot);
  } catch {
    return [];
  }
  return names
    .filter((name) => SESSION_ID_RE.test(name) && name !== "." && name !== "..")
    .map((name) => ({ name, record: readStateFile(path.join(sessionsRoot, name, "state.json")) }))
    .filter(({ record }) => record !== null);
}

export function listSessionStates({ env = process.env, repoKey: filterRepoKey, includeClosed = false } = {}) {
  const records = readSessionFolders(env)
    .map(({ record }) => record)
    .filter((record) => !filterRepoKey || record.repo_key === filterRepoKey)
    .filter((record) => includeClosed || record.status !== "closed");

  return records.sort((a, b) => {
    const byUpdated = String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? ""));
    if (byUpdated !== 0) return byUpdated;
    const byCreated = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
    if (byCreated !== 0) return byCreated;
    return String(a.session_id ?? "").localeCompare(String(b.session_id ?? ""));
  });
}

export function eventsPath(sessionId, { env = process.env } = {}) {
  return path.join(sessionDir(sessionId, env), "events.ndjson");
}

// For each event log that this process appends to: the last seq, the size, and the line break that is
// missing at the end when a crash cut the last line.
const eventLogs = new Map();

function openEventLog(filePath) {
  let content = "";
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const log = { seq: 0, size: Buffer.byteLength(content, "utf8"), lineBreak: "" };
  if (content !== "" && !content.endsWith("\n")) log.lineBreak = "\n";
  const lines = content.split("\n");
  for (let i = lines.length - 1; i >= 0 && log.seq === 0; i -= 1) {
    try {
      const { seq } = JSON.parse(lines[i]);
      if (Number.isInteger(seq) && seq > 0) log.seq = seq;
    } catch {
      // empty or incomplete line: look at the one before it
    }
  }
  return log;
}

/** The newest whole lines of a file that fit into `maxBytes`. */
function readNewestLines(filePath, maxBytes) {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const content = fs.readFileSync(filePath);
  const newline = content.indexOf("\n", content.length - maxBytes - 1);
  return newline === -1 ? Buffer.alloc(0) : content.subarray(newline + 1);
}

/**
 * Append one NDJSON event to sessions/<session_id>/events.ndjson (mode 0600)
 * with a strictly monotonic 1-based sequence number. Only the daemon writes
 * this file, so the last seq is read once and then kept in memory. When the
 * file would pass MAX_EVENTS_BYTES, it is rewritten with only the newest events.
 */
export function appendSessionEvent(sessionId, { type, data } = {}, opts = {}) {
  if (typeof type !== "string" || !ALLOWED_EVENT_TYPE_SET.has(type)) {
    throw createBridgeError("INVALID_PARAMS", `Invalid session event type: ${String(type)}`, {
      field: "type",
      reason: `Must be one of: ${ALLOWED_EVENT_TYPES.join(", ")}`
    });
  }
  const filePath = eventsPath(sessionId, { env: opts?.env ?? process.env });
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const log = eventLogs.get(filePath) ?? openEventLog(filePath);

  const entry = {
    seq: log.seq + 1,
    ts: opts?.ts ?? nowIso(),
    type,
    data: data === undefined ? {} : data
  };
  const line = Buffer.from(log.lineBreak + toJsonLine(entry), "utf8");
  if (log.size + line.length > MAX_EVENTS_BYTES) {
    const content = Buffer.concat([readNewestLines(filePath, KEEP_EVENTS_BYTES - line.length), line]);
    writeFileAtomic(filePath, content);
    log.size = content.length;
  } else {
    fs.appendFileSync(filePath, line, { mode: 0o600 });
    log.size += line.length;
  }
  log.seq = entry.seq;
  log.lineBreak = "";
  eventLogs.set(filePath, log);
  return entry;
}

/** Read events with seq > sinceCursor from sessions/<session_id>/events.ndjson. */
export function readSessionEvents(sessionId, { sinceCursor = 0, env = process.env } = {}) {
  if (typeof sinceCursor !== "number" || !Number.isFinite(sinceCursor) || sinceCursor < 0) {
    throw createBridgeError("INVALID_PARAMS", `Invalid sinceCursor: ${String(sinceCursor)}`, {
      field: "sinceCursor",
      reason: "Must be a non-negative finite number"
    });
  }
  let content;
  try {
    content = fs.readFileSync(eventsPath(sessionId, { env }), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { events: [], lastCursor: 0 };
    throw err;
  }

  const events = [];
  let lastCursor = 0;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.seq !== "number") continue;
    if (parsed.seq > lastCursor) lastCursor = parsed.seq;
    if (parsed.seq > sinceCursor) events.push(parsed);
  }
  return { events, lastCursor };
}

/** Persist active-turn descendant process records atomically (mode 0600). */
export function writeDescendants(sessionId, payload, opts = {}) {
  const id = validateSessionId(sessionId);
  const env = opts?.env ?? process.env;
  const filePath = path.join(sessionDir(id, env), "descendants.json");
  const record = {
    root_pid: payload?.root_pid ?? null,
    root_start: payload?.root_start ?? null,
    updated_at: payload?.updated_at ?? nowIso(),
    descendants: Array.isArray(payload?.descendants) ? payload.descendants : []
  };
  writeJsonAtomic(filePath, record);
  return record;
}

export function readDescendants(sessionId, opts = {}) {
  const id = validateSessionId(sessionId);
  const env = opts?.env ?? process.env;
  return readJson(path.join(sessionDir(id, env), "descendants.json"), null);
}

export function clearDescendants(sessionId, opts = {}) {
  const id = validateSessionId(sessionId);
  const env = opts?.env ?? process.env;
  const filePath = path.join(sessionDir(id, env), "descendants.json");
  const existed = fs.existsSync(filePath);
  fs.rmSync(filePath, { force: true });
  return existed;
}

function removeSessionFolders(names, env) {
  const removed = [];
  for (const name of names) {
    try {
      fs.rmSync(sessionDir(name, env), { recursive: true, force: true });
      eventLogs.delete(eventsPath(name, { env }));
      removed.push(name);
    } catch {
      // best effort: retried on next prune
    }
  }
  return { removed };
}

/**
 * Keep the newest `keep` (default 50) closed sessions per targetRepoKey
 * (ordered by updated_at desc) and remove older closed session directories.
 * Non-closed sessions and other repositories are never deleted. Never throws.
 */
export function pruneClosedSessions(targetRepoKey, { keep = KEEP_CLOSED_SESSIONS, env = process.env } = {}) {
  const limit = Number.isInteger(keep) && keep >= 0 ? keep : KEEP_CLOSED_SESSIONS;
  const closedEntries = readSessionFolders(env).filter(
    ({ record }) => record.status === "closed" && record.repo_key === targetRepoKey
  );

  closedEntries.sort((a, b) => {
    const byUpdated = String(b.record.updated_at ?? "").localeCompare(String(a.record.updated_at ?? ""));
    if (byUpdated !== 0) return byUpdated;
    const byClosed = String(b.record.closed_at ?? "").localeCompare(String(a.record.closed_at ?? ""));
    if (byClosed !== 0) return byClosed;
    const byCreated = String(b.record.created_at ?? "").localeCompare(String(a.record.created_at ?? ""));
    if (byCreated !== 0) return byCreated;
    return String(b.name).localeCompare(String(a.name));
  });

  return removeSessionFolders(
    closedEntries.slice(limit).map(({ name }) => name),
    env
  );
}

/**
 * Remove the folders of sleeping, error and cancelled sessions that have no
 * child and were not used for STALE_SESSION_DAYS, except those in `keepIds`.
 * The agy conversation stays. Never throws.
 */
export function pruneStaleSessions({ env = process.env, now = Date.now, keepIds = new Set() } = {}) {
  const oldest = now() - STALE_SESSION_DAYS * 24 * 60 * 60 * 1000;
  const stale = readSessionFolders(env).filter(
    ({ name, record }) =>
      STALE_STATUS_SET.has(record.status) &&
      record.child_pid === null &&
      Date.parse(record.updated_at) < oldest &&
      !keepIds.has(name)
  );
  return removeSessionFolders(
    stale.map(({ name }) => name),
    env
  );
}
