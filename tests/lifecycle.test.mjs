// SPDX-License-Identifier: MIT
// Tests of lib/lifecycle.mjs and scripts/daemon-main.mjs against tests/fake-acp.mjs. The real agy never runs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { createAcpClient } from "../plugins/antigravity/scripts/lib/acp-client.mjs";
import { createCapabilityStore } from "../plugins/antigravity/scripts/lib/capabilities.mjs";
import { callDaemonRpc } from "../plugins/antigravity/scripts/lib/daemon-client.mjs";
import * as lifecycleModule from "../plugins/antigravity/scripts/lib/lifecycle.mjs";
import { listProcesses, processStartTime, processState } from "../plugins/antigravity/scripts/lib/process.mjs";
import { createSessionState, readDescendants, readSessionState, writeDescendants } from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { FAKE_ACP, PLUGIN_ROOT, makeBridgeEnv, pause, rmrf, waitFor } from "./helpers.mjs";

const { createLifecycleManager } = lifecycleModule;

const ID = "session-1";
const DEAD_CHILD = { child_pid: 99999999, child_start: "Mon Jan 1 00:00:00 2024" };

const SPIED = ["initialize", "sessionNew", "sessionResume", "sessionLoad", "sessionClose", "setConfigOption", "prompt"];

/** createAcpClient that writes down every call when it is made, and the exit of the child. */
function spyOnClients(sent) {
  return (options) => {
    const client = createAcpClient(options);
    for (const name of SPIED) {
      const original = client[name];
      client[name] = (...args) => {
        sent.push({ name, args, pid: client.pid, at: performance.now() });
        return original(...args);
      };
    }
    client.on("exit", () => sent.push({ name: "exit", pid: client.pid, at: performance.now() }));
    return client;
  };
}

/** A manager of real children of the fake, and what it did and reported. */
function setUp(t, { env: extraEnv, faults = {}, ...options } = {}) {
  const { root, cwd, env } = makeBridgeEnv(extraEnv);
  // A path of its own, so that the processes of this test can be told from all others.
  const agy = path.join(root, "agy");
  fs.symlinkSync(FAKE_ACP, agy);
  const bgPidFile = path.join(root, "child.pid");
  Object.assign(env, { AGY_BRIDGE_AGY_BIN: agy, FAKE_ACP_FAULTS_FILE: path.join(root, "faults.json"), FAKE_ACP_CHILD_PID_FILE: bgPidFile });
  const setFaults = (next) => fs.writeFileSync(env.FAKE_ACP_FAULTS_FILE, JSON.stringify(next));
  setFaults(faults);

  const sent = [];
  const exits = [];
  const sleeps = [];
  const createClient = spyOnClients(sent);
  const lifecycle = createLifecycleManager({
    env,
    createClient,
    trackerIntervalMs: 50,
    onChildExit: (id, info) => exits.push({ id, ...info }),
    onHibernate: (id) => sleeps.push(id),
    ...options
  });
  const strays = [];
  t.after(async () => {
    setFaults({});
    await lifecycle.stopAll();
    if (fs.existsSync(bgPidFile)) strays.push(Number(fs.readFileSync(bgPidFile, "utf8")));
    for (const pid of strays) if (processState(pid) !== "dead") process.kill(pid, "SIGKILL");
    const left = listProcesses().filter(({ command }) => command.includes(agy));
    for (const { pid } of left) process.kill(pid, "SIGKILL");
    rmrf(root);
    assert.deepEqual(left, [], "no agy process is left");
  });

  const bridge = {
    root,
    cwd,
    env,
    agy,
    lifecycle,
    sent,
    exits,
    sleeps,
    setFaults,
    newClient: (childEnv = env) => createClient({ agyBin: agy, cwd, env: childEnv }),
    sentNames: () => sent.map(({ name }) => name),
    state: (id = ID) => readSessionState(id, { env }),
    recorded: (id = ID) => readDescendants(id, { env })?.descendants ?? [],
    save: (id, state) => createSessionState({ session_id: id, cwd, conversation_id: `conversation-${id}`, ...state }, { env }),
    waitForBackgroundPid: () => waitFor(() => fs.existsSync(bgPidFile) && Number(fs.readFileSync(bgPidFile, "utf8")), "the background process"),
    /** Any other process of this test, with its own process group: the row of `ps` for it. */
    async spawnStray(command, args) {
      const { pid } = spawn(command, args, { detached: true, stdio: "ignore" });
      strays.push(pid);
      return waitFor(() => listProcesses().find((row) => row.pid === pid), command);
    },
    /** A session with a child that has finished its start, as the daemon starts one. */
    async start(id = ID, { status = "idle", idleTtlSeconds = Infinity } = {}) {
      bridge.save(id, { status });
      const client = bridge.newClient();
      await lifecycle.registerActiveChild(id, { client, idleTtlSeconds });
      await client.initialize();
      const { sessionId: conversationId } = await client.sessionNew({ cwd });
      lifecycle.setConversationId(id, conversationId);
      return { client, conversationId };
    },
    /** One prompt, from markTurnStarted to markTurnEnded. The fake runs a command in it when `runsCommand` is set. */
    async turn({ client, conversationId }, text, { id = ID, runsCommand = false } = {}) {
      lifecycle.markTurnStarted(id);
      lifecycle.setCommandRunning(id, runsCommand);
      const { promise } = await client.prompt(conversationId, { text });
      await promise;
      lifecycle.setCommandRunning(id, false);
      lifecycle.markTurnEnded(id);
    },
    /** A conversation of `agy` that no child has open, and its session, which sleeps. */
    async sleeping(desired_config, prompt = null) {
      const client = bridge.newClient();
      await client.initialize();
      const { sessionId: conversationId } = await client.sessionNew({ cwd });
      if (prompt) await (await client.prompt(conversationId, { text: prompt })).promise;
      await client.close();
      bridge.save(ID, { status: "sleeping", conversation_id: conversationId, desired_config });
      sent.length = 0;
      return conversationId;
    },
    wake: (conversationId, options = {}) =>
      lifecycle.wakeSession(ID, {
        conversationId,
        cwd,
        saved: bridge.state().desired_config,
        capabilities: createCapabilityStore(),
        agyBin: agy,
        env,
        ...options
      })
  };
  return bridge;
}

