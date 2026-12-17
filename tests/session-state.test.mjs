// SPDX-License-Identifier: MIT
// Unit tests for plugins/antigravity/scripts/lib/session-state.mjs (Task 2.1).
// Zero real agy invocations; all temp state isolated under os.tmpdir().

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { processStartTime } from "../plugins/antigravity/scripts/lib/process.mjs";
import {
  ACTIVE_TURN_STATUSES,
  END_REASONS,
  KEEP_CLOSED_SESSIONS,
  MAX_EVENTS_BYTES,
  MAX_SUN_PATH_BYTES,
  SESSION_STATUSES,
  STALE_LOCK_MS,
  STALE_SESSION_DAYS,
  STATE_SCHEMA_VERSION,
  acquireDaemonLock,
  acquireDaemonLockAsync,
  appendSessionEvent,
  breakStaleLock,
  canonicalPath,
  clearDescendants,
  createSessionState,
  ensureSecureDir,
  eventsPath,
  listSessionStates,
  pruneClosedSessions,
  pruneStaleSessions,
  readBridgeVersion,
  readDaemonMeta,
  readDescendants,
  readJson,
  readSessionEvents,
  readSessionState,
  removeDaemonMetaIfOwner,
  repoKey,
  resolveDarwinUserTempDir,
  resolveSocketPaths,
  resolveStateRoot,
  sessionDir,
  updateSessionState,
  withFileLock,
  withFileLockAsync,
  writeDaemonMeta,
  writeDescendants,
  writeFileAtomic,
  writeJsonAtomic
} from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { PLUGIN_ROOT, makeTempDir, rmrf } from "./helpers.mjs";

const SESSION_STATE_URL = new URL("../plugins/antigravity/scripts/lib/session-state.mjs", import.meta.url).href;

function makeIsolatedEnv(t) {
  const root = makeTempDir("agy-st-");
  const stateDir = path.join(root, "state");
  const sockDir = makeTempDir("agy-sk-");
  const fakeHome = path.join(root, "home");
  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    HOME: fakeHome,
    ANTIGRAVITY_BRIDGE_STATE: stateDir,
    AGY_BRIDGE_SOCKET_DIR: sockDir
  };
  t.after(() => {
    rmrf(root);
    rmrf(sockDir);
  });
  return { root, stateDir, sockDir, fakeHome, env };
}

test("contract constants match docs/contracts.md", () => {
  assert.equal(STATE_SCHEMA_VERSION, 2);
  assert.equal(KEEP_CLOSED_SESSIONS, 50);
  assert.equal(MAX_SUN_PATH_BYTES, 103);
  assert.equal(STALE_LOCK_MS, 30_000);
  assert.equal(MAX_EVENTS_BYTES, 20 * 1024 * 1024);
  assert.equal(STALE_SESSION_DAYS, 30);
  assert.deepEqual(END_REASONS, ["child_exited", "daemon_restarted", "unattended", "max_turn", "prompt_error"]);
});

test("the session statuses are the eleven of docs/contracts.md, five of them with an active turn", () => {
  assert.deepEqual([...SESSION_STATUSES].sort(), [
    "cancelled",
    "cancelling",
    "closed",
    "denied_turn_ended",
    "error",
    "idle",
    "running",
    "sleeping",
    "starting",
    "waiting_permission",
    "waiting_question"
  ]);
  assert.deepEqual(ACTIVE_TURN_STATUSES, [
    "starting",
    "running",
    "waiting_permission",
    "waiting_question",
    "cancelling"
  ]);
});

test("readBridgeVersion reads plugins/antigravity/.claude-plugin/plugin.json", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8")
  );
  const version = readBridgeVersion();
  assert.equal(version, manifest.version);
  assert.match(version, /^\d+\.\d+\.\d+/);
});

test("canonicalPath resolves symlinks and falls back to path.resolve for missing paths", (t) => {
  const tmp = makeTempDir("agy-canon-");
  t.after(() => rmrf(tmp));
  const realTarget = path.join(tmp, "real-dir");
  const linkTarget = path.join(tmp, "link-dir");
  fs.mkdirSync(realTarget);
  fs.symlinkSync(realTarget, linkTarget);

  assert.equal(canonicalPath(linkTarget), canonicalPath(realTarget));
  const missing = path.join(tmp, "does-not-exist", "child");
  assert.equal(canonicalPath(missing), path.resolve(missing));
  assert.throws(() => canonicalPath(""), (err) => err.code === "INVALID_PARAMS");
});

test("resolveStateRoot enforces ANTIGRAVITY_BRIDGE_STATE > XDG_STATE_HOME > HOME default", () => {
  assert.equal(
    resolveStateRoot({
      HOME: "/Users/test",
      XDG_STATE_HOME: "/xdg/state",
      ANTIGRAVITY_BRIDGE_STATE: "/custom/state"
    }),
    path.resolve("/custom/state")
  );
  assert.equal(
    resolveStateRoot({
      HOME: "/Users/test",
      XDG_STATE_HOME: "/xdg/state"
    }),
    path.join(path.resolve("/xdg/state"), "antigravity-bridge")
  );
  assert.equal(
    resolveStateRoot({ HOME: "/Users/test" }),
    path.join("/Users/test", ".local", "state", "antigravity-bridge")
  );
});

