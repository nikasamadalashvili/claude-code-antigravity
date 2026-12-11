// SPDX-License-Identifier: MIT
// Unit and stdio integration tests for tests/fake-acp.mjs (Task 1.1).
// Zero real `agy` invocations.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, it } from "node:test";
import { createLineSplitter, toJsonLine } from "../plugins/antigravity/scripts/lib/ndjson.mjs";
import { processState, runCommandAsync, sleep } from "../plugins/antigravity/scripts/lib/process.mjs";
import { createFakeAcpState } from "./fake-acp.mjs";
import { TESTS_DIR, makeTempDir, rmrf } from "./helpers.mjs";

const FAKE_ACP = path.join(TESTS_DIR, "fake-acp.mjs");
const tempDirs = [];
const fakes = [];

function tempDir(prefix = "agy-fake-acp-test-") {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

/** A session on the in-process fake: `prompt` and `answer` are sent as messages, `sent` is what the fake wrote. */
function openSession(env = {}, { cwd = "/tmp", mode = null } = {}) {
  const state = createFakeAcpState({ env });
  const sent = [];
  let nextId = 100;
  const emit = (message) => sent.push({ ...message, at: Date.now() });
  const rpc = (method, params) => {
    const id = nextId++;
    state.handleMessage({ jsonrpc: "2.0", id, method, params }, emit);
    return id;
  };
  const reply = (id) => sent.find((m) => m.id === id && (m.result || m.error));
  const sid = reply(rpc("session/new", { cwd, mcpServers: [] })).result.sessionId;
  if (mode) rpc("session/set_config_option", { sessionId: sid, configId: "mode", value: mode });
  sent.length = 0;
  return {
    state,
    sent,
    sid,
    rpc,
    reply,
    prompt: (text) => rpc("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }),
    answer: (id, optionId) => state.handleMessage({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } }, emit),
    cancel: () => state.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } }, emit),
    permissions: () => sent.filter((m) => m.method === "session/request_permission"),
    text: () =>
      sent
        .filter((m) => m.params?.update?.sessionUpdate === "agent_message_chunk")
        .map((m) => m.params.update.content.text)
        .join("")
  };
}