const valuesOf = (configOptions) => Object.fromEntries(configOptions.map(({ id, currentValue }) => [id, currentValue]));

test("constants of the lifecycle", () => {
  assert.equal(lifecycleModule.DEFAULT_IDLE_TTL_SECONDS, 600);
  assert.equal(lifecycleModule.CANCEL_SETTLE_MS, 5_000);
  assert.equal(lifecycleModule.CLOSE_GRACE_MS, 3_000);
  assert.equal(lifecycleModule.SESSION_CLOSE_TIMEOUT_MS, 2_000);
});

// ---- One child ----

test("registering a new child closes the one it replaces", async (t) => {
  const bridge = setUp(t);
  const first = await bridge.start();
  const client = bridge.newClient();
  const registered = await bridge.lifecycle.registerActiveChild(ID, { client });

  assert.equal(first.client.alive, false);
  assert.equal(processState(first.client.pid), "dead");
  assert.deepEqual(bridge.exits, [], "the bridge closed it itself");
  assert.equal(bridge.lifecycle.getActiveChild(ID).client, client);
  assert.equal(client.alive, true);
  assert.deepEqual(registered, { generation: 2, childPid: client.pid, childStart: processStartTime(client.pid) });
  const { child_generation, child_pid, child_start } = bridge.state();
  assert.deepEqual({ generation: child_generation, childPid: child_pid, childStart: child_start }, registered);
});

test("a child that crashes is forgotten and reported with its exit code", async (t) => {
  const bridge = setUp(t);
  const { client, conversationId } = await bridge.start(ID, { status: "running" });
  bridge.lifecycle.markTurnStarted(ID);
  const { promise } = await client.prompt(conversationId, { text: "[crash]" });
  await assert.rejects(promise, { code: "ACP_ERROR" });
  await waitFor(() => bridge.exits.length === 1, "onChildExit");
  assert.deepEqual(bridge.exits, [{ id: ID, code: 1, signal: null, stoppedCommands: [] }]);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), false);
  assert.equal(bridge.state().child_pid, null);
});

