// SPDX-License-Identifier: MIT
//
// The client side of the daemon socket: finds or starts the daemon, checks that it
// fits this client, and sends one call (docs/contracts.md §5.5).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildAgyChildEnv } from "./acp-client.mjs";
import { createBridgeError, deserializeError } from "./errors.mjs";
import { createLineSplitter, toJsonLine } from "./ndjson.mjs";
import { compareVersions } from "./preflight.mjs";
import { processState, sleep } from "./process.mjs";
import { fitResult } from "./results.mjs";
import {
  STATE_ENV,
  acquireDaemonLockAsync,
  canonicalPath,
  readBridgeVersion,
  readDaemonMeta,
  resolveSocketPaths,
  resolveStateRoot
} from "./session-state.mjs";

export const SOCKET_PROTOCOL = 1;
export const DEFAULT_WAIT_SECONDS = 90;
export const MAX_WAIT_SECONDS = 110;
export const PING_TIMEOUT_MS = 1_500;
export const CALL_TIMEOUT_MS = 20_000;
export const WAIT_GRACE_MS = 5_000;
export const CANCEL_ON_ABORT_MS = 5_000;
/** An AbortSignal reason: stop waiting, and leave the turn running. */
export const DETACH = "detach";

const EXIT_WAIT_MS = 10_000;
const MAX_RESTARTS = 3;
const WAITING_METHODS = new Set(["run", "reply"]);
const DAEMON_ENTRY = fileURLToPath(new URL("../daemon-main.mjs", import.meta.url));
const NOT_LISTENING = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK"]);

const newId = () => `req-${randomBytes(6).toString("hex")}`;

const unavailable = (cause, message, socketPath, pid = null) =>
  createBridgeError("DAEMON_UNAVAILABLE", message, { socket_path: socketPath, cause, pid });

const cancelled = (cancelSent) =>
  createBridgeError("CANCELLED", "The caller cancelled this call.", { cause: "aborted", cancel_sent: cancelSent });

function identityOf(env, bridgeVersion) {
  return { state_root: resolveStateRoot(env), version: bridgeVersion ?? readBridgeVersion() };
}

/**
 * Send one request on its own connection. Rejects with the daemon's error, with CANCELLED, or with
 * DAEMON_UNAVAILABLE, whose cause `connect_failed` means that the request was not written.
 */
