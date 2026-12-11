// SPDX-License-Identifier: MIT
// Tests for scripts/mcp-server.mjs: in memory with a stand-in for callDaemonRpc, as a real process with
// a scripted daemon, and as a real process with the real daemon and tests/fake-acp.mjs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { DETACH, callDaemonRpc } from "../plugins/antigravity/scripts/lib/daemon-client.mjs";
import { createBridgeError } from "../plugins/antigravity/scripts/lib/errors.mjs";
import { createLineSplitter } from "../plugins/antigravity/scripts/lib/ndjson.mjs";
import { listProcesses } from "../plugins/antigravity/scripts/lib/process.mjs";
import { readBridgeVersion } from "../plugins/antigravity/scripts/lib/session-state.mjs";
import {
  MCP_SUPPORTED_VERSIONS,
  MCP_TOOL_DEFINITIONS,
  createMcpServer,
  runMcpStdio
} from "../plugins/antigravity/scripts/mcp-server.mjs";
import { PLUGIN_ROOT, makeBridgeEnv, pause, rmrf, startScriptedDaemon, stopDaemon, waitFor } from "./helpers.mjs";

const MCP_SERVER = path.join(PLUGIN_ROOT, "scripts", "mcp-server.mjs");
const VERSION = readBridgeVersion();
const INSTRUCTIONS =
  "Bridge to local Antigravity CLI (agy) via 4 tools: run, reply, cancel, status. Every run/reply returns in <=110s.";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

/** A client on a pair of streams. Every line on stdout must be one JSON-RPC message. */
function connectClient(stdin, stdout) {
  const messages = [];
  const splitter = createLineSplitter((line) => messages.push(JSON.parse(line)));
  stdout.on("data", splitter.push);
  const answerTo = (id) => waitFor(() => messages.find((message) => message.id === id), `the answer to ${JSON.stringify(id)}`, 15_000);
  const send = (message) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (id, method, params) => {
    send({ id, method, params });
    return answerTo(id);
  };
  return {
    messages,
    send,
    sendLine: (line) => stdin.write(`${line}\n`),
    answerTo,
    request,
    startTool: (id, name, args, _meta) => send({ id, method: "tools/call", params: { name, arguments: args, _meta } }),
    callTool: (id, name, args, _meta) => request(id, "tools/call", { name, arguments: args, _meta }),
    cancel: (requestId) => send({ method: "notifications/cancelled", params: { requestId, reason: "Esc" } }),
    ofMethod: (method) => messages.filter((message) => message.method === method)
  };
}

const payloadOf = (answer) => JSON.parse(answer.result.content[0].text);

function startInMemory(callRpc = async () => ({ status: "idle" })) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server = createMcpServer({ stdin, stdout, env: { MARKER: "abc123" }, callRpc });
  const closed = server.start();
  return { ...connectClient(stdin, stdout), stdin, stdout, server, closed };
}