test("session/close to a silent child is given up after 2 seconds", async (t) => {
  const bridge = setUp(t);
  const { client } = await bridge.start();
  bridge.setFaults({ hang: ["session/close"] });
  await bridge.lifecycle.closeSessionChild(ID);
  assert.equal(client.alive, false);
  const closeSent = bridge.sent.find(({ name }) => name === "sessionClose");
  const exited = bridge.sent.find(({ name }) => name === "exit");
  const waitedMs = exited.at - closeSent.at;
  assert.ok(waitedMs >= 1_990 && waitedMs < 3_000, `the child was gone after ${waitedMs} ms`);
});

test("a child that has not finished its start gets no session/close", async (t) => {
  const bridge = setUp(t, { faults: { hang: ["initialize"] } });
  bridge.save(ID, { status: "starting" });
  const client = bridge.newClient();
  await bridge.lifecycle.registerActiveChild(ID, { client });
  const refused = assert.rejects(client.initialize(), { code: "ACP_ERROR" });
  await bridge.lifecycle.closeSessionChild(ID);
  await refused;
  assert.deepEqual(bridge.sentNames(), ["initialize", "exit"]);
  assert.equal(bridge.state().child_pid, null);
});

// ---- Processes and background commands ----

test("the processes of a turn are saved while it runs, and those that outlive a closed child are stopped", async (t) => {
  const bridge = setUp(t, { env: { FAKE_ACP_LEAVE_CHILD: "1" } });
  const { client, conversationId } = await bridge.start(ID, { status: "running" });
  assert.equal(readDescendants(ID, { env: bridge.env }), null, "nothing is saved before the turn");

  bridge.lifecycle.markTurnStarted(ID);
  const { promise } = await client.prompt(conversationId, { text: "[slow:10000] [spawn-child]" });
  promise.catch(() => {});
  const pid = await bridge.waitForBackgroundPid();
  await waitFor(() => bridge.recorded().some((row) => row.pid === pid), "descendants.json");
  const saved = readDescendants(ID, { env: bridge.env });
  assert.equal(saved.root_pid, client.pid);
  assert.equal(saved.root_start, processStartTime(client.pid));

  const { sweptPids } = await bridge.lifecycle.closeSessionChild(ID);
  assert.deepEqual(sweptPids, [pid]);
  assert.equal(processState(pid), "dead");
  assert.equal(readDescendants(ID, { env: bridge.env }), null);
});

test("after a turn the process table is not read any more, and a process that no command started is forgotten", async (t) => {
  let reads = 0;
  const countedList = () => {
    reads += 1;
    return listProcesses();
  };
  const bridge = setUp(t, { trackerIntervalMs: 30, processOps: { listProcesses: countedList } });
  const child = await bridge.start();
  const turn = bridge.turn(child, "[slow:500] [spawn-child]");
  const pid = await bridge.waitForBackgroundPid();
  await waitFor(() => bridge.recorded().some((row) => row.pid === pid), "descendants.json");
  await turn;

  assert.notEqual(processState(pid), "dead");
  assert.equal(readDescendants(ID, { env: bridge.env }), null);
  assert.deepEqual(bridge.lifecycle.listBackgroundCommands(ID), []);
  const readsAtEnd = reads;
  await pause(150);
  assert.equal(reads, readsAtEnd);
});

test("markTurnStarted keeps the background commands of earlier turns, and the session stays awake after the next turn", async (t) => {
  const bridge = setUp(t, { defaultIdleTtlSeconds: 0.2 });
  const child = await bridge.start(ID, { idleTtlSeconds: null });
  await bridge.turn(child, "[bg-child:200]", { runsCommand: true });
  const pid = await bridge.waitForBackgroundPid();
  const listed = bridge.lifecycle.listBackgroundCommands(ID);
  assert.deepEqual(listed.map(({ pid, command }) => ({ pid, command })), [{ pid, command: "sleep 600" }]);
  assert.ok(Math.abs(Date.parse(listed[0].started_at) - Date.now()) < 10_000, listed[0].started_at);

  bridge.lifecycle.markTurnStarted(ID);
  assert.deepEqual(bridge.lifecycle.listBackgroundCommands(ID), listed, "while the next turn runs");
  assert.deepEqual(bridge.recorded().map(({ pid, in_command }) => ({ pid, in_command })), [{ pid, in_command: true }]);
  bridge.lifecycle.markTurnEnded(ID);
  assert.deepEqual(bridge.lifecycle.listBackgroundCommands(ID), listed, "after the next turn");
  await pause(500);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), true, "awake after more than the idle time");

  process.kill(pid, "SIGKILL");
  await waitFor(() => bridge.sleeps.length === 1, "the session to sleep when the command has ended");
  assert.deepEqual(bridge.state().stopped_commands, [], "the bridge did not stop it");
});

