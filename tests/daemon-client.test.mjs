// SPDX-License-Identifier: MIT
// Tests for lib/daemon-client.mjs against scripted daemons: a net server inside this
// process, or a small script that the client starts itself. No real daemon and no agy.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, it } from "node:test";

import {
  CALL_TIMEOUT_MS,
  DEFAULT_WAIT_SECONDS,
  DETACH,
  MAX_WAIT_SECONDS,
  callDaemonRpc,
  connectOrSpawnDaemon,
  pingDaemon
} from "../plugins/antigravity/scripts/lib/daemon-client.mjs";
import { createBridgeError, serializeError } from "../plugins/antigravity/scripts/lib/errors.mjs";
import { toJsonLine } from "../plugins/antigravity/scripts/lib/ndjson.mjs";
import { processStartTime, processState } from "../plugins/antigravity/scripts/lib/process.mjs";
import { MAX_RESULT_BYTES } from "../plugins/antigravity/scripts/lib/results.mjs";
import {
  acquireDaemonLockAsync,
  readBridgeVersion,
  resolveSocketPaths,
  writeDaemonMeta
} from "../plugins/antigravity/scripts/lib/session-state.mjs";
import {
  PLUGIN_ROOT,
  makeBridgeEnv,
  pause,
  rmrf,
  startScriptedDaemon as scriptedDaemon,
  waitFor
} from "./helpers.mjs";

const VERSION = readBridgeVersion();
const LIB = path.join(PLUGIN_ROOT, "scripts", "lib");
const realSetTimeout = globalThis.setTimeout;

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

function makeEnv(extra = {}) {
  const { root, env } = makeBridgeEnv(extra);
  cleanups.push(() => rmrf(root));
  return env;
}

const pathsOf = (env) => resolveSocketPaths({ env });
const lockExists = (env) => fs.existsSync(pathsOf(env).lockPath);

/** A process that stands for a daemon's pid. It ends when the test kills it. */
function standInProcess() {
  const child = spawn("sleep", ["120"], { stdio: "ignore" });
  const exited = once(child, "exit");
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  cleanups.push(stop);
  return { pid: child.pid, stop };
}

function writeMeta(env, pid) {
  writeDaemonMeta({ pid, start: processStartTime(pid), bridge_version: VERSION }, { env });
}

async function startScriptedDaemon(env, script) {
  const daemon = await scriptedDaemon(env, script);
  cleanups.push(daemon.close);
  return daemon;
}

const stopping = () => createBridgeError("DAEMON_STOPPING", "The daemon is stopping.", { pid: 1 });

/**
 * A script that the client can start as its daemon. It writes one line per start to `starts.log` and
 * one line per request to `requests.log`. `options` are read from SCRIPTED_DAEMON in its environment.
 */