function sendRequest(socketPath, { method, params, client }, { limitMs, pid = null, onProgress, signal, cancelOnAbort = false }) {
  return new Promise((resolve, reject) => {
    const id = newId();
    let written = false;
    let cancelId = null;
    let failure = null;
    const socket = net.connect(socketPath);

    const finish = (settle, value) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      settle(value);
    };
    let timer = setTimeout(
      () => finish(reject, unavailable("response_timeout", `The daemon did not answer ${method} within ${limitMs / 1000} s.`, socketPath, pid)),
      limitMs
    );
    const onAbort = () => {
      if (!written || !cancelOnAbort || signal.reason === DETACH) {
        finish(reject, cancelled(false));
        return;
      }
      cancelId = newId();
      clearTimeout(timer);
      timer = setTimeout(() => finish(reject, cancelled(true)), CANCEL_ON_ABORT_MS);
      const { state_root, version } = client;
      socket.write(toJsonLine({ id: cancelId, method: "cancel", params: { call_id: id }, client: { state_root, version } }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const splitter = createLineSplitter((line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (cancelId !== null) {
        if (message.id === cancelId) finish(reject, cancelled(true));
      } else if (message.id === id) {
        if (message.event === "progress") onProgress?.(message.data);
        else if (message.ok) finish(resolve, message.result);
        else finish(reject, deserializeError(message.error));
      }
    });

    socket.on("connect", () => {
      written = true;
      socket.write(toJsonLine({ id, method, params, client }));
    });
    socket.on("data", splitter.push);
    socket.on("error", (error) => {
      failure = error;
    });
    socket.on("close", () => {
      if (cancelId !== null) {
        finish(reject, cancelled(true));
      } else if (written) {
        finish(reject, unavailable("unexpected_eof", `The daemon closed the connection before it answered ${method}.`, socketPath, pid));
      } else {
        const cause = NOT_LISTENING.has(failure?.code) ? "connect_failed" : (failure?.code ?? "connect_failed");
        finish(reject, unavailable(cause, `Cannot connect to the daemon at ${socketPath}: ${failure?.message}`, socketPath, pid));
      }
    });
  });
}

/** Send `_ping`. Never starts anything, writes no file. */
async function ping(paths, client, timeoutMs = PING_TIMEOUT_MS) {
  const savedPid = () => readDaemonMeta({ metaPath: paths.metaPath })?.pid ?? null;
  try {
    const info = await sendRequest(paths.socketPath, { method: "_ping", params: {}, client }, { limitMs: timeoutMs });
    return { running: true, responsive: true, pid: info.pid, info };
  } catch (error) {
    if (error.code !== "DAEMON_UNAVAILABLE") return { running: true, responsive: true, pid: savedPid(), info: null };
    switch (error.details.cause) {
      case "connect_failed":
      case "unexpected_eof":
        return { running: false, responsive: false, pid: null, info: null };
      case "response_timeout":
        return { running: true, responsive: false, pid: savedPid(), info: null };
      default:
        throw error;
    }
  }
}

/**
 * Is a daemon running, and does it answer? `info` is the result of `_ping`, or null when the daemon
 * did not answer or answered with an error.
 */
export async function pingDaemon({ env = process.env, timeoutMs = PING_TIMEOUT_MS } = {}) {
  return ping(resolveSocketPaths({ env }), identityOf(env), timeoutMs);
}

/** The start time that goes with `pid`, when daemon.json still names that process. */
function savedStart(paths, pid) {
  const meta = readDaemonMeta({ metaPath: paths.metaPath });
  return meta?.pid === pid ? (meta.start ?? null) : null;
}

async function waitForExit(pid, start, limitMs = EXIT_WAIT_MS) {
  const deadline = Date.now() + limitMs;
  while (processState(pid, start) !== "dead" && Date.now() < deadline) await sleep(50);
}

/** Ask the daemon to stop for a newer client. False when it has become busy. */
async function askToStop(paths, client, pid) {
  try {
    const request = { method: "_shutdown", params: { reason: "upgrade" }, client };
    const answer = await sendRequest(paths.socketPath, request, { limitMs: PING_TIMEOUT_MS, pid });
    return answer.shutting_down;
  } catch (error) {
    const isLeaving =
      error.code === "DAEMON_STOPPING" || ["connect_failed", "unexpected_eof"].includes(error.details.cause);
    if (isLeaving) return true;
    throw error;
  }
}

/**
 * Decide about a running daemon (the table in docs/contracts.md §5.5). Returns its `_ping` result when
 * this client can use it, or null after the daemon was told to stop and had time to exit.
 */
async function useOrStop(paths, client, { responsive, pid, info }) {
  if (!responsive) {
    throw unavailable("response_timeout", `The daemon (pid ${pid}) does not answer.`, paths.socketPath, pid);
  }
  const mismatch = (daemon, overrides) =>
    createBridgeError(
      "DAEMON_VERSION_MISMATCH",
      `This bridge (version ${client.version}, socket protocol ${SOCKET_PROTOCOL}) cannot use the running daemon (version ${daemon.daemon_version}, socket protocol ${daemon.daemon_protocol}).`,
      { client_version: client.version, client_protocol: SOCKET_PROTOCOL, pid, ...daemon },
      overrides
    );
  if (info === null) {
    const version = readDaemonMeta({ metaPath: paths.metaPath })?.bridge_version ?? null;
    throw mismatch(
      { daemon_version: version, daemon_protocol: 0, active_turns: null },
      { action: "Stop the process in `details.pid`, then send the call again." }
    );
  }
  if (canonicalPath(info.state_root) !== canonicalPath(client.state_root)) {
    throw createBridgeError(
      "STATE_DIR_MISMATCH",
      `The running daemon uses the state folder ${info.state_root}, and this call ${client.state_root}.`,
      { client_state_root: client.state_root, daemon_state_root: info.state_root, pid }
    );
  }
  const isNewer = compareVersions(client.version, info.bridge_version) === 1;
  if (isNewer && !info.busy) {
    const start = savedStart(paths, pid);
    if (await askToStop(paths, client, pid)) {
      await waitForExit(pid, start);
      return null;
    }
    return useOrStop(paths, client, { responsive, pid, info: { ...info, busy: true, daemon_upgrade_pending: true } });
  }
  if (info.socket_protocol === SOCKET_PROTOCOL) return info;
  throw mismatch(
    { daemon_version: info.bridge_version, daemon_protocol: info.socket_protocol, active_turns: info.active_turns },
    isNewer ? { retryable: true, action: "Wait until the running turns end, then send the call again." } : {}
  );
}

/** Start a daemon and wait for its first answer. The caller holds daemon.lock. */
async function startDaemon(paths, client, { env, daemonEntry, bridgeVersion, agyBin, timeoutMs }) {
  fs.rmSync(paths.socketPath, { force: true });
  const log = fs.openSync(paths.logPath, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [daemonEntry], {
      // The daemon outlives this process, and must also outlive its folder.
      cwd: "/",
      env: {
        ...buildAgyChildEnv(env),
        [STATE_ENV]: client.state_root,
        ...(agyBin ? { AGY_BRIDGE_AGY_BIN: agyBin } : {}),
        ...(bridgeVersion ? { AGY_BRIDGE_VERSION_OVERRIDE: bridgeVersion } : {})
      },
      detached: true,
      shell: false,
      stdio: ["ignore", log, log]
    });
  } finally {
    fs.closeSync(log);
  }
  let isAlive = true;
  child.on("exit", () => {
    isAlive = false;
  });
  child.on("error", () => {
    isAlive = false;
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  for (let delayMs = 25; Date.now() < deadline; delayMs = Math.min(100, delayMs * 2)) {
    await sleep(delayMs);
    const { info } = await ping(paths, client, Math.max(1, Math.min(PING_TIMEOUT_MS, deadline - Date.now())));
    if (info) return info;
  }
  throw unavailable(
    "spawn_timeout",
    `The daemon did not answer within ${timeoutMs / 1000} s after its start. Its log is ${paths.logPath}.`,
    paths.socketPath,
    isAlive ? (child.pid ?? null) : null
  );
}

/** Wait for a daemon that is leaving or still starting. True when it answers now, false when it is gone. */
async function waitForPreviousDaemon(paths, client) {
  const meta = readDaemonMeta({ metaPath: paths.metaPath });
  const deadline = Date.now() + EXIT_WAIT_MS;
  while (processState(meta?.pid, meta?.start ?? null) !== "dead") {
    if ((await ping(paths, client)).responsive) return true;
    if (Date.now() >= deadline) {
      throw unavailable(
        "previous_daemon_alive",
        `The previous daemon (pid ${meta.pid}) neither answers nor exits.`,
        paths.socketPath,
        meta.pid
      );
    }
    await sleep(50);
  }
  return false;
}

async function findOrStartDaemon(paths, client, options) {
  for (let restarts = 0; restarts <= MAX_RESTARTS; ) {
    const found = await ping(paths, client);
    if (found.running) {
      const daemon = await useOrStop(paths, client, found);
      if (daemon) return { socketPath: paths.socketPath, spawned: false, upgraded: restarts > 0, daemon };
      restarts += 1;
    }
    const lock = await acquireDaemonLockAsync({ env: options.env, bridgeVersion: client.version });
    try {
      if ((await ping(paths, client)).running || (await waitForPreviousDaemon(paths, client))) continue;
      const daemon = await startDaemon(paths, client, options);
      return { socketPath: paths.socketPath, spawned: true, upgraded: restarts > 0, daemon };
    } finally {
      lock.release();
    }
  }
  const pid = readDaemonMeta({ metaPath: paths.metaPath })?.pid ?? null;
  throw unavailable("previous_daemon_alive", "An older daemon keeps running although it was told to stop.", paths.socketPath, pid);
}

const connecting = new Map();

/** Find the daemon, or start it. Parallel calls in this process share one attempt. */
export async function connectOrSpawnDaemon({
  env = process.env,
  daemonEntry = DAEMON_ENTRY,
  bridgeVersion,
  agyBin,
  timeoutMs = 5_000
} = {}) {
  const paths = resolveSocketPaths({ env });
  const client = identityOf(env, bridgeVersion);
  const key = JSON.stringify([paths.socketPath, client.version, client.state_root]);
  if (!connecting.has(key)) {
    const attempt = findOrStartDaemon(paths, client, { env, daemonEntry, bridgeVersion, agyBin, timeoutMs });
    connecting.set(
      key,
      attempt.finally(() => connecting.delete(key))
    );
  }
  return connecting.get(key);
}

async function findDaemon(paths, client) {
  const { running, responsive, pid } = await ping(paths, client);
  if (!running) throw unavailable("connect_failed", "No daemon is running.", paths.socketPath);
  if (!responsive) {
    throw unavailable("response_timeout", `The daemon (pid ${pid}) does not answer.`, paths.socketPath, pid);
  }
  return pid;
}

/** Settle with `promise`, or reject as soon as `signal` is aborted or `deadline` has passed. */
function within(promise, { signal, deadline, socketPath }) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelled(false));
    const timer = setTimeout(
      () => reject(unavailable("connect_failed", "The daemon could not be reached in time.", socketPath)),
      Math.max(0, deadline - Date.now())
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}

/** What is left of the caller's wait now, and how long the answer may take. */
function timeBudget(method, params, receivedAt) {
  if (method === "_ping") return { params, limitMs: PING_TIMEOUT_MS, isCut: false };
  if (!WAITING_METHODS.has(method)) return { params, limitMs: CALL_TIMEOUT_MS, isCut: false };
  const asked = params.timeout_seconds ?? DEFAULT_WAIT_SECONDS;
  const isValid = Number.isFinite(asked) && asked >= 0;
  const requested = isValid ? Math.min(asked, MAX_WAIT_SECONDS) : DEFAULT_WAIT_SECONDS;
  const left = Math.max(0, requested - (Date.now() - receivedAt) / 1000);
  return {
    params: { ...params, timeout_seconds: isValid ? left : asked },
    limitMs: left * 1000 + WAIT_GRACE_MS,
    isCut: isValid && asked > MAX_WAIT_SECONDS
  };
}

/**
 * Call a daemon method (docs/contracts.md §3.4) and return its result. `receivedAt` is when the CLI or
 * the MCP server received the call: the wait of `run` and `reply` counts from then.
 */
export async function callDaemonRpc(
  method,
  params = {},
  {
    env = process.env,
    signal,
    cancelOnAbort = false,
    onProgress,
    autoStart = true,
    receivedAt = Date.now(),
    daemonEntry,
    bridgeVersion,
    agyBin,
    timeoutMs
  } = {}
) {
  const paths = resolveSocketPaths({ env });
  const client = identityOf(env, bridgeVersion);
  const limits = { signal, deadline: receivedAt + MAX_WAIT_SECONDS * 1000, socketPath: paths.socketPath };
  const findPid = autoStart
    ? async () => (await connectOrSpawnDaemon({ env, daemonEntry, bridgeVersion, agyBin, timeoutMs })).daemon.pid
    : () => findDaemon(paths, client);

  const request = {
    method,
    params: onProgress ? { ...params, stream_progress: true } : params,
    client:
      method === "run"
        ? { ...client, env: { ...buildAgyChildEnv(env), ...(agyBin ? { AGY_BRIDGE_AGY_BIN: agyBin } : {}) } }
        : client
  };

  for (let attempt = 1; ; attempt += 1) {
    if (signal?.aborted) throw cancelled(false);
    const pid = await within(findPid(), limits);
    const start = savedStart(paths, pid);
    const budget = timeBudget(method, request.params, receivedAt);
    try {
      const result = await sendRequest(
        paths.socketPath,
        { ...request, params: budget.params },
        { limitMs: budget.limitMs, pid, onProgress, signal, cancelOnAbort }
      );
      if (!budget.isCut) return result;
      const warning = `timeout_clamped: timeout_seconds was ${params.timeout_seconds}; the longest wait is ${MAX_WAIT_SECONDS}.`;
      return fitResult({ ...result, warnings: [...(result.warnings ?? []), warning] });
    } catch (error) {
      const wasNotCarriedOut = error.code === "DAEMON_STOPPING" || error.details?.cause === "connect_failed";
      if (attempt === 2 || !wasNotCarriedOut) throw error;
      await within(waitForExit(pid, start), limits);
    }
  }
}