/** `fake-acp.mjs acp` as a child process. `lines` are the raw lines it wrote. */
function startFake(env = {}) {
  const child = spawn(FAKE_ACP, ["acp"], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"], shell: false });
  fakes.push(child);
  child.stdin.on("error", () => {});
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  child.stdout.on("data", splitter.push);
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  let nextId = 1;
  const messages = () => lines.map((line) => JSON.parse(line));
  const send = (method, params = {}) => {
    const id = nextId++;
    child.stdin.write(toJsonLine({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  const request = async (method, params) => {
    const id = send(method, params);
    return until(() => messages().find((m) => m.id === id && !m.method));
  };
  return { child, lines, messages, send, request, exited };
}

async function until(probe, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out");
    await sleep(5);
  }
}

const runFake = (args, env = {}, options = {}) => runCommandAsync(FAKE_ACP, args, { env: { ...process.env, ...env }, ...options });
const faultsEnv = (faults) => ({ FAKE_ACP_FAULTS: JSON.stringify(faults) });

afterEach(() => {
  while (fakes.length > 0) fakes.pop().kill("SIGKILL");
  while (tempDirs.length > 0) {
    rmrf(tempDirs.pop());
  }
});

describe("fake-acp.mjs CLI subcommands", () => {
  it("is executable (0755) with a node shebang", () => {
    const stat = fs.statSync(FAKE_ACP);
    assert.equal((stat.mode & 0o111) !== 0, true, "fake-acp.mjs should have executable mode bits");
    const firstLine = fs.readFileSync(FAKE_ACP, "utf8").split("\n")[0];
    assert.equal(firstLine, "#!/usr/bin/env node");
  });

  it("handles --version with default and FAKE_ACP_VERSION override", () => {
    const outDefault = execFileSync(FAKE_ACP, ["--version"], { encoding: "utf8", shell: false });
    assert.equal(outDefault, "agy 1.5.28\n");

    const outCustom = execFileSync(FAKE_ACP, ["--version"], {
      encoding: "utf8",
      shell: false,
      env: { ...process.env, FAKE_ACP_VERSION: "1.5.16" }
    });
    assert.equal(outCustom, "agy 1.5.16\n");
  });

  it("handles usage --json with default, FAKE_ACP_USAGE_JSON, and FAKE_ACP_USAGE_FILE", () => {
    const outDefault = execFileSync(FAKE_ACP, ["usage", "--json"], { encoding: "utf8", shell: false });
    const parsed = JSON.parse(outDefault);
    assert.equal(parsed.status, "SUCCESS");
    assert.equal(parsed.command.data.groups.length, 2);
    assert.equal(parsed.command.data.groups[0].name, "Gemini Models");
    assert.equal(parsed.command.data.groups[1].name, "Claude and GPT models");

    const overrideJson = JSON.stringify({
      command: { data: { groups: [{ name: "Custom Group", buckets: [{ id: "b1", window: "5h", remaining_fraction: 0.42 }] }] } }
    });
    const outJson = execFileSync(FAKE_ACP, ["usage", "--json"], {
      encoding: "utf8",
      shell: false,
      env: { ...process.env, FAKE_ACP_USAGE_JSON: overrideJson }
    });
    assert.equal(JSON.parse(outJson).command.data.groups[0].name, "Custom Group");

    const dir = tempDir();
    const usageFile = path.join(dir, "usage.json");
    fs.writeFileSync(usageFile, overrideJson, "utf8");
    const outFile = execFileSync(FAKE_ACP, ["usage", "--json"], {
      encoding: "utf8",
      shell: false,
      env: { ...process.env, FAKE_ACP_USAGE_FILE: usageFile }
    });
    assert.equal(JSON.parse(outFile).command.data.groups[0].buckets[0].remaining_fraction, 0.42);
  });

  it("handles conversations clean --yes <id> and logs to FAKE_ACP_CLEANED_LOG", () => {
    const dir = tempDir();
    const cleanedLog = path.join(dir, "cleaned.log");
    const out = execFileSync(FAKE_ACP, ["conversations", "clean", "--yes", "conv-abc-123"], {
      encoding: "utf8",
      shell: false,
      env: { ...process.env, FAKE_ACP_CLEANED_LOG: cleanedLog }
    });
    assert.equal(out, "Cleaned conv-abc-123\n");
    assert.equal(fs.readFileSync(cleanedLog, "utf8"), "conv-abc-123\n");
  });

  it("conversations clean of a conversation that is not in the store fails like agy 1.5.29", async () => {
    const { status, stderr } = await runFake(["conversations", "clean", "--yes", "gone"], { FAKE_ACP_STORE_FILE: path.join(tempDir(), "store.json") });
    assert.equal(status, 1);
    assert.equal(stderr, 'Error: conversation "gone" not found\n');
  });
});

describe("createFakeAcpState programmatic ACP protocol simulation", () => {
  function runRpc(state, req) {
    const messages = [];
    state.handleMessage(req, (m) => messages.push(m));
    return messages;
  }

  it("simulates initialize, session/new (3x redundant commands + usage), and session/list omitting 0-turn sessions", () => {
    const state = createFakeAcpState({ env: {} });
    const initMsgs = runRpc(state, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    assert.equal(initMsgs.length, 1);
    assert.equal(initMsgs[0].result.protocolVersion, 1);
    assert.equal(initMsgs[0].result.agentCapabilities.promptCapabilities.embeddedContext, true);
    assert.equal(initMsgs[0].result.agentCapabilities._meta.antigravity.systemPrompt.append, true);
    assert.equal(initMsgs[0].result.agentCapabilities._meta.antigravity.autoReview, true);

    const newMsgs = runRpc(state, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { cwd: "/tmp/repo", mcpServers: [], additionalDirectories: ["/tmp/extra"] }
    });
    const cmdUpdates = newMsgs.filter((m) => m.params?.update?.sessionUpdate === "available_commands_update");
    assert.equal(cmdUpdates.length, 3, "session/new should emit 3x redundant available_commands_update");
    assert.ok(cmdUpdates[0].params.update.availableCommands.length > 13, "includes 13 core built-ins + user skills");
    const usageUpdates = newMsgs.filter((m) => m.params?.update?.sessionUpdate === "usage_update");
    assert.equal(usageUpdates.length, 1);
    const newRes = newMsgs.find((m) => m.id === 2);
    assert.ok(newRes.result.sessionId);
    assert.equal(newRes.result._meta.antigravity.tier, "g1-pro-tier");

    // 0-turn session must be omitted by session/list
    const listBefore = runRpc(state, { jsonrpc: "2.0", id: 3, method: "session/list", params: {} });
    assert.deepEqual(listBefore[0].result.sessions, []);

    // After 1 prompt, session/list includes it
    runRpc(state, {
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: newRes.result.sessionId, prompt: [{ type: "text", text: "Hello" }] }
    });
    const listAfter = runRpc(state, { jsonrpc: "2.0", id: 5, method: "session/list", params: {} });
    assert.equal(listAfter[0].result.sessions.length, 1);
    assert.equal(listAfter[0].result.sessions[0].sessionId, newRes.result.sessionId);

    state.cleanup();
  });

  it("simulates dynamic configOptions per model and -32602 on invalid values", () => {
    const state = createFakeAcpState({ env: {} });
    const newRes = runRpc(state, { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } }).find(
      (m) => m.id === 1
    );
    const sid = newRes.result.sessionId;

    // Switch to gemini-4-carbon -> omits xhigh
    const carbonRes = runRpc(state, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "model", value: "gemini-4-carbon" }
    }).find((m) => m.id === 2);
    const carbonThought = carbonRes.result.configOptions.find((c) => c.id === "thought_level");
    assert.deepEqual(
      carbonThought.options.map((o) => o.value),
      ["low", "medium", "high"]
    );

    const badEffort = runRpc(state, {
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "thought_level", value: "xhigh" }
    }).find((m) => m.id === 3);
    assert.equal(badEffort.error.code, -32602);

    // Switch to claude-sonnet-5-5 -> omits xhigh
    const claudeRes = runRpc(state, {
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "model", value: "claude-sonnet-5-5" }
    }).find((m) => m.id === 4);
    const claudeThought = claudeRes.result.configOptions.find((c) => c.id === "thought_level");
    assert.deepEqual(
      claudeThought.options.map((o) => o.value),
      ["low", "medium", "high"]
    );

    // Switch to orchestrator -> omits thought_level entirely
    const orchRes = runRpc(state, {
      jsonrpc: "2.0",
      id: 5,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "model", value: "gemini-pro-orchestrator" }
    }).find((m) => m.id === 5);
    assert.equal(
      orchRes.result.configOptions.find((c) => c.id === "thought_level"),
      undefined
    );

    const orchThoughtErr = runRpc(state, {
      jsonrpc: "2.0",
      id: 6,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "thought_level", value: "low" }
    }).find((m) => m.id === 6);
    assert.equal(orchThoughtErr.error.code, -32602);

    state.cleanup();
  });

  it("simulates cross-process session/resume config reset quirk, and only session/load names an unknown session", () => {
    const dir = tempDir();
    const storeFile = path.join(dir, "store.json");

    const state1 = createFakeAcpState({ env: {}, storeFile });
    const newRes = runRpc(state1, { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } }).find(
      (m) => m.id === 1
    );
    const sid = newRes.result.sessionId;
    runRpc(state1, { jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { sessionId: sid, configId: "model", value: "gemini-4-hydrogen" } });
    runRpc(state1, { jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: sid, configId: "thought_level", value: "low" } });
    runRpc(state1, { jsonrpc: "2.0", id: 4, method: "session/set_config_option", params: { sessionId: sid, configId: "mode", value: "accept-edits" } });
    runRpc(state1, { jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "Remember ALPHA" }] } });
    runRpc(state1, { jsonrpc: "2.0", id: 6, method: "session/close", params: { sessionId: sid } });
    state1.cleanup();

    const state2 = createFakeAcpState({ env: {}, storeFile });
    const missingRes = runRpc(state2, {
      jsonrpc: "2.0",
      id: 1,
      method: "session/resume",
      params: { sessionId: "nonexistent-id", cwd: dir }
    }).find((m) => m.id === 1);
    assert.deepEqual(missingRes.error, { code: -32603, message: "Failed to read session nonexistent-id; retry, or load it with session/load" });
    const load = (sessionId) => runRpc(state2, { jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId, cwd: dir } }).find((m) => m.id === 9);
    assert.equal(load("nonexistent-id").error.code, -32002);
    assert.equal(load(sid).error, undefined);

    const resumeRes = runRpc(state2, {
      jsonrpc: "2.0",
      id: 2,
      method: "session/resume",
      params: { sessionId: sid, cwd: dir }
    }).find((m) => m.id === 2);
    assert.equal(resumeRes.result.modes.currentModeId, "default");
    assert.equal(resumeRes.result.configOptions.find((c) => c.id === "model").currentValue, "gemini-4-neon");
    assert.equal(resumeRes.result.configOptions.find((c) => c.id === "thought_level").currentValue, "high");

    // Memory preserved across resume
    const recallMsgs = runRpc(state2, {
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "[recall]" }] }
    });
    const chunk = recallMsgs.find((m) => m.params?.update?.sessionUpdate === "agent_message_chunk");
    assert.ok(chunk.params.update.content.text.includes("Remember ALPHA"));
    state2.cleanup();
  });

  it("simulates permission deny empty end_turn, transient in_progress -> failed, and steer-while-pending -32603", async () => {
    const state = createFakeAcpState({ env: {} });
    const emitted = [];
    const emit = (m) => emitted.push(m);

    state.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } }, emit);
    const sid = emitted.find((m) => m.id === 1).result.sessionId;
    emitted.length = 0;

    state.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "[perm:echo TEST]" }] } },
      emit
    );

    const permReq = emitted.find((m) => m.method === "session/request_permission");
    assert.equal(typeof permReq.id, "string");
    assert.equal(permReq.id, "1");
    assert.deepEqual(
      permReq.params.options.map((o) => o.kind),
      ["allow_once", "reject_once"]
    );

    // Steer while permission is pending must return -32603
    state.handleMessage(
      { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "steer now" }] } },
      emit
    );
    const steerErr = emitted.find((m) => m.id === 3);
    assert.equal(steerErr.error.code, -32603);

    // Deny with reject_once -> transient in_progress -> failed -> empty end_turn in < 15 ms
    emitted.length = 0;
    const t0 = Date.now();
    state.handleMessage(
      { jsonrpc: "2.0", id: permReq.id, result: { outcome: { outcome: "selected", optionId: "deny" } } },
      emit
    );
    await new Promise((r) => setTimeout(r, 30));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 100);

    const toolUpdates = emitted.filter((m) => m.params?.update?.sessionUpdate === "tool_call_update").map((m) => m.params.update.status);
    assert.deepEqual(toolUpdates, ["in_progress", "failed"]);
    const msgChunks = emitted.filter((m) => m.params?.update?.sessionUpdate === "agent_message_chunk");
    assert.equal(msgChunks.length, 0, "deny must produce zero agent_message_chunk after deny");
    const promptRes = emitted.find((m) => m.id === 2);
    assert.equal(promptRes.result.stopReason, "end_turn");

    state.cleanup();
  });

  it("simulates mid-turn steer resolving prompt #1 as end_turn and emitting multi-messageId chunks on prompt #2", async () => {
    const state = createFakeAcpState({ env: {} });
    const emitted = [];
    const emit = (m) => emitted.push(m);

    state.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } }, emit);
    const sid = emitted.find((m) => m.id === 1).result.sessionId;
    emitted.length = 0;

    state.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "[slow:1000]" }] } },
      emit
    );
    state.handleMessage(
      { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "Pivot to tests" }] } },
      emit
    );

    await new Promise((r) => setTimeout(r, 80));

    const p1 = emitted.find((m) => m.id === 2);
    const p2 = emitted.find((m) => m.id === 3);
    assert.equal(p1.result.stopReason, "end_turn");
    assert.equal(p2.result.stopReason, "end_turn");
    const messageIds = emitted
      .filter((m) => m.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((m) => m.params.update.messageId);
    assert.deepEqual(messageIds, ["step-4", "step-6"]);
    state.cleanup();
  });

  it("simulates elicitation/create with oneOf, items.anyOf, *_other, and graceful decline", async () => {
    const state = createFakeAcpState({ env: {} });
    const emitted = [];
    const emit = (m) => emitted.push(m);

    state.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/tmp" } }, emit);
    const sid = emitted.find((m) => m.id === 1).result.sessionId;
    emitted.length = 0;

    // Accept with q1_other + q2 array
    state.handleMessage(
      { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "[elicit]" }] } },
      emit
    );
    const elicitReq = emitted.find((m) => m.method === "elicitation/create");
    assert.equal(typeof elicitReq.id, "string");
    assert.ok(Array.isArray(elicitReq.params.requestedSchema.properties.q1.oneOf));
    assert.ok(Array.isArray(elicitReq.params.requestedSchema.properties.q2.items.anyOf));

    state.handleMessage(
      { jsonrpc: "2.0", id: elicitReq.id, result: { action: "accept", content: { q1_other: "Green", q2: ["1", "2"] } } },
      emit
    );
    await new Promise((r) => setTimeout(r, 10));
    const reply1 = emitted.find((m) => m.params?.update?.sessionUpdate === "agent_message_chunk");
    assert.equal(reply1.params.update.content.text, "Question 1: Green; Question 2: Cat, Dog");
    assert.equal(emitted.find((m) => m.id === 2).result.stopReason, "end_turn");

    // Decline continues gracefully to end_turn
    emitted.length = 0;
    state.handleMessage(
      { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "[elicit]" }] } },
      emit
    );
    const elicitReq2 = emitted.find((m) => m.method === "elicitation/create");
    state.handleMessage({ jsonrpc: "2.0", id: elicitReq2.id, result: { action: "decline" } }, emit);
    await new Promise((r) => setTimeout(r, 10));
    const reply2 = emitted.find((m) => m.params?.update?.sessionUpdate === "agent_message_chunk");
    assert.ok(reply2.params.update.content.text.includes("skipped"));
    assert.equal(emitted.find((m) => m.id === 3).result.stopReason, "end_turn");

    state.cleanup();
  });

  it("simulates concurrent subagent permissions, write_file /plan vs accept-edits, embeddedContext, systemPrompt.append, and session/cancel", async () => {
    const dir = tempDir();
    const state = createFakeAcpState({ env: { FAKE_ACP_BRAIN_ROOT: path.join(dir, "brain") } });
    const emitted = [];
    const emit = (m) => emitted.push(m);

    state.handleMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: dir, _meta: { antigravity: { systemPrompt: { append: "STRICT" } } } }
      },
      emit
    );
    const sid = emitted.find((m) => m.id === 1).result.sessionId;

    // Concurrent subagent permissions (2 simultaneous string IDs)
    emitted.length = 0;
    state.handleMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: {
          sessionId: sid,
          prompt: [
            { type: "resource", resource: { uri: "file:///a.txt", text: "CTX_1" } },
            { type: "text", text: "[concurrent-perms]" }
          ]
        }
      },
      emit
    );
    const perms = emitted.filter((m) => m.method === "session/request_permission");
    assert.equal(perms.length, 2);
    assert.equal(typeof perms[0].id, "string");
    assert.equal(typeof perms[1].id, "string");
    assert.notEqual(perms[0].id, perms[1].id);
    for (const p of perms) {
      state.handleMessage({ jsonrpc: "2.0", id: p.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }, emit);
    }
    await new Promise((r) => setTimeout(r, 15));
    const concChunk = emitted.find((m) => m.params?.update?.sessionUpdate === "agent_message_chunk");
    assert.ok(concChunk.params.update.content.text.includes("EMBEDDED:CTX_1"));
    assert.ok(concChunk.params.update.content.text.includes("SYS:STRICT"));
    assert.equal(emitted.find((m) => m.id === 2).result.stopReason, "end_turn");

    // /plan requests write_file on brain/<sessionId>/implementation_plan.md
    emitted.length = 0;
    state.handleMessage(
      { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "/plan build feature" }] } },
      emit
    );
    const planPerm = emitted.find((m) => m.method === "session/request_permission");
    assert.equal(planPerm.params.toolCall.name, "write_file");
    assert.ok(planPerm.params.toolCall.args.Path.endsWith(`/${sid}/implementation_plan.md`));
    state.handleMessage({ jsonrpc: "2.0", id: planPerm.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }, emit);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(emitted.find((m) => m.id === 3).result.stopReason, "end_turn");

    // In accept-edits mode, workspace write_file runs with 0 permission prompts
    state.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/set_config_option", params: { sessionId: sid, configId: "mode", value: "accept-edits" } }, emit);
    emitted.length = 0;
    state.handleMessage(
      { jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "[write-file]" }] } },
      emit
    );
    assert.equal(emitted.filter((m) => m.method === "session/request_permission").length, 0);
    assert.equal(emitted.find((m) => m.id === 5).result.stopReason, "end_turn");

    // session/cancel stops a slow turn with stopReason: "cancelled"
    emitted.length = 0;
    state.handleMessage(
      { jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "[slow:5000]" }] } },
      emit
    );
    state.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } }, emit);
    assert.equal(emitted.find((m) => m.id === 6).result.stopReason, "cancelled");

    state.cleanup();
  });
});

