// SPDX-License-Identifier: MIT
// Tests of lib/daemon.mjs and scripts/daemon-main.mjs against tests/fake-acp.mjs. The real agy never runs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createAcpClient } from "../plugins/antigravity/scripts/lib/acp-client.mjs";
import * as daemonModule from "../plugins/antigravity/scripts/lib/daemon.mjs";
import { createQuotaReader } from "../plugins/antigravity/scripts/lib/preflight.mjs";
import { listProcesses, processStartTime, processState, sleep } from "../plugins/antigravity/scripts/lib/process.mjs";
import {
  acquireDaemonLockAsync,
  createSessionState,
  listSessionStates,
  readDaemonMeta,
  readSessionState,
  repoKey,
  updateSessionState
} from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { FAKE_ACP, git, makeTempGitRepo, rmrf } from "./helpers.mjs";

const { callDaemonRpc, connectOrSpawnDaemon, createDaemon } = daemonModule;

const GEMINI = "gemini-4-hydrogen";
const CLAUDE = "claude-opus-5-5";

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Time a piece of work: { value, ms }. */
async function timed(work) {
  const startedAt = Date.now();
  const value = await work();
  return { value, ms: Date.now() - startedAt };
}

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);

/** A folder under /tmp, short enough for a socket path, with the environment of one bridge. */
function makeHome(t, extraEnv = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync("/tmp/agy-d-"));
  const cwd = path.join(tmp, "repo");
  for (const dir of ["repo", "repo2", "s", "home"]) fs.mkdirSync(path.join(tmp, dir), { mode: 0o700 });
  // A path of its own, so that the processes of this test can be told from all others.
  const agy = path.join(tmp, "agy");
  fs.symlinkSync(FAKE_ACP, agy);
  const env = {
    ...process.env,
    HOME: path.join(tmp, "home"),
    ANTIGRAVITY_BRIDGE_STATE: path.join(tmp, "st"),
    AGY_BRIDGE_SOCKET_DIR: path.join(tmp, "s"),
    AGY_BRIDGE_AGY_BIN: agy,
    FAKE_ACP_STORE_FILE: path.join(tmp, "store.json"),
    FAKE_ACP_FAULTS_FILE: path.join(tmp, "faults.json"),
    FAKE_ACP_RECORD_FILE: path.join(tmp, "record.log"),
    FAKE_ACP_CLEANED_LOG: path.join(tmp, "cleaned.log"),
    FAKE_ACP_ORDER_LOG: path.join(tmp, "order.log"),
    FAKE_ACP_CHILD_PID_FILE: path.join(tmp, "child.pid"),
    ...extraEnv
  };
  delete env.AGY_LIVE;
  const home = {
    tmp,
    cwd,
    cwd2: path.join(tmp, "repo2"),
    agy,
    env,
    /** Pids of the `agy acp` processes of this test. */
    children: () => listProcesses().filter((p) => p.command.includes(`${agy} acp`)).map((p) => p.pid),
    cleaned: () => readLines(env.FAKE_ACP_CLEANED_LOG),
    commands: () => readLines(env.FAKE_ACP_RECORD_FILE).map((line) => JSON.parse(line).argv[0]),
    setFaults(faults) {
      fs.writeFileSync(`${env.FAKE_ACP_FAULTS_FILE}.new`, JSON.stringify(faults));
      fs.renameSync(`${env.FAKE_ACP_FAULTS_FILE}.new`, env.FAKE_ACP_FAULTS_FILE);
    }
  };
  return home;
}

const SPIED = ["initialize", "sessionNew", "sessionResume", "sessionClose", "setConfigOption", "prompt", "cancel"];

/** createAcpClient that writes down every call, when it is made. */
function spyOnClients(sent) {
  return (options) => {
    const client = createAcpClient(options);
    for (const name of SPIED) {
      const original = client[name];
      client[name] = (...args) => {
        sent.push({ name, args, pid: client.pid, env: options.env });
        return original(...args);
      };
    }
    return client;
  };
}

/** A daemon in this process with short limits. `listens: true` also opens its socket. */
async function setUp(t, { env: extraEnv, faults, listens = false, deps = {}, ...options } = {}) {
  const home = makeHome(t, extraEnv);
  if (faults) home.setFaults(faults);
  const sent = [];
  let clockAhead = 0; // of the quota reader
  const preflight = { createQuotaReader: (o) => createQuotaReader({ ...o, now: () => Date.now() + clockAhead }) };
  const daemon = createDaemon({
    env: home.env,
    coalesceMs: 30,
    trackerIntervalMs: 50,
    cancelSettleMs: 400,
    closeGraceMs: 300,
    ...options,
    deps: { createClient: spyOnClients(sent), preflight, ...deps }
  });
  const daemons = [daemon];
  t.after(async () => {
    home.setFaults({});
    for (const running of daemons) await running.stop();
    assert.deepEqual(home.children(), [], "no agy process is left");
    rmrf(home.tmp);
  });
  if (listens) await daemon.start();
  let nextId = 0;
  const call = (method, params = {}, client = undefined) => daemon.handleRpc({ id: `t-${(nextId += 1)}`, method, params, client });
  const bridge = {
    ...home,
    daemon,
    sent,
    call,
    run: (params, client) => call("run", params, client),
    /** The error that a call ends with. */
    refused: (method, params, client) =>
      call(method, params, client).then(
        (result) => assert.fail(`${method} was not refused: ${result.status}`),
        (error) => error
      ),
    /** Stop this daemon and let another one use the same files: what it answers to a request. */
    async restart() {
      await daemon.stop();
      const next = createDaemon({ env: home.env });
      daemons.push(next);
      return (method, params = {}) => next.handleRpc({ id: "next", method, params });
    },
    session: async (sessionId) => (await call("status", { session_id: sessionId })).session,
    sentNames: () => sent.map(({ name }) => name),
    prompts: () => sent.filter(({ name }) => name === "prompt").map(({ args }) => args[1].text),
    waitForStatus: (sessionId, status) => waitFor(async () => (await bridge.session(sessionId)).status === status, `status ${status}`),
    waitForCommand: (name, count = 1) => waitFor(() => home.commands().filter((c) => c === name).length >= count, `agy ${name}`),
    /** Make the quota values known so far too old, and the next reads slow. */
    makeQuotaSlow() {
      clockAhead += 10 * 60 * 1000;
      home.setFaults(slowQuota);
    },
    waitForCall: (name, count = 1) => waitFor(() => bridge.sentNames().filter((n) => n === name).length >= count, name),
    events: (sessionId) => readLines(path.join(home.env.ANTIGRAVITY_BRIDGE_STATE, "sessions", sessionId, "events.ndjson")).map((line) => JSON.parse(line)),
    /** A session whose first turn has ended. It stays warm, or it sleeps. */
    async warm(params = {}) {
      const result = await bridge.run({ cwd: home.cwd, prompt: "first", ...params });
      assert.equal(result.status, "idle");
      return result.session_id;
    },
    async sleeping(params = {}) {
      const id = await bridge.warm({ idle_ttl_seconds: 0, ...params });
      await bridge.waitForStatus(id, "sleeping");
      return id;
    }
  };
  return bridge;
}

/** One connection to a daemon, as a client has it: several calls, and `cancel` with `call_id`. */
async function connect(t, bridge) {
  const socket = net.connect(bridge.daemon.getSocketPath());
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  t.after(() => socket.destroy());
  const open = new Map();
  let rest = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const message of lines.map((line) => JSON.parse(line))) if ("ok" in message) open.get(message.id)?.(message);
  });
  let nextId = 0;
  return {
    socket,
    send(method, params = {}, client = undefined) {
      const id = `c-${(nextId += 1)}`;
      const answer = new Promise((resolve) => open.set(id, resolve));
      socket.write(`${JSON.stringify({ id, method, params, client })}\n`);
      return { id, answer };
    },
    close: () => socket.destroy()
  };
}

// ---- Basics ----

test("constants of the daemon", () => {
  assert.equal(daemonModule.DEFAULT_WAIT_SECONDS, 90);
  assert.equal(daemonModule.MAX_WAIT_SECONDS, 110);
  assert.equal(daemonModule.PENDING_COALESCE_MS, 300);
  assert.equal(daemonModule.SETTLE_MS, 200);
  assert.equal(daemonModule.STATUS_SESSION_LIMIT, 20);
  assert.equal(daemonModule.STARTUP_TIMEOUT_SECONDS, 60);
  assert.equal(daemonModule.UNATTENDED_TTL, 900);
  assert.equal(daemonModule.DEFAULT_MAX_TURN_SECONDS, 1800);
  assert.equal(daemonModule.SESSION_STATUSES.length, 11);
  assert.deepEqual(daemonModule.ACTIVE_TURN_STATUSES, ["starting", "running", "waiting_permission", "waiting_question", "cancelling"]);
});

test("a result has every field, the reported usage and both quota groups", async (t) => {
  const bridge = await setUp(t);
  const result = await bridge.run({
    cwd: bridge.cwd,
    prompt: "hello world",
    embedded_context: [{ uri: "file:///a.txt", text: "CTX", mime_type: "text/plain" }]
  });
  assert.deepEqual(Object.keys(result).sort(), [
    "agy_version_untested", "available_commands", "background_commands", "config", "conversation_id", "cursor", "cwd",
    "denied_actions", "end_reason", "error", "events", "events_path", "pending_requests", "prompt_sent", "quota",
    "response_text", "session_id", "status", "stop_reason", "stopped_commands", "title", "truncated", "usage",
    "user_skills_count", "warnings"
  ]);
  assert.match(result.session_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(result.conversation_id, result.session_id);
  assert.equal(result.status, "idle");
  assert.equal(result.stop_reason, "end_turn");
  assert.equal(result.response_text, "OK: hello world | EMBEDDED:CTX");
  assert.deepEqual(result.config, { model: "gemini-4-neon", thought_level: "high", mode: "accept-edits" });
  assert.equal(result.usage.context_used, 1024);
  assert.equal(result.usage.turn.total_tokens, 1395);
  assert.deepEqual(result.quota.groups.map(({ name }) => name), ["Gemini Models", "Claude and GPT models"]);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.available_commands.length, 13);
  assert.equal(result.user_skills_count, 5);
  assert.equal(fs.existsSync(result.events_path), true);
});

test("status lists sessions, searches skills and shows one session in detail", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  const list = await bridge.call("status");
  assert.equal(list.matching_skills, null);
  assert.equal(list.sessions.length, 1);
  assert.equal(list.sessions[0].session_id, id);
  assert.equal(list.sessions[0].lease_held, false, "an idle session holds nothing");
  assert.deepEqual(list.leases, []);
  const { matching_skills } = await bridge.call("status", { skills_query: "JIRA" });
  assert.deepEqual(matching_skills.map(({ name }) => name), ["jira-ticket-authoring"]);

  const detail = await bridge.call("status", { session_id: id });
  assert.equal(detail.sessions, null);
  assert.equal(detail.session.session_id, id);
  assert.equal(detail.session.lease_held, false);
  assert.deepEqual(detail.session.session_allows, []);
  assert.equal(detail.session.max_turn_seconds, 1800);
  assert.equal(detail.session.idle_ttl_seconds, 600);
});

test("status with a session_id has the settings of that session", async (t) => {
  const bridge = await setUp(t);
  const first = await bridge.warm({ model: GEMINI, thought_level: "low" });
  const second = await bridge.warm({ cwd: bridge.cwd2, model: CLAUDE });
  const modelOf = ({ config_options }) => config_options.find(({ id }) => id === "model").currentValue;
  assert.equal(modelOf(await bridge.call("status", { session_id: first })), GEMINI);
  assert.equal(modelOf(await bridge.call("status", { session_id: second })), CLAUDE);
});

test("system_prompt_append reaches agy only when asked for, and its absence is a warning", async (t) => {
  const bridge = await setUp(t);
  const plain = await bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  assert.doesNotMatch(plain.response_text, /SYS:/);
  const appended = await bridge.run({ cwd: bridge.cwd2, prompt: "hi", system_prompt_append: "RULE" });
  assert.match(appended.response_text, /SYS:RULE/);

  const env = { ...bridge.env, FAKE_ACP_DISABLE_SYSTEM_PROMPT_APPEND: "1" };
  const without = await bridge.run({ cwd: bridge.cwd, prompt: "hi", system_prompt_append: "RULE" }, { env });
  assert.equal(without.status, "idle");
  assert.equal(without.warnings.length, 1);
  assert.match(without.warnings[0], /^system_prompt_append_unsupported:/);
});

test("a newer agy runs and is reported as untested, an older one is refused", async (t) => {
  const bridge = await setUp(t);
  const newer = await bridge.run({ cwd: bridge.cwd, prompt: "hi" }, { env: { ...bridge.env, FAKE_ACP_VERSION: "1.5.29" } });
  assert.equal(newer.status, "idle");
  assert.equal(newer.agy_version_untested, true);
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" }, { env: { ...bridge.env, FAKE_ACP_VERSION: "1.5.27" } });
  assert.equal(error.code, "AGY_VERSION_UNSUPPORTED");
  assert.equal(bridge.sentNames().filter((name) => name === "initialize").length, 1, "no agy acp for the old version");
});