test("resolveDarwinUserTempDir invokes /usr/bin/getconf without shell and strips trailing slash", (t) => {
  const realBase = makeTempDir("agy-gc-");
  t.after(() => rmrf(realBase));
  let captured = null;
  const fakeExec = (file, args, opts) => {
    captured = { file, args, opts };
    return `${realBase}/\n`;
  };
  const resolved = resolveDarwinUserTempDir({ env: {}, execFileSyncFn: fakeExec });
  assert.equal(resolved, realBase);
  assert.equal(captured.file, "/usr/bin/getconf");
  assert.deepEqual(captured.args, ["DARWIN_USER_TEMP_DIR"]);
  assert.equal(captured.opts.shell, false);
  assert.equal(captured.opts.timeout, 2000);

  if (process.platform === "darwin") {
    const live = resolveDarwinUserTempDir({ env: {} });
    assert.ok(live.startsWith("/"));
    assert.ok(!live.endsWith("/"));
    const paths = resolveSocketPaths({ env: {} });
    assert.ok(paths.socketDir.endsWith(`/agy-bridge-${process.getuid()}`));
    assert.equal(paths.socketPath, path.join(paths.socketDir, "daemon.sock"));
    assert.ok(Buffer.byteLength(paths.socketPath, "utf8") <= MAX_SUN_PATH_BYTES);
  }
});

test("resolveDarwinUserTempDir and resolveSocketPaths validate AGY_BRIDGE_SOCKET_DIR and getconf errors", (t) => {
  const tmp = makeTempDir("agy-val-");
  t.after(() => rmrf(tmp));

  const regularFile = path.join(tmp, "file.txt");
  fs.writeFileSync(regularFile, "x");
  const symlinkDir = path.join(tmp, "link");
  const targetDir = path.join(tmp, "real");
  fs.mkdirSync(targetDir);
  fs.symlinkSync(targetDir, symlinkDir);

  assert.equal(resolveDarwinUserTempDir({ env: { AGY_BRIDGE_SOCKET_DIR: `${targetDir}/` } }), targetDir);
  assert.throws(
    () => resolveDarwinUserTempDir({ env: { AGY_BRIDGE_SOCKET_DIR: "relative/dir" } }),
    (err) => err.code === "INVALID_PARAMS"
  );
  assert.throws(
    () => resolveDarwinUserTempDir({ env: { AGY_BRIDGE_SOCKET_DIR: path.join(tmp, "missing") } }),
    (err) => err.code === "INVALID_PARAMS"
  );
  assert.throws(
    () => resolveDarwinUserTempDir({ env: { AGY_BRIDGE_SOCKET_DIR: regularFile } }),
    (err) => err.code === "INVALID_PARAMS"
  );
  assert.throws(
    () => resolveDarwinUserTempDir({ env: { AGY_BRIDGE_SOCKET_DIR: symlinkDir } }),
    (err) => err.code === "INVALID_PARAMS"
  );
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    assert.throws(
      () => resolveDarwinUserTempDir({ env: { AGY_BRIDGE_SOCKET_DIR: "/" } }),
      (err) => err.code === "INVALID_PARAMS"
    );
  }
  assert.throws(
    () =>
      resolveDarwinUserTempDir({
        env: {},
        execFileSyncFn: () => {
          throw new Error("getconf missing");
        }
      }),
    (err) => err.code === "DAEMON_UNAVAILABLE"
  );
});

test("resolveSocketPaths enforces strict < 104 UTF-8 byte sun_path limit including multi-byte UTF-8", (t) => {
  const tmp = makeTempDir("agy-s-");
  t.after(() => rmrf(tmp));

  // Build exact 103-byte socketPath and exact 104-byte socketPath
  const suffixLen = Buffer.byteLength("/daemon.sock", "utf8"); // 12
  const prefix = `${tmp}/`;
  const neededFor103 = 103 - Buffer.byteLength(prefix, "utf8") - suffixLen;
  assert.ok(neededFor103 > 2, `temp prefix unexpectedly long: ${prefix}`);

  const dir103 = path.join(tmp, "a".repeat(neededFor103));
  const dir104 = path.join(tmp, "b".repeat(neededFor103 + 1));
  fs.mkdirSync(dir103);
  fs.mkdirSync(dir104);

  const okPaths = resolveSocketPaths({ env: { AGY_BRIDGE_SOCKET_DIR: dir103 } });
  assert.equal(Buffer.byteLength(okPaths.socketPath, "utf8"), 103);
  assert.equal(okPaths.socketDir, dir103);
  assert.equal(okPaths.lockPath, path.join(dir103, "daemon.lock"));
  assert.equal(okPaths.metaPath, path.join(dir103, "daemon.json"));
  assert.equal(okPaths.logPath, path.join(dir103, "daemon.log"));

  assert.throws(
    () => resolveSocketPaths({ env: { AGY_BRIDGE_SOCKET_DIR: dir104 } }),
    (err) => {
      assert.equal(err.code, "SOCKET_PATH_TOO_LONG");
      assert.equal(err.details.byte_length, 104);
      assert.equal(err.details.max_bytes, 103);
      assert.equal(err.details.socket_path, path.join(dir104, "daemon.sock"));
      return true;
    }
  );

  // Multi-byte UTF-8: 'é' is 1 JS char (code unit) but 2 UTF-8 bytes
  const multiDir = path.join(tmp, "é".repeat(Math.ceil((neededFor103 + 1) / 2)));
  fs.mkdirSync(multiDir);
  const multiSock = path.join(multiDir, "daemon.sock");
  assert.ok(multiSock.length <= 103, "character length is <= 103");
  assert.ok(Buffer.byteLength(multiSock, "utf8") >= 104, "UTF-8 byte length is >= 104");
  assert.throws(
    () => resolveSocketPaths({ env: { AGY_BRIDGE_SOCKET_DIR: multiDir } }),
    (err) => err.code === "SOCKET_PATH_TOO_LONG" && err.details.max_bytes === 103
  );

  // Mocked long getconf output also raises SOCKET_PATH_TOO_LONG
  assert.throws(
    () =>
      resolveSocketPaths({
        env: {},
        uid: 501,
        execFileSyncFn: () => `/${"x".repeat(90)}/\n`
      }),
    (err) => err.code === "SOCKET_PATH_TOO_LONG"
  );
});