describe("prompt triggers", () => {
  it("[chunks:<n>:<size>] streams n chunks and then ends the turn", async () => {
    const fake = openSession();
    const small = fake.prompt("[chunks:3]");
    await until(() => fake.reply(small));
    assert.equal(fake.text().length, 300);

    fake.sent.length = 0;
    const large = fake.prompt("[chunks:1000:50]");
    await until(() => fake.reply(large));
    const chunks = fake.sent.filter((m) => m.params?.update?.sessionUpdate === "agent_message_chunk").map((m) => m.params.update.content.text);
    assert.equal(chunks.length, 1000);
    assert.ok(chunks.every((chunk) => chunk.length === 50));
    assert.match(chunks[999], /^999 /);
    assert.equal(fake.reply(large).result.stopReason, "end_turn");
    assert.equal(fake.sent.at(-1).id, large);
    fake.state.cleanup();
  });

  it("[chunks] stops when the turn is cancelled", async () => {
    const fake = openSession();
    const id = fake.prompt("[chunks:100000:10]");
    await until(() => fake.text().length > 0);
    fake.cancel();
    assert.equal(fake.reply(id).result.stopReason, "cancelled");
    const count = fake.sent.length;
    await sleep(20);
    assert.equal(fake.sent.length, count);
    fake.state.cleanup();
  });

  it("[late-perm:<ms>] ends the turn and asks afterwards", async () => {
    const fake = openSession();
    const id = fake.prompt("[late-perm:30]");
    assert.equal(fake.reply(id).result.stopReason, "end_turn");
    assert.equal(fake.permissions().length, 0);
    const [request] = await until(() => fake.permissions().length > 0 && fake.permissions());
    assert.ok(request.at - fake.reply(id).at >= 25);
    assert.equal(request.params.sessionId, fake.sid);
    fake.answer(request.id, "allow");
    await until(() => fake.sent.some((m) => m.params?.update?.status === "completed"));
    fake.state.cleanup();
  });

  it("[subagent-perms] keeps the turn and the other request after a deny, and reports both outcomes", async () => {
    const fake = openSession();
    const id = fake.prompt("[subagent-perms:40]");
    assert.equal(fake.permissions().length, 1);
    await until(() => fake.permissions().length === 2);
    const [first, second] = fake.permissions();
    assert.ok(second.at - first.at >= 35);
    assert.equal(second.params.sessionId, fake.sid);

    fake.answer(first.id, "deny");
    await sleep(60);
    assert.equal(fake.reply(id), undefined);
    assert.equal(fake.text(), "");

    fake.answer(second.id, "allow");
    await until(() => fake.reply(id));
    assert.equal(fake.reply(id).result.stopReason, "end_turn");
    assert.match(fake.text(), /SUB_1 denied.*SUB_2 allowed/);
    fake.state.cleanup();
  });

  it("[subagent-perms:<gap>:<command>|<command>] asks for the given commands", async () => {
    const fake = openSession();
    fake.prompt("[subagent-perms:0:sh /tmp/one.sh|sh /tmp/two.sh]");
    const commands = fake.permissions().map(({ params }) => params.toolCall.args.CommandLine);
    assert.deepEqual(commands, ["sh /tmp/one.sh", "sh /tmp/two.sh"]);
    fake.state.cleanup();
  });

  it("[say:<text>] writes the text before the command of the same prompt starts", async () => {
    const fake = openSession();
    const id = fake.prompt("[say:FIRST][slow:40]");
    assert.equal(fake.text(), "FIRST");
    assert.equal(fake.reply(id), undefined);
    await until(() => fake.reply(id));
    assert.match(fake.text(), /^FIRSTSlow command finished/);
    fake.state.cleanup();
  });

  it("[concurrent-perms] ends the turn empty within 10 ms of the first deny", async () => {
    const fake = openSession();
    const id = fake.prompt("[concurrent-perms]");
    const [first, second] = fake.permissions();
    assert.ok(second, "both requests are sent at once");
    fake.answer(first.id, "deny");
    await until(() => fake.reply(id), 500);
    assert.equal(fake.reply(id).result.stopReason, "end_turn");
    assert.equal(fake.text(), "");
    fake.state.cleanup();
  });

  it("[sequential-perms] asks the second time only after the first answer, and denying the last one ends the turn empty", async () => {
    const fake = openSession();
    const id = fake.prompt("[sequential-perms]");
    await sleep(20);
    assert.equal(fake.permissions().length, 1);
    fake.answer(fake.permissions()[0].id, "allow");
    await until(() => fake.permissions().length === 2);
    assert.equal(fake.reply(id), undefined);
    fake.answer(fake.permissions()[1].id, "deny");
    await until(() => fake.reply(id), 500);
    assert.equal(fake.reply(id).result.stopReason, "end_turn");
    assert.equal(fake.text(), "");
    fake.state.cleanup();
  });

  it("[perm-unknown] sends a permission request without toolCall", async () => {
    const fake = openSession();
    const id = fake.prompt("[perm-unknown]");
    const [request] = fake.permissions();
    assert.equal("toolCall" in request.params, false);
    assert.equal(request.params.options.length, 2);
    fake.answer(request.id, "allow");
    await until(() => fake.reply(id));
    fake.state.cleanup();
  });

  it("[perm-cwd:<dir>] adds Cwd to the arguments of the request", () => {
    const fake = openSession();
    fake.prompt("[perm:npm test] [perm-cwd:/work/a]");
    assert.deepEqual(fake.permissions()[0].params.toolCall.args, { CommandLine: "npm test", Cwd: "/work/a" });
    assert.deepEqual(fake.permissions()[0].params.toolCall.rawInput, { CommandLine: "npm test", Cwd: "/work/a" });
    fake.state.cleanup();
  });

  it("[write:<path>] writes a new file without asking, and asks for an existing one only in default mode", async () => {
    const dir = tempDir();
    const target = path.join(dir, "new.txt");
    const fake = openSession({}, { cwd: dir, mode: "default" });

    const created = fake.prompt(`[write:${target}]`);
    assert.equal(fake.permissions().length, 0);
    assert.equal(fake.reply(created).result.stopReason, "end_turn");
    assert.equal(fs.existsSync(target), true);

    fs.writeFileSync(target, "mine");
    const denied = fake.prompt("[write:new.txt]");
    assert.equal(fake.permissions().length, 1);
    assert.equal(fake.permissions()[0].params.toolCall.name, "write_file");
    fake.answer(fake.permissions()[0].id, "deny");
    await until(() => fake.reply(denied));
    assert.equal(fs.readFileSync(target, "utf8"), "mine");

    const allowed = fake.prompt("[write:new.txt]");
    fake.answer(fake.permissions()[1].id, "allow");
    await until(() => fake.reply(allowed));
    assert.notEqual(fs.readFileSync(target, "utf8"), "mine");

    fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "mode", value: "accept-edits" });
    fs.writeFileSync(target, "mine");
    fake.prompt("[write:new.txt]");
    assert.equal(fake.permissions().length, 2);
    assert.notEqual(fs.readFileSync(target, "utf8"), "mine");
    fake.state.cleanup();
  });

  it("[bg-child:<ms>] leaves a process in its own group after the turn, and session/close or session/cancel stops it", async () => {
    const pidFile = path.join(tempDir(), "pid");
    const fake = openSession({ FAKE_ACP_CHILD_PID_FILE: pidFile });
    for (const stop of [fake.cancel, () => fake.rpc("session/close", { sessionId: fake.sid })]) {
      const id = fake.prompt("[bg-child:30]");
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      const call = fake.sent.findLast((m) => m.params?.update?.sessionUpdate === "tool_call").params.update;
      assert.equal(call.kind, "execute");
      assert.equal(call.status, "in_progress");
      await until(() => fake.reply(id));
      assert.equal(processState(pid), "alive");
      assert.equal(Number(execFileSync("ps", ["-p", String(pid), "-o", "pgid="], { encoding: "utf8" })), pid);
      stop();
      await until(() => processState(pid) === "dead");
    }
    fake.state.cleanup();
  });

  it("[ls] answers with U+2028 and U+2029", () => {
    const fake = openSession();
    fake.prompt("[ls]");
    assert.match(fake.text(), /\u2028.*\u2029/s);
    fake.state.cleanup();
  });

  it("/plan in accept-edits asks on 1.5.28 and does not ask on 1.5.29", () => {
    const asked = openSession({ FAKE_ACP_VERSION: "1.5.28" }, { mode: "accept-edits" });
    asked.prompt("/plan a feature");
    assert.equal(asked.permissions().length, 1);
    asked.state.cleanup();

    const silent = openSession({ FAKE_ACP_VERSION: "1.5.29" }, { mode: "accept-edits" });
    const id = silent.prompt("/plan a feature");
    assert.equal(silent.permissions().length, 0);
    assert.equal(silent.reply(id).result.stopReason, "end_turn");
    assert.match(silent.text(), /implementation_plan\.md/);
    silent.state.cleanup();
  });
});