// ---- Sleep ----

test("a session sleeps after its idle time, but not during a turn", async (t) => {
  const bridge = setUp(t);
  const { client } = await bridge.start(ID, { idleTtlSeconds: 0.1 });
  bridge.lifecycle.resumeIdleTimer(ID);
  bridge.lifecycle.markTurnStarted(ID);
  await pause(250);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), true, "awake during the turn");

  bridge.lifecycle.markTurnEnded(ID);
  await waitFor(() => bridge.sleeps.length === 1, "the session to sleep");
  assert.deepEqual(bridge.sleeps, [ID]);
  assert.deepEqual(bridge.exits, [], "a sleep is not a crash");
  assert.deepEqual(bridge.sentNames().slice(-2), ["sessionClose", "exit"]);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), false);
  assert.equal(processState(client.pid), "dead");
  const { status, child_pid, child_start } = bridge.state();
  assert.deepEqual({ status, child_pid, child_start }, { status: "sleeping", child_pid: null, child_start: null });
});

test("resumeIdleTimer runs the full idle time again and then the session sleeps", async (t) => {
  const bridge = setUp(t);
  await bridge.start(ID, { idleTtlSeconds: 0.6 });
  bridge.lifecycle.markTurnEnded(ID);
  await pause(400);
  bridge.lifecycle.pauseIdleTimer(ID);
  await pause(400);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), true, "awake while the timer is paused");

  const resumedAt = performance.now();
  bridge.lifecycle.resumeIdleTimer(ID);
  await waitFor(() => bridge.sleeps.length === 1, "the session to sleep");
  const awakeMs = bridge.sent.find(({ name }) => name === "sessionClose").at - resumedAt;
  assert.ok(awakeMs >= 590, `closed ${awakeMs} ms after resumeIdleTimer`);
  assert.equal(bridge.state().status, "sleeping");
});

test("awaitHibernation waits until the child is gone and sleeping is saved", async (t) => {
  const bridge = setUp(t, { faults: { delay_ms: { "session/close": 300 } } });
  await bridge.lifecycle.awaitHibernation("unknown session");
  const { client } = await bridge.start();
  await bridge.lifecycle.awaitHibernation(ID);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), true, "a session that is awake is left alone");

  bridge.lifecycle.hibernateSession(ID);
  assert.equal(client.alive, true);
  await bridge.lifecycle.awaitHibernation(ID);
  assert.equal(client.alive, false);
  assert.deepEqual(bridge.sleeps, [ID]);
  assert.equal(bridge.state().status, "sleeping");
  assert.equal(bridge.state().child_pid, null);
});

test("stopAll closes all children at the same time, and only sessions without a turn become sleeping", async (t) => {
  const bridge = setUp(t, { faults: { delay_ms: { "session/close": 300 } } });
  const idle = await bridge.start("idle");
  const busy = await bridge.start("busy", { status: "running" });
  bridge.lifecycle.markTurnStarted("busy");
  const { promise } = await busy.client.prompt(busy.conversationId, { text: "[slow:10000]" });
  promise.catch(() => {});

  await bridge.lifecycle.stopAll();
  assert.deepEqual(bridge.sentNames().slice(-4), ["sessionClose", "sessionClose", "exit", "exit"]);
  assert.equal(idle.client.alive, false);
  assert.equal(busy.client.alive, false);
  assert.equal(bridge.lifecycle.hasActiveChild("idle"), false);
  assert.equal(bridge.lifecycle.hasActiveChild("busy"), false);
  assert.equal(bridge.state("idle").status, "sleeping");
  assert.equal(bridge.state("busy").status, "running", "the next daemon reports the turn as cut off");
});