test("ensureSecureDir enforces 0700 permissions and rejects symlinks/files", (t) => {
  const tmp = makeTempDir("agy-sec-");
  t.after(() => rmrf(tmp));

  const nested = path.join(tmp, "a", "b");
  ensureSecureDir(nested);
  const st = fs.lstatSync(nested);
  assert.equal(st.mode & 0o777, 0o700);
  assert.equal(st.uid, process.getuid());

  // Existing overly permissive dir gets tightened to 0700
  const loose = path.join(tmp, "loose");
  fs.mkdirSync(loose, { mode: 0o755 });
  fs.chmodSync(loose, 0o755);
  ensureSecureDir(loose);
  assert.equal(fs.lstatSync(loose).mode & 0o777, 0o700);

  // Symlink is rejected WITHOUT chmodding target
  const target = path.join(tmp, "target");
  fs.mkdirSync(target);
  fs.chmodSync(target, 0o755);
  const link = path.join(tmp, "link");
  fs.symlinkSync(target, link);
  assert.throws(() => ensureSecureDir(link), (err) => err.code === "INVALID_PARAMS");
  assert.equal(fs.lstatSync(target).mode & 0o777, 0o755);

  // Regular file is rejected
  const file = path.join(tmp, "regular");
  fs.writeFileSync(file, "hi");
  assert.throws(() => ensureSecureDir(file), (err) => err.code === "INVALID_PARAMS");
});

test("repoKey and sessionDir validate paths and reject traversal", (t) => {
  const { env, stateDir } = makeIsolatedEnv(t);
  const tmp = makeTempDir("agy-rk-");
  t.after(() => rmrf(tmp));

  const realDir = path.join(tmp, "my repo!");
  const linkDir = path.join(tmp, "alias");
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, linkDir);

  const key1 = repoKey(realDir);
  const key2 = repoKey(linkDir);
  assert.equal(key1, key2);
  assert.match(key1, /^my-repo-[0-9a-f]{16}$/);

  assert.equal(sessionDir("sess-1.2_ok", env), path.join(stateDir, "sessions", "sess-1.2_ok"));

  for (const bad of ["", ".", "..", "../escape", "a/b", "a\\b", "has space", "a".repeat(129)]) {
    assert.throws(() => sessionDir(bad, env), (err) => err.code === "INVALID_PARAMS", `expected reject for ${JSON.stringify(bad)}`);
  }
});

test("writeFileAtomic / writeJsonAtomic write 0600 files and clean up tmp on failure", (t) => {
  const tmp = makeTempDir("agy-atomic-");
  t.after(() => rmrf(tmp));

  const jsonPath = path.join(tmp, "sub", "data.json");
  writeJsonAtomic(jsonPath, { hello: "world" });
  assert.equal(fs.statSync(jsonPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(jsonPath)).mode & 0o777, 0o700);
  assert.deepEqual(readJson(jsonPath), { hello: "world" });
  assert.deepEqual(fs.readdirSync(path.dirname(jsonPath)), ["data.json"]);

  // readJson returns fallback on missing or corrupt file
  assert.equal(readJson(path.join(tmp, "missing.json"), "fb"), "fb");
  const corrupt = path.join(tmp, "corrupt.json");
  fs.writeFileSync(corrupt, "{bad json");
  assert.equal(readJson(corrupt, null), null);

  // Failure during rename cleans up .tmp file
  const dirAsTarget = path.join(tmp, "is-a-dir");
  fs.mkdirSync(dirAsTarget);
  assert.throws(() => writeFileAtomic(dirAsTarget, "oops"));
  const leftovers = fs.readdirSync(tmp).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("breakStaleLock handles age expiry, dead-PID owner, and concurrent fresh-lock race", (t) => {
  const tmp = makeTempDir("agy-brk-");
  t.after(() => rmrf(tmp));
  const lock = path.join(tmp, "test.lock");

  // 1. Fresh lock replaced by waiter A before waiter B breaks stale lock -> preserved
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, start: "old" }));
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, oldTime, oldTime);
  const seenByB = fs.statSync(lock);

  fs.rmSync(lock);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: processStartTime(process.pid) }));
  const freshByA = fs.statSync(lock);

  assert.equal(breakStaleLock(lock, seenByB), false);
  assert.equal(fs.statSync(lock).ino, freshByA.ino);
  assert.deepEqual(fs.readdirSync(tmp), ["test.lock"]);

  // 2. Same inode number reused for fresh live lock -> NOT broken
  assert.equal(breakStaleLock(lock, { ino: freshByA.ino, mtimeMs: seenByB.mtimeMs }), false);
  assert.ok(fs.existsSync(lock));

  // 3. Fresh lock whose recorded owner PID+lstart is confirmed dead -> broken immediately
  fs.rmSync(lock);
  fs.writeFileSync(lock, JSON.stringify({ pid: 424242, start: "Thu Dec 11 00:00:00 2026" }));
  const deadSeen = fs.statSync(lock);
  assert.equal(
    breakStaleLock(lock, deadSeen, {
      staleMs: 60_000,
      checkProcess: (pid, start) => (pid === 424242 && start === "Thu Dec 11 00:00:00 2026" ? "dead" : "alive")
    }),
    true
  );
  assert.equal(fs.existsSync(lock), false);

  // 4. Two waiters seeing same aged stale lock -> only first returns true
  fs.writeFileSync(lock, "");
  fs.utimesSync(lock, oldTime, oldTime);
  const agedSeen = fs.statSync(lock);
  assert.equal(breakStaleLock(lock, agedSeen), true);
  assert.equal(breakStaleLock(lock, agedSeen), false);
});