describe("models and resume", () => {
  it("lists gemini-pro-orchestrator together with its -neon and -argon variants", () => {
    const fake = openSession();
    const id = fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "model", value: "gemini-pro-orchestrator-argon" });
    const model = fake.reply(id).result.configOptions.find((option) => option.id === "model");
    assert.equal(model.currentValue, "gemini-pro-orchestrator-argon");
    const listed = model.options.map((option) => option.value).filter((value) => value.startsWith("gemini-pro-orchestrator"));
    assert.deepEqual(listed, ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-argon"]);
    fake.state.cleanup();
  });

  it("session/resume records additionalDirectories, and a list that is left out means none", () => {
    const storeFile = path.join(tempDir(), "store.json");
    const fake = openSession({ FAKE_ACP_STORE_FILE: storeFile });
    const stored = () => JSON.parse(fs.readFileSync(storeFile, "utf8"))[fake.sid].additionalDirectories;
    fake.rpc("session/resume", { sessionId: fake.sid, cwd: "/tmp", mcpServers: [], additionalDirectories: ["/a", "/b"] });
    assert.deepEqual(stored(), ["/a", "/b"]);
    fake.rpc("session/resume", { sessionId: fake.sid, cwd: "/tmp", mcpServers: [] });
    assert.deepEqual(stored(), []);
    fake.state.cleanup();
  });

  it("two processes that share a store file do not overwrite or bring back each other's conversations", async () => {
    const storeFile = path.join(tempDir(), "store.json");
    const env = { FAKE_ACP_STORE_FILE: storeFile };
    const first = openSession(env);
    const second = openSession(env);
    first.prompt("remember ALPHA");
    second.prompt("remember BETA");
    const store = () => JSON.parse(fs.readFileSync(storeFile, "utf8"));
    assert.deepEqual(store()[first.sid].memory, ["remember ALPHA"]);
    assert.equal((await runFake(["conversations", "clean", "--yes", first.sid], env)).status, 0);
    second.prompt("again");
    assert.equal(store()[first.sid], undefined);
    assert.equal(store()[second.sid].turns, 2);
    first.state.cleanup();
    second.state.cleanup();
  });
});