function writeDaemonScript(env) {
  const dir = path.dirname(env.AGY_BRIDGE_SOCKET_DIR);
  const file = path.join(dir, "scripted-daemon.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import net from "node:net";
import { createLineSplitter, toJsonLine } from ${JSON.stringify(path.join(LIB, "ndjson.mjs"))};
import { processStartTime } from ${JSON.stringify(path.join(LIB, "process.mjs"))};
import { removeDaemonMetaIfOwner, resolveSocketPaths, writeDaemonMeta } from ${JSON.stringify(path.join(LIB, "session-state.mjs"))};

const options = JSON.parse(process.env.SCRIPTED_DAEMON ?? "{}");
const version = process.env.AGY_BRIDGE_VERSION_OVERRIDE ?? ${JSON.stringify(VERSION)};
const { socketPath } = resolveSocketPaths();
const log = (name, value) => fs.appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
log("starts.log", { pid: process.pid, version, cwd: process.cwd(), keys: Object.keys(process.env), agyBin: process.env.AGY_BRIDGE_AGY_BIN });
if (options.never_listen) process.exit(1);
writeDaemonMeta({ pid: process.pid, start: processStartTime(process.pid), bridge_version: version });
const exit = () => {
  fs.rmSync(socketPath, { force: true });
  removeDaemonMetaIfOwner(process.pid);
  process.exit(0);
};
const server = net.createServer((socket) => {
  socket.on("error", () => {});
  const splitter = createLineSplitter((line) => {
    const request = JSON.parse(line);
    if (request.method !== "_ping") log("requests.log", request);
    const result = {
      _ping: { pid: process.pid, bridge_version: version, socket_protocol: 1, state_root: process.env.ANTIGRAVITY_BRIDGE_STATE, active_turns: 0, busy: false, daemon_upgrade_pending: false },
      _shutdown: { shutting_down: true, active_turns: 0, busy: false }
    }[request.method] ?? { method: request.method, pid: process.pid, warnings: [] };
    socket.write(toJsonLine({ id: request.id, ok: true, result }));
    if (request.method === "_shutdown") setTimeout(exit, 20);
  });
  socket.on("data", splitter.push);
});
setTimeout(() => {
  fs.rmSync(socketPath, { force: true });
  server.listen(socketPath);
}, options.recovery_ms ?? 0);
setTimeout(exit, 60_000).unref();
`
  );
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(dir, name), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  cleanups.push(async () => {
    for (const { pid } of read("starts.log")) {
      if (processState(pid) === "dead") continue;
      process.kill(pid, "SIGKILL");
      await waitFor(() => processState(pid) === "dead", `daemon ${pid} to end`);
    }
  });
  return { file, starts: () => read("starts.log"), requests: () => read("requests.log") };
}

const rejection = (promise) =>
  promise.then(
    (value) => assert.fail(`Expected a rejection, got ${JSON.stringify(value)}`),
    (error) => error
  );

describe("finding the daemon", () => {
  it("the client sends _ping, not status, before a call", async () => {
    const env = makeEnv();
    const daemon = await startScriptedDaemon(env, { on: { cancel: () => ({ status: "cancelled" }) } });

    assert.deepEqual(await callDaemonRpc("cancel", { session_id: "s1" }, { env }), { status: "cancelled" });

    assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping", "cancel"]);
  });

  it("pingDaemon reports a missing, a working and a silent daemon, and creates no file", async () => {
    const env = makeEnv();
    const nothing = { running: false, responsive: false, pid: null, info: null };
    assert.deepEqual(await pingDaemon({ env }), nothing);
    assert.deepEqual(fs.readdirSync(env.AGY_BRIDGE_SOCKET_DIR), []);

    let silent = false;
    const info = {
      pid: 4711,
      bridge_version: "0.1.0",
      socket_protocol: 1,
      state_root: env.ANTIGRAVITY_BRIDGE_STATE,
      active_turns: 2,
      busy: true,
      daemon_upgrade_pending: true
    };
    const daemon = await startScriptedDaemon(env, { on: { _ping: () => (silent ? undefined : info) } });
    assert.deepEqual(await pingDaemon({ env }), { running: true, responsive: true, pid: 4711, info });

    silent = true;
    writeMeta(env, process.pid);
    assert.deepEqual(await pingDaemon({ env, timeoutMs: 50 }), {
      running: true,
      responsive: false,
      pid: process.pid,
      info: null
    });

    await daemon.close();
    fs.writeFileSync(pathsOf(env).socketPath, "");
    assert.equal((await pingDaemon({ env })).running, false);
  });

  it("a call without autoStart starts nothing and creates no file", async () => {
    const env = makeEnv();
    const script = writeDaemonScript(env);

    const error = await rejection(callDaemonRpc("status", {}, { env, autoStart: false, daemonEntry: script.file }));

    assert.equal(error.code, "DAEMON_UNAVAILABLE");
    assert.deepEqual(error.details, { socket_path: pathsOf(env).socketPath, cause: "connect_failed", pid: null });
    assert.deepEqual(script.starts(), []);
    assert.deepEqual(fs.readdirSync(env.AGY_BRIDGE_SOCKET_DIR), []);
  });

  it("starts one daemon for parallel calls in one process", async () => {
    const env = makeEnv();
    const script = writeDaemonScript(env);

    const results = await Promise.all(
      ["status", "run", "reply", "cancel"].map((method) => callDaemonRpc(method, {}, { env, daemonEntry: script.file }))
    );

    assert.equal(script.starts().length, 1);
    assert.deepEqual(new Set(results.map((result) => result.pid)), new Set([script.starts()[0].pid]));
    assert.equal(lockExists(env), false);
  });

  it("starts one daemon for two processes that call at the same moment", async () => {
    const env = makeEnv({ SCRIPTED_DAEMON: JSON.stringify({ recovery_ms: 300 }) });
    const script = writeDaemonScript(env);
    const client = `
      const { callDaemonRpc } = await import(${JSON.stringify(path.join(LIB, "daemon-client.mjs"))});
      const result = await callDaemonRpc("status", {}, { daemonEntry: ${JSON.stringify(script.file)} });
      process.stdout.write(String(result.pid));`;

    const pids = await Promise.all(
      [1, 2].map(async () => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", client], { env, stdio: ["ignore", "pipe", "inherit"] });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        await once(child, "close");
        return Number(out);
      })
    );

    assert.equal(script.starts().length, 1);
    assert.deepEqual(pids, [script.starts()[0].pid, script.starts()[0].pid]);
  });

  it("starts the daemon without the API keys, outside the caller's folder, with agyBin for tests", async () => {
    const env = makeEnv({ GEMINI_API_KEY: "g", GOOGLE_API_KEY: "g" });
    const script = writeDaemonScript(env);

    const { spawned, upgraded, socketPath, daemon } = await connectOrSpawnDaemon({
      env,
      daemonEntry: script.file,
      agyBin: "/test/agy"
    });

    const [start] = script.starts();
    assert.deepEqual({ spawned, upgraded, socketPath }, { spawned: true, upgraded: false, socketPath: pathsOf(env).socketPath });
    assert.equal(daemon.pid, start.pid);
    assert.equal(start.keys.includes("GEMINI_API_KEY") || start.keys.includes("GOOGLE_API_KEY"), false);
    assert.equal(start.agyBin, "/test/agy");
    assert.equal(start.cwd, "/");
    assert.equal(fs.statSync(pathsOf(env).logPath).mode & 0o777, 0o600);
  });

  it("a second client that calls during recovery does not start a second daemon", async () => {
    const env = makeEnv({ SCRIPTED_DAEMON: JSON.stringify({ recovery_ms: 1_200 }) });
    const script = writeDaemonScript(env);

    const first = await rejection(connectOrSpawnDaemon({ env, daemonEntry: script.file, timeoutMs: 500 }));
    assert.equal(first.details.cause, "spawn_timeout");
    assert.equal(first.details.pid, script.starts()[0].pid);

    const second = await connectOrSpawnDaemon({ env, daemonEntry: script.file });
    assert.equal(second.spawned, false);
    assert.equal(second.daemon.pid, script.starts()[0].pid);
    assert.equal(script.starts().length, 1);
  });

  it("daemon.lock is released when another daemon answers the second ping, and after every error", async (t) => {
    await t.test("another daemon answers the second ping", async () => {
      const env = makeEnv();
      const other = await acquireDaemonLockAsync({ env });
      const connecting = connectOrSpawnDaemon({ env });
      await pause(100);
      await startScriptedDaemon(env, { info: { pid: 4711 } });
      other.release();
      const { spawned, daemon } = await connecting;
      assert.deepEqual({ spawned, pid: daemon.pid }, { spawned: false, pid: 4711 });
      assert.equal(lockExists(env), false);
    });

    await t.test("the second ping finds a daemon that does not fit", async () => {
      const env = makeEnv();
      const other = await acquireDaemonLockAsync({ env });
      const connecting = rejection(connectOrSpawnDaemon({ env }));
      await pause(100);
      await startScriptedDaemon(env, { info: { state_root: "/elsewhere" } });
      other.release();
      assert.equal((await connecting).code, "STATE_DIR_MISMATCH");
      assert.equal(lockExists(env), false);
    });

    await t.test("the daemon does not start", async () => {
      const env = makeEnv({ SCRIPTED_DAEMON: JSON.stringify({ never_listen: true }) });
      const script = writeDaemonScript(env);
      const error = await rejection(connectOrSpawnDaemon({ env, daemonEntry: script.file, timeoutMs: 400 }));
      assert.equal(error.code, "DAEMON_UNAVAILABLE");
      assert.deepEqual(error.details, { socket_path: pathsOf(env).socketPath, cause: "spawn_timeout", pid: null });
      assert.equal(lockExists(env), false);
    });

    await t.test("the previous daemon lives on and is silent", async (t) => {
      const env = makeEnv();
      const script = writeDaemonScript(env);
      const previous = standInProcess();
      writeMeta(env, previous.pid);
      t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
      let error = null;
      const connecting = rejection(connectOrSpawnDaemon({ env, daemonEntry: script.file })).then((value) => (error = value));
      const startedAt = Date.now();
      await waitFor(() => {
        t.mock.timers.tick(50);
        return error;
      }, "previous_daemon_alive");
      await connecting;
      assert.equal(error.code, "DAEMON_UNAVAILABLE");
      assert.deepEqual(error.details, {
        socket_path: pathsOf(env).socketPath,
        cause: "previous_daemon_alive",
        pid: previous.pid
      });
      assert.ok(Date.now() - startedAt >= 10_000, "it waits 10 s for that daemon");
      assert.deepEqual(script.starts(), []);
      assert.equal(lockExists(env), false);
    });
  });

  it("a daemon that does not answer gives DAEMON_UNAVAILABLE with cause response_timeout and its pid", async () => {
    const env = makeEnv();
    const script = writeDaemonScript(env);
    const { pid } = await callDaemonRpc("status", {}, { env, daemonEntry: script.file });
    process.kill(pid, "SIGSTOP");

    const startedAt = performance.now();
    const error = await rejection(callDaemonRpc("status", {}, { env, daemonEntry: script.file }));
    const elapsed = performance.now() - startedAt;

    assert.equal(error.code, "DAEMON_UNAVAILABLE");
    assert.deepEqual(error.details, { socket_path: pathsOf(env).socketPath, cause: "response_timeout", pid });
    assert.equal(error.retryable, false);
    assert.match(error.action, /Call `status`/);
    assert.ok(elapsed >= 1_400 && elapsed < 4_000, `about 1.5 s, not ${elapsed} ms`);
    assert.equal(script.starts().length, 1);
  });
});

describe("versions", () => {
  it("a newer client does not restart the daemon while a session is starting", async () => {
    const env = makeEnv();
    const on = { run: () => ({ warnings: [] }) };

    const daemon = await startScriptedDaemon(env, { info: { bridge_version: "0.0.1", active_turns: 1, busy: true }, on });
    await callDaemonRpc("run", {}, { env });
    assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping", "run"]);
    await daemon.close();

    // the daemon became busy between the ping and the request to stop
    on._shutdown = () => ({ shutting_down: false, active_turns: 1, busy: true });
    const racing = await startScriptedDaemon(env, { info: { bridge_version: "0.0.1" }, on });
    const { spawned, upgraded, daemon: info } = await connectOrSpawnDaemon({ env });
    assert.deepEqual({ spawned, upgraded, busy: info.busy }, { spawned: false, upgraded: false, busy: true });
    assert.deepEqual(racing.requests.map((request) => request.method), ["_ping", "_shutdown"]);
    assert.deepEqual(racing.calls("_shutdown")[0].params, { reason: "upgrade" });
  });

  it("an older client uses the running daemon and its process id stays the same", async () => {
    const env = makeEnv();
    const script = writeDaemonScript(env);
    const callAs = (bridgeVersion) => callDaemonRpc("status", {}, { env, daemonEntry: script.file, bridgeVersion });

    const pids = [];
    for (const version of ["0.2.0", "0.2.1", "0.2.0", "0.2.1", "0.2.0"]) pids.push((await callAs(version)).pid);

    assert.equal(script.starts().length, 2, "one start and one restart for the newer client");
    assert.notEqual(pids[0], pids[1]);
    assert.deepEqual(new Set(pids.slice(1)).size, 1);
    assert.deepEqual(script.starts().map((start) => start.version), ["0.2.0", "0.2.1"]);
  });

  it("refuses a daemon with another state folder and names both", async () => {
    const env = makeEnv();
    const script = writeDaemonScript(env);
    const daemon = await startScriptedDaemon(env, { info: { state_root: "/elsewhere/state", bridge_version: "0.0.1" } });

    const error = await rejection(callDaemonRpc("run", {}, { env, daemonEntry: script.file }));

    assert.equal(error.code, "STATE_DIR_MISMATCH");
    assert.deepEqual(error.details, {
      client_state_root: env.ANTIGRAVITY_BRIDGE_STATE,
      daemon_state_root: "/elsewhere/state",
      pid: process.pid
    });
    assert.match(error.message, /\/elsewhere\/state/);
    assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping"], "it is never restarted for that");
  });

  it("the same state folder under another name is no mismatch", async () => {
    const env = makeEnv();
    const link = `${env.ANTIGRAVITY_BRIDGE_STATE}-link`;
    fs.symlinkSync(env.ANTIGRAVITY_BRIDGE_STATE, link);
    await startScriptedDaemon(env, { info: { state_root: link }, on: { status: () => ({ fine: true }) } });
    assert.deepEqual(await callDaemonRpc("status", {}, { env }), { fine: true });
  });

  it("another socket protocol is refused, unless the client is newer and the daemon is not busy", async () => {
    const info = { socket_protocol: 2, pid: 4711, active_turns: 3 };

    const env = makeEnv();
    const older = await startScriptedDaemon(env, { info: { ...info, bridge_version: "9.0.0" } });
    const olderClient = await rejection(callDaemonRpc("run", {}, { env }));
    assert.equal(olderClient.code, "DAEMON_VERSION_MISMATCH");
    assert.deepEqual(olderClient.details, {
      client_version: VERSION,
      daemon_version: "9.0.0",
      client_protocol: 1,
      daemon_protocol: 2,
      pid: 4711,
      active_turns: 3
    });
    assert.equal(olderClient.retryable, false);
    assert.match(olderClient.action, /Update this copy of the bridge/);
    await older.close();

    const busy = await startScriptedDaemon(env, { info: { ...info, bridge_version: "0.0.1", busy: true } });
    const newerClient = await rejection(callDaemonRpc("run", {}, { env }));
    assert.equal(newerClient.code, "DAEMON_VERSION_MISMATCH");
    assert.equal(newerClient.retryable, true);
    assert.match(newerClient.action, /Wait until the running turns end/);
    assert.deepEqual(busy.requests.map((request) => request.method), ["_ping"]);
    await busy.close();

    const script = writeDaemonScript(env);
    const idle = standInProcess();
    let previous = null;
    previous = await startScriptedDaemon(env, {
      info: { ...info, bridge_version: "0.0.1", pid: idle.pid },
      on: {
        _shutdown: () => {
          realSetTimeout(() => previous.close().then(idle.stop), 30);
          return { shutting_down: true, active_turns: 0, busy: false };
        }
      }
    });
    const restarted = await connectOrSpawnDaemon({ env, daemonEntry: script.file });
    assert.deepEqual(
      { spawned: restarted.spawned, upgraded: restarted.upgraded, pid: restarted.daemon.pid },
      { spawned: true, upgraded: true, pid: script.starts()[0].pid }
    );
  });

  it("a development daemon that does not know _ping gives DAEMON_VERSION_MISMATCH", async () => {
    const env = makeEnv();
    writeMeta(env, process.pid);
    await startScriptedDaemon(env, {
      on: {
        _ping: () => {
          throw createBridgeError("INVALID_PARAMS", "Unknown method _ping");
        }
      }
    });
    const error = await rejection(callDaemonRpc("status", {}, { env }));
    assert.equal(error.code, "DAEMON_VERSION_MISMATCH");
    assert.equal(error.details.pid, process.pid);
    assert.equal(error.details.daemon_protocol, 0);
    assert.equal(error.details.daemon_version, VERSION);
  });
});

describe("one call", () => {
  it("every request carries the state folder and the version, and only run the environment, without the API keys", async () => {
    const env = makeEnv({ GEMINI_API_KEY: "g1", GOOGLE_API_KEY: "g2", MARKER: "abc123" });
    const answer = () => ({ warnings: [] });
    const daemon = await startScriptedDaemon(env, { on: { run: answer, reply: answer, cancel: answer, status: answer } });

    for (const method of ["run", "reply", "cancel", "status"]) {
      await callDaemonRpc(method, {}, { env, bridgeVersion: "0.1.1", agyBin: "/test/agy" });
    }

    const identity = { state_root: env.ANTIGRAVITY_BRIDGE_STATE, version: "0.1.1" };
    for (const { method, client } of daemon.requests.filter((request) => request.method !== "run")) {
      assert.deepEqual(client, identity, method);
    }
    const { GEMINI_API_KEY, GOOGLE_API_KEY, ...rest } = env;
    assert.deepEqual(daemon.calls("run")[0].client, { ...identity, env: { ...rest, AGY_BRIDGE_AGY_BIN: "/test/agy" } });
    assert.equal(new Set(daemon.requests.map((request) => request.id)).size, daemon.requests.length);
  });

  it("U+2028 and U+2029 reach the daemon and come back unchanged", async () => {
    const env = makeEnv();
    await startScriptedDaemon(env, { on: { run: ({ params }) => ({ response_text: params.prompt }) } });
    const prompt = "one\u2028two\u2029three\rfour\nfive";
    assert.equal((await callDaemonRpc("run", { prompt }, { env })).response_text, prompt);
  });

  it("an error of the daemon keeps its details, retryable and action", async () => {
    const env = makeEnv();
    await startScriptedDaemon(env, {
      on: {
        run: () => {
          throw createBridgeError("INVALID_STATE", "Busy.", { session_id: "s1" }, { retryable: true, action: "Poll." });
        }
      }
    });
    const { code, message, details, retryable, action } = await rejection(callDaemonRpc("run", {}, { env }));
    assert.deepEqual(
      { code, message, details, retryable, action },
      { code: "INVALID_STATE", message: "Busy.", details: { session_id: "s1" }, retryable: true, action: "Poll." }
    );
  });

  it("onProgress asks for progress and gets it; without it the daemon is not asked", async () => {
    const env = makeEnv();
    const daemon = await startScriptedDaemon(env, {
      on: {
        run: ({ id, params }, socket) => {
          if (params.stream_progress) socket.write(toJsonLine({ id, event: "progress", data: { progress: 1, message: "started" } }));
          return { status: "idle" };
        }
      }
    });
    const seen = [];
    await callDaemonRpc("run", {}, { env, onProgress: (data) => seen.push(data) });
    await callDaemonRpc("run", {}, { env });
    assert.deepEqual(seen, [{ progress: 1, message: "started" }]);
    assert.deepEqual(daemon.calls("run").map((request) => request.params.stream_progress), [true, undefined]);
  });

  it("no error carries the caller's environment", async () => {
    const env = makeEnv({ MARKER: "abc123" });
    const daemon = await startScriptedDaemon(env, {
      on: {
        run: ({ params }, socket) => {
          if (params.prompt === "refuse") throw createBridgeError("INVALID_PARAMS", "No.", { field: "cwd" });
          socket.destroy();
          return undefined;
        }
      }
    });
    const script = writeDaemonScript(env);
    const errors = [
      await rejection(callDaemonRpc("run", { prompt: "refuse" }, { env })),
      await rejection(callDaemonRpc("run", {}, { env })),
      await rejection(callDaemonRpc("run", {}, { env, signal: AbortSignal.abort() }))
    ];
    assert.equal(daemon.calls("run")[0].client.env.MARKER, "abc123");
    await daemon.close();
    const failing = { ...env, SCRIPTED_DAEMON: JSON.stringify({ never_listen: true }) };
    errors.push(await rejection(callDaemonRpc("run", {}, { env: failing, daemonEntry: script.file, timeoutMs: 300 })));
    for (const error of errors) assert.doesNotMatch(JSON.stringify(serializeError(error)) + error.stack, /abc123/);
    assert.doesNotMatch(fs.readFileSync(pathsOf(env).logPath, "utf8"), /abc123/);
  });

  it("a connection that closes after the request was written is not retried", async () => {
    const env = makeEnv();
    const daemon = await startScriptedDaemon(env, { on: { run: (_request, socket) => void socket.destroy() } });
    const error = await rejection(callDaemonRpc("run", { prompt: "x" }, { env }));
    assert.equal(error.code, "DAEMON_UNAVAILABLE");
    assert.equal(error.details.cause, "unexpected_eof");
    assert.equal(error.details.pid, process.pid);
    assert.equal(daemon.calls("run").length, 1);
  });
});

describe("the second attempt", () => {
  /** A daemon whose first `refusals` runs are refused because it is stopping. */
  async function stoppingDaemon(env, { refusals = 1, pid } = {}) {
    let left = refusals;
    return startScriptedDaemon(env, {
      info: { pid },
      on: {
        run: ({ params }) => {
          if (left > 0) {
            left -= 1;
            throw stopping();
          }
          return { echoed: params.prompt, warnings: [] };
        }
      }
    });
  }

  it("DAEMON_STOPPING makes the client reconnect and send the call once more", async () => {
    const env = makeEnv();
    const leaving = standInProcess();
    const daemon = await stoppingDaemon(env, { pid: leaving.pid });

    const call = callDaemonRpc("run", { prompt: "once" }, { env });
    await waitFor(() => daemon.calls("run").length === 1, "the first attempt");
    await pause(150);
    assert.equal(daemon.requests.length, 2, "it waits until that daemon has exited");
    await leaving.stop();

    assert.equal((await call).echoed, "once");
    assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping", "run", "_ping", "run"]);
    const [first, second] = daemon.calls("run");
    assert.notEqual(first.id, second.id);
  });

  it("a second refusal is returned", async () => {
    const env = makeEnv();
    const gone = standInProcess();
    await gone.stop();
    const daemon = await stoppingDaemon(env, { refusals: 9, pid: gone.pid });
    const error = await rejection(callDaemonRpc("run", {}, { env }));
    assert.equal(error.code, "DAEMON_STOPPING");
    assert.equal(error.retryable, true);
    assert.equal(daemon.calls("run").length, 2);
  });

  it("a connection that is refused before the request was written is tried once more", async () => {
    const env = makeEnv();
    const leaving = standInProcess();
    let pings = 0;
    let daemon = null;
    daemon = await startScriptedDaemon(env, {
      on: {
        status: () => ({ fine: true }),
        _ping: (_request, socket) => {
          pings += 1;
          const info = {
            pid: leaving.pid,
            bridge_version: VERSION,
            socket_protocol: 1,
            state_root: env.ANTIGRAVITY_BRIDGE_STATE,
            active_turns: 0,
            busy: false
          };
          if (pings > 1) return info;
          // stop listening before the answer is sent, so that the next connection is refused
          const { id } = daemon.requests.at(-1);
          daemon.stopListening();
          socket.write(toJsonLine({ id, ok: true, result: info }));
          realSetTimeout(() => daemon.listen().then(leaving.stop), 100);
          return undefined;
        }
      }
    });
    assert.deepEqual(await callDaemonRpc("status", {}, { env }), { fine: true });
    assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping", "_ping", "status"]);
  });

  it("Esc between DAEMON_STOPPING and the second attempt sends nothing", async () => {
    for (const cancelOnAbort of [true, false]) {
      const env = makeEnv();
      const leaving = standInProcess();
      const daemon = await stoppingDaemon(env, { pid: leaving.pid });
      const controller = new AbortController();

      const call = rejection(callDaemonRpc("run", { prompt: "never" }, { env, signal: controller.signal, cancelOnAbort }));
      await waitFor(() => daemon.calls("run").length === 1, "the first attempt");
      await pause(50);
      controller.abort();
      const error = await call;
      await leaving.stop();
      await pause(200);

      assert.equal(error.code, "CANCELLED");
      assert.deepEqual(error.details, { cause: "aborted", cancel_sent: false });
      assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping", "run"]);
    }
  });

  it("the second attempt gets only the time that is left", async (t) => {
    const env = makeEnv();
    const leaving = standInProcess();
    const daemon = await stoppingDaemon(env, { pid: leaving.pid });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });

    let result = null;
    const call = callDaemonRpc("run", { prompt: "x", timeout_seconds: 60 }, { env }).then((value) => (result = value));
    await waitFor(() => daemon.calls("run").length === 1, "the first attempt");
    t.mock.timers.tick(7_000);
    await leaving.stop();
    await waitFor(() => {
      t.mock.timers.tick(10);
      return result;
    }, "the second attempt");
    await call;

    const [first, second] = daemon.calls("run").map((request) => request.params.timeout_seconds);
    assert.equal(first, 60);
    assert.ok(second > 45 && second <= 53, `60 s minus the wait, not ${second}`);
  });
});

describe("time limits", () => {
  const echo = { on: { run: ({ params }) => ({ params }), reply: ({ params }) => ({ params }), status: ({ params }) => ({ params }) } };

  it("the wait is counted from when the call was received", async (t) => {
    const env = makeEnv();
    await startScriptedDaemon(env, echo);
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const sentFor = async (params, elapsedMs, method = "run") =>
      (await callDaemonRpc(method, params, { env, receivedAt: Date.now() - elapsedMs })).params.timeout_seconds;

    assert.equal(await sentFor({}, 0), DEFAULT_WAIT_SECONDS);
    assert.equal(await sentFor({}, 2_500), 87.5);
    assert.equal(await sentFor({ timeout_seconds: 30 }, 20_000, "reply"), 10);
    assert.equal(await sentFor({ timeout_seconds: 30 }, 40_000), 0);
    assert.equal(await sentFor({ timeout_seconds: 0 }, 1_000), 0);
    assert.equal(await sentFor({}, 1_000, "status"), undefined);
  });

  it("a wait above 110 s is cut with a warning, and an invalid one is sent unchanged", async (t) => {
    const env = makeEnv();
    await startScriptedDaemon(env, { on: { run: ({ params }) => ({ sent: params.timeout_seconds, warnings: ["quota_unknown: x"] }) } });
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const run = (timeout_seconds) => callDaemonRpc("run", { timeout_seconds }, { env, receivedAt: Date.now() - 10_000 });

    const clamped = await run(300);
    assert.equal(clamped.sent, MAX_WAIT_SECONDS - 10);
    assert.equal(clamped.warnings.length, 2);
    assert.match(clamped.warnings.at(-1), /^timeout_clamped: /);
    assert.deepEqual((await run(110)).warnings, ["quota_unknown: x"]);
    for (const invalid of [-1, "60", true]) {
      assert.deepEqual(await run(invalid), { sent: invalid, warnings: ["quota_unknown: x"] });
    }
  });

  it("a result that the daemon already cut stays under the limit with the warning, and pending_total still counts all", async () => {
    const permissions = Array.from({ length: 100 }, (_, i) => ({ request_id: `g2-${i}`, kind: "permission", title: "t".repeat(200) }));
    const options = Array.from({ length: 900 }, (_, i) => ({ option_id: `o${i}`, label: "l" }));
    const question = { request_id: "g2-0", kind: "question", message: "Pick", questions: [{ id: "q1", options }] };
    for (const [requests, left] of [
      [permissions, permissions.slice(0, 99)],
      [[question], [{ request_id: "g2-0", kind: "question", message: "Pick", too_large: true }]]
    ]) {
      const result = { session_id: "s", cwd: "/", pending_requests: requests, pending_total: 400, truncated: true, warnings: [] };
      result.cwd += "x".repeat(MAX_RESULT_BYTES - JSON.stringify(result).length);
      const env = makeEnv();
      await startScriptedDaemon(env, { on: { run: () => result } });
      assert.deepEqual(await callDaemonRpc("run", { timeout_seconds: 110 }, { env }), result);
      const clamped = await callDaemonRpc("run", { timeout_seconds: 300 }, { env });
      assert.ok(JSON.stringify(clamped).length <= MAX_RESULT_BYTES);
      assert.match(clamped.warnings.at(-1), /^timeout_clamped: /);
      assert.deepEqual(clamped.pending_requests, left);
      assert.equal(clamped.pending_total, 400);
    }
  });

  /** Moves the clock until the call ends, and returns its error and the time that had passed since `receivedAt`. */
  async function timeUntilError(t, env, daemon, method, params, elapsedMs = 0) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const receivedAt = Date.now() - elapsedMs;
    let error = null;
    const call = rejection(callDaemonRpc(method, params, { env, receivedAt })).then((value) => (error = value));
    await waitFor(() => daemon.calls(method).length === 1, `${method} to arrive`);
    while (error === null) {
      t.mock.timers.tick(100);
      await new Promise(setImmediate);
    }
    await call;
    return { error, seconds: (Date.now() - receivedAt) / 1000 };
  }

  for (const [method, params, elapsedMs, expected] of [
    ["run", { timeout_seconds: 110 }, 0, 115],
    ["run", { timeout_seconds: 110 }, 60_000, 115],
    ["run", { timeout_seconds: 500 }, 0, 115],
    ["reply", {}, 0, 95],
    ["run", { timeout_seconds: 0 }, 0, 5],
    ["cancel", {}, 0, CALL_TIMEOUT_MS / 1000],
    ["status", {}, 0, CALL_TIMEOUT_MS / 1000]
  ]) {
    it(`a silent daemon ends ${method} ${JSON.stringify(params)}, received ${elapsedMs / 1000} s ago, after ${expected} s`, async (t) => {
      const env = makeEnv();
      const daemon = await startScriptedDaemon(env);
      const { error, seconds } = await timeUntilError(t, env, daemon, method, params, elapsedMs);
      assert.equal(error.code, "DAEMON_UNAVAILABLE");
      assert.deepEqual(error.details, {
        socket_path: pathsOf(env).socketPath,
        cause: "response_timeout",
        pid: process.pid
      });
      assert.ok(Math.abs(seconds - expected) <= 0.2, `${seconds} s`);
    });
  }

  it("a call is over at most 115 s after it was received, also when it cannot connect", async (t) => {
    const env = makeEnv();
    const leaving = standInProcess();
    const daemon = await startScriptedDaemon(env, {
      info: { pid: leaving.pid },
      on: {
        run: () => {
          throw stopping();
        }
      }
    });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const receivedAt = Date.now() - 105_000;
    let error = null;
    const call = rejection(callDaemonRpc("run", { timeout_seconds: 110 }, { env, receivedAt })).then((value) => (error = value));
    await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
    while (error === null) {
      t.mock.timers.tick(50);
      await new Promise(setImmediate);
    }
    await call;
    assert.ok(Date.now() - receivedAt <= 115_000, `${(Date.now() - receivedAt) / 1000} s`);
  });
});

describe("aborting a call", () => {
  it("a call that is aborted before its request was written sends nothing", async () => {
    const env = makeEnv();
    const script = writeDaemonScript(env);

    const early = await rejection(callDaemonRpc("run", {}, { env, daemonEntry: script.file, signal: AbortSignal.abort() }));
    assert.equal(early.code, "CANCELLED");
    assert.deepEqual(early.details, { cause: "aborted", cancel_sent: false });
    assert.deepEqual(script.starts(), []);

    const controller = new AbortController();
    const call = rejection(
      callDaemonRpc("run", {}, { env, daemonEntry: script.file, signal: controller.signal, cancelOnAbort: true })
    );
    await waitFor(() => script.starts().length === 1, "the daemon to start");
    controller.abort();
    assert.equal((await call).code, "CANCELLED");
    await waitFor(async () => (await pingDaemon({ env })).running, "the daemon to listen");
    await waitFor(() => !lockExists(env), "the lock to be released");
    assert.deepEqual(script.requests(), []);
  });

  it("cancelOnAbort writes cancel with the call_id on the same connection and waits for its answer", async () => {
    const env = makeEnv();
    let answerCancel = null;
    const daemon = await startScriptedDaemon(env, {
      on: {
        cancel: ({ id }, socket) => {
          answerCancel = () => socket.write(toJsonLine({ id, ok: true, result: { status: "cancelled" } }));
        }
      }
    });
    const controller = new AbortController();
    let error = null;
    const call = rejection(callDaemonRpc("run", { prompt: "x" }, { env, signal: controller.signal, cancelOnAbort: true })).then(
      (value) => (error = value)
    );
    await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
    controller.abort();
    await waitFor(() => daemon.calls("cancel").length === 1, "cancel to arrive");
    const [run] = daemon.calls("run");
    const [cancel] = daemon.calls("cancel");
    assert.deepEqual(cancel.params, { call_id: run.id });
    assert.equal(cancel.socket, run.socket);
    assert.notEqual(cancel.id, run.id);
    assert.deepEqual(cancel.client, { state_root: env.ANTIGRAVITY_BRIDGE_STATE, version: VERSION });

    // the cancelled run answers first; the call still waits for the answer to its cancel
    run.socket.write(toJsonLine({ id: run.id, ok: true, result: { status: "cancelled" } }));
    await pause(50);
    assert.equal(error, null);
    answerCancel();
    await call;
    assert.equal(error.code, "CANCELLED");
    assert.deepEqual(error.details, { cause: "aborted", cancel_sent: true });
    assert.equal(daemon.requests.length, 3);
  });

  it("the answer to that cancel is waited for at most 5 s", async (t) => {
    const env = makeEnv();
    const daemon = await startScriptedDaemon(env);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const controller = new AbortController();
    let error = null;
    const call = rejection(callDaemonRpc("run", {}, { env, signal: controller.signal, cancelOnAbort: true })).then(
      (value) => (error = value)
    );
    await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
    controller.abort();
    await waitFor(() => daemon.calls("cancel").length === 1, "cancel to arrive");
    t.mock.timers.tick(4_900);
    await pause(20);
    assert.equal(error, null);
    t.mock.timers.tick(200);
    await call;
    assert.equal(error.code, "CANCELLED");
    assert.equal(error.details.cancel_sent, true);
  });

  it("without cancelOnAbort, and with the reason DETACH, the connection closes and no cancel is sent", async () => {
    for (const { cancelOnAbort, reason } of [
      { cancelOnAbort: false, reason: undefined },
      { cancelOnAbort: true, reason: DETACH }
    ]) {
      const env = makeEnv();
      const daemon = await startScriptedDaemon(env);
      const controller = new AbortController();
      const call = rejection(callDaemonRpc("run", {}, { env, signal: controller.signal, cancelOnAbort }));
      await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
      const { socket } = daemon.calls("run")[0];
      controller.abort(reason);
      assert.equal((await call).code, "CANCELLED");
      await waitFor(() => socket.destroyed, "the connection to close");
      assert.deepEqual(daemon.requests.map((request) => request.method), ["_ping", "run"]);
    }
  });
});