test("withFileLock supports sync/async fn, breaks dead-owner lock, and times out on live lock", async (t) => {
  const tmp = makeTempDir("agy-wfl-");
  t.after(() => rmrf(tmp));
  const lockPath = path.join(tmp, "state.lock");

  // Sync fn writes 0600 owner metadata while held and removes lock afterwards
  const syncVal = withFileLock(lockPath, () => {
    const st = fs.statSync(lockPath);
    assert.equal(st.mode & 0o777, 0o600);
    const meta = readJson(lockPath);
    assert.equal(meta.pid, process.pid);
    assert.ok(typeof meta.created_at === "string");
    return 42;
  });
  assert.equal(syncVal, 42);
  assert.equal(fs.existsSync(lockPath), false);

  // Async fn holds lock until promise resolves
  const asyncVal = await withFileLock(lockPath, async () => {
    assert.equal(fs.existsSync(lockPath), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(lockPath), true);
    return "async-ok";
  });
  assert.equal(asyncVal, "async-ok");
  assert.equal(fs.existsSync(lockPath), false);

  // Dead owner lock is broken immediately
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 777777, start: "old" }), { mode: 0o600 });
  const recovered = withFileLock(
    lockPath,
    () => "recovered",
    { timeoutMs: 2000, checkProcess: (pid) => (pid === 777777 ? "dead" : "alive") }
  );
  assert.equal(recovered, "recovered");
  assert.equal(fs.existsSync(lockPath), false);

  // Live owner lock causes timeout
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, start: processStartTime(process.pid) }), { mode: 0o600 });
  assert.throws(
    () => withFileLock(lockPath, () => "never", { timeoutMs: 60 }),
    (err) => err.code === "DAEMON_UNAVAILABLE"
  );
  fs.rmSync(lockPath, { force: true });
});

test("acquireDaemonLock and daemon metadata CRUD respect ownership", (t) => {
  const { env, sockDir } = makeIsolatedEnv(t);
  const lock = acquireDaemonLock({ env });
  assert.equal(lock.lockPath, path.join(sockDir, "daemon.lock"));
  assert.equal(fs.statSync(lock.lockPath).mode & 0o777, 0o600);
  const lockMeta = readJson(lock.lockPath);
  assert.equal(lockMeta.pid, process.pid);
  assert.equal(lockMeta.bridge_version, readBridgeVersion());

  // Second concurrent acquire fails fast with short timeout
  assert.throws(
    () => acquireDaemonLock({ env, timeoutMs: 50 }),
    (err) => {
      assert.equal(err.code, "DAEMON_UNAVAILABLE");
      assert.deepEqual(err.details, {
        socket_path: null,
        lock_path: lock.lockPath,
        cause: "ETIMEDOUT",
        pid: process.pid
      });
      return true;
    }
  );

  lock.release();
  lock.release(); // idempotent
  assert.equal(fs.existsSync(lock.lockPath), false);

  // Daemon metadata write / read / owner-checked removal
  assert.equal(readDaemonMeta({ env }), null);
  const meta = {
    pid: 12345,
    start: "Thu Dec 11 02:00:00 2026",
    bridge_version: readBridgeVersion(),
    socket_path: path.join(sockDir, "daemon.sock"),
    socket_ino: 999,
    started_at: "2026-12-11T02:00:00.000Z"
  };
  writeDaemonMeta(meta, { env });
  assert.equal(fs.statSync(path.join(sockDir, "daemon.json")).mode & 0o777, 0o600);
  assert.deepEqual(readDaemonMeta({ env }), meta);

  assert.equal(removeDaemonMetaIfOwner(99999, { env }), false);
  assert.deepEqual(readDaemonMeta({ env }), meta);
  assert.equal(removeDaemonMetaIfOwner(12345, { env }), true);
  assert.equal(readDaemonMeta({ env }), null);
});

test("the lock file names its owner as soon as it exists, so a killed starter leaves no file without an owner", async (t) => {
  const { sockDir, env } = makeIsolatedEnv(t);
  const lockPath = path.join(sockDir, "daemon.lock");
  const script = `import { acquireDaemonLock } from ${JSON.stringify(SESSION_STATE_URL)}; acquireDaemonLock(); setInterval(() => {}, 1_000);`;
  const contents = [];
  for (let i = 0; i < 8; i += 1) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      const deadline = performance.now() + 5_000;
      while (!fs.existsSync(lockPath) && performance.now() < deadline);
      const readAt = performance.now() + 1;
      while (performance.now() < readAt);
      contents.push(fs.readFileSync(lockPath, "utf8"));
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    fs.rmSync(lockPath);
  }
  // one may be read between the open and the write
  const withoutOwner = contents.filter((content) => content === "").length;
  assert.ok(withoutOwner <= 1, `${withoutOwner} of ${contents.length} lock files had no owner`);
});

test("daemon.json can be written again after macOS removed it, also together with its folder", (t) => {
  const { env, root } = makeIsolatedEnv(t);
  const base = path.join(root, "T");
  fs.mkdirSync(base);
  const opts = { env: { ...env, AGY_BRIDGE_SOCKET_DIR: undefined }, execFileSyncFn: () => `${base}/\n` };
  const { socketDir, metaPath } = resolveSocketPaths(opts);
  const meta = { pid: 12345, start: "Thu Dec 11 02:00:00 2026" };

  for (const removed of [metaPath, socketDir]) {
    writeDaemonMeta(meta, opts);
    rmrf(removed);
    assert.equal(readDaemonMeta(opts), null);
    assert.equal(removeDaemonMetaIfOwner(12345, opts), false);
    writeDaemonMeta(meta, opts);
    assert.deepEqual(readDaemonMeta(opts), meta);
    assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(socketDir).mode & 0o777, 0o700);
    writeDaemonMeta({ ...meta, pid: 1 }, { metaPath });
    assert.equal(readDaemonMeta({ metaPath }).pid, 1);
  }
});