function startProcess(env) {
  const child = spawn(process.execPath, [MCP_SERVER], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = once(child, "close").then(([code, signal]) => ({ code, signal }));
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  return { ...connectClient(child.stdin, child.stdout), child, exited, getStderr: () => stderr };
}

describe("tools/list", () => {
  it("has four tools in a fixed order with the parameters of the contract", async () => {
    const client = startInMemory();
    const { result } = await client.request(1, "tools/list", {});
    assert.deepEqual(result, {
      resultType: "complete",
      ttlMs: 3_600_000,
      cacheScope: "private",
      tools: JSON.parse(JSON.stringify(MCP_TOOL_DEFINITIONS))
    });
    const parameters = Object.fromEntries(
      result.tools.map(({ name, inputSchema }) => [name, Object.keys(inputSchema.properties).sort()])
    );
    assert.deepEqual(Object.keys(parameters), ["run", "reply", "cancel", "status"]);
    assert.deepEqual(parameters, {
      run: [
        "additional_directories",
        "allow_heavy_workflow",
        "cursor",
        "cwd",
        "embedded_context",
        "force",
        "idle_ttl_seconds",
        "max_turn_seconds",
        "mode",
        "model",
        "prompt",
        "session_id",
        "steer",
        "system_prompt_append",
        "thought_level",
        "timeout_seconds"
      ],
      reply: [
        "action",
        "answers",
        "cursor",
        "decision",
        "request_id",
        "responses",
        "scope",
        "session_id",
        "timeout_seconds"
      ],
      cancel: ["close", "session_id"],
      status: ["cursor", "cwd", "include_closed", "refresh_quota", "session_id", "skills_query"]
    });
    for (const { inputSchema } of result.tools) assert.equal(inputSchema.additionalProperties, false);

    const { run, status } = Object.fromEntries(result.tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(run.inputSchema.properties.mode.enum, ["accept-edits", "default", "plan"]);
    assert.equal(run.inputSchema.properties.timeout_seconds.maximum, 110);
    assert.match(status.description, /unknown \(null\) before the first session/);
    const flag = run.inputSchema.properties.allow_heavy_workflow.description;
    assert.match(flag, /\/run-workflow/);
    assert.doesNotMatch(flag, /\/schedule/, "/schedule is refused with or without the flag");
  });

  it("shows no internal field", () => {
    assert.doesNotMatch(JSON.stringify(MCP_TOOL_DEFINITIONS), /call_id"|cancel_on_disconnect|stream_progress/);
  });
});

it("mcp-server.mjs is executable and imports nothing from outside the plugin", () => {
  const source = fs.readFileSync(MCP_SERVER, "utf8");
  assert.ok(source.startsWith("#!/usr/bin/env node\n"));
  assert.notEqual(fs.statSync(MCP_SERVER).mode & 0o111, 0);
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const name of imports) assert.match(name, /^(node:|\.\/)/);
});

describe("handshakes", () => {
  const serverInfo = { name: "antigravity-bridge", version: VERSION };

  it("MCP 2026-07-28: server/discover, then tools, without initialize", async () => {
    const client = startInMemory(async () => ({ session_id: "s1" }));
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
    const discovered = await client.request("discover-1", "server/discover", { _meta });
    assert.deepEqual(discovered.result, {
      resultType: "complete",
      supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
      capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
      instructions: INSTRUCTIONS,
      ttlMs: 3_600_000,
      cacheScope: "private"
    });
    assert.equal((await client.request(0, "tools/list", { _meta })).result.tools.length, 4);
    assert.equal((await client.callTool("call-1", "run", { prompt: "hi" }, _meta)).result.isError, false);
  });

  it("the older handshake: initialize echoes a supported version, else answers 2025-11-25", async () => {
    const client = startInMemory();
    const versionFor = async (id, protocolVersion) => (await client.request(id, "initialize", { protocolVersion })).result;
    assert.deepEqual(await versionFor(1, "2024-11-05"), {
      resultType: "complete",
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo,
      instructions: INSTRUCTIONS
    });
    assert.equal((await versionFor(2, "2099-01-01")).protocolVersion, "2025-11-25");
    assert.equal((await versionFor(3, undefined)).protocolVersion, "2025-11-25");
    client.send({ method: "notifications/initialized" });
    assert.deepEqual((await client.request(4, "ping")).result, { resultType: "complete" });
    assert.equal(client.messages.length, 4, "a notification gets no answer");
  });

  it("server/discover, initialize, tools/list and a status call in that order all get a result with resultType", async () => {
    const client = startInMemory();
    for (let round = 0; round < 2; round += 1) {
      await client.request(`d${round}`, "server/discover");
      await client.request(`i${round}`, "initialize", { protocolVersion: MCP_SUPPORTED_VERSIONS[round] });
      client.send({ method: "notifications/initialized" });
      await client.request(`l${round}`, "tools/list");
      await client.callTool(`s${round}`, "status", {});
    }
    assert.equal(client.messages.length, 8);
    for (const { id, error, result } of client.messages) {
      assert.equal(error, undefined, id);
      assert.equal(result.resultType, "complete", id);
    }
  });

  it("an unsupported version in _meta is -32022, and no error message names a protocol revision", async () => {
    const client = startInMemory();
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2031-01-01" };
    for (const method of ["server/discover", "tools/list", "tools/call"]) {
      const { error } = await client.request(method, method, { name: "status", _meta });
      assert.deepEqual(error, {
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: MCP_SUPPORTED_VERSIONS, requested: "2031-01-01" }
      });
    }
    assert.equal((await client.request("i", "initialize", { protocolVersion: "2031-01-01", _meta })).error, undefined);
    client.sendLine('{"jsonrpc":"2.0","id":9,"method":"server/discover 2026-07-28');
    const parseError = await waitFor(() => client.messages.find(({ error }) => error?.code === -32700), "the parse error");
    assert.doesNotMatch(parseError.error.message, /\d{4}-\d{2}-\d{2}/);
  });
});

describe("tools/call", () => {
  it("the result is sent once, without structuredContent", async () => {
    const result = { session_id: "s1", status: "idle", response_text: "hello", warnings: [] };
    const client = startInMemory(async () => result);
    const answer = await client.callTool("c1", "run", { cwd: "/tmp", prompt: "hi" });
    assert.deepEqual(answer, {
      jsonrpc: "2.0",
      id: "c1",
      result: { resultType: "complete", content: [{ type: "text", text: JSON.stringify(result) }], isError: false }
    });
  });

  it("passes the arguments on as they are, without the internal fields", async () => {
    const seen = [];
    const client = startInMemory(async (method, params, options) => {
      seen.push({ method, params, options });
      return {};
    });
    const before = Date.now();
    const internal = { call_id: "req-1", cancel_on_disconnect: true, stream_progress: true };
    await client.callTool(1, "run", { prompt: "hi", timeout_seconds: 300, ...internal });
    await client.callTool(2, "reply", { session_id: "s1", ...internal });
    await client.callTool(3, "cancel", { session_id: "s1", ...internal });
    await client.callTool(4, "status", undefined);

    assert.deepEqual(
      seen.map(({ method, params }) => [method, params]),
      [
        ["run", { prompt: "hi", timeout_seconds: 300, cancel_on_disconnect: false }],
        ["reply", { session_id: "s1", cancel_on_disconnect: false }],
        ["cancel", { session_id: "s1" }],
        ["status", {}]
      ]
    );
    assert.deepEqual(seen.map(({ options }) => options.cancelOnAbort), [true, true, false, false]);
    for (const { options } of seen) {
      assert.deepEqual(options.env, { MARKER: "abc123" });
      assert.equal(options.onProgress, undefined);
      assert.ok(options.receivedAt >= before && options.receivedAt <= Date.now());
    }
  });

  it("an error of the bridge is a result with isError, with retryable and action", async () => {
    const client = startInMemory(async (_method, { prompt }) => {
      if (prompt === "quota") throw createBridgeError("QUOTA_EXHAUSTED", "Empty.", { group: "Gemini Models", reset_time: "t" });
      throw new Error("unexpected boom");
    });
    const quota = await client.callTool(1, "run", { prompt: "quota" });
    assert.equal(quota.result.isError, true);
    assert.equal(quota.result.resultType, "complete");
    assert.deepEqual(Object.keys(quota.result).sort(), ["content", "isError", "resultType"]);
    assert.deepEqual(payloadOf(quota), {
      ok: false,
      error: {
        code: "QUOTA_EXHAUSTED",
        message: "Empty.",
        details: { group: "Gemini Models", reset_time: "t" },
        retryable: true,
        action: "Wait until `details.reset_time`, or choose a model from the other quota group."
      }
    });
    const { error } = payloadOf(await client.callTool(2, "run", { prompt: "other" }));
    assert.equal(error.code, "ACP_ERROR");
    assert.equal(error.details.cause, "unexpected boom");
  });

  it("protocol mistakes get JSON-RPC errors", async () => {
    const client = startInMemory();
    assert.equal((await client.callTool(1, "nonexistent", {})).error.code, -32602);
    for (const [id, args] of [[2, []], [3, "x"], [4, null]]) {
      assert.equal((await client.callTool(id, "status", args)).error.code, -32602);
    }
    assert.equal((await client.request(5, "tools/call", undefined)).error.code, -32602);
    for (const method of ["resources/list", "sampling/createMessage", "elicitation/create", "tasks/list"]) {
      assert.deepEqual((await client.request(method, method)).error, { code: -32601, message: `Method not found: ${method}` });
    }

    const count = client.messages.length;
    client.sendLine("{not json");
    client.sendLine('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
    client.sendLine('{"jsonrpc":"2.0","id":null,"method":"ping"}');
    client.sendLine('{"id":77,"method":"ping"}');
    client.sendLine("");
    client.send({ method: "notifications/unknown" });
    await client.request("last", "ping");
    assert.deepEqual(
      client.messages.slice(count).map(({ id, error }) => [id, error?.code]),
      [[null, -32700], [null, -32600], [null, -32600], [77, -32600], ["last", undefined]]
    );
  });

  it("U+2028 and U+2029 in a prompt and in an answer arrive unchanged", async () => {
    const client = startInMemory(async (_method, { prompt }) => ({ response_text: prompt }));
    const prompt = "one\u2028two\u2029three\rfour";
    const raw = [];
    client.stdout.on("data", (chunk) => raw.push(chunk));
    assert.equal(payloadOf(await client.callTool(1, "run", { prompt })).response_text, prompt);
    assert.doesNotMatch(Buffer.concat(raw).toString(), /[\u2028\u2029]/, "they are escaped on the wire");
  });

  it("sends progress only when the request has a progressToken, and it always rises", async () => {
    const client = startInMemory(async (_method, _params, { onProgress }) => {
      for (const progress of [1, 1, 0, 7]) onProgress?.({ progress, message: `at ${progress}` });
      return {};
    });
    await client.callTool(1, "run", { prompt: "x" }, { progressToken: 0 });
    assert.deepEqual(
      client.ofMethod("notifications/progress").map(({ params }) => params),
      [
        { progressToken: 0, progress: 1, message: "at 1" },
        { progressToken: 0, progress: 2, message: "at 1" },
        { progressToken: 0, progress: 3, message: "at 0" },
        { progressToken: 0, progress: 7, message: "at 7" }
      ]
    );
    await client.callTool(2, "run", { prompt: "x" });
    await client.callTool(3, "status", {}, { progressToken: "t" });
    assert.equal(client.ofMethod("notifications/progress").length, 4);
  });
});

describe("notifications/cancelled and closing, in memory", () => {
  /** A stand-in for callDaemonRpc that never answers. An aborted call ends after `abortedAfterMs`. */
  function silentRpc({ abortedAfterMs = 0 } = {}) {
    const open = [];
    const callRpc = (method, params, { signal, cancelOnAbort }) =>
      new Promise((_resolve, reject) => {
        const call = { method, params, signal, cancelOnAbort };
        open.push(call);
        signal.addEventListener("abort", () => setTimeout(() => reject(createBridgeError("CANCELLED", "")), abortedAfterMs));
      });
    return { open, callRpc };
  }

  it("aborts exactly the named call and answers neither the notification nor the call", async () => {
    const { open, callRpc } = silentRpc();
    const client = startInMemory(callRpc);
    client.startTool(0, "run", { prompt: "a" });
    client.startTool("0", "run", { prompt: "b" });
    client.startTool(7, "status", {});
    await waitFor(() => open.length === 3, "three calls");

    client.cancel("unknown");
    client.cancel(undefined);
    client.cancel(0);
    client.cancel(7);
    await client.request("after", "ping");
    await pause(20);

    assert.deepEqual(open.map(({ signal }) => signal.aborted), [true, false, true]);
    assert.notEqual(open[0].signal.reason, DETACH);
    assert.deepEqual(open.map(({ cancelOnAbort }) => cancelOnAbort), [true, true, false]);
    assert.deepEqual(client.messages.map(({ id }) => id), ["after"]);
  });

  it("closing detaches from the open calls and waits only for cancels that are under way", async () => {
    const { open, callRpc } = silentRpc({ abortedAfterMs: 150 });
    const client = startInMemory(callRpc);
    client.startTool(1, "run", { prompt: "a" });
    client.startTool(2, "run", { prompt: "b" });
    await waitFor(() => open.length === 2, "two calls");
    client.cancel(1);
    const startedAt = performance.now();
    client.stdin.end();
    await client.closed;
    assert.ok(performance.now() - startedAt >= 140);
    assert.deepEqual(open.map(({ signal }) => signal.reason === DETACH), [false, true]);
    assert.deepEqual(client.messages, []);
  });

  it("closing waits at most 1 second for such a cancel", async () => {
    const { open, callRpc } = silentRpc({ abortedAfterMs: 3_000 });
    const client = startInMemory(callRpc);
    client.startTool(1, "run", { prompt: "a" });
    await waitFor(() => open.length === 1, "the call");
    client.cancel(1);
    const startedAt = performance.now();
    client.server.close();
    await client.closed;
    const elapsed = performance.now() - startedAt;
    assert.ok(elapsed >= 900 && elapsed < 1_500, `${elapsed} ms`);
  });

  it("a broken stdout closes the server like the end of stdin", async () => {
    const { open, callRpc } = silentRpc();
    const client = startInMemory(callRpc);
    client.startTool(1, "run", { prompt: "a" });
    await waitFor(() => open.length === 1, "the call");
    client.stdout.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await client.closed;
    assert.equal(open[0].signal.reason, DETACH);
  });

  it("runMcpStdio works on injected streams", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const done = runMcpStdio({ stdin, stdout, callRpc: async () => ({}) });
    const client = connectClient(stdin, stdout);
    assert.equal((await client.request("x", "server/discover")).result.resultType, "complete");
    stdin.end();
    await done;
  });
});

describe("the server as a process, with a scripted daemon", () => {
  async function setUp(on = {}) {
    const { root, env } = makeBridgeEnv();
    cleanups.push(() => rmrf(root));
    const daemon = await startScriptedDaemon(env, { on });
    cleanups.push(daemon.close);
    return { daemon, client: startProcess(env) };
  }
  const methods = (daemon) => daemon.requests.map(({ method }) => method);

  it("a cancel followed at once by SIGTERM still reaches the daemon", async () => {
    const { daemon, client } = await setUp();
    client.startTool(1, "run", { prompt: "x" });
    await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
    client.cancel(1);
    client.child.kill("SIGTERM");

    assert.deepEqual(await client.exited, { code: 0, signal: null });
    const [run] = daemon.calls("run");
    const [cancel] = daemon.calls("cancel");
    assert.deepEqual(cancel?.params, { call_id: run.id });
    assert.equal(cancel.socket, run.socket);
    assert.deepEqual(client.messages, []);
  });

  for (const [how, end] of [
    ["the end of stdin", ({ child }) => child.stdin.end()],
    ["SIGINT", ({ child }) => child.kill("SIGINT")],
    ["SIGTERM", ({ child }) => child.kill("SIGTERM")],
    ["SIGKILL", ({ child }) => child.kill("SIGKILL")],
    ["a closed stdout", ({ child, send }) => {
      child.stdout.destroy();
      send({ id: 2, method: "ping" });
    }]
  ]) {
    it(`closing the server by ${how} cancels no turn`, async () => {
      const { daemon, client } = await setUp();
      client.startTool(1, "run", { prompt: "x" });
      await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
      const startedAt = performance.now();
      end(client);
      const exit = await client.exited;
      if (how !== "SIGKILL") assert.deepEqual(exit, { code: 0, signal: null });
      assert.ok(performance.now() - startedAt < 900, "nothing to wait for");
      await waitFor(() => daemon.calls("run")[0].socket.destroyed, "the connection to close");
      assert.deepEqual(methods(daemon), ["_ping", "run"]);
      assert.equal(daemon.calls("run")[0].params.cancel_on_disconnect, false);
      assert.equal(client.getStderr(), "");
    });
  }

  it("exits although its stdin stays open and the daemon is being started", async () => {
    const { root, env } = makeBridgeEnv();
    cleanups.push(() => rmrf(root));
    fs.writeFileSync(path.join(env.AGY_BRIDGE_SOCKET_DIR, "daemon.lock"), JSON.stringify({ pid: process.pid, start: null }));
    const client = startProcess(env);
    client.startTool(1, "status", {});
    await client.request(2, "ping");
    client.child.kill("SIGTERM");
    const startedAt = performance.now();
    assert.deepEqual(await client.exited, { code: 0, signal: null });
    assert.ok(performance.now() - startedAt < 1_500);
  });
});

describe("the server as a process, with the real daemon and the fake agy", () => {
  function setUp(extra = {}) {
    const { root, cwd, env } = makeBridgeEnv(extra);
    cleanups.push(() => rmrf(root));
    cleanups.push(() => stopDaemon(env));
    const status = (params = {}) => callDaemonRpc("status", params, { env, autoStart: false });
    /** The only session, or null while there is none. */
    const session = async () => {
      const list = await status({ include_closed: true }).catch(() => null);
      const id = list?.sessions[0]?.session_id;
      return id ? (await status({ session_id: id })).session : null;
    };
    return { root, cwd, env, status, session, client: startProcess(env) };
  }

  /** Every prompt that the fake has received, from its store. */
  function promptsSeen(env) {
    try {
      return Object.values(JSON.parse(fs.readFileSync(env.FAKE_ACP_STORE_FILE, "utf8"))).flatMap((entry) => entry.memory ?? []);
    } catch {
      return [];
    }
  }
  const agyProcesses = (env) => listProcesses().filter(({ command }) => command.includes(`${env.AGY_BRIDGE_AGY_BIN} acp`));
  const childrenOf = (pid) => listProcesses().filter(({ ppid }) => ppid === pid);

  it("runs, asks, replies, refuses and reports progress; another server and a CLI call see the same daemon", async () => {
    const { cwd, env, status, client } = setUp();

    const asked = payloadOf(await client.callTool("t1", "run", { cwd, prompt: "[perm:echo MCP_OK]" }));
    assert.equal(asked.status, "waiting_permission");
    const { session_id } = asked;
    const answered = payloadOf(
      await client.callTool("t2", "reply", { session_id, request_id: asked.pending_requests[0].request_id, decision: "allow" })
    );
    assert.equal(answered.status, "idle");
    assert.match(answered.response_text, /Executed: echo MCP_OK/);

    const refused = await client.callTool("t3", "run", { session_id, prompt: "/goal x" });
    assert.equal(refused.result.isError, true);
    assert.equal(payloadOf(refused).error.code, "HEAVY_WORKFLOW_BLOCKED");

    await client.callTool("t4", "run", { session_id, prompt: "[slow:200]" }, { progressToken: "tok" });
    const progress = client.ofMethod("notifications/progress").map(({ params }) => params.progress);
    assert.ok(progress.length > 0);
    assert.deepEqual(progress, [...new Set(progress)].sort((a, b) => a - b));

    const clamped = payloadOf(await client.callTool("t5", "run", { session_id, prompt: "hello", timeout_seconds: 500 }));
    assert.equal(clamped.status, "idle");
    assert.ok(clamped.warnings.some((warning) => warning.startsWith("timeout_clamped: ")));

    const started = payloadOf(await client.callTool("t6", "run", { session_id, prompt: "[slow:1500]", timeout_seconds: 0 }));
    assert.ok(["starting", "running"].includes(started.status), started.status);
    const { pid } = (await status()).daemon;
    client.startTool("t7", "run", { session_id });
    await pause(100);
    client.child.kill("SIGTERM");
    assert.deepEqual(await client.exited, { code: 0, signal: null });

    const second = startProcess(env);
    const finished = payloadOf(await second.callTool("u1", "run", { session_id }));
    assert.equal(finished.status, "idle");
    assert.match(finished.response_text, /Slow command finished/);
    assert.equal(payloadOf(await second.callTool("u2", "status", {})).daemon.pid, pid);
    const closed = payloadOf(await second.callTool("u3", "cancel", { session_id, close: true }));
    assert.equal(closed.status, "closed");
    second.child.stdin.end();
    assert.deepEqual(await second.exited, { code: 0, signal: null });
    assert.equal((await status()).daemon.pid, pid);
  });

  describe("notifications/cancelled during the first run cancels by call_id", () => {
    const longTurn = "[slow:30000] [spawn-child]";

    async function checkCancelled({ env, session, client }, requestId) {
      const startedAt = performance.now();
      client.cancel(requestId);
      const after = await waitFor(async () => {
        const current = await session();
        return current?.status === "cancelled" && current;
      }, "the session to be cancelled");
      assert.ok(performance.now() - startedAt < 5_000);
      assert.equal(after.end_reason, null);
      assert.equal(after.error, null);
      await client.request("after", "ping");
      assert.equal(client.messages.some(({ id }) => id === requestId), false, "the cancelled call gets no answer");
      return after;
    }

    it("before session/new answers", async () => {
      const context = setUp({ FAKE_ACP_FAULTS: JSON.stringify({ delay_ms: { "session/new": 2_000 } }) });
      context.client.startTool("r", "run", { cwd: context.cwd, prompt: longTurn });
      await waitFor(async () => (await context.session())?.status === "starting" && agyProcesses(context.env).length > 0, "agy to start");
      await pause(200);
      const after = await checkCancelled(context, "r");
      assert.equal(after.prompt_sent, false);
      assert.deepEqual(promptsSeen(context.env), []);
    });

    it("while settings are applied", async () => {
      const context = setUp({ FAKE_ACP_FAULTS: JSON.stringify({ delay_ms: { "session/set_config_option": 2_000 } }) });
      context.client.startTool("r", "run", { cwd: context.cwd, prompt: longTurn });
      await waitFor(async () => (await context.session())?.conversation_id, "session/new to answer");
      const after = await checkCancelled(context, "r");
      assert.equal(after.prompt_sent, false);
      assert.deepEqual(promptsSeen(context.env), []);
    });

    it("during the turn, and its command is gone", async () => {
      const { root, cwd } = makeBridgeEnv();
      cleanups.push(() => rmrf(root));
      const pidFile = path.join(root, "child-pid");
      const context = setUp({ FAKE_ACP_CHILD_PID_FILE: pidFile });
      context.client.startTool("r", "run", { cwd, prompt: longTurn });
      await waitFor(async () => (await context.session())?.status === "running" && fs.existsSync(pidFile), "the command to run");
      await checkCancelled(context, "r");
      const commandPid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.equal(listProcesses().some(({ pid }) => pid === commandPid), false);
    });
  });

  it("notifications/cancelled during a poll cancels the turn", async () => {
    const { cwd, session, client } = setUp();
    const { session_id } = payloadOf(await client.callTool(1, "run", { cwd, prompt: "[slow:30000]", timeout_seconds: 0 }));
    await waitFor(async () => (await session()).status === "running", "the turn");
    client.startTool(2, "run", { session_id });
    await pause(150);
    client.cancel(2);
    await waitFor(async () => (await session()).status === "cancelled", "the turn to be cancelled");
  });

  it("notifications/cancelled for a status call cancels no session", async () => {
    const { cwd, session, client, env } = setUp({
      FAKE_ACP_FAULTS_FILE: path.join(makeFaultsDir(), "faults.json")
    });
    const { session_id } = payloadOf(await client.callTool(1, "run", { cwd, prompt: "[slow:30000]", timeout_seconds: 0 }));
    await waitFor(async () => (await session()).status === "running", "the turn");
    fs.writeFileSync(env.FAKE_ACP_FAULTS_FILE, JSON.stringify({ delay_ms: { usage: 1_500 } }));
    client.startTool(2, "status", { session_id, refresh_quota: true });
    await pause(200);
    client.cancel(2);
    await pause(400);
    assert.equal((await session()).status, "running");
    assert.equal(client.messages.some(({ id }) => id === 2), false);
  });

  function makeFaultsDir() {
    const { root } = makeBridgeEnv();
    cleanups.push(() => rmrf(root));
    return root;
  }

  it("a cancel followed at once by SIGTERM still stops the turn", async () => {
    const { cwd, session, client } = setUp();
    client.startTool(1, "run", { cwd, prompt: "[slow:30000]" });
    await waitFor(async () => (await session())?.status === "running", "the turn");
    client.cancel(1);
    client.child.kill("SIGTERM");
    assert.deepEqual(await client.exited, { code: 0, signal: null });
    await waitFor(async () => (await session()).status === "cancelled", "the turn to be cancelled");
  });

  it("a turn goes on when its server is killed", async () => {
    const { cwd, env, session, status, client } = setUp();
    client.startTool(1, "run", { cwd, prompt: "[slow:1200]" });
    await waitFor(async () => (await session())?.status === "running", "the turn");
    client.child.kill("SIGKILL");
    await client.exited;
    const { session_id } = await session();
    const finished = await callDaemonRpc("run", { session_id }, { env });
    assert.equal(finished.status, "idle");
    assert.match(finished.response_text, /Slow command finished/);
    assert.equal(childrenOf((await status()).daemon.pid).length, 1);
  });

  it("U+2028 and U+2029 go through the daemon to agy and back", async () => {
    const { cwd, client } = setUp();
    const prompt = "[ls] one\u2028two\u2029three";
    const { response_text } = payloadOf(await client.callTool(1, "run", { cwd, prompt }));
    assert.equal(response_text, `OK: ${prompt} a\u2028b\u2029c`);
  });
});
