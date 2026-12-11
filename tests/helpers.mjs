// SPDX-License-Identifier: MIT
// Shared test helpers. CI tests run strictly against tests/fake-acp.mjs and never call real agy.

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { callDaemonRpc, pingDaemon } from "../plugins/antigravity/scripts/lib/daemon-client.mjs";
import { serializeError } from "../plugins/antigravity/scripts/lib/errors.mjs";
import { createLineSplitter, toJsonLine } from "../plugins/antigravity/scripts/lib/ndjson.mjs";
import { processState } from "../plugins/antigravity/scripts/lib/process.mjs";
import { readBridgeVersion, readDaemonMeta, resolveSocketPaths } from "../plugins/antigravity/scripts/lib/session-state.mjs";

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(TESTS_DIR, "..");
export const PLUGIN_ROOT = path.join(REPO_ROOT, "plugins", "antigravity");
export const AGY_BRIDGE = path.join(PLUGIN_ROOT, "scripts", "agy-bridge.mjs");
export const FAKE_ACP = path.join(TESTS_DIR, "fake-acp.mjs");

/** Environment that makes git ignore the machine's global and system config. */
export function isolatedGitEnv(extra = {}) {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    ...extra
  };
}

export function makeTempDir(prefix = "agy-plugin-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function git(cwd, args, env = isolatedGitEnv()) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A temp git repo with one commit (README.md, calc.py). */
export function makeTempGitRepo({ files = { "README.md": "# demo\n", "calc.py": "def add(a, b):\n    return a + b\n" } } = {}) {
  const root = makeTempDir("agy-plugin-repo-");
  git(root, ["init", "-q", "-b", "main"]);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  return root;
}

export function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

const realSetTimeout = globalThis.setTimeout;
export const pause = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** Waits in real time, also when a test has replaced setTimeout and Date. */
export async function waitFor(check, label, timeoutMs = 8_000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await pause(5);
  }
}

/**
 * An environment with its own home, state and socket folder, and the fake as `agy`. The folders are
 * in /tmp, because the path of a socket must stay below 104 bytes.
 */
export function makeBridgeEnv(extra = {}) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/agy-d1-"));
  const env = {
    ...process.env,
    HOME: path.join(root, "h"),
    ANTIGRAVITY_BRIDGE_STATE: path.join(root, "st"),
    AGY_BRIDGE_SOCKET_DIR: path.join(root, "s"),
    AGY_BRIDGE_AGY_BIN: FAKE_ACP,
    FAKE_ACP_STORE_FILE: path.join(root, "acp-store.json"),
    ...extra
  };
  const cwd = path.join(root, "work");
  for (const dir of [env.HOME, env.ANTIGRAVITY_BRIDGE_STATE, env.AGY_BRIDGE_SOCKET_DIR, cwd]) fs.mkdirSync(dir, { mode: 0o700 });
  return { root, cwd, env };
}

/**
 * A daemon inside the test process. `on[method](request, socket)` returns the result, throws an error
 * that is sent as the answer, or returns undefined to stay silent.
 */
export async function startScriptedDaemon(env, { info = {}, on = {} } = {}) {
  const requests = [];
  const sockets = new Set();
  const ping = () => ({
    pid: process.pid,
    bridge_version: readBridgeVersion(),
    socket_protocol: 1,
    state_root: env.ANTIGRAVITY_BRIDGE_STATE,
    active_turns: 0,
    busy: false,
    daemon_upgrade_pending: false,
    ...info
  });
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const splitter = createLineSplitter((line) => {
      const request = JSON.parse(line);
      requests.push({ ...request, socket });
      const handler = on[request.method] ?? (request.method === "_ping" ? ping : () => undefined);
      let answer;
      try {
        const result = handler(request, socket);
        if (result === undefined) return;
        answer = { ok: true, result };
      } catch (error) {
        answer = { ok: false, error: serializeError(error) };
      }
      socket.write(toJsonLine({ id: request.id, ...answer }));
    });
    socket.on("data", splitter.push);
  });
  const { socketPath } = resolveSocketPaths({ env });
  const listen = async () => {
    server.listen(socketPath);
    await once(server, "listening");
  };
  await listen();
  return {
    requests,
    calls: (method) => requests.filter((request) => request.method === method),
    stopListening: () => new Promise((resolve) => server.close(resolve)),
    listen,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
  };
}

/** Stops the daemon of `env`, if one runs: politely, then with SIGKILL. */
export async function stopDaemon(env) {
  const pid = (await pingDaemon({ env })).pid ?? readDaemonMeta({ env })?.pid;
  if (!pid || pid === process.pid || processState(pid) === "dead") return;
  const { sessions } = await callDaemonRpc("status", {}, { env, autoStart: false }).catch(() => ({ sessions: [] }));
  for (const { session_id } of sessions) {
    await callDaemonRpc("cancel", { session_id, close: true }, { env, autoStart: false }).catch(() => {});
  }
  await callDaemonRpc("_shutdown", { reason: "manual" }, { env, autoStart: false }).catch(() => {});
  await waitFor(() => processState(pid) === "dead", "the daemon to stop", 4_000).catch(async () => {
    process.kill(pid, "SIGKILL");
    await waitFor(() => processState(pid) === "dead", "the daemon to die");
  });
}