test("an agy without resume is AGY_INCOMPATIBLE and leaves nothing", async (t) => {
  const bridge = await setUp(t, { faults: { initialize: { omit: ["resume"] } } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" });
  assert.equal(error.code, "AGY_INCOMPATIBLE");
  assert.deepEqual(error.details.missing, ["resume"]);
  assert.deepEqual(bridge.children(), []);
  assert.equal((await bridge.call("status")).sessions_total, 0);
});

test("stream_progress sends rising progress frames, and a long timeout is cut with a warning", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const frames = [];
  const result = await callDaemonRpc(
    "run",
    { cwd: bridge.cwd, prompt: "[slow:100]", timeout_seconds: 100 },
    { env: bridge.env, autoStart: false, onProgress: (frame) => frames.push(frame.progress) }
  );
  assert.equal(result.status, "idle");
  assert.ok(frames.length > 0);
  assert.deepEqual(frames, frames.toSorted((a, b) => a - b));
  assert.equal(new Set(frames).size, frames.length);

  const cut = await bridge.run({ session_id: result.session_id, prompt: "hi", timeout_seconds: 240 });
  assert.match(cut.warnings[0], /^timeout_clamped:/);
});

// ---- Refusals before anything starts ----

test("wrong parameters are INVALID_PARAMS with the field, and start nothing", async (t) => {
  const bridge = await setUp(t);
  const base = { cwd: bridge.cwd, prompt: "hi" };
  const cases = [
    [{ prompt: "hi" }, "cwd"],
    [{ cwd: bridge.cwd }, "prompt"],
    [{ ...base, prompt: 5 }, "prompt"],
    [{ ...base, timeout_seconds: -1 }, "timeout_seconds"],
    [{ ...base, max_turn_seconds: 0 }, "max_turn_seconds"],
    [{ ...base, idle_ttl_seconds: -1 }, "idle_ttl_seconds"],
    [{ ...base, cursor: "3" }, "cursor"],
    [{ ...base, force: "yes" }, "force"],
    [{ ...base, steer: true }, "steer"],
    [{ ...base, cwd: "repo" }, "cwd"],
    [{ ...base, embedded_context: [{ uri: "file:///a", text: "a", blob: "b" }] }, "embedded_context[0]"]
  ];
  for (const [params, field] of cases) {
    const error = await bridge.refused("run", params);
    assert.equal(error.code, "INVALID_PARAMS", field);
    assert.equal(error.details.field, field);
    assert.equal(error.retryable, false);
  }
  assert.deepEqual(bridge.commands(), []);
  assert.equal((await bridge.call("status")).sessions_total, 0);
});

test("a cwd or extra directory that does not exist is INVALID_PARAMS, not AGY_NOT_FOUND", async (t) => {
  const bridge = await setUp(t);
  const missing = path.join(bridge.tmp, "missing");
  const noCwd = await bridge.refused("run", { cwd: missing, prompt: "hi" });
  assert.equal(noCwd.code, "INVALID_PARAMS");
  assert.equal(noCwd.details.field, "cwd");
  const noExtra = await bridge.refused("run", { cwd: bridge.cwd, additional_directories: [bridge.cwd2, missing], prompt: "hi" });
  assert.equal(noExtra.code, "INVALID_PARAMS");
  assert.equal(noExtra.details.field, "additional_directories[1]");
  assert.deepEqual(bridge.commands(), []);
});

test("a git failure names the folder it came from", async (t) => {
  const resolveCanonicalCheckout = async (folder) => {
    if (!folder.endsWith("repo2")) return { checkoutRoot: folder, isGitRepo: false };
    throw Object.assign(new Error("git did not finish"), { code: "INVALID_PARAMS", details: { field: "cwd", reason: "timeout" } });
  };
  const bridge = await setUp(t, { deps: { checkouts: { resolveCanonicalCheckout } } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, additional_directories: [bridge.cwd2], prompt: "hi" });
  assert.equal(error.details.field, "additional_directories[0]");
  assert.equal((await bridge.call("status")).sessions_total, 0);
});

test("mode and workflow refusals come before any agy process, also for a steer", async (t) => {
  const bridge = await setUp(t);
  assert.equal((await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi", mode: "auto" })).code, "MODE_UNSUPPORTED");
  for (const prompt of ["/goal x", "/goal: x", "/plan /goal x", "​/goal x", "/run-workflow x"]) {
    const error = await bridge.refused("run", { cwd: bridge.cwd, prompt });
    assert.equal(error.code, "HEAVY_WORKFLOW_BLOCKED", prompt);
    assert.equal(error.details.required_flag, "allow_heavy_workflow");
  }
  const schedule = await bridge.refused("run", { cwd: bridge.cwd, prompt: "/schedule x", allow_heavy_workflow: true });
  assert.equal(schedule.code, "WORKFLOW_UNSUPPORTED");
  assert.deepEqual(bridge.commands(), []);

  const allowed = await bridge.run({ cwd: bridge.cwd, prompt: "/goal x", allow_heavy_workflow: true });
  assert.equal(allowed.status, "idle");
  assert.deepEqual(bridge.prompts(), ["/goal x"]);
  await bridge.run({ session_id: allowed.session_id, prompt: "[steer-target]", timeout_seconds: 0 });
  await bridge.waitForStatus(allowed.session_id, "running");
  const steer = await bridge.refused("run", { session_id: allowed.session_id, prompt: "/swarm x", steer: true });
  assert.equal(steer.code, "HEAVY_WORKFLOW_BLOCKED");
  assert.equal((await bridge.session(allowed.session_id)).status, "running");
});

test("extra directories or a system prompt on an existing session, and mode, model or effort on a steer, return INVALID_PARAMS", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  for (const option of [{ additional_directories: [bridge.cwd2] }, { system_prompt_append: "x" }]) {
    const error = await bridge.refused("run", { session_id: id, prompt: "next", ...option });
    assert.equal(error.code, "INVALID_PARAMS");
    assert.equal(error.details.field, Object.keys(option)[0]);
    assert.match(error.message, /new session/);
  }
  await bridge.run({ session_id: id, prompt: "[steer-target]", timeout_seconds: 0 });
  await bridge.waitForStatus(id, "running");
  for (const option of [{ mode: "plan" }, { model: GEMINI }, { thought_level: "low" }]) {
    const error = await bridge.refused("run", { session_id: id, prompt: "steer", steer: true, ...option });
    assert.equal(error.code, "INVALID_PARAMS");
    assert.equal(error.details.field, Object.keys(option)[0]);
  }
  assert.deepEqual(bridge.prompts(), ["first", "[steer-target]"]);
  assert.equal((await bridge.session(id)).status, "running");
});

test("extra directories are sent with session/new and shown in status", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm({ additional_directories: [bridge.cwd2] });
  const [{ args }] = bridge.sent.filter(({ name }) => name === "sessionNew");
  assert.deepEqual(args[0].additionalDirectories, [bridge.cwd2]);
  assert.deepEqual((await bridge.session(id)).additional_directories, [bridge.cwd2]);
});

test("a concrete model id such as gemini-4-hydrogen-low is set as model and effort", async (t) => {
  const bridge = await setUp(t);
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hi", model: `${GEMINI}-low` });
  assert.deepEqual(result.config, { model: GEMINI, thought_level: "low", mode: "accept-edits" });
  const settings = bridge.sent.filter(({ name }) => name === "setConfigOption").map(({ args }) => args.slice(1, 3));
  assert.deepEqual(settings, [["model", GEMINI], ["thought_level", "low"], ["mode", "accept-edits"]]);
});

test("the mode is set on a new session also when agy lists no mode option", async (t) => {
  const sent = [];
  const spied = spyOnClients(sent);
  const createClient = (options) => {
    const client = spied(options);
    const { sessionNew } = client;
    client.sessionNew = async (...args) => {
      const result = await sessionNew(...args);
      return { ...result, configOptions: result.configOptions.filter(({ id }) => id !== "mode") };
    };
    return client;
  };
  const bridge = await setUp(t, { deps: { createClient } });
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  assert.equal(result.config.mode, "accept-edits");
  const settings = sent.filter(({ name }) => name === "setConfigOption").map(({ args }) => args.slice(1, 3));
  assert.deepEqual(settings, [["mode", "accept-edits"]]);
});

test("a long title from agy is cut like one from a prompt", async (t) => {
  const createClient = (options) => {
    const client = createAcpClient(options);
    const { prompt } = client;
    client.prompt = (...args) => {
      client.emit("update", { update: { sessionUpdate: "session_info_update", title: "T".repeat(60_000) } });
      return prompt(...args);
    };
    return client;
  };
  const bridge = await setUp(t, { deps: { createClient } });
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  assert.equal(result.title, "T".repeat(80));
});

test("errors of the first checks name the existing session", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  const refusals = [
    ["run", { prompt: "x", timeout_seconds: -1 }, "INVALID_PARAMS"],
    ["run", { prompt: "x", steer: true, model: GEMINI }, "INVALID_PARAMS"],
    ["run", { prompt: "x", system_prompt_append: "x" }, "INVALID_PARAMS"],
    ["run", { prompt: "x", mode: "auto" }, "MODE_UNSUPPORTED"],
    ["run", { prompt: "/goal x" }, "HEAVY_WORKFLOW_BLOCKED"],
    ["run", { prompt: "/schedule x" }, "WORKFLOW_UNSUPPORTED"],
    ["reply", {}, "INVALID_PARAMS"]
  ];
  for (const [method, params, code] of refusals) {
    const error = await bridge.refused(method, { session_id: id, ...params });
    assert.equal(error.code, code);
    assert.equal(error.details.session_id, id, `${code} ${JSON.stringify(params)}`);
  }
  for (const unknown of ["nobody", "../x", 5]) {
    const error = await bridge.refused("run", { session_id: unknown, prompt: "x", mode: "auto" });
    assert.equal(error.details.session_id, undefined, `${unknown} is no session`);
  }
});

test("every error has its five fields, and the session_id of an existing session", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  for (const params of [{ session_id: id, prompt: "x", model: "typo" }, { session_id: id, prompt: "x", steer: true }]) {
    const error = await bridge.refused("run", params);
    assert.equal(typeof error.message, "string");
    assert.equal(typeof error.retryable, "boolean");
    assert.ok(error.action.length > 0);
    assert.equal(error.details.session_id, id);
  }
  assert.equal((await bridge.refused("run", { session_id: "nobody" })).code, "SESSION_NOT_FOUND");
  assert.equal((await bridge.refused("fly", {})).code, "INVALID_PARAMS");
});

// ---- Startup and its limits ----

test("run returns within timeout_seconds when startup is slow", async (t) => {
  const bridge = await setUp(t, { faults: { delay_ms: { "session/new": 1200 } } });
  const { value, ms } = await timed(() => bridge.run({ cwd: bridge.cwd, prompt: "hi", timeout_seconds: 0.3 }));
  assert.equal(value.status, "starting");
  assert.equal(value.prompt_sent, false);
  assert.ok(ms < 900, `returned after ${ms} ms`);
  const done = await bridge.run({ session_id: value.session_id });
  assert.equal(done.status, "idle");
  assert.equal(done.response_text, "OK: hi");
});

test("timeout_seconds 0 returns starting with a session_id", async (t) => {
  const bridge = await setUp(t, { faults: { delay_ms: { initialize: 300 } } });
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hi", timeout_seconds: 0 });
  assert.equal(result.status, "starting");
  assert.equal(result.conversation_id, null);
  assert.equal(result.prompt_sent, false);
  assert.deepEqual(result.events, []);
  const list = await bridge.call("status");
  assert.deepEqual(list.sessions.map(({ session_id, status }) => [session_id, status]), [[result.session_id, "starting"]]);
  assert.equal(list.leases.length, 1, "a starting write session holds its checkout");
  assert.equal((await bridge.run({ session_id: result.session_id })).status, "idle");
});

test("silent initialize returns STARTUP_TIMEOUT and leaves no child, lock or session", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.4, faults: { hang: ["initialize"] } });
  const { value: error, ms } = await timed(() => bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" }));
  assert.equal(error.code, "STARTUP_TIMEOUT");
  assert.equal(error.details.step, "initialize");
  assert.equal(error.retryable, true);
  assert.ok(ms < 3000);
  assert.deepEqual(bridge.children(), []);
  const { sessions_total, leases } = await bridge.call("status");
  assert.equal(sessions_total, 0);
  assert.deepEqual(leases, []);
});

test("a version check without an answer is a STARTUP_TIMEOUT of that step", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.3, faults: { hang: ["--version"] } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" });
  assert.equal(error.code, "STARTUP_TIMEOUT");
  assert.equal(error.details.step, "version_check");
  assert.deepEqual(bridge.sent, []);
});

test("a start that fails after starting was returned stays as error, without child, lock or conversation", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.6, faults: { hang: ["session/set_config_option"] } });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "hi", timeout_seconds: 0 });
  const poll = await bridge.run({ session_id });
  assert.equal(poll.status, "error");
  assert.equal(poll.error.code, "STARTUP_TIMEOUT");
  assert.equal(poll.error.details.step, "settings");
  assert.equal(poll.prompt_sent, false);
  assert.equal(poll.conversation_id, null);
  assert.ok(poll.warnings.some((w) => w.startsWith("prompt_not_sent:")));
  assert.deepEqual(bridge.children(), []);
  assert.equal(bridge.cleaned().length, 1, "the empty conversation is deleted");
  assert.deepEqual((await bridge.call("status")).leases, []);

  const next = await bridge.refused("run", { session_id, prompt: "again" });
  assert.equal(next.code, "INVALID_STATE");
  assert.match(next.action, /without `session_id`/);
});

test("a session folder that cannot be deleted changes nothing for the caller or for other sessions", async (t) => {
  const bridge = await setUp(t);
  const other = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:1500]", timeout_seconds: 0 });
  await bridge.waitForStatus(other.session_id, "running");
  const folder = path.join(bridge.env.ANTIGRAVITY_BRIDGE_STATE, "sessions");
  t.after(() => fs.existsSync(folder) && fs.chmodSync(folder, 0o700)); // also when an assertion fails
  bridge.setFaults({ delay_ms: { initialize: 300 }, error: { initialize: { code: -32000, message: "no" } } });
  const starts = bridge.sentNames().filter((name) => name === "initialize").length;
  const failing = bridge.refused("run", { cwd: bridge.cwd2, prompt: "x", timeout_seconds: 3 });
  await bridge.waitForCall("initialize", starts + 1);
  fs.chmodSync(folder, 0o500);
  const error = await failing;
  fs.chmodSync(folder, 0o700);
  assert.equal(error.code, "ACP_ERROR");
  const { sessions } = await bridge.call("status");
  assert.deepEqual(sessions.map(({ session_id }) => session_id), [other.session_id]);
  assert.equal((await bridge.run({ session_id: other.session_id })).status, "idle");
});

test("a failed start of a new session returns the error when the conversation is deleted", async (t) => {
  const bridge = await setUp(t, { faults: { delay_ms: { "conversations clean": 250 } } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi", model: "gemini-4-carbon", thought_level: "xhigh" });
  assert.equal(error.code, "INVALID_CONFIG_OPTION");
  assert.deepEqual(error.details.valid_values, ["low", "medium", "high"]);
  assert.equal(bridge.cleaned().length, 1);
  assert.deepEqual(bridge.children(), []);
  assert.equal(error.details.session_id, undefined, "no session is left");
  assert.equal((await bridge.call("status")).sessions_total, 0);
});

test("a poll that waits on a new session gets the same error when its start fails", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.6, faults: { hang: ["session/new"] } });
  const first = bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" });
  const { session_id } = await waitFor(async () => (await bridge.call("status")).sessions[0], "the session");
  const [error, pollError] = await Promise.all([first, bridge.refused("run", { session_id })]);
  assert.equal(error.code, "STARTUP_TIMEOUT");
  assert.equal(error.details.step, "session/new");
  assert.equal(pollError.code, "STARTUP_TIMEOUT");
  assert.equal((await bridge.refused("run", { session_id })).code, "SESSION_NOT_FOUND");
});

test("a child that exits during a start fails the start, also without an open ACP request", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  const [idleChild] = bridge.children();
  bridge.makeQuotaSlow();
  const running = bridge.refused("run", { cwd: bridge.cwd2, prompt: "hi" });
  await bridge.waitForCommand("usage", 2);
  process.kill(bridge.children().find((pid) => pid !== idleChild), "SIGKILL");
  const { value: error, ms } = await timed(() => running);
  assert.equal(error.code, "ACP_ERROR");
  assert.equal(error.details.signal, "SIGKILL");
  assert.ok(ms < 2000, "does not wait for the quota");
  assert.equal((await bridge.session(id)).status, "idle", "another session is untouched");
});

test("two new sessions in one checkout do not wait for each other", async (t) => {
  const bridge = await setUp(t);
  const slow = bridge.run({ cwd: bridge.cwd, prompt: "[slow:3000]" });
  const { session_id } = await waitFor(async () => (await bridge.call("status")).sessions.find((s) => s.status === "running"), "the slow turn");
  const { value: reader, ms } = await timed(() => bridge.run({ cwd: bridge.cwd, prompt: "read", mode: "default" }));
  assert.equal(reader.status, "idle");
  const conflict = await bridge.refused("run", { cwd: bridge.cwd, prompt: "write" });
  assert.equal(conflict.code, "WRITE_LEASE_CONFLICT");
  assert.equal(conflict.details.holder_session_id, session_id);
  assert.ok(ms < 2000);
  await bridge.call("cancel", { session_id });
  assert.equal((await slow).status, "cancelled");
});

// ---- Cancel at every wait before the prompt ----

const SLOW_MS = 500;
const slowQuota = { delay_ms: { usage: SLOW_MS } };
const slowVersion = { delay_ms: { "--version": SLOW_MS } };
/**
 * The waits of a start. `prepare` gives the call that will wait, `reached` resolves when it
 * does, `status` is what the session has after the cancel, `goesOnMs` how long a command that the
 * cancel does not stop may still run, and `isWarm` whether a child stays.
 */
const WAITS = {
  "version check of a new session": {
    prepare: async (b) => (b.setFaults(slowVersion), { cwd: b.cwd }),
    reached: (b) => b.waitForCommand("--version"),
    status: "cancelled",
    goesOnMs: SLOW_MS
  },
  "quota before a new session": {
    prepare: async (b) => (b.setFaults(slowQuota), { cwd: b.cwd, model: GEMINI }),
    reached: (b) => b.waitForCommand("usage"),
    status: "cancelled",
    goesOnMs: SLOW_MS
  },
  initialize: {
    prepare: async (b) => (b.setFaults({ hang: ["initialize"] }), { cwd: b.cwd }),
    reached: (b) => b.waitForCall("initialize"),
    status: "cancelled"
  },
  "session/new": {
    prepare: async (b) => (b.setFaults({ delay_ms: { "session/new": 300 } }), { cwd: b.cwd }),
    reached: (b) => b.waitForCall("sessionNew"),
    status: "cancelled",
    cleans: 1
  },
  "a setting of a new session": {
    prepare: async (b) => (b.setFaults({ hang: ["session/set_config_option"] }), { cwd: b.cwd, model: GEMINI }),
    reached: (b) => b.waitForCall("setConfigOption"),
    status: "cancelled",
    cleans: 1
  },
  "quota after the settings of a new session": {
    prepare: async (b) => (b.setFaults(slowQuota), { cwd: b.cwd }),
    reached: async (b) => (await b.waitForCall("setConfigOption"), await b.waitForCommand("usage")),
    status: "cancelled",
    cleans: 1,
    goesOnMs: SLOW_MS
  },
  "sleep in progress": {
    prepare: async (b) => {
      b.setFaults({ delay_ms: { "session/close": 500 } });
      const session_id = await b.warm({ idle_ttl_seconds: 0 });
      await b.waitForCall("sessionClose");
      return { session_id };
    },
    reached: async () => {},
    status: "sleeping"
  },
  "version check of a wake": {
    prepare: async (b) => {
      const session_id = await b.sleeping();
      b.setFaults(slowVersion);
      return { session_id };
    },
    reached: (b) => b.waitForCommand("--version", 2),
    status: "sleeping",
    goesOnMs: SLOW_MS
  },
  "quota before a wake": {
    prepare: async (b) => {
      const session_id = await b.sleeping();
      b.makeQuotaSlow();
      return { session_id };
    },
    reached: (b) => b.waitForCommand("usage", 2),
    status: "sleeping",
    goesOnMs: SLOW_MS
  },
  "quota on a warm session": {
    prepare: async (b) => {
      const session_id = await b.warm();
      b.makeQuotaSlow();
      return { session_id };
    },
    reached: (b) => b.waitForCommand("usage", 2),
    status: "cancelled",
    goesOnMs: SLOW_MS,
    isWarm: true
  },
  "session/resume": {
    prepare: async (b) => {
      const session_id = await b.sleeping();
      b.setFaults({ hang: ["session/resume"] });
      return { session_id };
    },
    reached: (b) => b.waitForCall("sessionResume"),
    status: "sleeping"
  },
  "a setting of a wake": {
    prepare: async (b) => {
      const session_id = await b.sleeping({ model: GEMINI, thought_level: "low" });
      b.setFaults({ hang: ["session/set_config_option"] });
      return { session_id, settings: b.sentNames().filter((name) => name === "setConfigOption").length };
    },
    reached: (b, { settings }) => b.waitForCall("setConfigOption", settings + 1),
    status: "sleeping"
  },
  ...Object.fromEntries(
    [["model", { model: GEMINI }], ["thought_level", { thought_level: "low" }], ["mode", { mode: "plan" }]].map(([name, setting]) => [
      `${name} on a warm session`,
      {
        prepare: async (b) => {
          const session_id = await b.warm();
          b.setFaults({ delay_ms: { "session/set_config_option": 200 } });
          return { session_id, ...setting, settings: b.sentNames().filter((n) => n === "setConfigOption").length };
        },
        reached: (b, { settings }) => b.waitForCall("setConfigOption", settings + 1),
        status: "cancelled",
        isWarm: true
      }
    ])
  )
};