// ---- Wake ----

test("a wake restores model, thought_level and mode, and the conversation knows its earlier turns", async (t) => {
  const bridge = setUp(t);
  const saved = { model: "gemini-4-hydrogen", thought_level: "low", mode: "accept-edits" };
  const conversationId = await bridge.sleeping(saved, "remember secret alpha-42");
  const woken = await bridge.wake(conversationId);

  assert.deepEqual(valuesOf(woken.resumeResult.configOptions), { model: "gemini-4-neon", thought_level: "high", mode: "default" }, "agy forgets them");
  assert.deepEqual(valuesOf(woken.configOptions), saved);
  assert.deepEqual(woken.config, saved);
  assert.equal(bridge.state().child_pid, woken.client.pid);
  assert.equal(bridge.state().child_start, processStartTime(woken.client.pid));

  let answer = "";
  woken.client.on("update", ({ update }) => {
    if (update.sessionUpdate === "agent_message_chunk") answer += update.content.text;
  });
  await (await woken.client.prompt(conversationId, { text: "[recall]" })).promise;
  assert.match(answer, /remember secret alpha-42/);
});

test("a wake skips a saved thought_level when the model has none", async (t) => {
  const bridge = setUp(t);
  const conversationId = await bridge.sleeping({ model: "gemini-pro-orchestrator", thought_level: "xhigh", mode: "plan" });
  const woken = await bridge.wake(conversationId);
  assert.deepEqual(valuesOf(woken.configOptions), { model: "gemini-pro-orchestrator", mode: "plan" });
  assert.deepEqual(woken.config, { model: "gemini-pro-orchestrator", thought_level: null, mode: "plan" });
});

test("a wake of a conversation that agy does not know is CONVERSATION_LOST, and the caller can close the child", async (t) => {
  const bridge = setUp(t);
  bridge.save(ID, { status: "sleeping", conversation_id: "lost" });
  await assert.rejects(bridge.wake("lost"), (error) => {
    assert.equal(error.code, "CONVERSATION_LOST");
    assert.deepEqual(error.details, { session_id: ID, conversation_id: "lost", rpc_code: -32002 });
    return true;
  });
  await bridge.lifecycle.closeSessionChild(ID);
  assert.deepEqual(bridge.sentNames(), ["initialize", "sessionResume", "sessionLoad", "exit"]);
  assert.equal(bridge.lifecycle.hasActiveChild(ID), false);
  assert.equal(bridge.state().status, "sleeping");
  assert.equal(bridge.state().child_pid, null);
});

test("a resume that fails for another reason is not reported as a lost conversation", async (t) => {
  const bridge = setUp(t);
  const conversationId = await bridge.sleeping({});
  const failed = { code: -32603, message: "Failed to read session" };
  // The conversation exists; agy fails to read it, does not answer session/load, or has another error.
  for (const error of [{ "session/resume": failed }, { "session/resume": failed, "session/load": failed }, { "session/resume": { code: -32000, message: "no" } }]) {
    bridge.setFaults({ error });
    await assert.rejects(bridge.wake(conversationId), { code: "ACP_ERROR", message: error["session/resume"].message });
    await bridge.lifecycle.closeSessionChild(ID);
  }
});

test("wake sends the full list of extra directories", async (t) => {
  const bridge = setUp(t);
  const conversationId = await bridge.sleeping({});
  const additionalDirectories = [path.join(bridge.root, "lib-a"), path.join(bridge.root, "lib-b")];
  await bridge.wake(conversationId, { additionalDirectories });
  const received = JSON.parse(fs.readFileSync(bridge.env.FAKE_ACP_STORE_FILE, "utf8"))[conversationId];
  assert.deepEqual(received.additionalDirectories, additionalDirectories);
});

const RETIRED = { model: "gemini-4-neon", thought_level: "xhigh", mode: "plan" };