test("session state CRUD, CAS updates, listing, and closed_at timestamping", (t) => {
  const { env } = makeIsolatedEnv(t);
  const repoA = makeTempDir("agy-repoA-");
  const repoB = makeTempDir("agy-repoB-");
  t.after(() => {
    rmrf(repoA);
    rmrf(repoB);
  });

  const created = createSessionState(
    {
      session_id: "sess-1",
      cwd: repoA,
      status: "running",
      desired_config: { model: "gemini-4-neon", thought_level: "high", mode: "accept-edits" }
    },
    { env }
  );
  assert.equal(created.schema_version, 2);
  assert.equal(created.session_id, "sess-1");
  assert.equal(created.repo_key, repoKey(repoA));
  assert.equal(created.cwd, canonicalPath(repoA));
  assert.equal(created.closed_at, null);
  assert.equal(fs.statSync(path.join(sessionDir("sess-1", env), "state.json")).mode & 0o777, 0o600);

  // Duplicate create rejected
  assert.throws(
    () => createSessionState({ session_id: "sess-1", cwd: repoA }, { env }),
    (err) => err.code === "INVALID_STATE"
  );

  // Update atomically + transition to closed stamps closed_at
  const closed = updateSessionState("sess-1", (s) => ({ ...s, status: "closed", title: "Done" }), { env });
  assert.equal(closed.status, "closed");
  assert.equal(closed.title, "Done");
  assert.ok(typeof closed.closed_at === "string" && closed.closed_at.length > 0);
  assert.deepEqual(readSessionState("sess-1", { env }), closed);

  // Returning null from updater is a CAS no-op
  const noop = updateSessionState("sess-1", () => null, { env });
  assert.deepEqual(noop, closed);

  // Updating missing session throws SESSION_NOT_FOUND
  assert.throws(
    () => updateSessionState("no-such-session", (s) => s, { env }),
    (err) => err.code === "SESSION_NOT_FOUND" && err.details.session_id === "no-such-session"
  );

  // Listing filters by repoKey and includeClosed
  createSessionState({ session_id: "sess-2", cwd: repoA, status: "idle" }, { env });
  createSessionState({ session_id: "sess-3", cwd: repoB, status: "running" }, { env });

  assert.deepEqual(
    listSessionStates({ env, repoKey: repoKey(repoA) }).map((s) => s.session_id),
    ["sess-2"]
  );
  assert.deepEqual(
    listSessionStates({ env, repoKey: repoKey(repoA), includeClosed: true })
      .map((s) => s.session_id)
      .sort(),
    ["sess-1", "sess-2"]
  );
  assert.equal(listSessionStates({ env, includeClosed: true }).length, 3);
});

test("appendSessionEvent assigns monotonic seq, writes 0600 NDJSON, and readSessionEvents filters by cursor", (t) => {
  const { env } = makeIsolatedEnv(t);
  const sid = "sess-events";

  const e1 = appendSessionEvent(sid, { type: "status", data: { status: "running" } }, { env });
  const e2 = appendSessionEvent(sid, { type: "text", data: { text: "line1\nline2" } }, { env });
  const e3 = appendSessionEvent(sid, { type: "usage", data: { context_used: 123 } }, { env });

  assert.equal(e1.seq, 1);
  assert.equal(e2.seq, 2);
  assert.equal(e3.seq, 3);

  const eventsPath = path.join(sessionDir(sid, env), "events.ndjson");
  assert.equal(fs.statSync(eventsPath).mode & 0o777, 0o600);
  const rawLines = fs.readFileSync(eventsPath, "utf8").trimEnd().split("\n");
  assert.equal(rawLines.length, 3, "zero embedded newlines in NDJSON lines");

  const all = readSessionEvents(sid, { env });
  assert.equal(all.lastCursor, 3);
  assert.equal(all.events.length, 3);
  assert.equal(all.events[1].data.text, "line1\nline2");

  const after1 = readSessionEvents(sid, { sinceCursor: 1, env });
  assert.equal(after1.lastCursor, 3);
  assert.deepEqual(
    after1.events.map((e) => e.seq),
    [2, 3]
  );

  const after3 = readSessionEvents(sid, { sinceCursor: 3, env });
  assert.equal(after3.lastCursor, 3);
  assert.deepEqual(after3.events, []);

  // Corrupt trailing line is tolerated without crashing
  fs.appendFileSync(eventsPath, "{truncated-json\n", "utf8");
  const e4 = appendSessionEvent(sid, { type: "status", data: { status: "idle" } }, { env });
  assert.equal(e4.seq, 4);
  const after2 = readSessionEvents(sid, { sinceCursor: 2, env });
  assert.equal(after2.lastCursor, 4);
  assert.deepEqual(
    after2.events.map((e) => e.seq),
    [3, 4]
  );

  // Invalid event type rejected
  assert.throws(
    () => appendSessionEvent(sid, { type: "bogus", data: {} }, { env }),
    (err) => err.code === "INVALID_PARAMS"
  );

  // Missing session events file returns empty
  assert.deepEqual(readSessionEvents("missing-events-session", { env }), { events: [], lastCursor: 0 });
});