for (const [name, { prepare, reached, status, cleans = 0, goesOnMs = 0, isWarm = false }] of Object.entries(WAITS)) {
  for (const how of ["session_id", "call_id", "close"]) {
    test(`cancel never sends the prompt: ${name}, by ${how}`, async (t) => {
      const bridge = await setUp(t, { listens: true });
      const { settings, ...params } = await prepare(bridge);
      const before = bridge.prompts().length;
      const connection = await connect(t, bridge);
      const run = connection.send("run", { ...params, prompt: "NEVER" });
      await reached(bridge, { settings });
      const sessionId = params.session_id ?? (await bridge.call("status")).sessions[0].session_id;
      const target = how === "call_id" ? { call_id: run.id } : { session_id: sessionId, close: how === "close" };
      const { value: cancelled, ms } = await timed(() => connection.send("cancel", target).answer);

      const expected = how === "close" ? "closed" : status;
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled.error));
      assert.equal(cancelled.result.session_id, sessionId);
      assert.equal(cancelled.result.previous_status, "starting");
      assert.equal(cancelled.result.status, expected);
      assert.equal(cancelled.result.end_reason, null);
      assert.ok(ms < 1500, `cancel took ${ms} ms`);
      const answer = (await run.answer).result;
      assert.equal(answer.status, "cancelled");
      assert.equal(answer.prompt_sent, false);
      assert.equal(answer.session_id, sessionId);

      bridge.setFaults({});
      await waitFor(() => bridge.cleaned().length === cleans && bridge.children().length === (isWarm && how !== "close" ? 1 : 0), "the cleanup");
      await sleep(goesOnMs + 100);
      assert.equal((await bridge.session(sessionId)).status, expected, "nothing changes the status later");
      assert.deepEqual((await bridge.call("status")).leases, []);
      assert.equal(bridge.prompts().length, before);
    });
  }
}

test("cancel by call_id while the folders are looked up creates no session", async (t) => {
  const lookup = Promise.withResolvers();
  const bridge = await setUp(t, { listens: true, deps: { checkouts: { resolveCanonicalCheckout: () => lookup.promise } } });
  const connection = await connect(t, bridge);
  const run = connection.send("run", { cwd: bridge.cwd, prompt: "NEVER" });
  await waitFor(async () => (await bridge.call("_ping")).busy, "the run to arrive");
  const { result } = await connection.send("cancel", { call_id: run.id }).answer;
  assert.equal(result.status, "cancelled");
  assert.equal(result.previous_status, null);
  const answer = (await run.answer).result;
  assert.equal(answer.status, "cancelled");
  assert.equal(answer.prompt_sent, false);
  assert.equal(answer.session_id, result.session_id);
  assert.equal(answer.conversation_id, null);
  lookup.resolve({ checkoutRoot: bridge.cwd, isGitRepo: false });
  await sleep(50);
  assert.equal((await bridge.call("status")).sessions_total, 0);
  assert.deepEqual(bridge.commands(), []);
});

test("a disconnect with cancel_on_disconnect cancels a start, also before it has a session", async (t) => {
  const lookup = Promise.withResolvers();
  const resolveCanonicalCheckout = (folder) => (folder.endsWith("repo2") ? lookup.promise : { checkoutRoot: folder, isGitRepo: false });
  const bridge = await setUp(t, { listens: true, faults: { hang: ["initialize"] }, deps: { checkouts: { resolveCanonicalCheckout } } });
  const early = await connect(t, bridge);
  early.send("run", { cwd: bridge.cwd2, prompt: "NEVER", cancel_on_disconnect: true });
  await waitFor(async () => (await bridge.call("_ping")).busy, "the run to arrive");
  early.close();
  await waitFor(async () => !(await bridge.call("_ping")).busy, "the run to be dropped");
  lookup.resolve({ checkoutRoot: bridge.cwd2, isGitRepo: false });

  const late = await connect(t, bridge);
  late.send("run", { cwd: bridge.cwd, prompt: "NEVER", cancel_on_disconnect: true });
  await bridge.waitForCall("initialize");
  late.close();
  const { sessions } = await waitFor(async () => {
    const status = await bridge.call("status");
    return status.sessions[0]?.status === "cancelled" && status;
  }, "the start to be cancelled");
  assert.equal(sessions.length, 1);
  assert.deepEqual(bridge.prompts(), []);
});

test("a closed connection without cancel_on_disconnect changes nothing", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const connection = await connect(t, bridge);
  connection.send("run", { cwd: bridge.cwd, prompt: "[slow:200]" });
  await bridge.waitForCall("initialize");
  connection.close();
  const { session_id } = (await bridge.call("status")).sessions[0];
  const done = await bridge.run({ session_id });
  assert.equal(done.status, "idle");
  assert.match(done.response_text, /Slow command finished/);
});

test("a conversation whose session/new never answers is given up after the limit", async (t) => {
  const bridge = await setUp(t, { cancelSettleMs: 200, faults: { hang: ["session/new"] } });
  const run = bridge.run({ cwd: bridge.cwd, prompt: "NEVER" });
  await bridge.waitForCall("sessionNew");
  const { session_id } = (await bridge.call("status")).sessions[0];
  const { value, ms } = await timed(() => bridge.call("cancel", { session_id }));
  assert.equal(value.status, "cancelled");
  assert.ok(ms < 150, "the answer does not wait for session/new");
  assert.equal((await run).status, "cancelled");
  await waitFor(() => bridge.children().length === 0, "the child to be closed");
  assert.deepEqual(bridge.cleaned(), []);
});

test("a cancelled new session stays cancelled when its child exits or the daemon stops", async (t) => {
  for (const ending of ["exit", "stop"]) {
    const bridge = await setUp(t, { cancelSettleMs: 2000, faults: { hang: ["session/new"] } });
    const run = bridge.run({ cwd: bridge.cwd, prompt: "NEVER" });
    await bridge.waitForCall("sessionNew");
    const { session_id } = (await bridge.call("status")).sessions[0];
    await bridge.call("cancel", { session_id });
    await run;
    let call = bridge.call;
    if (ending === "stop") {
      call = await bridge.restart();
    } else {
      process.kill(bridge.children()[0], "SIGKILL");
      await waitFor(() => readSessionState(session_id, { env: bridge.env }).child_pid === null, "the exit to be handled");
      await sleep(50);
    }
    const { session } = await call("status", { session_id });
    assert.equal(session.status, "cancelled", ending);
    assert.equal(session.conversation_id, null);
  }
});

test("close after a cancel still lets session/new answer, so that the conversation is deleted", async (t) => {
  const bridge = await setUp(t, { cancelSettleMs: 2000, faults: { delay_ms: { "session/new": 400 } } });
  const run = bridge.run({ cwd: bridge.cwd, prompt: "NEVER" });
  await bridge.waitForCall("sessionNew");
  const { session_id } = (await bridge.call("status")).sessions[0];
  assert.equal((await bridge.call("cancel", { session_id })).status, "cancelled");
  assert.equal((await bridge.call("cancel", { session_id, close: true })).status, "closed");
  await run;
  await waitFor(() => bridge.children().length === 0, "the child to be closed");
  await waitFor(() => bridge.cleaned().length === 1, "the conversation to be deleted");
  assert.equal((await bridge.session(session_id)).status, "closed");
});

test("close: true during wake ends closed and is not reopened", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.sleeping();
  bridge.setFaults({ delay_ms: { "session/resume": 300 } });
  const run = bridge.run({ session_id: id, prompt: "NEVER" });
  await bridge.waitForCall("sessionResume");
  assert.equal((await bridge.call("cancel", { session_id: id, close: true })).status, "closed");
  assert.equal((await run).status, "cancelled");
  await sleep(400);
  assert.equal((await bridge.session(id)).status, "closed");
  assert.equal(readSessionState(id, { env: bridge.env }).status, "closed");
  assert.deepEqual(bridge.prompts(), ["first"]);
  const error = await bridge.refused("run", { session_id: id, prompt: "x" });
  assert.equal(error.code, "INVALID_STATE");
  assert.match(error.action, /Start a new session/);
});

test("cancel of a warm session whose setting is never answered closes the child", async (t) => {
  const bridge = await setUp(t, { cancelSettleMs: 200 });
  const id = await bridge.warm();
  bridge.setFaults({ hang: ["session/set_config_option"] });
  const run = bridge.run({ session_id: id, prompt: "NEVER", model: GEMINI });
  await bridge.waitForCall("setConfigOption", 2);
  assert.equal((await bridge.call("cancel", { session_id: id })).status, "cancelled");
  assert.equal((await run).status, "cancelled");
  assert.deepEqual(bridge.children(), []);
  bridge.setFaults({});
  const next = await bridge.run({ session_id: id, prompt: "next" });
  assert.equal(next.status, "idle");
  assert.deepEqual(bridge.prompts(), ["first", "next"]);
});

test("after a cancel during a slow change to accept-edits, status shows the mode agy uses and the next turn holds the checkout", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm({ mode: "default" });
  bridge.setFaults({ delay_ms: { "session/set_config_option": 200 } });
  const run = bridge.run({ session_id: id, prompt: "NEVER", mode: "accept-edits" });
  await bridge.waitForCall("setConfigOption");
  assert.equal((await bridge.call("cancel", { session_id: id })).status, "cancelled");
  await run;
  assert.equal((await bridge.session(id)).config.mode, "accept-edits");
  bridge.setFaults({});
  const next = await bridge.run({ session_id: id, prompt: "[slow:300]", timeout_seconds: 0 });
  assert.deepEqual((await bridge.call("status")).leases.map(({ session_id }) => session_id), [id]);
  assert.equal((await bridge.run({ session_id: next.session_id })).status, "idle");
});

test("a new turn waits until the open setting of the cancelled one is answered", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  bridge.setFaults({ delay_ms: { "session/set_config_option": 250 } });
  const first = bridge.run({ session_id: id, prompt: "NEVER", model: CLAUDE });
  await bridge.waitForCall("setConfigOption", 2);
  const cancel = bridge.call("cancel", { session_id: id });
  assert.equal((await bridge.session(id)).status, "starting", "the turn has not ended yet");
  assert.equal((await bridge.refused("run", { session_id: id, prompt: "too early" })).code, "INVALID_STATE");
  await Promise.all([cancel, first]);
  const next = await bridge.run({ session_id: id, prompt: "next" });
  assert.equal(next.config.model, CLAUDE, "the prompt runs on the model that agy switched to, and the result says so");
  assert.deepEqual(bridge.prompts(), ["first", "next"]);
});

test("a run during a sleep in progress wakes the session afterwards", async (t) => {
  const bridge = await setUp(t, { faults: { delay_ms: { "session/close": 300 } } });
  const id = await bridge.warm({ prompt: "remember 42", idle_ttl_seconds: 0 });
  await bridge.waitForCall("sessionClose");
  const result = await bridge.run({ session_id: id, prompt: "[recall]", idle_ttl_seconds: 600 });
  assert.equal(result.status, "idle");
  assert.match(result.response_text, /remember 42/);
  assert.equal(bridge.sentNames().filter((name) => name === "sessionResume").length, 1);
});

// ---- Cancel of a running turn ----

test("cancel sends session/cancel before the answers to open requests, and the child stays warm", async (t) => {
  const bridge = await setUp(t);
  const paused = await bridge.run({ cwd: bridge.cwd, prompt: "[perm:echo WAIT]" });
  assert.equal(paused.status, "waiting_permission");
  const cancelled = await bridge.call("cancel", { session_id: paused.session_id });
  assert.equal(cancelled.previous_status, "waiting_permission");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.closed, false);
  assert.equal(cancelled.end_reason, null);
  const order = await waitFor(() => {
    const lines = readLines(bridge.env.FAKE_ACP_ORDER_LOG);
    return lines.length >= 2 && lines;
  }, "both messages");
  assert.deepEqual(order, ["session/cancel", "response:string:1:cancelled"]);
  const [pid] = bridge.children();
  assert.equal((await bridge.run({ session_id: paused.session_id, prompt: "alive" })).status, "idle");
  assert.deepEqual(bridge.children(), [pid]);
});

test("cancelling a poll by call_id stops the turn it waits on", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:5000]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const connection = await connect(t, bridge);
  const poll = connection.send("run", { session_id });
  const status = connection.send("status", { session_id });
  await status.answer;
  const wrong = await connection.send("cancel", { call_id: status.id }).answer;
  assert.equal(wrong.error.code, "INVALID_PARAMS", "a status call cannot be cancelled");
  assert.equal((await bridge.session(session_id)).status, "running");
  assert.equal((await connection.send("cancel", { call_id: poll.id }).answer).result.status, "cancelled");
  assert.equal((await poll.answer).result.status, "cancelled");
});

test("cancel by call_id of a refused run leaves the turn of another caller alone", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const id = await bridge.warm();
  const [first, second] = [await connect(t, bridge), await connect(t, bridge)];
  const running = first.send("run", { session_id: id, prompt: "[slow:600]" });
  await bridge.waitForStatus(id, "running");
  const refused = second.send("run", { session_id: id, prompt: "x" });
  const cancel = second.send("cancel", { call_id: refused.id });
  assert.equal((await refused.answer).error.code, "INVALID_STATE");
  assert.equal((await cancel.answer).result.status, "running");
  assert.equal((await running.answer).result.status, "idle");
});

test("cancel by call_id after the turn has ended leaves the next turn alone", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const connection = await connect(t, bridge);
  const first = connection.send("run", { cwd: bridge.cwd, prompt: "one" });
  const { session_id } = (await first.answer).result;
  await bridge.run({ session_id, prompt: "[slow:400]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const { result } = await connection.send("cancel", { call_id: first.id, close: true }).answer;
  assert.equal(result.status, "running");
  assert.equal(result.closed, false);
  assert.equal((await bridge.run({ session_id })).status, "idle");

  const failed = connection.send("run", { prompt: "no cwd" });
  assert.equal((await failed.answer).error.code, "INVALID_PARAMS");
  const gone = await connection.send("cancel", { call_id: failed.id }).answer;
  assert.equal(gone.error.code, "SESSION_NOT_FOUND");
  assert.equal((await connection.send("cancel", { call_id: "c-999" }).answer).error.code, "INVALID_PARAMS");
});

test("a cancelled turn ends as cancelled when agy ignores the cancel, when the child exits and when the prompt fails", async (t) => {
  const bridge = await setUp(t);
  const expectCancelled = async (session_id, act = async () => {}) => {
    const run = bridge.run({ session_id });
    const cancel = bridge.call("cancel", { session_id });
    await act();
    assert.equal((await cancel).status, "cancelled");
    const result = await run;
    assert.equal(result.status, "cancelled");
    assert.equal(result.end_reason, null);
    assert.equal(result.error, null);
    assert.equal(result.warnings.some((w) => w.startsWith("last_turn_interrupted")), false);
    assert.equal((await bridge.session(session_id)).status, "cancelled");
  };
  const start = async (params) => {
    const { session_id } = await bridge.run({ prompt: "[slow:8000]", timeout_seconds: 0, ...params });
    await bridge.waitForStatus(session_id, "running");
    return session_id;
  };

  bridge.setFaults({ ignore_cancel: true });
  const id = await start({ cwd: bridge.cwd });
  await expectCancelled(id);
  assert.deepEqual(bridge.children(), [], "the silent child is closed");
  assert.equal(readSessionState(id, { env: bridge.env }).child_pid, null);

  await start({ session_id: id });
  await expectCancelled(id, async () => process.kill(bridge.children()[0], "SIGKILL"));

  bridge.setFaults({ ignore_cancel: true, error: { "session/prompt": { code: -32000, message: "overloaded", after_ms: 300 } } });
  await start({ session_id: id });
  await expectCancelled(id);
  assert.deepEqual(bridge.children(), [], "a child whose prompt failed is closed");
});

test("the cancel limit also covers an agy that stopped reading its input", async (t) => {
  const bridge = await setUp(t, { cancelSettleMs: 300 });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:8000]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  process.kill(bridge.children()[0], "SIGSTOP");
  // The pipe holds 64 KB, so session/cancel cannot be flushed behind this prompt.
  bridge.run({ session_id, prompt: "x".repeat(1_000_000), steer: true, timeout_seconds: 0 }).catch(() => {});
  await bridge.waitForCall("prompt", 2);
  const { value, ms } = await timed(() => bridge.call("cancel", { session_id }));
  assert.equal(value.status, "cancelled");
  assert.ok(ms < 4000, `cancel took ${ms} ms`);
  assert.deepEqual(bridge.children(), []);
});

test("a second cancel joins the first, and close: true waits for a cancel in progress", async (t) => {
  const bridge = await setUp(t, { cancelSettleMs: 300, faults: { ignore_cancel: true } });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:8000]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const first = bridge.call("cancel", { session_id });
  assert.equal((await bridge.session(session_id)).status, "cancelling");
  assert.equal((await bridge.refused("run", { session_id, prompt: "x" })).code, "INVALID_STATE");
  assert.equal((await bridge.refused("run", { session_id, prompt: "x", steer: true })).code, "INVALID_STATE");
  const [a, b, c] = await Promise.all([first, bridge.call("cancel", { session_id }), bridge.call("cancel", { session_id, close: true })]);
  assert.equal(a.status, "cancelled");
  assert.equal(b.previous_status, "cancelling");
  assert.equal(c.status, "closed");
  assert.equal(bridge.sentNames().filter((name) => name === "cancel").length, 1);
});

test("cancel without a turn changes nothing, and close: true closes from every such status", async (t) => {
  const bridge = await setUp(t);
  const idle = await bridge.warm();
  const unchanged = await bridge.call("cancel", { session_id: idle });
  assert.equal(unchanged.status, "idle");
  assert.equal(unchanged.previous_status, "idle");
  assert.equal(bridge.children().length, 1);
  const sleeping = await bridge.sleeping({ cwd: bridge.cwd2 });
  for (const session_id of [idle, sleeping]) {
    const closed = await bridge.call("cancel", { session_id, close: true });
    assert.equal(closed.status, "closed");
    assert.equal(closed.closed, true);
    assert.equal((await bridge.call("cancel", { session_id, close: true })).status, "closed", "closing twice is fine");
  }
  assert.deepEqual(bridge.children(), []);
  const list = await bridge.call("status", { include_closed: true });
  assert.equal(list.sessions_total, 2);
  assert.equal((await bridge.call("status")).sessions_total, 0);
});