test("a model in the same run replaces a retired saved model on wake", async (t) => {
  const bridge = setUp(t);
  const conversationId = await bridge.sleeping(RETIRED);
  bridge.setFaults({ remove_models: ["gemini-4-neon"] });
  const { config } = await bridge.wake(conversationId, { requested: { model: "gemini-4-carbon" } });
  assert.deepEqual(config, { model: "gemini-4-carbon", thought_level: "high", mode: "plan" }, "with the default effort of the new model");
  const models = bridge.sent.filter(({ name, args }) => name === "setConfigOption" && args[1] === "model").map(({ args }) => args[2]);
  assert.deepEqual(models, ["gemini-4-carbon"]);
});

test("without one, no prompt is sent and the error names model", async (t) => {
  const bridge = setUp(t);
  const conversationId = await bridge.sleeping(RETIRED);
  bridge.setFaults({ remove_models: ["gemini-4-neon"] });
  await assert.rejects(bridge.wake(conversationId), (error) => {
    assert.equal(error.code, "INVALID_CONFIG_OPTION");
    assert.equal(error.details.config_id, "model");
    assert.equal(error.details.requested, "gemini-4-neon");
    assert.ok(error.details.valid_values.includes("gemini-4-carbon"));
    return true;
  });
  assert.deepEqual(bridge.sentNames(), ["initialize", "sessionResume"]);
  assert.equal(bridge.state().status, "sleeping");
  assert.deepEqual(bridge.state().desired_config, RETIRED);
});

// ---- Recovery after a daemon that died ----

test("recovery stops the processes that a dead child has left and corrects the status of each session", async (t) => {
  const bridge = setUp(t);
  const orphan = await bridge.spawnStray("sleep", ["60"]);
  bridge.save("running", { status: "running", prompt_sent: true, ...DEAD_CHILD });
  writeDescendants(
    "running",
    { root_pid: DEAD_CHILD.child_pid, root_start: DEAD_CHILD.child_start, descendants: [{ ...orphan, in_command: true }] },
    { env: bridge.env }
  );
  bridge.save("waiting", { status: "waiting_permission", prompt_sent: true });
  bridge.save("warm", { status: "idle", ...DEAD_CHILD });
  bridge.save("cold", { status: "cancelled" });
  bridge.save("never-started", { status: "cancelled", conversation_id: null, ...DEAD_CHILD });
  bridge.save("closed", { status: "closed" });

  const { recovered } = await bridge.lifecycle.recoverOrphansOnStartup();
  assert.equal(processState(orphan.pid), "dead");
  assert.deepEqual(
    recovered.map(({ session_id, previous_status, status }) => [session_id, previous_status, status]).sort(),
    [["running", "running", "error"], ["waiting", "waiting_permission", "error"], ["warm", "idle", "sleeping"]]
  );
  for (const id of ["running", "waiting"]) {
    const { status, end_reason, last_error, prompt_sent } = bridge.state(id);
    assert.deepEqual({ status, end_reason, prompt_sent }, { status: "error", end_reason: "daemon_restarted", prompt_sent: true });
    assert.equal(last_error.code, "ACP_ERROR");
    assert.match(last_error.message, /files may be partly changed/);
  }
  assert.equal(readDescendants("running", { env: bridge.env }), null);
  assert.deepEqual(bridge.state("running").stopped_commands.map(({ pid, command }) => ({ pid, command })), [{ pid: orphan.pid, command: "sleep 60" }]);
  for (const id of ["running", "warm", "never-started"]) assert.deepEqual([bridge.state(id).child_pid, bridge.state(id).child_start], [null, null]);
  const statuses = ["warm", "cold", "never-started", "closed"].map((id) => bridge.state(id).status);
  assert.deepEqual(statuses, ["sleeping", "cancelled", "cancelled", "closed"]);
});

/** The child of a daemon that died: it runs, and no manager knows it. */
async function leaveChild(bridge, childEnv = {}) {
  const client = bridge.newClient({ ...bridge.env, ...childEnv });
  await client.initialize();
  return { child_pid: client.pid, child_start: processStartTime(client.pid) };
}