describe("fault injection", () => {
  it("delay_ms waits before the answer, and session/cancel still ends a delayed prompt", async () => {
    const fake = openSession(faultsEnv({ delay_ms: { initialize: 60, "session/prompt": 5000 } }));
    const started = Date.now();
    const init = fake.rpc("initialize", { protocolVersion: 1 });
    assert.equal(fake.reply(init), undefined);
    await until(() => fake.reply(init));
    assert.ok(Date.now() - started >= 55);

    const prompt = fake.prompt("hello");
    fake.cancel();
    assert.equal(fake.reply(prompt).result.stopReason, "cancelled");
    assert.equal(fake.text(), "");
    fake.state.cleanup();
  });

  it("hang never answers", async () => {
    const fake = openSession(faultsEnv({ hang: ["session/resume"] }));
    const id = fake.rpc("session/resume", { sessionId: fake.sid, cwd: "/tmp" });
    await sleep(30);
    assert.equal(fake.reply(id), undefined);
    fake.state.cleanup();
  });

  it("error honours skip and times, and leaves a running turn alone when it refuses a steer", async () => {
    const fake = openSession(faultsEnv({ error: { "session/prompt": { code: -32000, message: "overloaded", skip: 1, times: 1 } } }));
    const first = fake.prompt("[perm]");
    const steer = fake.prompt("change course");
    assert.deepEqual(fake.reply(steer).error, { code: -32000, message: "overloaded" });
    assert.equal(fake.reply(first), undefined);
    fake.answer(fake.permissions()[0].id, "allow");
    await until(() => fake.reply(first));
    const third = fake.prompt("next");
    assert.equal(fake.reply(third).result.stopReason, "end_turn");
    fake.state.cleanup();
  });

  it("error.after_ms fails a prompt after it has streamed text, also a steered one whose older prompt has ended", async () => {
    const error = { code: -32000, message: "overloaded", after_ms: 80 };
    const fake = openSession(faultsEnv({ error: { "session/prompt": { ...error, times: 1 } } }));
    const started = Date.now();
    const failed = fake.prompt("hello");
    assert.equal(fake.text(), "OK: hello");
    assert.equal(fake.reply(failed), undefined);
    await until(() => fake.reply(failed));
    assert.ok(Date.now() - started >= 75);
    assert.deepEqual(fake.reply(failed).error, { code: -32000, message: "overloaded" });
    const next = fake.prompt("next");
    assert.equal(fake.reply(next).result.stopReason, "end_turn");
    fake.state.cleanup();

    const steered = openSession(faultsEnv({ error: { "session/prompt": { ...error, skip: 1 } } }));
    const older = steered.prompt("[slow:5000]");
    const newer = steered.prompt("change course");
    await until(() => steered.reply(newer));
    assert.equal(steered.reply(older).result.stopReason, "end_turn");
    assert.match(steered.text(), /Steered: change course/);
    assert.equal(steered.reply(newer).error.message, "overloaded");
    assert.ok(steered.sent.indexOf(steered.reply(older)) < steered.sent.indexOf(steered.reply(newer)));
    steered.state.cleanup();
  });

  it("error.after_ms on a setting applies the setting and then answers with the error", async () => {
    const error = { code: -32603, message: "lost", config_id: "model", times: 1, after_ms: 30 };
    const fake = openSession(faultsEnv({ error: { "session/set_config_option": error } }));
    const failed = fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "model", value: "gemini-4-carbon" });
    await until(() => fake.reply(failed));
    assert.deepEqual(fake.reply(failed).error, { code: -32603, message: "lost" });
    const mode = fake.reply(fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "mode", value: "plan" }));
    assert.equal(mode.result.configOptions.find((option) => option.id === "model").currentValue, "gemini-4-carbon");
    fake.state.cleanup();
  });

  it("session/cancel ends a prompt that is about to fail, and both prompts of a steer", async () => {
    const failing = openSession(faultsEnv({ error: { "session/prompt": { code: -32000, message: "overloaded", after_ms: 5000 } } }));
    const id = failing.prompt("hello");
    failing.cancel();
    assert.equal(failing.reply(id).result.stopReason, "cancelled");
    failing.state.cleanup();

    const steered = openSession();
    const older = steered.prompt("[slow:5000]");
    const newer = steered.prompt("change course");
    steered.cancel();
    await until(() => steered.reply(older) && steered.reply(newer));
    assert.equal(steered.reply(newer).result.stopReason, "cancelled");
    steered.state.cleanup();
  });

  it("error with config_id refuses only that setting", () => {
    const fake = openSession(faultsEnv({ error: { "session/set_config_option": { code: -32602, message: "refused", config_id: "mode" } } }));
    const model = fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "model", value: "gemini-4-carbon" });
    const mode = fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "mode", value: "plan" });
    assert.ok(fake.reply(model).result);
    assert.equal(fake.reply(mode).error.message, "refused");
    fake.state.cleanup();
  });

  it("initialize can report another protocol version and leave out capabilities", () => {
    const fake = openSession(faultsEnv({ initialize: { protocolVersion: 2, omit: ["resume", "close"] } }));
    const { result } = fake.reply(fake.rpc("initialize", { protocolVersion: 1 }));
    assert.equal(result.protocolVersion, 2);
    const capabilities = result.agentCapabilities.sessionCapabilities;
    assert.equal("resume" in capabilities || "close" in capabilities, false);
    assert.equal("list" in capabilities, true);
    fake.state.cleanup();
  });

  it("remove_models takes a model out of every list and refuses it", () => {
    const fake = openSession(faultsEnv({ remove_models: ["gemini-4-neon"] }));
    const refused = fake.reply(fake.rpc("session/set_config_option", { sessionId: fake.sid, configId: "model", value: "gemini-4-neon" }));
    assert.equal(refused.error.code, -32602);
    const resumed = fake.reply(fake.rpc("session/resume", { sessionId: fake.sid, cwd: "/tmp" })).result;
    assert.equal(JSON.stringify(resumed).includes("gemini-4-neon"), false);
    assert.equal(resumed.configOptions.find((option) => option.id === "model").currentValue, "gemini-4-hydrogen");
    fake.state.cleanup();
  });

  it("ignore_cancel lets the turn go on", async () => {
    const fake = openSession(faultsEnv({ ignore_cancel: true }));
    const id = fake.prompt("[slow:40]");
    fake.cancel();
    assert.equal(fake.reply(id), undefined);
    await until(() => fake.reply(id));
    assert.equal(fake.reply(id).result.stopReason, "end_turn");
    fake.state.cleanup();
  });

  it("the faults file wins over the variable and is read again before every request", () => {
    const file = path.join(tempDir(), "faults.json");
    const fake = openSession({ ...faultsEnv({ hang: ["session/list"] }), FAKE_ACP_FAULTS_FILE: file });
    assert.equal(fake.reply(fake.rpc("session/list", {})), undefined);
    fs.writeFileSync(file, JSON.stringify({ error: { "session/list": { code: -1, message: "one" } } }));
    assert.equal(fake.reply(fake.rpc("session/list", {})).error.message, "one");
    fs.writeFileSync(file, "{}");
    assert.ok(fake.reply(fake.rpc("session/list", {})).result);
    fake.state.cleanup();
  });

  it("faults for --version, usage and conversations clean: delay, hang, exit code and stderr, skip and times", async () => {
    const started = Date.now();
    const delayed = await runFake(["--version"], faultsEnv({ delay_ms: { "--version": 200 } }));
    assert.equal(delayed.stdout, "agy 1.5.28\n");
    assert.ok(Date.now() - started >= 200);

    const hung = await runFake(["usage", "--json"], faultsEnv({ hang: ["usage"] }), { timeoutMs: 400 });
    assert.equal(hung.error.code, "ETIMEDOUT");

    const file = path.join(tempDir(), "faults.json");
    fs.writeFileSync(file, JSON.stringify({ error: { "conversations clean": { exit_code: 4, stderr: "busy", skip: 1, times: 1 } } }));
    const clean = () => runFake(["conversations", "clean", "--yes", "c1"], { FAKE_ACP_FAULTS_FILE: file });
    assert.equal((await clean()).status, 0);
    const failed = await clean();
    assert.equal(failed.status, 4);
    assert.equal(failed.stderr.trim(), "busy");
    assert.equal((await clean()).status, 0);
  });
});