test("cancel with close: true on a silent agy returns before the client limit of 20 seconds", async (t) => {
  // With the real limits: 5 s for the turn, then 1 s and 3 s for a child that ignores the end of its input and SIGTERM.
  const bridge = await setUp(t, {
    cancelSettleMs: undefined,
    closeGraceMs: undefined,
    faults: { ignore_cancel: true, ignore_eof: true, ignore_sigterm: true, hang: ["session/close"] }
  });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:60000]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const { value, ms } = await timed(() => bridge.call("cancel", { session_id, close: true }));
  assert.equal(value.status, "closed");
  assert.equal(bridge.sentNames().includes("sessionClose"), false, "no session/close after a forced cancel");
  assert.ok(ms < 15_000, `took ${ms} ms`);
  assert.deepEqual(bridge.children(), []);
});

// ---- Failures of a child or a prompt ----

test("prompt error closes the child before the session becomes error", async (t) => {
  const bridge = await setUp(t, { faults: { error: { "session/prompt": { code: -32000, message: "overloaded", skip: 1 } } } });
  const id = await bridge.warm();
  const atError = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await bridge.run({ session_id: id, prompt: `try ${i}` });
    atError.push(bridge.children().length);
    assert.equal(result.status, "error");
    assert.equal(result.end_reason, "prompt_error");
    assert.equal(result.prompt_sent, true);
    assert.equal(result.error.code, "ACP_ERROR");
    assert.equal(result.error.details.rpc_code, -32000);
    assert.deepEqual((await bridge.call("status")).leases, []);
    bridge.setFaults({ error: { "session/prompt": { code: -32000, message: "overloaded" } } });
  }
  assert.deepEqual(atError, [0, 0, 0]);
  bridge.setFaults({});
  const recovered = await bridge.run({ session_id: id, prompt: "works" });
  assert.equal(recovered.status, "idle");
  assert.equal(recovered.error, null);
  assert.equal(recovered.end_reason, null);
});

test("a child that crashes ends only its own turn, and the next run says that it was interrupted", async (t) => {
  const bridge = await setUp(t);
  const [crashed, healthy] = await Promise.all([
    bridge.run({ cwd: bridge.cwd, prompt: "[crash]" }),
    bridge.run({ cwd: bridge.cwd2, prompt: "[slow:300]" })
  ]);
  assert.equal(healthy.status, "idle");
  assert.equal(crashed.status, "error");
  assert.equal(crashed.end_reason, "child_exited");
  assert.equal(crashed.error.details.exit_code, 1);
  assert.match(crashed.error.action, /files may be partly changed/);
  assert.ok(crashed.warnings.some((w) => /^last_turn_interrupted: .*did not finish.*partly changed/.test(w)));

  const next = await bridge.run({ session_id: crashed.session_id, prompt: "back" });
  assert.equal(next.status, "idle");
  assert.ok(next.warnings.some((w) => w.startsWith("last_turn_interrupted:")));
  const poll = await bridge.run({ session_id: crashed.session_id });
  assert.deepEqual(poll.warnings, []);
  assert.equal(bridge.prompts().filter((p) => p === "[crash]").length, 1, "the prompt is not sent again");
});

test("a child that exits while its session is idle leaves it sleeping", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  process.kill(bridge.children()[0], "SIGKILL");
  await bridge.waitForStatus(id, "sleeping");
  assert.equal((await bridge.session(id)).end_reason, null);
  assert.equal((await bridge.run({ session_id: id, prompt: "again" })).status, "idle");
});

test("an open request goes when the idle child that asked it exits", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm({ prompt: "[late-perm:20]" });
  await bridge.waitForStatus(id, "waiting_permission");
  process.kill(bridge.children()[0], "SIGKILL");
  await bridge.waitForStatus(id, "sleeping");
  assert.deepEqual((await bridge.session(id)).pending_requests, []);
});

/**
 * A daemon whose children leave a process that keeps their pipes open. The exit of such a child is
 * reported only 250 ms after it. `clients` has the client of each child, `isReported(client)` tells if its
 * exit is, and from `holdQuota()` on every quota check waits for `answer`.
 */
async function setUpWithHeldPipes(t) {
  const clients = [];
  const sent = [];
  const reported = new Set();
  const holdPipes = (bin, args, spawnOptions) => spawn("/bin/sh", ["-c", 'sleep 3 & exec "$0" "$@"', bin, ...args], spawnOptions);
  const createClient = (clientOptions) => {
    const client = spyOnClients(sent)({ ...clientOptions, spawnFn: holdPipes });
    client.on("exit", () => reported.add(client));
    clients.push(client);
    return client;
  };
  let quota = null;
  const createQuotaReader = () => ({
    peek: () => null,
    async get() {
      quota?.isAsked.resolve();
      await quota?.answer.promise;
      return { usage: null, known: false, error: null };
    }
  });
  const bridge = await setUp(t, { deps: { createClient, preflight: { createQuotaReader } } });
  const holdQuota = () => (quota = { isAsked: Promise.withResolvers(), answer: Promise.withResolvers() });
  return { ...bridge, clients, sent, isReported: (client) => reported.has(client), holdQuota };
}

for (const moment of ["before its exit is reported", "while its processes are stopped"]) {
  test(`a run after an idle child has died wakes the session, also ${moment}`, async (t) => {
    const bridge = await setUpWithHeldPipes(t);
    const id = await bridge.warm({ prompt: "[bg-child:100]" });
    const [client] = bridge.clients;
    const exit = new Promise((resolve) => client.once("exit", resolve));
    process.kill(client.pid, "SIGKILL");
    if (moment.startsWith("before")) {
      await waitFor(() => !client.alive, "the exit");
      assert.equal(bridge.isReported(client), false);
    } else {
      await exit;
    }
    const result = await bridge.run({ session_id: id, prompt: "again" });
    assert.equal(result.status, "idle");
    assert.equal(result.prompt_sent, true);
    assert.equal(bridge.sent.filter(({ name }) => name === "sessionResume").length, 1);
  });
}

for (const kind of ["new", "warm"]) {
  test(`no prompt is sent to a child that died during the quota check: ${kind} session`, async (t) => {
    const bridge = await setUpWithHeldPipes(t);
    const id = kind === "warm" ? await bridge.warm() : null;
    const quota = bridge.holdQuota();
    const run = bridge.refused("run", { ...(id ? { session_id: id } : { cwd: bridge.cwd2 }), prompt: "NEVER" });
    await quota.isAsked.promise;
    const client = bridge.clients.at(-1);
    process.kill(client.pid, "SIGKILL");
    await waitFor(() => !client.alive, "the exit");
    assert.equal(bridge.isReported(client), false);
    quota.answer.resolve(); // after the death of the child, and before its exit is reported
    assert.equal((await run).code, "ACP_ERROR");
    assert.equal(bridge.sent.some(({ name, args }) => name === "prompt" && args[1].text === "NEVER"), false);
    if (id) {
      const { status, prompt_sent, end_reason } = await bridge.session(id);
      assert.deepEqual({ status, prompt_sent, end_reason }, { status: "sleeping", prompt_sent: false, end_reason: null });
    }
  });
}

test("last_turn_interrupted appears only when the prompt was sent", async (t) => {
  const bridge = await setUp(t);
  const record = { cwd: bridge.cwd, status: "error", end_reason: "daemon_restarted", turn_start_cursor: 0, conversation_id: "gone" };
  createSessionState({ ...record, session_id: "sent", prompt_sent: true }, { env: bridge.env });
  createSessionState({ ...record, session_id: "unsent", prompt_sent: false }, { env: bridge.env });
  const codes = async (session_id) => (await bridge.run({ session_id })).warnings.map((w) => w.split(":")[0]);
  assert.ok((await codes("sent")).includes("last_turn_interrupted"));
  const unsent = await codes("unsent");
  assert.equal(unsent.includes("last_turn_interrupted"), false);
  assert.ok(unsent.includes("prompt_not_sent"));

  // A run that fails before its prompt was sent says it in its error.
  const error = await bridge.refused("run", { session_id: "sent", prompt: "x" });
  assert.equal(error.code, "CONVERSATION_LOST");
  assert.equal(error.details.rpc_code, -32002);
  assert.match(error.message, /did not finish/);
  assert.doesNotMatch((await bridge.refused("run", { session_id: "unsent", prompt: "x" })).message, /did not finish/);
});

// ---- Waking, and starts that fail on an existing session ----

test("a wake restores the settings and the memory", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.sleeping({ prompt: "remember lease-99", model: GEMINI, thought_level: "low" });
  const woken = await bridge.run({ session_id: id, prompt: "[recall]", idle_ttl_seconds: 600 });
  assert.deepEqual(woken.config, { model: GEMINI, thought_level: "low", mode: "accept-edits" });
  assert.match(woken.response_text, /remember lease-99/);
});

test("a wake that fails after starting was returned shows its error and prompt_sent false in every poll until the next prompt", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.5 });
  const id = await bridge.sleeping();
  bridge.setFaults({ hang: ["session/resume"] });
  const first = await bridge.run({ session_id: id, prompt: "lost", timeout_seconds: 0 });
  assert.equal(first.status, "starting");
  for (let i = 0; i < 2; i += 1) {
    const poll = await bridge.run({ session_id: id });
    assert.equal(poll.status, "sleeping");
    assert.equal(poll.error.code, "STARTUP_TIMEOUT");
    assert.equal(poll.error.details.step, "session/resume");
    assert.equal(poll.prompt_sent, false);
    assert.equal(poll.response_text, "");
    assert.ok(poll.warnings.some((w) => w.startsWith("prompt_not_sent:")));
  }
  assert.deepEqual(bridge.children(), []);
  bridge.setFaults({});
  const next = await bridge.run({ session_id: id, prompt: "next", idle_ttl_seconds: 600 });
  assert.equal(next.error, null);
  assert.equal(next.prompt_sent, true);
});

test("a failed wake returns its error and keeps the earlier status and settings", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.sleeping({ model: GEMINI });
  bridge.setFaults({ remove_models: [GEMINI] });
  const error = await bridge.refused("run", { session_id: id, prompt: "x" });
  assert.equal(error.code, "INVALID_CONFIG_OPTION");
  assert.equal(error.details.config_id, "model");
  const after = await bridge.session(id);
  assert.equal(after.status, "sleeping");
  assert.equal(after.config.model, GEMINI);
  assert.deepEqual(bridge.children(), []);
  const replaced = await bridge.run({ session_id: id, prompt: "y", model: CLAUDE });
  assert.equal(replaced.config.model, CLAUDE);

  const crashed = await bridge.run({ session_id: id, prompt: "[crash]" });
  assert.equal(crashed.status, "error");
  bridge.setFaults({ error: { "session/resume": { code: -32000, message: "no" } } });
  assert.equal((await bridge.refused("run", { session_id: id, prompt: "x" })).code, "ACP_ERROR");
  assert.equal((await bridge.session(id)).status, "error", "an error session stays one");
});

test("a failed start on a warm session keeps its status and its child", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  const [pid] = bridge.children();
  const error = await bridge.refused("run", { session_id: id, prompt: "x", model: "typo" });
  assert.equal(error.code, "INVALID_CONFIG_OPTION");
  const after = await bridge.session(id);
  assert.equal(after.status, "idle");
  assert.equal(after.error.code, "INVALID_CONFIG_OPTION");
  assert.equal(after.prompt_sent, false);
  assert.deepEqual(bridge.children(), [pid]);
  assert.deepEqual((await bridge.call("status")).leases, []);
  assert.equal((await bridge.run({ session_id: id, prompt: "ok" })).status, "idle");
  assert.deepEqual(bridge.children(), [pid], "the same child goes on");
});

test("a settings step that times out on a warm session closes the child", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.4 });
  const id = await bridge.warm();
  bridge.setFaults({ hang: ["session/set_config_option"] });
  const error = await bridge.refused("run", { session_id: id, prompt: "x", model: GEMINI });
  assert.equal(error.code, "STARTUP_TIMEOUT");
  assert.equal(error.details.step, "settings");
  assert.equal((await bridge.session(id)).status, "sleeping");
  assert.deepEqual(bridge.children(), []);
});

/** createAcpClient whose settings requests give up shortly before the limit of the whole start. */
const giveUpEarly = (options) => {
  const client = createAcpClient(options);
  const { setConfigOption } = client;
  client.setConfigOption = (id, key, value, { timeoutMs }) => setConfigOption(id, key, value, { timeoutMs: Math.max(0, timeoutMs - 100) });
  return client;
};

for (const kind of ["new", "waking", "warm"]) {
  test(`the start limit that runs out while a timed-out step is cleaned up still ends the start: ${kind} session`, async (t) => {
    const bridge = await setUp(t, { startup_timeout: 1.5, deps: { createClient: giveUpEarly } });
    const id = kind === "new" ? null : await (kind === "warm" ? bridge.warm() : bridge.sleeping());
    // With ignore_eof closing the child takes 300 ms, longer than what is left of the limit.
    bridge.setFaults({ hang: ["session/set_config_option"], ignore_eof: true });
    const target = id ? { session_id: id } : { cwd: bridge.cwd };
    const error = await bridge.refused("run", { ...target, prompt: "x", model: GEMINI, timeout_seconds: 6 });
    assert.equal(error.code, "STARTUP_TIMEOUT");
    assert.equal(error.details.step, "settings");
    assert.deepEqual(bridge.children(), []);
    const status = await bridge.call("status");
    assert.deepEqual(status.leases, []);
    assert.deepEqual(status.sessions.map((s) => s.status), id ? ["sleeping"] : []);
  });
}

test("the start limit that runs out while a failed wake closes its child does not hide the error", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 1.5, closeGraceMs: 1000 });
  const id = await bridge.sleeping();
  // With ignore_eof closing the child takes 1 s.
  const lost = { code: -32002, message: "unknown session" };
  bridge.setFaults({ delay_ms: { "session/resume": 900 }, error: { "session/resume": lost }, ignore_eof: true });
  const error = await bridge.refused("run", { session_id: id, prompt: "x", timeout_seconds: 6 });
  assert.equal(error.code, "CONVERSATION_LOST");
  assert.equal((await bridge.session(id)).status, "sleeping");
  assert.deepEqual(bridge.children(), []);
});

test("the start limit that runs out while a failed start deletes its conversation does not hide the error", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 1.5, faults: { delay_ms: { "conversations clean": 2000 } } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "x", model: "typo", timeout_seconds: 6 });
  assert.equal(error.code, "INVALID_CONFIG_OPTION");
  assert.equal((await bridge.call("status")).sessions_total, 0);
});

test("a request of a child that is closed after a settings timeout goes with it", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 1 });
  const id = await bridge.warm({ prompt: "[late-perm:300]" });
  bridge.setFaults({ hang: ["session/set_config_option"] });
  const run = bridge.refused("run", { session_id: id, prompt: "x", model: GEMINI });
  await waitFor(() => bridge.events(id).some(({ type }) => type === "permission_requested"), "the late request");
  assert.equal((await run).code, "STARTUP_TIMEOUT");
  const { status, pending_requests } = await bridge.session(id);
  assert.deepEqual({ status, pending_requests }, { status: "sleeping", pending_requests: [] });
  bridge.setFaults({});
  assert.equal((await bridge.run({ session_id: id, prompt: "next" })).status, "idle");
});

test("after a failed settings change status shows the model agy really uses", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  bridge.setFaults({ error: { "session/set_config_option": { code: -32602, message: "refused", config_id: "thought_level" } } });
  const error = await bridge.refused("run", { session_id: id, prompt: "x", model: GEMINI, thought_level: "low" });
  assert.equal(error.code, "INVALID_CONFIG_OPTION");
  assert.equal(error.details.config_id, "thought_level");
  assert.equal(error.details.rpc_code, -32602);
  assert.equal((await bridge.session(id)).config.model, GEMINI);
});

test("a failed change from accept-edits to default keeps accept-edits, and its next turn holds the checkout", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  bridge.setFaults({ error: { "session/set_config_option": { code: -32602, message: "refused", config_id: "mode" } } });
  const error = await bridge.refused("run", { session_id: id, prompt: "x", mode: "default" });
  assert.equal(error.details.config_id, "mode");
  assert.equal((await bridge.session(id)).config.mode, "accept-edits");
  bridge.setFaults({});
  await bridge.run({ session_id: id, prompt: "[slow:300]", timeout_seconds: 0 });
  assert.deepEqual((await bridge.call("status")).leases.map(({ session_id }) => session_id), [id]);
  await bridge.run({ session_id: id });
});