test("recovery stops children that still run, idle or not, and their recorded processes", async (t) => {
  const bridge = setUp(t);
  const descendant = await bridge.spawnStray("sleep", ["60"]);
  const running = await leaveChild(bridge);
  const idle = await leaveChild(bridge);
  bridge.save("running", { status: "running", prompt_sent: true, ...running });
  writeDescendants("running", { root_pid: running.child_pid, root_start: running.child_start, descendants: [descendant] }, { env: bridge.env });
  bridge.save("idle", { status: "idle", ...idle });

  await bridge.lifecycle.recoverOrphansOnStartup();
  for (const pid of [running.child_pid, idle.child_pid, descendant.pid]) assert.equal(processState(pid), "dead");
  assert.equal(readDescendants("running", { env: bridge.env }), null);
  assert.deepEqual(["running", "idle"].map((id) => [bridge.state(id).status, bridge.state(id).child_pid]), [["error", null], ["sleeping", null]]);
});

test("recovery of three old children that ignore SIGTERM takes at most 3 seconds", async (t) => {
  const bridge = setUp(t);
  const children = await Promise.all([1, 2, 3].map(() => leaveChild(bridge, { FAKE_ACP_IGNORE_SIGTERM: "1" })));
  for (const [i, child] of children.entries()) bridge.save(`old-${i}`, { status: "running", prompt_sent: true, ...child });
  const startedAt = performance.now();
  await bridge.lifecycle.recoverOrphansOnStartup();
  const ms = performance.now() - startedAt;
  for (const { child_pid } of children) assert.equal(processState(child_pid), "dead");
  assert.ok(ms >= 1_000, `SIGKILL after ${ms} ms: the children did not ignore SIGTERM`);
  assert.ok(ms <= 3_000, `recovery took ${ms} ms`);
});

test("recovery of a starting session, with and without a child, reports that the prompt was not sent", async (t) => {
  const bridge = setUp(t);
  const child = await leaveChild(bridge);
  bridge.save("new-with-child", { status: "starting", conversation_id: "conv-1", ...child });
  bridge.save("new-without-child", { status: "starting", conversation_id: null });
  bridge.save("wake-without-child", { status: "starting", conversation_id: "conv-2", turn_start_cursor: 4 });

  const { recovered } = await bridge.lifecycle.recoverOrphansOnStartup();
  assert.equal(processState(child.child_pid), "dead");
  const emptyConversations = Object.fromEntries(recovered.map(({ session_id, emptyConversationId }) => [session_id, emptyConversationId]));
  assert.deepEqual(emptyConversations, { "new-with-child": "conv-1", "new-without-child": null, "wake-without-child": null });
  for (const id of Object.keys(emptyConversations)) {
    const { status, end_reason, prompt_sent, child_pid, last_error } = bridge.state(id);
    assert.deepEqual({ status, end_reason, prompt_sent, child_pid }, { status: "error", end_reason: "daemon_restarted", prompt_sent: false, child_pid: null }, id);
    assert.equal(last_error.code, "ACP_ERROR");
    assert.match(last_error.message, /The prompt was not sent/);
    assert.doesNotMatch(JSON.stringify(last_error), /files may/i);
  }
  assert.match(bridge.state("new-with-child").last_error.action, /Start a new session/);
  assert.match(bridge.state("wake-without-child").last_error.action, /Send the prompt again/);
});

// ---- The daemon process ----

test("daemon-main exits with 0 when the daemon has stopped, also while an agy command still runs", async (t) => {
  const bridge = setUp(t, { faults: { delay_ms: { usage: 8_000 } } });
  const daemon = spawn(process.execPath, [path.join(PLUGIN_ROOT, "scripts", "daemon-main.mjs")], { env: bridge.env, stdio: "ignore" });
  t.after(() => daemon.kill("SIGKILL"));
  const exited = once(daemon, "exit");
  await waitFor(() => fs.existsSync(path.join(bridge.env.AGY_BRIDGE_SOCKET_DIR, "daemon.sock")), "the daemon to listen");
  callDaemonRpc("status", { refresh_quota: true }, { env: bridge.env, autoStart: false }).catch(() => {}); // the daemon stops before it answers
  const usage = await waitFor(() => listProcesses().find(({ command }) => command.includes(`${bridge.agy} usage`)), "agy usage");

  daemon.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.notEqual(processState(usage.pid, usage.start), "dead", "the daemon waited for agy usage");
  process.kill(usage.pid, "SIGKILL");
});