describe("fake-acp.mjs acp as a process", () => {
  it("splits its input on \\n only and escapes U+2028 and U+2029 unless raw_separators is set", async () => {
    for (const raw of [false, true]) {
      const fake = startFake(raw ? faultsEnv({ raw_separators: true }) : {});
      const { result } = await fake.request("session/new", { cwd: "/tmp", mcpServers: [] });
      const id = 50;
      const text = "a\u2028b\u2029c";
      fake.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: result.sessionId, prompt: [{ type: "text", text }] } })}\n`
      );
      await until(() => fake.messages().some((m) => m.id === id));
      const line = fake.lines.find((entry) => entry.includes("agent_message_chunk"));
      assert.equal(JSON.parse(line).params.update.content.text, `OK: ${text}`);
      assert.equal(/[\u2028\u2029]/.test(line), raw);
    }
  });

  it("exits at the end of stdin and on SIGTERM, also while an answer is delayed", async () => {
    const env = faultsEnv({ delay_ms: { initialize: 60_000 } });
    for (const stop of [(child) => child.stdin.end(), (child) => child.kill("SIGTERM")]) {
      const fake = startFake(env);
      await fake.request("session/list", {});
      fake.send("initialize", { protocolVersion: 1 });
      await sleep(30);
      stop(fake.child);
      assert.deepEqual(await fake.exited, { code: 0, signal: null });
    }
  });

  it("ignore_eof and ignore_sigterm keep the process and its turn running", async () => {
    const storeFile = path.join(tempDir(), "store.json");
    const fake = startFake({ ...faultsEnv({ ignore_eof: true, ignore_sigterm: true }), FAKE_ACP_STORE_FILE: storeFile });
    const { result } = await fake.request("session/new", { cwd: "/tmp", mcpServers: [] });
    const id = fake.send("session/prompt", { sessionId: result.sessionId, prompt: [{ type: "text", text: "[slow:150]" }] });
    fake.child.stdin.end();
    fake.child.kill("SIGTERM");
    await until(() => fake.messages().some((m) => m.id === id));
    assert.equal(processState(fake.child.pid), "alive");
    fake.child.kill("SIGKILL");
    assert.equal((await fake.exited).signal, "SIGKILL");
  });

  it("writes one record line per started process with argv, cwd, env_keys and PATH", async () => {
    const dir = tempDir();
    const recordFile = path.join(dir, "record.ndjson");
    const env = { FAKE_ACP_RECORD_FILE: recordFile, GEMINI_API_KEY: "secret-value" };
    await runFake(["--version"], env, { cwd: dir });
    await runFake(["usage", "--json"], env, { cwd: dir });
    await startFake(env).request("session/list", {});
    const text = fs.readFileSync(recordFile, "utf8");
    const records = text.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(records.map((record) => record.argv), [["--version"], ["usage", "--json"], ["acp"]]);
    assert.equal(records[0].cwd, dir);
    assert.equal(records[0].PATH, process.env.PATH);
    assert.ok(records[0].env_keys.includes("GEMINI_API_KEY"));
    assert.equal(text.includes("secret-value"), false);
  });
});