test("a warm session sleeps after a run with an unknown model, with an empty quota, and after a cancel during a settings change", async (t) => {
  const bridge = await setUp(t);
  const usage = path.join(bridge.tmp, "usage.json");
  const id = await bridge.warm({ idle_ttl_seconds: 0.4 });
  await bridge.refused("run", { session_id: id, prompt: "x", model: "typo" });
  await bridge.waitForStatus(id, "sleeping");

  const empty = { groups: [{ name: "Gemini Models", models: ["Gemini 4 Neon"], buckets: [{ id: "g", window: "5h", remaining_fraction: 0 }] }] };
  fs.writeFileSync(usage, JSON.stringify(empty));
  await bridge.run({ session_id: id, prompt: "awake" });
  await bridge.call("status", { refresh_quota: true }, undefined);
  const env = { ...bridge.env, FAKE_ACP_USAGE_FILE: usage };
  await bridge.run({ session_id: id }, { env }); // the next refresh uses this environment
  await bridge.call("status", { refresh_quota: true });
  const quotaError = await bridge.refused("run", { session_id: id, prompt: "x" }, { env });
  assert.equal(quotaError.code, "QUOTA_EXHAUSTED");
  assert.equal(quotaError.retryable, true);
  await bridge.waitForStatus(id, "sleeping");

  fs.rmSync(usage);
  await bridge.run({ session_id: id });
  await bridge.call("status", { refresh_quota: true });
  await bridge.run({ session_id: id, prompt: "awake again" });
  bridge.setFaults({ delay_ms: { "session/set_config_option": 150 } });
  const count = bridge.sentNames().filter((name) => name === "setConfigOption").length;
  const run = bridge.run({ session_id: id, prompt: "NEVER", model: GEMINI });
  await bridge.waitForCall("setConfigOption", count + 1);
  await bridge.call("cancel", { session_id: id });
  await run;
  assert.equal((await bridge.session(id)).status, "cancelled");
  await bridge.waitForStatus(id, "sleeping");
  assert.deepEqual(bridge.children(), []);
});

test("a new idle_ttl_seconds applies to the warm child after the turn", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  await bridge.run({ session_id: id, prompt: "short", idle_ttl_seconds: 0.2 });
  assert.equal((await bridge.session(id)).idle_ttl_seconds, 0.2);
  await waitFor(async () => (await bridge.session(id)).status === "sleeping", "the new idle time", 2000);
});

// ---- Status table: what each verb does in each status ----

test("a session that never got its first prompt can be polled but not continued", async (t) => {
  const bridge = await setUp(t, { faults: { hang: ["initialize"] } });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "NEVER", timeout_seconds: 0 });
  const starting = await bridge.refused("run", { session_id, prompt: "x" });
  assert.equal(starting.details.status, "starting");
  assert.match(starting.action, /Poll until the turn ends/);
  assert.equal((await bridge.refused("run", { session_id, prompt: "x", steer: true })).code, "INVALID_STATE");
  assert.equal((await bridge.refused("reply", { session_id, request_id: "1", decision: "allow" })).code, "INVALID_STATE");
  await bridge.call("cancel", { session_id });
  const poll = await bridge.run({ session_id });
  assert.equal(poll.status, "cancelled");
  assert.equal(poll.prompt_sent, false);
  const error = await bridge.refused("run", { session_id, prompt: "x" });
  assert.equal(error.code, "INVALID_STATE");
  assert.match(error.action, /Start a new session/);
});

test("a second prompt during a turn is refused and names steer and cancel", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:300]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const error = await bridge.refused("run", { session_id, prompt: "second" });
  assert.equal(error.code, "INVALID_STATE");
  assert.equal(error.details.status, "running");
  assert.match(error.action, /steer: true.*cancel/);
  assert.equal((await bridge.refused("reply", { session_id, request_id: "1", decision: "allow" })).code, "INVALID_STATE");
  const [a, b] = await Promise.all([bridge.run({ session_id }), bridge.run({ session_id })]);
  assert.equal(a.status, "idle");
  assert.equal(b.response_text, a.response_text, "every waiting caller gets the result");
  assert.deepEqual(bridge.prompts(), ["[slow:300]"]);
});

test("two prompts at once on an idle session: one is refused", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  const results = await Promise.allSettled([
    bridge.run({ session_id: id, prompt: "winner", model: GEMINI }),
    bridge.run({ session_id: id, prompt: "loser" })
  ]);
  assert.equal(results[0].value.response_text, "OK: winner");
  assert.equal(results[1].reason.code, "INVALID_STATE");
  assert.equal(results[1].reason.details.status, "starting");
  assert.deepEqual(bridge.prompts(), ["first", "winner"]);
});

test("sessions without a turn answer polls at once and refuse steer and reply", async (t) => {
  const bridge = await setUp(t);
  const idle = await bridge.warm();
  const sleeping = await bridge.sleeping({ cwd: bridge.cwd2 });
  const crashed = (await bridge.run({ cwd: bridge.cwd, prompt: "[crash]" })).session_id;
  const closed = await bridge.warm({ cwd: bridge.cwd2 });
  await bridge.call("cancel", { session_id: closed, close: true });
  for (const [session_id, status] of [[idle, "idle"], [sleeping, "sleeping"], [crashed, "error"], [closed, "closed"]]) {
    const { value, ms } = await timed(() => bridge.run({ session_id }));
    assert.equal(value.status, status);
    assert.ok(ms < 500);
    for (const error of [
      await bridge.refused("run", { session_id, prompt: "x", steer: true }),
      await bridge.refused("reply", { session_id, request_id: "1", decision: "allow" })
    ]) {
      assert.equal(error.code, "INVALID_STATE", status);
      assert.equal(error.details.status, status);
    }
  }
});

test("a running turn gives the text after the cursor, and a finished one the whole answer", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[perm:echo ONE]" });
  bridge.setFaults({ delay_ms: { "session/prompt": 50 } });
  await bridge.call("reply", { session_id, request_id: "1", decision: "allow" });
  await bridge.run({ session_id, prompt: "[chunks:1000:30]", timeout_seconds: 0 });
  let cursor = 0;
  let pieces = "";
  let result;
  do {
    result = await bridge.run({ session_id, cursor, timeout_seconds: 0.002 });
    if (result.status === "running") pieces += result.response_text;
    cursor = result.cursor;
  } while (result.status === "running" || result.status === "starting");
  assert.equal(result.status, "idle");
  assert.equal(result.response_text.length, 30_000, "whatever cursor was sent");
  assert.ok(pieces.length > 0 && result.response_text.startsWith(pieces));
});

test("status during a turn is what every verb reports", async (t) => {
  const bridge = await setUp(t);
  const run = await bridge.run({ cwd: bridge.cwd, prompt: "[sequential-perms]" });
  const { session_id } = run;
  assert.equal(run.status, "waiting_permission");
  assert.equal((await bridge.session(session_id)).status, "waiting_permission");
  const refusedPrompt = await bridge.refused("run", { session_id, prompt: "x" });
  assert.equal(refusedPrompt.code, "INVALID_STATE");
  assert.deepEqual(refusedPrompt.details.pending_request_ids, ["1"]);
  assert.match(refusedPrompt.action, /Answer the open requests/);
  assert.equal((await bridge.refused("run", { session_id, prompt: "x", steer: true })).code, "STEER_WHILE_PENDING");
  const { value: poll, ms } = await timed(() => bridge.run({ session_id }));
  assert.equal(poll.status, "waiting_permission");
  assert.ok(ms < 500, "a poll on an open request returns at once");
  const second = await bridge.call("reply", { session_id, request_id: "1", decision: "allow" });
  assert.equal(second.pending_requests[0].command, "echo SEQ_2");
  const done = await bridge.call("reply", { session_id, request_id: second.pending_requests[0].request_id, decision: "allow" });
  assert.equal(done.status, "idle");
  assert.match(done.response_text, /SEQ_1 allowed, SEQ_2 allowed/);
});

// ---- Permissions and questions ----

test("a session allow covers the same command only, and a request without a command is allowed once", async (t) => {
  const bridge = await setUp(t);
  const asked = await bridge.run({ cwd: bridge.cwd, prompt: "[perm:echo FIRST]" });
  const { session_id } = asked;
  const allowed = await bridge.call("reply", { session_id, request_id: "1", decision: "allow", scope: "session" });
  assert.equal(allowed.status, "idle");
  assert.deepEqual((await bridge.session(session_id)).session_allows, [{ command: "echo FIRST", cwd: null }]);
  const again = await bridge.run({ session_id, prompt: "[perm:echo FIRST]" });
  assert.equal(again.status, "idle");
  const resolved = bridge.events(session_id).filter(({ type }) => type === "permission_resolved").map(({ data }) => data);
  assert.deepEqual(resolved, [
    { request_id: "1", decision: "allow", auto: false, reason: null },
    { request_id: "2", decision: "allow", auto: true, reason: "session_allow" }
  ]);
  assert.equal((await bridge.run({ session_id, prompt: "[perm:echo FIRST] [perm-cwd:/elsewhere]" })).status, "waiting_permission");
  await bridge.call("reply", { session_id, request_id: "3", decision: "allow" });

  const write = await bridge.run({ session_id, prompt: `[write-file:${path.join(bridge.tmp, "x.txt")}]` });
  const once = await bridge.call("reply", { session_id, request_id: write.pending_requests[0].request_id, decision: "allow", scope: "session" });
  assert.equal(once.status, "idle");
  assert.match(once.warnings[0], /^scope_not_supported:/);
});

test("the plan file is allowed from the first /plan turn until the session closes, also after a wake", async (t) => {
  const bridge = await setUp(t);
  const plan = await bridge.run({ cwd: bridge.cwd, prompt: "/plan a feature" });
  assert.equal(plan.status, "idle");
  const later = await bridge.run({ session_id: plan.session_id, prompt: "proceed [plan-write]", idle_ttl_seconds: 0 });
  assert.equal(later.status, "idle", "a later turn may update it");
  await bridge.waitForStatus(plan.session_id, "sleeping");
  assert.equal((await bridge.run({ session_id: plan.session_id, prompt: "[plan-write]" })).status, "idle");
  const reasons = bridge.events(plan.session_id).filter(({ type }) => type === "permission_resolved").map(({ data }) => data.reason);
  assert.deepEqual(reasons, ["plan_brain_artifact", "plan_brain_artifact", "plan_brain_artifact"]);
  const other = await bridge.run({ session_id: plan.session_id, prompt: `[write-file:${path.join(bridge.tmp, "other.md")}]`, idle_ttl_seconds: 600 });
  assert.equal(other.status, "waiting_permission");
});

test("a request of an unknown shape is shown with its payload and can be answered", async (t) => {
  const bridge = await setUp(t);
  const asked = await bridge.run({ cwd: bridge.cwd, prompt: "[perm-unknown]" });
  assert.equal(asked.status, "waiting_permission");
  assert.equal(asked.pending_requests[0].raw_payload.subject.type, "something_new");
  const done = await bridge.call("reply", { session_id: asked.session_id, request_id: "1", decision: "allow" });
  assert.equal(done.status, "idle");
});

test("replies are checked before any is sent, and an answered request is refused", async (t) => {
  const bridge = await setUp(t);
  const asked = await bridge.run({ cwd: bridge.cwd, prompt: "[concurrent-perms]" });
  const { session_id } = asked;
  assert.deepEqual(asked.pending_requests.map(({ request_id }) => request_id), ["1", "2"]);
  const reply = (answers) => ({ session_id, answers });
  for (const [answers, field] of [
    [[{ request_id: "1", decision: "allow" }, { request_id: "9", decision: "allow" }], "request_id"],
    [[{ request_id: "1", decision: "allow" }, { request_id: "2", decision: "maybe" }], "decision"],
    [[{ request_id: "1", decision: "allow", scope: "forever" }], "scope"],
    [[{ request_id: "1", decision: "allow" }, { request_id: "1", decision: "deny" }], "answers[1].request_id"]
  ]) {
    const error = await bridge.refused("reply", reply(answers));
    assert.equal(error.code, "INVALID_PARAMS");
    assert.equal(error.details.field, field);
  }
  assert.equal((await bridge.session(session_id)).pending_requests.length, 2, "nothing was used");

  const partial = await bridge.call("reply", reply([{ request_id: "1", decision: "allow" }]));
  assert.equal(partial.status, "waiting_permission");
  assert.deepEqual(partial.pending_requests.map(({ request_id }) => request_id), ["2"]);
  assert.equal((await bridge.refused("reply", reply([{ request_id: "1", decision: "deny" }]))).code, "REQUEST_ALREADY_ANSWERED");
  const done = await bridge.call("reply", reply([{ request_id: "2", decision: "allow" }]));
  assert.match(done.response_text, /SUB_1, SUB_2/);
  assert.equal((await bridge.refused("reply", reply([{ request_id: "2", decision: "allow" }]))).code, "REQUEST_ALREADY_ANSWERED", "whatever the status");
});

test("a request that does not fit into a result can still be declined, denied or cancelled", async (t) => {
  // Option ids are never shortened, so 400 long ones fit into no result.
  const options = Array.from({ length: 400 }, (_, i) => ({ optionId: `${i}`.padEnd(300, "x"), name: "x", kind: i === 1 ? "reject_once" : "allow_once" }));
  const properties = { q1: { type: "string", title: "Pick", oneOf: options.map(({ optionId }) => ({ const: optionId, title: "x" })) } };
  const answers = [];
  const createClient = (clientOptions) => {
    const client = createAcpClient(clientOptions);
    const { emit, sendResponse } = client;
    client.emit = (name, event) => {
      if (name === "permission_request") event.parsed.options = options.map(({ optionId, name: title, kind }) => ({ option_id: optionId, name: title, kind }));
      if (name === "elicitation_request") event.rawMessage.params.requestedSchema = { type: "object", properties };
      return emit.call(client, name, event);
    };
    client.sendResponse = (id, result) => {
      answers.push(result);
      return sendResponse(id, result);
    };
    return client;
  };
  const bridge = await setUp(t, { deps: { createClient } });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  for (const [prompt, answer, expected] of [
    ["[perm]", { decision: "deny" }, { outcome: { outcome: "selected", optionId: options[1].optionId } }],
    ["[perm]", { decision: "cancel" }, { outcome: { outcome: "cancelled" } }],
    ["[elicit]", { action: "decline" }, { action: "decline" }]
  ]) {
    const asked = await bridge.run({ session_id, prompt });
    const [item] = asked.pending_requests;
    assert.equal(item.too_large, true);
    assert.equal(asked.pending_total, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(asked)) <= 45_000);
    await bridge.call("reply", { session_id, request_id: item.request_id, ...answer });
    assert.deepEqual(answers.at(-1), expected);
  }
});

test("deny one of two: if the turn ends within 200 ms the status is denied_turn_ended", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[concurrent-perms]" });
  const denied = await bridge.call("reply", { session_id, request_id: "1", decision: "deny" });
  assert.equal(denied.status, "denied_turn_ended");
  assert.deepEqual(denied.pending_requests, []);
  assert.equal(denied.denied_actions[0].command, "echo SUB_1");
  assert.equal((await bridge.refused("reply", { session_id, request_id: "2", decision: "allow" })).code, "INVALID_STATE");
  assert.deepEqual(bridge.prompts(), ["[concurrent-perms]"], "no prompt is sent by the daemon itself");
});

test("deny one of two: if agy continues the status is the real one and denied_actions lists it", async (t) => {
  const bridge = await setUp(t);
  const { session_id, pending_requests } = await bridge.run({ cwd: bridge.cwd, prompt: "[subagent-perms:5]" });
  assert.equal(pending_requests.length, 2);
  const { value: denied, ms } = await timed(() => bridge.call("reply", { session_id, request_id: "1", decision: "deny" }));
  assert.equal(denied.status, "waiting_permission");
  assert.deepEqual(denied.pending_requests.map(({ request_id }) => request_id), ["2"]);
  assert.equal(denied.denied_actions.length, 1);
  assert.ok(ms >= 190 && ms < 900, `waited ${ms} ms`);
  const done = await bridge.call("reply", { session_id, request_id: "2", decision: "allow" });
  assert.equal(done.status, "idle");
  assert.match(done.response_text, /SUB_1 denied, SUB_2 allowed/);
  assert.deepEqual(done.denied_actions.map(({ request_id }) => request_id), ["1"]);
});

test("allow and deny in one reply", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[subagent-perms:5]" });
  const answers = [{ request_id: "1", decision: "allow" }, { request_id: "2", decision: "deny" }];
  const done = await bridge.call("reply", { session_id, answers });
  assert.equal(done.status, "idle");
  assert.match(done.response_text, /SUB_1 allowed, SUB_2 denied/);
  assert.deepEqual(done.denied_actions.map(({ request_id }) => request_id), ["2"]);
});

test("grouping delays only calls that were already waiting", async (t) => {
  const bridge = await setUp(t, { coalesceMs: 500 });
  const run = timed(() => bridge.run({ cwd: bridge.cwd, prompt: "[subagent-perms:100]" }));
  const { session_id } = await waitFor(async () => (await bridge.call("status")).sessions.find((s) => s.pending_count > 0), "a request");
  const poll = await timed(() => bridge.run({ session_id }));
  assert.ok(poll.ms < 300, `a poll does not wait for more requests (${poll.ms} ms)`);
  const { value } = await run;
  assert.equal(value.pending_requests.length, 2, "the waiting run returns once, with both");
});

test("questions can be answered, with custom text and several choices, or declined", async (t) => {
  const bridge = await setUp(t);
  const asked = await bridge.run({ cwd: bridge.cwd, prompt: "[elicit]" });
  const { session_id } = asked;
  assert.equal(asked.status, "waiting_question");
  assert.equal(asked.pending_requests[0].kind, "question");
  assert.equal("raw_id" in asked.pending_requests[0], false);
  const both = { q1: { option_id: "1", other_text: "Emerald" } };
  assert.equal((await bridge.refused("reply", { session_id, request_id: "1", action: "accept", responses: both })).code, "INVALID_PARAMS");
  const responses = { q1: { other_text: "Emerald" }, q2: { labels: ["Cat", "Bird"] } };
  const answered = await bridge.call("reply", { session_id, request_id: "1", action: "accept", responses });
  assert.equal(answered.status, "idle");
  assert.match(answered.response_text, /Question 1: Emerald; Question 2: Cat, Bird/);
  await bridge.run({ session_id, prompt: "[elicit]" });
  const declined = await bridge.call("reply", { session_id, request_id: "2", action: "decline" });
  assert.match(declined.response_text, /skipped the question/);
});