test("a new session has the defaults of docs/contracts.md", (t) => {
  const { env, root } = makeIsolatedEnv(t);
  const created = createSessionState({ session_id: "sess-new", cwd: root }, { env });
  const repoRoot = canonicalPath(root);
  const { created_at, updated_at, ...rest } = created;
  assert.equal(created_at, updated_at);
  assert.deepEqual(rest, {
    schema_version: 2,
    session_id: "sess-new",
    conversation_id: null,
    repo_key: repoKey(root),
    repo_root: repoRoot,
    checkout_roots: [repoRoot],
    cwd: repoRoot,
    additional_directories: [],
    title: null,
    status: "starting",
    end_reason: null,
    prompt_sent: false,
    last_error: null,
    stop_reason: null,
    denied_actions: [],
    stopped_commands: [],
    steer_not_sent: null,
    desired_config: { model: null, thought_level: null, mode: "accept-edits" },
    system_prompt_append_set: false,
    session_allows: [],
    active_plan: false,
    idle_ttl_seconds: null,
    max_turn_seconds: 1800,
    last_cursor: 0,
    turn_start_cursor: null,
    child_generation: 0,
    child_pid: null,
    child_start: null,
    usage: { context_used: null, context_size: null, turn: null },
    closed_at: null
  });
  assert.deepEqual(readSessionState("sess-new", { env }), created);
});

test("createSessionState saves the values it is given and drops double checkout roots", (t) => {
  const { env, root } = makeIsolatedEnv(t);
  const given = {
    conversation_id: "conv-1",
    end_reason: "max_turn",
    prompt_sent: true,
    stop_reason: "cancelled",
    denied_actions: [{ request_id: "1" }],
    stopped_commands: [{ pid: 1, command: "npm run dev" }],
    steer_not_sent: "The turn had ended.",
    session_allows: [{ command: "npm test", cwd: "/repo" }],
    idle_ttl_seconds: 0,
    max_turn_seconds: 60,
    turn_start_cursor: 5,
    last_cursor: 9,
    child_generation: 2,
    child_pid: 4321
  };
  createSessionState(
    { session_id: "sess-given", cwd: root, checkout_roots: ["/repo", "/other", "/repo"], ...given },
    { env }
  );
  const saved = readSessionState("sess-given", { env });
  assert.deepEqual(saved.checkout_roots, ["/repo", "/other"]);
  for (const [key, value] of Object.entries(given)) assert.deepEqual(saved[key], value, key);
});

test("a state file without the new fields still loads, with the defaults for old files", (t) => {
  const { env } = makeIsolatedEnv(t);
  const old = {
    schema_version: 2,
    session_id: "sess-old",
    repo_key: "repo-0000000000000000",
    repo_root: "/Users/example/repo",
    cwd: "/Users/example/repo/sub",
    additional_directories: [],
    title: "Old",
    status: "sleeping",
    desired_config: { model: "gemini-4-neon", thought_level: "high", mode: "accept-edits" },
    system_prompt_append_set: false,
    session_allows: ["npm test", "npm run build"],
    last_cursor: 7,
    usage: { context_used: 10, context_size: 100, turn: null },
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
    closed_at: null
  };
  const expected = {
    ...old,
    conversation_id: "sess-old",
    checkout_roots: ["/Users/example/repo"],
    prompt_sent: true,
    last_error: null,
    end_reason: null,
    stop_reason: null,
    denied_actions: [],
    stopped_commands: [],
    steer_not_sent: null,
    session_allows: [
      { command: "npm test", cwd: null },
      { command: "npm run build", cwd: null }
    ],
    active_plan: false,
    idle_ttl_seconds: null,
    max_turn_seconds: 1800,
    turn_start_cursor: 0,
    child_generation: 1,
    child_pid: null,
    child_start: null
  };
  writeJsonAtomic(path.join(sessionDir("sess-old", env), "state.json"), old);

  assert.deepEqual(readSessionState("sess-old", { env }), expected);
  assert.deepEqual(listSessionStates({ env }), [expected]);
  const updated = updateSessionState(
    "sess-old",
    (state) => {
      assert.deepEqual(state, expected);
      return { ...state, title: "New" };
    },
    { env }
  );
  assert.equal(updated.conversation_id, "sess-old");
  assert.deepEqual(readSessionState("sess-old", { env }), updated);
});

test("a conversation_id of null stays null", (t) => {
  const { env, root } = makeIsolatedEnv(t);
  createSessionState({ session_id: "sess-null", cwd: root }, { env });
  updateSessionState("sess-null", { conversation_id: "conv-1" }, { env });
  assert.equal(readSessionState("sess-null", { env }).conversation_id, "conv-1");
  updateSessionState("sess-null", { conversation_id: null }, { env });
  assert.equal(readSessionState("sess-null", { env }).conversation_id, null);
});