test("an answer to a request of an earlier child is refused, and the open request stays open", async (t) => {
  const bridge = await setUp(t);
  const asked = await bridge.run({ cwd: bridge.cwd, prompt: "[perm]" });
  const { session_id } = asked;
  process.kill(bridge.children()[0], "SIGKILL");
  await bridge.waitForStatus(session_id, "error");
  const second = await bridge.run({ session_id, prompt: "[perm]" });
  assert.deepEqual(second.pending_requests.map(({ request_id }) => request_id), ["g2-1"]);
  const error = await bridge.refused("reply", { session_id, request_id: "1", decision: "allow" });
  assert.equal(error.code, "INVALID_PARAMS");
  assert.equal((await bridge.session(session_id)).pending_requests.length, 1);
  assert.equal((await bridge.call("reply", { session_id, request_id: "g2-1", decision: "allow" })).status, "idle");
});

// ---- Requests outside a turn ----

test("a request that arrives in one piece with the end of the turn is shown and can be answered", async (t) => {
  // Everything that agy writes within 60 ms arrives as one chunk.
  const createClient = (options) =>
    createAcpClient({
      ...options,
      spawnFn(...args) {
        const child = spawn(...args);
        const { stdout } = child;
        const merged = new PassThrough();
        let chunks = [];
        const flush = () => chunks.length > 0 && merged.write(Buffer.concat(chunks.splice(0)));
        const timer = setInterval(flush, 60);
        stdout.on("data", (chunk) => chunks.push(chunk));
        stdout.on("end", () => (clearInterval(timer), flush(), merged.end()));
        child.stdout = merged;
        return child;
      }
    });
  const bridge = await setUp(t, { deps: { createClient } });
  const { session_id, status, stop_reason, pending_requests } = await bridge.run({ cwd: bridge.cwd, prompt: "[late-perm:0]" });
  assert.deepEqual({ status, stop_reason }, { status: "waiting_permission", stop_reason: "end_turn" });
  const [{ request_id }] = pending_requests;
  assert.equal((await bridge.call("reply", { session_id, request_id, decision: "allow" })).status, "idle");
});

test("a late request can be answered, then the earlier status returns, and the session does not sleep while it is open", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[late-perm:50]", idle_ttl_seconds: 0.3 });
  await bridge.waitForStatus(session_id, "waiting_permission");
  assert.equal(readSessionState(session_id, { env: bridge.env }).status, "idle", "state.json keeps the earlier status");
  await sleep(600);
  const open = await bridge.run({ session_id });
  assert.equal(open.status, "waiting_permission");
  assert.equal(open.response_text, "OK: [late-perm:50]");
  assert.deepEqual((await bridge.call("status")).leases, [], "it holds no checkout");
  const { value: answered, ms } = await timed(() => bridge.call("reply", { session_id, request_id: "1", decision: "allow" }));
  assert.equal(answered.status, "idle");
  assert.ok(ms < 500, "returns at once");
  await bridge.waitForStatus(session_id, "sleeping");
});

test("a new prompt while a request outside a turn is open is INVALID_STATE and names the request", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[late-perm:10]" });
  await bridge.waitForStatus(session_id, "waiting_permission");
  const error = await bridge.refused("run", { session_id, prompt: "x" });
  assert.equal(error.code, "INVALID_STATE");
  assert.deepEqual(error.details.pending_request_ids, ["1"]);
  assert.match(error.action, /Answer the open requests/);
  assert.equal(bridge.prompts().length, 1);
  const cancelled = await bridge.call("cancel", { session_id });
  assert.equal(cancelled.previous_status, "waiting_permission");
  assert.equal(cancelled.status, "idle");
  await waitFor(() => readLines(bridge.env.FAKE_ACP_ORDER_LOG).includes("response:string:1:cancelled"), "the cancelled answer");
  assert.equal((await bridge.run({ session_id, prompt: "x" })).status, "idle");
});

test("a request outside a turn is cancelled one full unattended limit after it arrived, also when the last call was longer ago or just before", async (t) => {
  for (const delay of [50, 700]) {
    const bridge = await setUp(t, { unattended_ttl: 0.5 });
    const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: `[late-perm:${delay}]` });
    await bridge.waitForStatus(session_id, "waiting_permission");
    const { ms } = await timed(() => bridge.waitForStatus(session_id, "idle"));
    assert.ok(ms > 380 && ms < 1500, `cancelled after ${ms} ms with a delay of ${delay} ms`);
    await waitFor(() => readLines(bridge.env.FAKE_ACP_ORDER_LOG).includes("response:string:1:cancelled"), "the cancelled answer");
  }
});

// ---- Limits of a turn ----

test("a turn without contact is cancelled, and a later answer says why", async (t) => {
  const bridge = await setUp(t, { unattended_ttl: 0.3 });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[perm]" });
  const checker = setInterval(() => bridge.session(session_id).catch(() => {}), 50); // status is not contact
  await bridge.waitForStatus(session_id, "cancelled").finally(() => clearInterval(checker));
  const after = await bridge.run({ session_id });
  assert.equal(after.end_reason, "unattended");
  const late = await bridge.refused("reply", { session_id, request_id: "1", decision: "allow" });
  assert.equal(late.code, "INVALID_STATE");
  assert.match(late.message, /without contact/);
  assert.match(late.action, /Send a new prompt/);
  const writer = await bridge.run({ cwd: bridge.cwd, prompt: "another writer" });
  assert.equal(writer.status, "idle");
  assert.equal((await bridge.run({ session_id, prompt: "go on" })).status, "idle");
});

test("polling keeps a turn alive past the unattended limit", async (t) => {
  const bridge = await setUp(t, { unattended_ttl: 0.3 });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:1200]", timeout_seconds: 0 });
  let result;
  do result = await bridge.run({ session_id, timeout_seconds: 0.15 });
  while (result.status === "running" || result.status === "starting");
  assert.equal(result.status, "idle");
});

test("a turn ends after max_turn_seconds, and waiting for an answer does not count", async (t) => {
  const bridge = await setUp(t);
  const { value: limited, ms } = await timed(() => bridge.run({ cwd: bridge.cwd, prompt: "[slow:5000]", max_turn_seconds: 0.3 }));
  assert.equal(limited.status, "cancelled");
  assert.equal(limited.end_reason, "max_turn");
  assert.ok(ms < 2500);

  const asked = await bridge.run({ cwd: bridge.cwd2, prompt: "[perm]", max_turn_seconds: 0.6 });
  assert.equal(asked.status, "waiting_permission");
  await sleep(800);
  const answered = await bridge.call("reply", { session_id: asked.session_id, request_id: "1", decision: "allow" });
  assert.equal(answered.status, "idle");
  assert.equal(answered.end_reason, null);
});

test("a turn ended by a limit keeps cancelled and its end_reason when the child exits", async (t) => {
  const bridge = await setUp(t, { faults: { ignore_cancel: true } });
  const run = bridge.run({ cwd: bridge.cwd, prompt: "[slow:5000]", max_turn_seconds: 0.2 });
  const { session_id } = await waitFor(async () => (await bridge.call("status")).sessions.find((s) => s.status === "cancelling"), "the limit");
  process.kill(bridge.children()[0], "SIGKILL");
  const result = await run;
  assert.equal(result.status, "cancelled");
  assert.equal(result.end_reason, "max_turn");
  assert.equal(result.error, null);
  assert.equal((await bridge.session(session_id)).status, "cancelled");
});

// ---- Steer ----

test("a steer keeps the turn, its text and its start", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[steer-target]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const before = readSessionState(session_id, { env: bridge.env }).turn_start_cursor;
  const steered = await bridge.run({ session_id, prompt: "pivot", steer: true });
  assert.equal(steered.status, "idle");
  assert.equal(steered.response_text, "Command finished. Steered: pivot");
  assert.equal(readSessionState(session_id, { env: bridge.env }).turn_start_cursor, before);
  assert.equal(steered.prompt_sent, true);
});

test("refused steer keeps the original turn, its requests and the lock", async (t) => {
  const bridge = await setUp(t, { coalesceMs: 300 });
  const id = await bridge.warm();
  // The request arrives while the steer is on its way, so agy refuses the steer with -32603.
  bridge.setFaults({ delay_ms: { "session/prompt": 150 } });
  await bridge.run({ session_id: id, prompt: "[perm:make deploy]", timeout_seconds: 0 });
  await bridge.waitForStatus(id, "running");
  const error = await bridge.refused("run", { session_id: id, prompt: "illegal", steer: true });
  assert.equal(error.code, "STEER_WHILE_PENDING");
  assert.equal(error.details.rpc_code, -32603);
  bridge.setFaults({});
  const status = await bridge.call("status", { session_id: id });
  assert.equal(status.session.status, "waiting_permission");
  assert.deepEqual(status.session.pending_requests.map(({ command }) => command), ["make deploy"]);
  assert.deepEqual(status.leases.map(({ session_id }) => session_id), [id]);
  const done = await bridge.call("reply", { session_id: id, request_id: "1", decision: "allow" });
  assert.equal(done.status, "idle");
  assert.match(done.response_text, /Executed: make deploy/);
});

test("two steers at once that agy refuses are both reported, and the turn goes on", async (t) => {
  const bridge = await setUp(t, { faults: { error: { "session/prompt": { code: -32000, message: "refused", skip: 1 } } } });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:900]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const steers = ["one", "two"].map((prompt) => bridge.refused("run", { session_id, prompt, steer: true, timeout_seconds: 4 }));
  for (const error of await Promise.all(steers)) assert.equal(error.code, "STEER_WHILE_PENDING");
  const last = await bridge.run({ session_id });
  assert.equal(last.status, "idle");
  assert.match(last.response_text, /Slow command finished/);
});

test("a steer that agy refuses after the older prompt has ended gives the kept result", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[steer-target]", timeout_seconds: 0 });
  await waitFor(() => bridge.events(session_id).some(({ type }) => type === "tool_call"), "the command");
  bridge.setFaults({ error: { "session/prompt": { code: -32603, message: "too late", after_ms: 20 } } });
  const error = await bridge.refused("run", { session_id, prompt: "x", steer: true });
  assert.equal(error.code, "STEER_WHILE_PENDING");
  assert.equal(error.details.status, "idle", "the final status of the turn");
  assert.deepEqual(error.details.pending_request_ids, []);
  assert.equal((await bridge.session(session_id)).status, "idle");
});

test("a steered prompt that fails after it has written text sets error with prompt_error and leaves no child", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[steer-target]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  bridge.setFaults({ error: { "session/prompt": { code: -32000, message: "overloaded", after_ms: 150 } } });
  const result = await bridge.run({ session_id, prompt: "x", steer: true });
  assert.equal(result.status, "error");
  assert.equal(result.end_reason, "prompt_error");
  assert.match(result.response_text, /Steered: x/);
  assert.deepEqual(bridge.children(), []);
});

/** A running turn whose next steer waits for `agy usage`, which hangs. */
async function steerWaitsForQuota(t, options = {}) {
  const quota = { hangs: false, calls: 0, release: Promise.withResolvers() };
  const usage = { fetched_at: new Date().toISOString(), stale: false, groups: [] };
  const createQuotaReader = () => ({
    peek: () => usage,
    async get() {
      quota.calls += 1;
      if (quota.hangs) return quota.release.promise;
      return { usage, known: true, error: null };
    }
  });
  const bridge = await setUp(t, { ...options, deps: { preflight: { createQuotaReader } } });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:1500]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  quota.hangs = true;
  return { bridge, session_id, quota, usage };
}

test("a steer that waits for a slow agy usage is never sent after its turn was cancelled and another turn has started", async (t) => {
  const { bridge, session_id, quota, usage } = await steerWaitsForQuota(t);
  const steer = await bridge.run({ session_id, prompt: "OLD STEER", steer: true, timeout_seconds: 0 });
  assert.equal(steer.status, "running");
  assert.ok(steer.warnings.some((w) => w.startsWith("steer_not_sent_yet:")));
  await bridge.call("cancel", { session_id });
  quota.hangs = false;
  await bridge.run({ session_id, prompt: "[slow:300]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  quota.release.resolve({ usage, known: true, error: null });
  assert.equal((await bridge.run({ session_id })).status, "idle");
  assert.equal(bridge.prompts().includes("OLD STEER"), false);
});

test("a waiting steer call returns cancelled with its turn, and INVALID_STATE when the turn ended by itself", async (t) => {
  const cancelled = await steerWaitsForQuota(t);
  const { calls } = cancelled.quota;
  const steer = cancelled.bridge.run({ session_id: cancelled.session_id, prompt: "x", steer: true });
  await waitFor(() => cancelled.quota.calls > calls, "the quota check of the steer");
  await cancelled.bridge.call("cancel", { session_id: cancelled.session_id });
  assert.equal((await steer).status, "cancelled");

  const ended = await steerWaitsForQuota(t);
  const error = await ended.bridge.refused("run", { session_id: ended.session_id, prompt: "x", steer: true });
  assert.equal(error.code, "INVALID_STATE");
  assert.equal(error.details.status, "idle");
});

test("a steer dropped after its call returned writes an error event and polls warn steer_not_sent", async (t) => {
  const { bridge, session_id, quota, usage } = await steerWaitsForQuota(t);
  await bridge.run({ session_id, prompt: "LOST", steer: true, timeout_seconds: 0 });
  const empty = { name: "Gemini Models", models: ["Gemini 4 Neon"], buckets: [{ id: "g", window: "5h", remaining_fraction: 0 }] };
  quota.release.resolve({ usage: { ...usage, groups: [empty] }, known: true, error: null });
  quota.hangs = false;
  const poll = await bridge.run({ session_id });
  assert.equal(poll.status, "idle");
  assert.match(poll.response_text, /Slow command finished/);
  for (const result of [poll, await bridge.run({ session_id })]) {
    assert.ok(result.warnings.some((w) => /^steer_not_sent: .*Quota exhausted/.test(w)));
  }
  assert.ok(bridge.events(session_id).some(({ type, data }) => type === "error" && data.code === "QUOTA_EXHAUSTED"));
  assert.equal(bridge.prompts().includes("LOST"), false);
  const next = await bridge.run({ session_id, prompt: "next" });
  assert.equal(next.warnings.some((w) => w.startsWith("steer_not_sent:")), false);
});

test("a waiting steer does not change prompt_sent or the running text", async (t) => {
  const { bridge, session_id, quota, usage } = await steerWaitsForQuota(t);
  const before = await bridge.run({ session_id, timeout_seconds: 0 });
  await bridge.run({ session_id, prompt: "x", steer: true, timeout_seconds: 0 });
  const during = await bridge.run({ session_id, timeout_seconds: 0 });
  assert.equal(during.prompt_sent, true);
  assert.equal(during.response_text, before.response_text);
  assert.equal(during.warnings.some((w) => w.startsWith("prompt_not_sent:")), false);
  quota.release.resolve({ usage, known: true, error: null });
  const done = await bridge.run({ session_id });
  assert.match(done.response_text, /Steered: x/);
});

// ---- Results ----

test("events has no text or thought entries", async (t) => {
  const bridge = await setUp(t);
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hello", cursor: 0 });
  const types = new Set(result.events.map(({ type }) => type));
  assert.equal(types.has("text") || types.has("thought"), false);
  const logged = new Set(bridge.events(result.session_id).map(({ type }) => type));
  assert.ok(logged.has("text") && logged.has("thought"));
});

test("a poll without cursor starts at the current turn", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  await bridge.run({ session_id: id, prompt: "[perm:echo TWO]" });
  const second = await bridge.call("reply", { session_id: id, request_id: "1", decision: "allow" });
  await bridge.run({ session_id: id, prompt: "three" });
  const poll = await bridge.run({ session_id: id });
  assert.equal(poll.response_text, "OK: three");
  assert.ok(poll.events.every(({ seq }) => seq > second.cursor));
  const all = await bridge.run({ session_id: id, cursor: 0 });
  assert.ok(all.events.some(({ type }) => type === "permission_requested"), "an older cursor reads the log");
  assert.equal(all.response_text, "OK: three");
});

test("a result of a 2 MB turn is at most 45,000 bytes and keeps the end of the answer", async (t) => {
  const bridge = await setUp(t);
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "[chunks:2000:1000]" });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 45_000);
  assert.equal(result.status, "idle");
  assert.equal(result.truncated, true);
  assert.match(result.response_text, /1999 x+$/);
  assert.equal(fs.existsSync(result.events_path), true);
});

test("the answer is the same after a daemon restart", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm({ prompt: "first answer" });
  const call = await bridge.restart();
  const poll = await call("run", { session_id: id });
  assert.equal(poll.status, "sleeping");
  assert.equal(poll.response_text, "OK: first answer");
  assert.equal(poll.stop_reason, "end_turn");
});

test("status lists 20 sessions and the total", async (t) => {
  const bridge = await setUp(t);
  for (let i = 0; i < 25; i += 1) {
    const updated_at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    createSessionState({ session_id: `s-${i}`, cwd: bridge.cwd, status: "sleeping", updated_at }, { env: bridge.env });
  }
  const { sessions, sessions_total } = await bridge.call("status");
  assert.equal(sessions_total, 25);
  assert.deepEqual(sessions.map(({ session_id }) => session_id), Array.from({ length: 20 }, (_, i) => `s-${24 - i}`));
  assert.equal((await bridge.call("status", { cwd: bridge.cwd2 })).sessions_total, 0);
  assert.equal((await bridge.call("status", { cwd: bridge.cwd })).sessions_total, 25);
});

test("U+2028 and U+2029 in a prompt and in an answer arrive unchanged", async (t) => {
  const bridge = await setUp(t, { listens: true, faults: { raw_separators: true } });
  const prompt = "[ls] one\u2028two\u2029three";
  const result = await callDaemonRpc("run", { cwd: bridge.cwd, prompt, timeout_seconds: 5 }, { env: bridge.env, autoStart: false });
  assert.deepEqual(bridge.prompts(), [prompt]);
  assert.equal(result.response_text, `OK: ${prompt} a\u2028b\u2029c`);
});

// ---- Quota ----

test("quota is checked for a named model before a conversation exists", async (t) => {
  const bridge = await setUp(t, { env: { FAKE_ACP_QUOTA_ZERO: "1" } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi", model: GEMINI });
  assert.equal(error.code, "QUOTA_EXHAUSTED");
  assert.equal(error.details.group, "Gemini Models");
  assert.equal(error.details.reset_time, "2026-12-11T07:00:00Z");
  assert.equal(bridge.sent.length, 0, "no agy acp was started");
  assert.equal((await bridge.run({ cwd: bridge.cwd, prompt: "hi", model: CLAUDE })).status, "idle");
});

test("with no model named, quota is checked for the model agy reports, and an empty conversation is deleted when that quota is used up", async (t) => {
  const bridge = await setUp(t, { env: { FAKE_ACP_QUOTA_ZERO: "1" } });
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" });
  assert.equal(error.code, "QUOTA_EXHAUSTED");
  assert.equal(error.details.group, "Gemini Models");
  assert.ok(bridge.sentNames().includes("sessionNew"));
  assert.deepEqual(bridge.prompts(), []);
  assert.equal(bridge.cleaned().length, 1);

  const claude = await setUp(t, { env: { FAKE_ACP_3P_QUOTA_ZERO: "1" } });
  assert.equal((await claude.run({ cwd: claude.cwd, prompt: "hi" })).status, "idle", "the other group does not matter");
});

test("an unreadable quota is a warning, and a missing sign-in an error", async (t) => {
  const offline = { error: { usage: { exit_code: 1, stderr: "Post https://oauth2.googleapis.com/token: dial tcp: no such host" } } };
  const bridge = await setUp(t, { faults: offline });
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  assert.equal(result.status, "idle");
  assert.ok(result.warnings.some((w) => w.startsWith("quota_unknown:")));
  await bridge.run({ session_id: result.session_id, prompt: "again" });
  assert.equal(bridge.commands().filter((name) => name === "usage").length, 1, "a failed read is not repeated");

  const signedOut = await setUp(t, { env: { FAKE_ACP_USAGE_FAIL: "1" } });
  const error = await signedOut.refused("run", { cwd: signedOut.cwd, prompt: "hi" });
  assert.equal(error.code, "AGY_AUTH_REQUIRED");
  assert.match(error.action, /sign in/);
  assert.equal((await signedOut.call("status")).sessions_total, 0);
});

test("the startup limit stands still while quota is read", async (t) => {
  const bridge = await setUp(t, { startup_timeout: 0.6, faults: { delay_ms: { usage: 900 } } });
  const result = await bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  assert.equal(result.status, "idle");
});

test("cancel and plain status do not wait for a slow agy usage", async (t) => {
  const bridge = await setUp(t, { faults: { delay_ms: { usage: 1500 } } });
  const slow = bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  await bridge.waitForCommand("usage");
  const status = await timed(() => bridge.call("status"));
  const { session_id } = status.value.sessions[0];
  const cancel = await timed(() => bridge.call("cancel", { session_id }));
  assert.ok(status.ms < 500, `status took ${status.ms} ms`);
  assert.ok(cancel.ms < 1000, `cancel took ${cancel.ms} ms`);
  assert.equal((await slow).status, "cancelled");
});

test("status with refresh_quota reads the quota again", async (t) => {
  const bridge = await setUp(t);
  await bridge.warm();
  const before = bridge.commands().filter((name) => name === "usage").length;
  await bridge.call("status");
  assert.equal(bridge.commands().filter((name) => name === "usage").length, before);
  assert.equal((await bridge.call("status", { refresh_quota: true })).quota.stale, false);
  assert.equal(bridge.commands().filter((name) => name === "usage").length, before + 1);
});

// ---- Capabilities ----

test("status on a new daemon returns the saved models marked cached", async (t) => {
  const bridge = await setUp(t);
  await bridge.warm();
  const live = await bridge.call("status");
  assert.equal(live.capabilities.source, "live");
  assert.equal(live.capabilities.agy_version, "1.5.28");
  const call = await bridge.restart();
  const cached = await call("status", { skills_query: "jira" });
  assert.equal(cached.capabilities.source, "cached");
  assert.equal(cached.capabilities.agy_version, "1.5.28");
  assert.ok(cached.capabilities.fetched_at);
  assert.deepEqual(cached.models, live.models);
  assert.equal(cached.matching_skills.length, 1);
});

test("status without saved models returns models null and a note", async (t) => {
  const bridge = await setUp(t);
  const status = await bridge.call("status", { skills_query: "jira" });
  assert.deepEqual(status.capabilities, { source: "none", fetched_at: null, agy_version: null });
  for (const field of ["models", "modes", "config_options", "available_commands", "user_skills_count", "matching_skills", "tier"]) {
    assert.equal(status[field], null, field);
  }
  assert.match(status.warnings[0], /^capabilities_unknown: .*first session/);
});

// ---- Write lock ----

test("the checkout is held only while a write turn is active", async (t) => {
  const bridge = await setUp(t);
  const repo = makeTempGitRepo();
  const worktree = path.join(bridge.tmp, "wt");
  git(repo, ["worktree", "add", "-q", "-b", "other", worktree]);
  fs.mkdirSync(path.join(repo, "sub"));
  t.after(() => rmrf(repo));
  const idle = await bridge.warm({ cwd: repo });
  const { session_id: holder } = await bridge.run({ cwd: path.join(repo, "sub"), prompt: "[slow:5000]", timeout_seconds: 0 });
  const { leases } = await bridge.call("status");
  assert.deepEqual(leases.map(({ checkout_root, session_id }) => [checkout_root, session_id]), [[repo, holder]]);
  assert.ok(leases[0].acquired_at);

  const { value: conflict, ms } = await timed(() => bridge.refused("run", { session_id: idle, prompt: "x" }));
  assert.equal(conflict.code, "WRITE_LEASE_CONFLICT");
  assert.equal(conflict.retryable, true);
  assert.deepEqual(conflict.details.holders, leases);
  assert.ok(ms < 500);
  const extra = await bridge.refused("run", { cwd: bridge.cwd, additional_directories: [repo], prompt: "x" });
  assert.equal(extra.details.holder_session_id, holder);
  assert.equal((await bridge.run({ cwd: worktree, prompt: "elsewhere" })).status, "idle", "another worktree is another checkout");
  assert.equal((await bridge.run({ cwd: repo, prompt: "read", mode: "default" })).status, "idle");

  const forced = await bridge.run({ session_id: idle, prompt: "[slow:5000]", force: true, timeout_seconds: 0 });
  assert.equal((await bridge.call("status")).leases.length, 2);
  await bridge.call("cancel", { session_id: holder });
  assert.equal((await bridge.refused("run", { cwd: repo, prompt: "third" })).code, "WRITE_LEASE_CONFLICT", "until both turns have ended");
  await bridge.call("cancel", { session_id: forced.session_id });
  assert.equal((await bridge.run({ cwd: repo, prompt: "third" })).status, "idle");
  assert.equal(fs.existsSync(path.join(bridge.env.ANTIGRAVITY_BRIDGE_STATE, "leases")), false);
});

test("an idle default session that switches to accept-edits is refused by a writer and keeps its mode", async (t) => {
  const bridge = await setUp(t);
  const reader = await bridge.warm({ mode: "default" });
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:5000]", timeout_seconds: 0 });
  const error = await bridge.refused("run", { session_id: reader, prompt: "x", mode: "accept-edits" });
  assert.equal(error.details.holder_session_id, session_id);
  const after = await bridge.session(reader);
  assert.equal(after.config.mode, "default");
  assert.equal(after.status, "idle");
  assert.equal(after.prompt_sent, true, "a refusal changes nothing");
});

// ---- Background commands ----

test("a background command of an earlier turn is listed while a new turn runs", async (t) => {
  const bridge = await setUp(t);
  const first = await bridge.run({ cwd: bridge.cwd, prompt: "[bg-child:200]" });
  assert.equal(first.status, "idle");
  assert.deepEqual(first.background_commands.map(({ command }) => command), ["sleep 600"]);
  const { session_id } = first;
  const running = await bridge.run({ session_id, prompt: "[slow:300]", timeout_seconds: 0 });
  assert.equal(running.background_commands.length, 1);
  assert.equal((await bridge.run({ session_id })).background_commands.length, 1, "also after the next turn");
  assert.equal((await bridge.call("_ping")).busy, true);
  assert.equal((await bridge.call("_ping")).active_turns, 0);

  const closed = await bridge.call("cancel", { session_id, close: true });
  assert.deepEqual(closed.stopped_commands.map(({ command }) => command), ["sleep 600"]);
  assert.equal(processState(closed.stopped_commands[0].pid), "dead");
});

test("a command that sleep has stopped is reported once", async (t) => {
  const bridge = await setUp(t);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[bg-child:200]", idle_ttl_seconds: 0.2 });
  await bridge.waitForStatus(session_id, "sleeping");
  assert.equal((await bridge.session(session_id)).stopped_commands.length, 1, "status does not clear it");
  const first = await bridge.run({ session_id });
  assert.deepEqual(first.stopped_commands.map(({ command }) => command), ["sleep 600"]);
  assert.deepEqual(first.background_commands, []);
  assert.deepEqual((await bridge.run({ session_id })).stopped_commands, []);
});

// ---- Environment, versions and state folder ----

test("a session starts agy from the PATH of its own caller", async (t) => {
  const bridge = await setUp(t);
  const bin = path.join(bridge.tmp, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(FAKE_ACP, path.join(bin, "agy"));
  const { AGY_BRIDGE_AGY_BIN, ...callerEnv } = bridge.env;
  const daemonEnv = { ...callerEnv, PATH: path.dirname(process.execPath).concat(":/usr/bin:/bin"), SSH_AUTH_SOCK: "/daemon" };
  const daemon = createDaemon({ env: daemonEnv });
  t.after(() => daemon.stop());
  const run = (client) => daemon.handleRpc({ id: "x", method: "run", params: { cwd: bridge.cwd, prompt: "hi" }, client });
  const isAgyElsewhere = daemonEnv.PATH.split(":").some((dir) => fs.existsSync(path.join(dir, "agy")));
  if (!isAgyElsewhere) await assert.rejects(run(undefined), { code: "AGY_NOT_FOUND" });
  const result = await run({ env: { ...daemonEnv, PATH: `${bin}:${daemonEnv.PATH}`, SSH_AUTH_SOCK: "/caller" } });
  assert.equal(result.status, "idle");
  const started = readLines(bridge.env.FAKE_ACP_RECORD_FILE).map((line) => JSON.parse(line));
  assert.ok(started.every(({ PATH }) => PATH.startsWith(bin)));
});

test("the caller's environment is not in state files or logs", async (t) => {
  const home = makeHome(t, { MARKER: "abc123-secret" });
  const daemonEnv = { ...home.env };
  delete daemonEnv.MARKER;
  const pids = [];
  t.after(async () => {
    for (const pid of pids) if (processState(pid) !== "dead") process.kill(pid, "SIGKILL");
    await waitFor(() => home.children().length === 0, "the children to exit");
    rmrf(home.tmp);
  });
  const { daemon } = await connectOrSpawnDaemon({ env: daemonEnv });
  pids.push(daemon.pid);
  const options = { env: home.env, autoStart: false };
  const result = await callDaemonRpc("run", { cwd: home.cwd, prompt: "[crash]", idle_ttl_seconds: 0 }, options);
  assert.equal(result.status, "error");
  await callDaemonRpc("run", { session_id: result.session_id, prompt: "hi" }, options);
  await callDaemonRpc("run", { cwd: home.cwd, prompt: "hi", model: "typo" }, options).catch((error) => {
    assert.doesNotMatch(JSON.stringify(error), /abc123/);
  });
  await callDaemonRpc("_shutdown", { reason: "manual" }, options);
  await waitFor(() => processState(daemon.pid) === "dead", "the daemon to exit");
  const started = readLines(home.env.FAKE_ACP_RECORD_FILE).map((line) => JSON.parse(line));
  assert.ok(started.some(({ env_keys }) => env_keys.includes("MARKER")), "agy got it");
  const files = [home.env.ANTIGRAVITY_BRIDGE_STATE, home.env.AGY_BRIDGE_SOCKET_DIR]
    .flatMap((dir) => fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name)))
    .filter((file) => fs.statSync(file).isFile());
  assert.ok(files.length > 3);
  for (const file of files) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /abc123/, file);
});

test("a caller with another state folder gets STATE_DIR_MISMATCH", async (t) => {
  const bridge = await setUp(t);
  const other = path.join(bridge.tmp, "other");
  const error = await bridge.refused("run", { cwd: bridge.cwd, prompt: "hi" }, { state_root: other });
  assert.equal(error.code, "STATE_DIR_MISMATCH");
  assert.equal(error.details.client_state_root, other);
  assert.equal(error.details.daemon_state_root, bridge.env.ANTIGRAVITY_BRIDGE_STATE);
  assert.deepEqual(bridge.commands(), []);
  const same = await bridge.call("status", {}, { state_root: `${bridge.env.ANTIGRAVITY_BRIDGE_STATE}/` });
  assert.equal(same.sessions_total, 0);
});

test("_ping describes the daemon, and a newer client makes an upgrade pending", async (t) => {
  const bridge = await setUp(t, { bridgeVersion: "0.2.0" });
  const ping = (version) => bridge.call("_ping", {}, { version });
  assert.deepEqual(await ping("0.1.0"), {
    pid: process.pid,
    bridge_version: "0.2.0",
    socket_protocol: 1,
    state_root: bridge.env.ANTIGRAVITY_BRIDGE_STATE,
    active_turns: 0,
    busy: false,
    daemon_upgrade_pending: false
  });
  assert.equal((await ping("0.2.1")).daemon_upgrade_pending, true);
  assert.equal((await ping("0.1.0")).daemon_upgrade_pending, true);
  assert.deepEqual(Object.keys(bridge.daemon.getStatus()).sort(), [
    "active_turns", "bridge_version", "busy", "daemon_upgrade_pending", "pid", "socket_path", "socket_protocol", "started_at", "state_root"
  ]);
});

test("a busy daemon refuses to stop: a start, a turn, a request outside a turn, a background command", async (t) => {
  const bridge = await setUp(t, { faults: { delay_ms: { initialize: 200 } } });
  const refuses = async (activeTurns) => {
    assert.deepEqual(await bridge.call("_shutdown", { reason: "upgrade" }), { shutting_down: false, active_turns: activeTurns, busy: true });
  };
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[late-perm:20]", timeout_seconds: 0 });
  await refuses(1);
  await bridge.run({ session_id });
  await bridge.waitForStatus(session_id, "waiting_permission");
  await refuses(0);
  await bridge.call("reply", { session_id, request_id: "1", decision: "allow" });
  await bridge.run({ session_id, prompt: "[bg-child:200]" });
  await refuses(0);
  assert.equal((await bridge.call("_ping")).busy, true);
  await bridge.call("cancel", { session_id, close: true });
  assert.equal((await bridge.call("_ping")).busy, false);
});

// ---- Stopping ----

test("a restart request while a run waits for its folder check is refused, and the run gets its turn", async (t) => {
  const lookup = Promise.withResolvers();
  const bridge = await setUp(t, { deps: { checkouts: { resolveCanonicalCheckout: () => lookup.promise } } });
  const run = bridge.run({ cwd: bridge.cwd, prompt: "hi" });
  const answer = await bridge.call("_shutdown", { reason: "upgrade" });
  assert.equal(answer.shutting_down, false);
  assert.equal(answer.busy, true);
  lookup.resolve({ checkoutRoot: bridge.cwd, isGitRepo: false });
  assert.equal((await run).status, "idle");
});

test("a run that a stopping daemon has not given a turn gets DAEMON_STOPPING and starts no child", async (t) => {
  const lookup = Promise.withResolvers();
  const bridge = await setUp(t, { listens: true, deps: { checkouts: { resolveCanonicalCheckout: () => lookup.promise } } });
  const connection = await connect(t, bridge);
  const run = connection.send("run", { cwd: bridge.cwd, prompt: "hi" });
  await waitFor(async () => (await bridge.call("_ping")).busy, "the run to arrive");
  const stopped = bridge.daemon.stop();
  const answer = await run.answer;
  assert.equal(answer.error.code, "DAEMON_STOPPING");
  assert.equal(answer.error.retryable, true);
  assert.equal(answer.error.details.pid, process.pid);
  lookup.resolve({ checkoutRoot: bridge.cwd, isGitRepo: false });
  await stopped;
  assert.deepEqual(bridge.commands(), []);
  assert.equal((await bridge.refused("status", {})).code, "DAEMON_STOPPING");
  assert.equal((await bridge.call("_ping")).pid, process.pid);
});