test("appending an event does not read the existing log again", (t) => {
  const { env } = makeIsolatedEnv(t);
  const sid = "sess-noread";
  const file = eventsPath(sid, { env });
  assert.equal(file, path.join(sessionDir(sid, env), "events.ndjson"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ seq: 41, ts: "t", type: "text", data: {} })}\n`);

  const reads = t.mock.method(fs, "readFileSync");
  for (let i = 0; i < 100; i += 1) {
    assert.equal(appendSessionEvent(sid, { type: "text", data: { text: "x" } }, { env }).seq, 42 + i);
  }
  const logReads = reads.mock.calls.filter((call) => call.arguments[0] === file).length;
  reads.mock.restore();
  assert.equal(logReads, 1);
  assert.equal(readSessionEvents(sid, { env }).events.length, 101);
});

test("a full event log keeps only the newest events and their seq", (t) => {
  const { env } = makeIsolatedEnv(t);
  const sid = "sess-full";
  const file = eventsPath(sid, { env });
  const text = "x".repeat(1024 * 1024);
  let largest = 0;
  for (let seq = 1; seq <= 25; seq += 1) {
    assert.equal(appendSessionEvent(sid, { type: "text", data: { seq, text } }, { env }).seq, seq);
    largest = Math.max(largest, fs.statSync(file).size);
  }
  assert.ok(largest <= MAX_EVENTS_BYTES);
  assert.ok(largest > MAX_EVENTS_BYTES - 2 * text.length, "nothing is dropped before the limit");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // The 20th event would pass the limit: at most 10 MB stay, then five more follow.
  const { events, lastCursor } = readSessionEvents(sid, { env });
  assert.equal(lastCursor, 25);
  assert.deepEqual(
    events.map((e) => e.seq),
    Array.from({ length: 14 }, (_, i) => i + 12)
  );
  assert.ok(events.every((e) => e.data.seq === e.seq && e.data.text.length === text.length));
});

test("an event log that ends in the middle of a line loses no event that is added later", (t) => {
  const { env } = makeIsolatedEnv(t);
  const event = (seq, text) => JSON.stringify({ seq, ts: "t", type: "text", data: { text } });
  const torn = event(2, "cut off").slice(0, 30);
  const addTo = (sid, content, texts) => {
    const file = eventsPath(sid, { env });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    for (const text of texts) appendSessionEvent(sid, { type: "text", data: { text } }, { env, ts: "t" });
    return fs.readFileSync(file, "utf8");
  };
  assert.equal(
    addTo("sess-torn", `${event(1, "first")}\n${torn}`, ["next", "last"]),
    `${event(1, "first")}\n${torn}\n${event(2, "next")}\n${event(3, "last")}\n`
  );
  assert.deepEqual(readSessionEvents("sess-torn", { env }).events.map((e) => e.seq), [1, 2, 3]);

  // Full, but for the new event without the line break in front of it: that one byte counts too.
  const room = MAX_EVENTS_BYTES - `${torn}${event(2, "next")}\n`.length;
  const filler = event(1, "x".repeat(room - `${event(1, "")}\n`.length));
  const rewritten = addTo("sess-torn-full", `${filler}\n${torn}`, ["next"]);
  assert.ok(rewritten === `${torn}\n${event(2, "next")}\n`, `${rewritten.length} bytes`);
});

test("pruneStaleSessions removes only unused sessions that are older than 30 days", (t) => {
  const { env, root, stateDir } = makeIsolatedEnv(t);
  const day = 24 * 60 * 60 * 1000;
  const now = Date.parse("2026-12-11T00:00:00.000Z");
  const add = (session_id, status, ageDays, extra = {}) => {
    const updated_at = new Date(now - ageDays * day).toISOString();
    createSessionState({ session_id, cwd: root, status, created_at: updated_at, updated_at, ...extra }, { env });
  };
  for (const status of SESSION_STATUSES) add(`old-${status}`, status, 31);
  add("new-sleeping", "sleeping", 29);
  add("old-with-child", "cancelled", 31, { child_pid: 4321 });
  add("old-kept", "error", 31);
  fs.mkdirSync(path.join(stateDir, "sessions", "no-state-file"));

  const { removed } = pruneStaleSessions({ env, now: () => now, keepIds: new Set(["old-kept"]) });
  assert.deepEqual(removed.sort(), ["old-cancelled", "old-error", "old-sleeping"]);
  for (const id of removed) assert.equal(fs.existsSync(sessionDir(id, env)), false);
  for (const id of ["old-idle", "old-closed", "old-running", "new-sleeping", "old-with-child", "old-kept", "no-state-file"]) {
    assert.equal(fs.existsSync(sessionDir(id, env)), true, id);
  }
  assert.deepEqual(pruneStaleSessions({ env: { ...env, ANTIGRAVITY_BRIDGE_STATE: path.join(root, "none") } }), { removed: [] });
});

test("writeDescendants, readDescendants, and clearDescendants manage 0600 atomic files", (t) => {
  const { env } = makeIsolatedEnv(t);
  const sid = "sess-desc";
  assert.equal(readDescendants(sid, { env }), null);

  const written = writeDescendants(
    sid,
    {
      root_pid: 54321,
      root_start: "Thu Dec 11 02:00:00 2026",
      descendants: [{ pid: 54399, ppid: 54321, pgid: 54399, start: "Thu Dec 11 02:00:04 2026", command: "sleep 60" }]
    },
    { env }
  );
  const filePath = path.join(sessionDir(sid, env), "descendants.json");
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  assert.deepEqual(readDescendants(sid, { env }), written);

  assert.equal(clearDescendants(sid, { env }), true);
  assert.equal(readDescendants(sid, { env }), null);
  assert.equal(clearDescendants(sid, { env }), false);
});

test("pruneClosedSessions keeps newest 50 closed per repo_key and never touches non-closed or other repos", (t) => {
  const { env, stateDir } = makeIsolatedEnv(t);
  const repoA = makeTempDir("agy-prA-");
  const repoB = makeTempDir("agy-prB-");
  t.after(() => {
    rmrf(repoA);
    rmrf(repoB);
  });

  const keyA = repoKey(repoA);
  const keyB = repoKey(repoB);

  // Create 55 closed sessions for repo A with ordered updated_at timestamps
  for (let i = 1; i <= 55; i += 1) {
    const ts = new Date(Date.UTC(2026, 11, 10, 0, i, 0)).toISOString();
    createSessionState(
      {
        session_id: `closed-a-${String(i).padStart(2, "0")}`,
        cwd: repoA,
        repo_key: keyA,
        status: "closed",
        created_at: ts,
        updated_at: ts,
        closed_at: ts
      },
      { env }
    );
  }

  // Create older non-closed sessions for repo A across active/sleeping/error statuses
  const nonClosedStatuses = ["starting", "running", "waiting_permission", "waiting_question", "idle", "sleeping", "error"];
  for (const st of nonClosedStatuses) {
    const oldTs = "2026-01-01T00:00:00.000Z";
    createSessionState(
      {
        session_id: `keep-${st}`,
        cwd: repoA,
        repo_key: keyA,
        status: st,
        created_at: oldTs,
        updated_at: oldTs
      },
      { env }
    );
  }

  // Create old closed session for repo B
  createSessionState(
    {
      session_id: "closed-b-01",
      cwd: repoB,
      repo_key: keyB,
      status: "closed",
      created_at: "2025-01-01T00:00:00.000Z",
      updated_at: "2025-01-01T00:00:00.000Z"
    },
    { env }
  );

  // Directory without state.json is left untouched
  fs.mkdirSync(path.join(stateDir, "sessions", "orphan-dir"), { recursive: true });

  const { removed } = pruneClosedSessions(keyA, { env });
  assert.deepEqual(
    removed.sort(),
    ["closed-a-01", "closed-a-02", "closed-a-03", "closed-a-04", "closed-a-05"]
  );

  // Newest 50 closed sessions of repo A remain
  const remainingClosedA = listSessionStates({ env, repoKey: keyA, includeClosed: true }).filter(
    (s) => s.status === "closed"
  );
  assert.equal(remainingClosedA.length, 50);
  assert.equal(readSessionState("closed-a-06", { env })?.status, "closed");
  assert.equal(readSessionState("closed-a-55", { env })?.status, "closed");

  // All non-closed sessions, repo B session, and orphan dir remain untouched
  for (const st of nonClosedStatuses) {
    assert.equal(readSessionState(`keep-${st}`, { env })?.status, st);
  }
  assert.equal(readSessionState("closed-b-01", { env })?.status, "closed");
  assert.ok(fs.existsSync(path.join(stateDir, "sessions", "orphan-dir")));

  // Pruning again removes nothing
  assert.deepEqual(pruneClosedSessions(keyA, { env }).removed, []);
  // Pruning unknown repo never throws
  assert.deepEqual(pruneClosedSessions("nonexistent-repo-0000000000000000", { env }).removed, []);
});

test("session-state operations never write to ~/.gemini/antigravity-cli/", (t) => {
  const { env, fakeHome } = makeIsolatedEnv(t);
  const repo = makeTempDir("agy-nogem-");
  t.after(() => rmrf(repo));

  const lock = acquireDaemonLock({ env });
  writeDaemonMeta({ pid: process.pid, start: null, bridge_version: readBridgeVersion() }, { env });
  createSessionState({ session_id: "sess-clean", cwd: repo, status: "idle" }, { env });
  appendSessionEvent("sess-clean", { type: "status", data: { status: "idle" } }, { env });
  writeDescendants("sess-clean", { root_pid: process.pid, descendants: [] }, { env });
  clearDescendants("sess-clean", { env });
  removeDaemonMetaIfOwner(process.pid, { env });
  lock.release();

  assert.equal(fs.existsSync(path.join(fakeHome, ".gemini")), false);
});

test("concurrent in-process withFileLock(async), withFileLockAsync, and acquireDaemonLockAsync serialize without Atomics.wait deadlock", async (t) => {
  const { env } = makeIsolatedEnv(t);
  const tmp = makeTempDir("agy-asynclock-");
  t.after(() => rmrf(tmp));
  const lockPath = path.join(tmp, "shared.lock");

  let active = 0;
  let maxActive = 0;
  const order = [];

  const runWorker = (label, delayMs) =>
    withFileLock(
      lockPath,
      async () => {
        active += 1;
        if (active > maxActive) maxActive = active;
        order.push(`start:${label}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${label}`);
        active -= 1;
        return label;
      },
      { timeoutMs: 2000 }
    );

  const results = await Promise.all([runWorker("a", 45), runWorker("b", 45), runWorker("c", 30)]);
  assert.deepEqual(results, ["a", "b", "c"]);
  assert.equal(maxActive, 1, "async file locks must enforce strict mutual exclusion");
  assert.equal(order.length, 6);
  assert.equal(fs.existsSync(lockPath), false);

  // Explicit withFileLockAsync also handles non-async Promise-returning functions without deadlocking
  let active2 = 0;
  let maxActive2 = 0;
  const promiseReturning = (id) =>
    withFileLockAsync(
      lockPath,
      () =>
        new Promise((resolve) => {
          active2 += 1;
          if (active2 > maxActive2) maxActive2 = active2;
          setTimeout(() => {
            active2 -= 1;
            resolve(id);
          }, 35);
        }),
      { timeoutMs: 2000 }
    );

  const res2 = await Promise.all([promiseReturning(1), promiseReturning(2)]);
  assert.deepEqual(res2, [1, 2]);
  assert.equal(maxActive2, 1);
  assert.equal(fs.existsSync(lockPath), false);

  // acquireDaemonLockAsync waits asynchronously so another in-process holder can release daemon.lock
  const hold = await acquireDaemonLockAsync({ env, timeoutMs: 2000 });
  let released = false;
  const timer = setTimeout(() => {
    released = true;
    hold.release();
  }, 50);
  t.after(() => clearTimeout(timer));

  const acquired = await acquireDaemonLockAsync({ env, timeoutMs: 2000 });
  assert.equal(released, true, "second acquireDaemonLockAsync must yield until first holder releases");
  acquired.release();
  assert.equal(fs.existsSync(acquired.lockPath), false);
});