test("a daemon that is stopped ends its turns as daemon_restarted, and waiting calls get that", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const warm = await bridge.warm({ cwd: bridge.cwd2 });
  const connection = await connect(t, bridge);
  const running = connection.send("run", { cwd: bridge.cwd, prompt: "[slow:5000]" });
  await waitFor(() => bridge.prompts().length === 2, "the prompt");
  bridge.setFaults({ hang: ["session/set_config_option"] });
  const starting = connection.send("run", { cwd: bridge.cwd, prompt: "NEVER", mode: "default", model: GEMINI });
  await bridge.waitForCall("setConfigOption", 3);
  const socketPath = bridge.daemon.getSocketPath();
  const { ms } = await timed(() => bridge.daemon.stop());
  assert.ok(ms < 4000, `stopped after ${ms} ms`);

  const cut = (await running.answer).result;
  assert.equal(cut.status, "error");
  assert.equal(cut.end_reason, "daemon_restarted");
  assert.equal(cut.prompt_sent, true);
  assert.ok(cut.warnings.some((w) => w.startsWith("last_turn_interrupted:")));
  const unsent = (await starting.answer).result;
  assert.equal(unsent.status, "error");
  assert.equal(unsent.end_reason, "daemon_restarted");
  assert.equal(unsent.prompt_sent, false);
  assert.doesNotMatch(JSON.stringify([unsent.warnings, unsent.error]), /files may/i);
  assert.equal(bridge.cleaned().length, 1, "the unused conversation is deleted");
  assert.equal(readSessionState(unsent.session_id, { env: bridge.env }).conversation_id, null);
  assert.equal(readSessionState(warm, { env: bridge.env }).status, "sleeping");
  assert.deepEqual(bridge.children(), []);
  assert.equal(fs.existsSync(socketPath), false);
  assert.equal(readDaemonMeta({ env: bridge.env }), null);
});

test("a stop during a warm start with an open late request answers the run with error", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm({ prompt: "[late-perm:300]" });
  bridge.setFaults({ hang: ["session/set_config_option"] });
  const run = bridge.run({ session_id: id, prompt: "NEVER", model: GEMINI });
  await waitFor(() => bridge.events(id).some(({ type }) => type === "permission_requested"), "the late request");
  await bridge.daemon.stop();
  const { status, end_reason, pending_requests } = await run;
  assert.deepEqual({ status, end_reason, pending_requests }, { status: "error", end_reason: "daemon_restarted", pending_requests: [] });
});

test("a daemon with two silent children stops within 10 seconds", async (t) => {
  const bridge = await setUp(t, { closeGraceMs: undefined, cancelSettleMs: undefined });
  await bridge.warm();
  const { session_id } = await bridge.run({ cwd: bridge.cwd2, prompt: "[slow:9000]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  bridge.setFaults({ hang: ["session/close"], ignore_cancel: true, ignore_eof: true });
  const { ms } = await timed(() => bridge.daemon.stop());
  assert.ok(ms < 8000, `stopped after ${ms} ms`);
  assert.deepEqual(bridge.children(), []);
});

// ---- Socket and housekeeping ----

test("the socket and its folder are private, and a daemon without work exits when the socket is gone", async (t) => {
  const reasons = [];
  const bridge = await setUp(t, { listens: true, housekeepingIntervalMs: 40, onStopped: ({ reason }) => reasons.push(reason) });
  const socketPath = bridge.daemon.getSocketPath();
  assert.equal(fs.lstatSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  assert.equal(fs.lstatSync(socketPath).mode & 0o777, 0o600);
  const meta = readDaemonMeta({ env: bridge.env });
  assert.equal(meta.pid, process.pid);
  assert.equal(meta.socket_protocol, 1);
  assert.equal(meta.socket_ino, fs.statSync(socketPath).ino);
  fs.rmSync(socketPath);
  await waitFor(() => reasons.length === 1, "the daemon to stop");
  assert.deepEqual(reasons, ["socket_lost"]);
});

test("a busy daemon whose socket is gone listens on the same path again", async (t) => {
  const bridge = await setUp(t, { listens: true, housekeepingIntervalMs: 40 });
  const socketPath = bridge.daemon.getSocketPath();
  const early = await connect(t, bridge);
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:800]", timeout_seconds: 0 });
  const openPoll = early.send("run", { session_id });
  fs.rmSync(path.dirname(socketPath), { recursive: true });
  await waitFor(() => fs.existsSync(socketPath), "the socket to come back");
  await waitFor(() => readDaemonMeta({ env: bridge.env })?.socket_ino === fs.statSync(socketPath).ino, "daemon.json");
  assert.equal(fs.lstatSync(socketPath).mode & 0o777, 0o600);
  const late = await connect(t, bridge);
  assert.equal((await late.send("run", { session_id }).answer).result.status, "idle", "the same turn");
  assert.equal((await openPoll.answer).result.status, "idle", "open connections stay");
});

test("housekeeping updates the times of daemon.sock, daemon.json and daemon.log and writes a missing daemon.json again", async (t) => {
  const bridge = await setUp(t, { listens: true, housekeepingIntervalMs: 40 });
  const files = ["daemon.sock", "daemon.json", "daemon.log"].map((name) => path.join(bridge.env.AGY_BRIDGE_SOCKET_DIR, name));
  fs.writeFileSync(files[2], "");
  const old = new Date("2020-01-01");
  for (const file of files) fs.utimesSync(file, old, old);
  await waitFor(() => files.every((file) => fs.statSync(file).mtimeMs > old.getTime() && fs.statSync(file).atimeMs > old.getTime()), "new times");
  fs.rmSync(files[1]);
  await waitFor(() => readDaemonMeta({ env: bridge.env })?.pid === process.pid, "a new daemon.json");
});

test("a daemon does not take the socket path back from another live daemon", async (t) => {
  const stops = [];
  const bridge = await setUp(t, { listens: true, housekeepingIntervalMs: 40, onStopped: (info) => stops.push(info) });
  const socketPath = bridge.daemon.getSocketPath();
  const { session_id } = await bridge.run({ cwd: bridge.cwd, prompt: "[slow:400]", timeout_seconds: 0 });
  await bridge.waitForStatus(session_id, "running");
  const other = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => other.kill("SIGKILL"));
  const meta = { pid: other.pid, start: processStartTime(other.pid), bridge_version: "9.9.9" };
  fs.rmSync(socketPath);
  fs.writeFileSync(socketPath, "the other daemon's socket");
  fs.writeFileSync(path.join(path.dirname(socketPath), "daemon.json"), JSON.stringify(meta));
  assert.equal((await bridge.run({ session_id })).status, "idle", "it finishes its turn");
  await waitFor(() => stops.length === 1, "the daemon to exit");
  assert.equal(stops[0].socketForeign, true);
  assert.equal(fs.readFileSync(socketPath, "utf8"), "the other daemon's socket");
  assert.deepEqual(readDaemonMeta({ env: bridge.env }), meta);
});

test("a second daemon exits and touches nothing while the first lives", async (t) => {
  const home = makeHome(t);
  t.after(() => rmrf(home.tmp));
  const other = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => other.kill("SIGKILL"));
  const meta = { pid: other.pid, start: processStartTime(other.pid) };
  fs.writeFileSync(path.join(home.env.AGY_BRIDGE_SOCKET_DIR, "daemon.json"), JSON.stringify(meta));
  const daemon = createDaemon({ env: home.env });
  await assert.rejects(daemon.start(), { code: "DAEMON_UNAVAILABLE" });
  assert.deepEqual(readDaemonMeta({ env: home.env }), meta);
  assert.equal(fs.existsSync(daemon.getSocketPath()), false);
});

test("a line that is not JSON is answered with id null", async (t) => {
  const bridge = await setUp(t, { listens: true });
  const { socket } = await connect(t, bridge);
  const answer = new Promise((resolve) => socket.once("data", (chunk) => resolve(JSON.parse(chunk))));
  socket.write("{broken\n");
  const { id, ok, error } = await answer;
  assert.deepEqual([id, ok, error.code], [null, false, "INVALID_PARAMS"]);
});

// ---- Recovery and old state ----

test("a daemon that died during a turn: the next one stops the old child and reports it", async (t) => {
  const home = makeHome(t);
  const pids = [];
  t.after(async () => {
    for (const pid of pids) if (processState(pid) !== "dead") process.kill(pid, "SIGKILL");
    rmrf(home.tmp);
  });
  home.setFaults({ ignore_eof: true });
  const options = { env: home.env };
  const running = await callDaemonRpc("run", { cwd: home.cwd, prompt: "[slow:9000] [spawn-child]", timeout_seconds: 0 }, options);
  const idle = await callDaemonRpc("run", { cwd: home.cwd2, prompt: "hi" }, options);
  const { daemon } = await callDaemonRpc("status", {}, options);
  pids.push(daemon.pid);
  const command = await waitFor(() => Number(readLines(home.env.FAKE_ACP_CHILD_PID_FILE)[0]), "the command");
  const recorded = path.join(home.env.ANTIGRAVITY_BRIDGE_STATE, "sessions", running.session_id, "descendants.json");
  await waitFor(() => fs.existsSync(recorded) && fs.readFileSync(recorded, "utf8").includes(String(command)), "its record");
  process.kill(daemon.pid, "SIGKILL");
  await waitFor(() => processState(daemon.pid) === "dead", "the daemon to die");
  assert.equal(home.children().length, 2, "the old children are still alive");

  const poll = await callDaemonRpc("run", { session_id: running.session_id }, options);
  pids.push((await callDaemonRpc("status", {}, options)).daemon.pid);
  assert.equal(poll.status, "error");
  assert.equal(poll.end_reason, "daemon_restarted");
  assert.ok(poll.warnings.some((w) => /^last_turn_interrupted: .*partly changed/.test(w)));
  assert.deepEqual(home.children(), []);
  assert.equal(processState(command), "dead");
  assert.equal((await callDaemonRpc("run", { session_id: idle.session_id }, options)).status, "sleeping");
  home.setFaults({});
  const next = await callDaemonRpc("run", { session_id: idle.session_id, prompt: "again" }, options);
  assert.equal(next.status, "idle");
  assert.equal(home.children().length, 1, "exactly one agy belongs to the session");
  await callDaemonRpc("_shutdown", { reason: "manual" }, options);
  await waitFor(() => pids.every((pid) => processState(pid) === "dead") && home.children().length === 0, "everything to stop");
});

test("the start of a daemon deletes the conversation of a start that a crash cut off, and prunes old sessions", async (t) => {
  const home = makeHome(t);
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  createSessionState({ session_id: "cut", cwd: home.cwd, status: "starting", conversation_id: "conv-cut" }, { env: home.env });
  createSessionState({ session_id: "old", cwd: home.cwd, status: "sleeping", turn_start_cursor: 0, conversation_id: "conv-old", updated_at: old }, { env: home.env });
  fs.writeFileSync(home.env.FAKE_ACP_STORE_FILE, JSON.stringify({ "conv-cut": { sessionId: "conv-cut", turns: 0 } }));
  const daemon = createDaemon({ env: home.env });
  t.after(async () => {
    await daemon.stop();
    rmrf(home.tmp);
  });
  await daemon.start();
  assert.equal(readSessionState("old", { env: home.env }), null);
  await waitFor(() => readSessionState("cut", { env: home.env }).conversation_id === null, "the conversation to be deleted");
  assert.deepEqual(home.cleaned(), ["conv-cut"]);
  const poll = await daemon.handleRpc({ id: "x", method: "run", params: { session_id: "cut" } });
  assert.equal(poll.status, "error");
  assert.equal(poll.end_reason, "daemon_restarted");
  assert.equal(poll.prompt_sent, false);
  assert.doesNotMatch(JSON.stringify([poll.warnings, poll.error]), /files may/i);
});

test("a state file from before this change is resumed with its session_id", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.sleeping();
  const { conversation_id } = await bridge.session(id);
  const call = await bridge.restart();
  const file = (name) => path.join(bridge.env.ANTIGRAVITY_BRIDGE_STATE, "sessions", name, "state.json");
  const { conversation_id: _, prompt_sent, turn_start_cursor, checkout_roots, ...old } = JSON.parse(fs.readFileSync(file(id), "utf8"));
  fs.mkdirSync(path.dirname(file(conversation_id)));
  fs.writeFileSync(file(conversation_id), JSON.stringify({ ...old, session_id: conversation_id }));
  const result = await call("run", { session_id: conversation_id, prompt: "[recall]" });
  assert.equal(result.status, "idle");
  assert.match(result.response_text, /RECALL: first/);
});

test("closing keeps the newest 50 closed sessions of a repository", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  for (let i = 0; i < 52; i += 1) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    createSessionState(
      { session_id: `old-${i}`, cwd: bridge.cwd, status: "closed", created_at: at, updated_at: at, closed_at: at },
      { env: bridge.env }
    );
  }
  await bridge.call("cancel", { session_id: id, close: true });
  const closed = listSessionStates({ env: bridge.env, repoKey: repoKey(bridge.cwd), includeClosed: true });
  assert.equal(closed.length, 50);
  assert.ok(closed.some(({ session_id }) => session_id === id));
  assert.equal(readSessionState("old-2", { env: bridge.env }), null);
});

test("nothing writes another status over closed", async (t) => {
  const bridge = await setUp(t);
  const id = await bridge.warm();
  updateSessionState(id, { status: "closed" }, { env: bridge.env });
  await bridge.run({ session_id: id, prompt: "x" }).catch(() => {});
  assert.equal(readSessionState(id, { env: bridge.env }).status, "closed");
});

// ---- The real daemon process and the client ----

/** Stop every daemon of `home` that a test has started. */
function stopDaemons(t, home, pids) {
  t.after(async () => {
    for (const pid of pids) if (processState(pid) !== "dead") process.kill(pid, "SIGTERM");
    await waitFor(() => pids.every((pid) => processState(pid) === "dead"), "the daemons to exit");
    rmrf(home.tmp);
  });
}

test("callDaemonRpc with autoStart: false never starts a daemon", async (t) => {
  const home = makeHome(t);
  t.after(() => rmrf(home.tmp));
  await assert.rejects(callDaemonRpc("status", {}, { env: home.env, autoStart: false }), { code: "DAEMON_UNAVAILABLE" });
  assert.deepEqual(fs.readdirSync(home.env.AGY_BRIDGE_SOCKET_DIR), []);
});

test("daemon-main survives SIGHUP, is replaced only by a newer client when it is not busy, and exits with 0", async (t) => {
  const home = makeHome(t);
  const pids = [];
  stopDaemons(t, home, pids);
  const { env } = home;
  const first = await connectOrSpawnDaemon({ env, bridgeVersion: "0.1.0" });
  pids.push(first.daemon.pid);
  assert.equal(first.daemon.bridge_version, "0.1.0");
  process.kill(first.daemon.pid, "SIGHUP");
  await sleep(60);
  assert.equal((await callDaemonRpc("status", {}, { env, autoStart: false, bridgeVersion: "0.1.0" })).daemon.pid, first.daemon.pid);

  const second = await connectOrSpawnDaemon({ env, bridgeVersion: "0.2.0" });
  pids.push(second.daemon.pid);
  assert.equal(second.upgraded, true);
  assert.equal(processState(first.daemon.pid), "dead");

  const { session_id } = await callDaemonRpc("run", { cwd: home.cwd, prompt: "[slow:400]", timeout_seconds: 0 }, { env, bridgeVersion: "0.2.0" });
  const third = await connectOrSpawnDaemon({ env, bridgeVersion: "0.3.0" });
  assert.equal(third.daemon.pid, second.daemon.pid, "a busy daemon stays");
  assert.equal((await callDaemonRpc("status", {}, { env, bridgeVersion: "0.2.0" })).daemon.daemon_upgrade_pending, true);
  const done = await callDaemonRpc("run", { session_id }, { env, bridgeVersion: "0.2.0" });
  assert.equal(done.status, "idle");
  await sleep(100);
  assert.equal(processState(second.daemon.pid), "alive", "it does not exit by itself for an upgrade");
});

test("daemon-main ends its turns on SIGTERM and removes its files", async (t) => {
  const home = makeHome(t);
  const entry = path.join(path.dirname(FAKE_ACP), "..", "plugins", "antigravity", "scripts", "daemon-main.mjs");
  const child = spawn(process.execPath, [entry], { env: home.env, stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
  t.after(() => {
    child.kill("SIGKILL");
    rmrf(home.tmp);
  });
  const options = { env: home.env, autoStart: false };
  await waitFor(() => readDaemonMeta({ env: home.env })?.socket_ino, "the daemon to listen");
  const run = callDaemonRpc("run", { cwd: home.cwd, prompt: "[slow:9000]" }, options);
  await waitFor(() => listSessionStates({ env: home.env })[0]?.status === "running", "the turn");
  child.kill("SIGTERM");
  assert.equal((await run).end_reason, "daemon_restarted");
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(home.children(), []);
  assert.deepEqual(fs.readdirSync(home.env.AGY_BRIDGE_SOCKET_DIR), []);
});

test("daemon-main that gets SIGTERM before it listens exits with 0 and removes its files", async (t) => {
  const home = makeHome(t);
  // Recovery waits 1 s for this old child, which ignores SIGTERM.
  const script = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready')";
  const oldChild = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => oldChild.stdout.once("data", resolve));
  const saved = { child_pid: oldChild.pid, child_start: processStartTime(oldChild.pid) };
  createSessionState({ session_id: "old", cwd: home.cwd, status: "idle", ...saved }, { env: home.env });

  const entry = path.join(path.dirname(FAKE_ACP), "..", "plugins", "antigravity", "scripts", "daemon-main.mjs");
  const child = spawn(process.execPath, [entry], { env: home.env, stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
  t.after(() => {
    for (const left of [child, oldChild]) left.kill("SIGKILL");
    rmrf(home.tmp);
  });
  const meta = await waitFor(() => readDaemonMeta({ env: home.env }), "daemon.json");
  assert.equal(meta.socket_ino, null, "it does not listen yet");
  await sleep(200);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(fs.readdirSync(home.env.AGY_BRIDGE_SOCKET_DIR), []);
});

test("parallel first calls in one process share one daemon, also while another process holds daemon.lock", async (t) => {
  const home = makeHome(t);
  const pids = [];
  stopDaemons(t, home, pids);
  const lock = await acquireDaemonLockAsync({ env: home.env });
  setTimeout(() => lock.release(), 80);
  const answers = await Promise.all([1, 2, 3].map(() => callDaemonRpc("status", {}, { env: home.env })));
  pids.push(...new Set(answers.map(({ daemon }) => daemon.pid)));
  assert.equal(pids.length, 1);
});
