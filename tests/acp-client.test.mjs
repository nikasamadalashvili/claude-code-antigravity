// SPDX-License-Identifier: MIT
// Unit and integration tests for lib/acp-permissions.mjs and lib/acp-client.mjs (Task 1.2).
// Runs strictly against tests/fake-acp.mjs (0 real `agy` calls).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  STRIPPED_ENV_KEYS,
  buildAgyChildEnv,
  createAcpClient
} from "../plugins/antigravity/scripts/lib/acp-client.mjs";
import {
  buildPermissionCancelledResponse,
  buildPermissionResponse,
  parsePermissionRequest,
  resolvePermissionOptionId
} from "../plugins/antigravity/scripts/lib/acp-permissions.mjs";
import { createLineSplitter } from "../plugins/antigravity/scripts/lib/ndjson.mjs";
import { TESTS_DIR, makeTempDir, rmrf } from "./helpers.mjs";

const FAKE_ACP = path.join(TESTS_DIR, "fake-acp.mjs");
const tempDirs = [];
const openClients = [];

function tempDir(prefix = "agy-acp-client-test-") {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function trackClient(client) {
  openClients.push(client);
  return client;
}

/** A client on the fake with the given faults. `wire` collects every message that the client sends. */
function faultyClient(faults = {}, { env = {}, cwd = tempDir() } = {}) {
  const wire = [];
  const client = trackClient(
    createAcpClient({
      agyBin: FAKE_ACP,
      cwd,
      env: { ...process.env, FAKE_ACP_FAULTS: JSON.stringify(faults), ...env },
      spawnFn: (...args) => {
        const child = spawn(...args);
        const write = child.stdin.write.bind(child.stdin);
        child.stdin.write = (line, ...rest) => {
          wire.push(JSON.parse(line));
          return write(line, ...rest);
        };
        return child;
      }
    })
  );
  return { client, wire, cwd };
}

/** A client on a child that exists only in this process. `onMessage(message, send)` plays `agy`. */
function scriptedClient(onMessage, { blockedStdin = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const send = (message) => child.stdout.write(`${JSON.stringify(message)}\n`);
  const splitter = createLineSplitter((line) => onMessage(JSON.parse(line), send));
  child.stdin = new Writable({
    write(chunk, encoding, done) {
      if (blockedStdin) return;
      splitter.push(chunk);
      done();
    }
  });
  child.stdin.on("finish", () => child.emit("close", 0, null));
  return { client: createAcpClient({ agyBin: "agy", cwd: "/tmp", env: {}, spawnFn: () => child }), send };
}

const initializeResult = (sessionCapabilities, protocolVersion = 1) => ({
  protocolVersion,
  agentInfo: { name: "Antigravity ACP Server", version: "1.6.0" },
  agentCapabilities: { sessionCapabilities }
});

afterEach(async () => {
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      await c.close({ graceMs: 500 });
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmrf(tempDirs.pop());
  }
});

const permissionRequest = (id, params) => ({ jsonrpc: "2.0", id, method: "session/request_permission", params });
const ALLOW_DENY = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" }
];

describe("lib/acp-permissions.mjs", () => {
  it("parses a run_command request and keeps the string id", () => {
    const { received_at, ...parsed } = parsePermissionRequest(
      permissionRequest("1", {
        sessionId: "sess-1",
        toolCall: {
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          name: "run_command",
          args: { CommandLine: "echo ACP_OK" },
          status: "pending",
          kind: "execute",
          title: "echo ACP_OK",
          rawInput: { CommandLine: "echo ACP_OK" }
        },
        options: ALLOW_DENY
      })
    );
    assert.ok(Date.parse(received_at) <= Date.now());
    assert.deepEqual(parsed, {
      raw_id: "1",
      request_id: "1",
      shape: "v1",
      tool_call_id: "call_1",
      tool_name: "run_command",
      tool_kind: "execute",
      title: "echo ACP_OK",
      description: null,
      command: "echo ACP_OK",
      cwd: null,
      path: null,
      raw_input: { CommandLine: "echo ACP_OK" },
      locations: [],
      diff_content: [],
      options: [
        { option_id: "allow", name: "Allow", kind: "allow_once" },
        { option_id: "deny", name: "Deny", kind: "reject_once" }
      ],
      raw_payload: null
    });
  });

  it("parses a write_file request with locations and diff content, and keeps a number id", () => {
    const file = "/tmp/brain/sess-2/implementation_plan.md";
    const parsed = parsePermissionRequest(
      permissionRequest(42, {
        sessionId: "sess-2",
        toolCall: {
          toolCallId: "call_2",
          name: "write_file",
          kind: "edit",
          title: "Write plan",
          args: { TargetFile: file },
          locations: [{ path: file }],
          content: [{ type: "diff", path: file, newText: "# Plan\n" }]
        },
        options: ALLOW_DENY
      })
    );
    assert.strictEqual(parsed.raw_id, 42);
    assert.equal(parsed.request_id, "42");
    assert.equal(parsed.tool_name, "write_file");
    assert.equal(parsed.path, file);
    assert.deepEqual(parsed.locations, [{ path: file }]);
    assert.deepEqual(parsed.diff_content, [{ type: "diff", path: file, newText: "# Plan\n" }]);
  });

  it("reads command, cwd and path from rawInput before args, and path from locations, then from the diff", () => {
    const parse = (toolCall) => parsePermissionRequest(permissionRequest("1", { toolCall, options: ALLOW_DENY }));

    const both = parse({
      rawInput: { CommandLine: "npm test", Cwd: "/raw" },
      args: { CommandLine: "other", Cwd: "/args", Path: "/args/file" }
    });
    assert.equal(both.command, "npm test");
    assert.equal(both.cwd, "/raw");
    assert.equal(both.path, "/args/file");
    assert.equal(parse({ args: { cwd: "/lower" } }).cwd, "/lower");

    const diff = { type: "diff", path: "/repo/diff.mjs", newText: "x" };
    assert.equal(parse({ locations: [{ path: "/repo/location.mjs" }], content: [diff] }).path, "/repo/location.mjs");
    assert.equal(parse({ content: [{ type: "content" }, diff] }).path, "/repo/diff.mjs");
    assert.deepEqual(parse({ content: [{ type: "content" }, diff] }).diff_content, [diff]);
  });

  it("passes on a request without toolCall with its raw payload, and never throws", () => {
    const params = { sessionId: "s", title: "Run tests", subject: { type: "command", command: "npm test" }, options: ALLOW_DENY };
    const { received_at, ...parsed } = parsePermissionRequest(permissionRequest("7", params));
    assert.ok(received_at);
    assert.deepEqual(parsed, {
      raw_id: "7",
      request_id: "7",
      shape: "unknown",
      tool_call_id: null,
      tool_name: null,
      tool_kind: null,
      title: null,
      description: null,
      command: null,
      cwd: null,
      path: null,
      raw_input: {},
      locations: [],
      diff_content: [],
      options: [
        { option_id: "allow", name: "Allow", kind: "allow_once" },
        { option_id: "deny", name: "Deny", kind: "reject_once" }
      ],
      raw_payload: params
    });

    for (const odd of [undefined, null, "text", {}, { toolCall: null, options: "x" }, { toolCall: "x" }, { toolCall: { args: 1, locations: [null], content: {} }, options: [null, {}] }]) {
      const result = parsePermissionRequest(permissionRequest("8", odd));
      assert.deepEqual(result.options, []);
      assert.equal(result.command, null);
    }
  });

  it("matches options by kind, never by id, and refuses a decision that no option fits", () => {
    const customOptions = [
      { option_id: "permit_once", name: "Permit Once", kind: "allow_once" },
      { option_id: "forbid_always", name: "Forbid Always", kind: "reject_always" }
    ];
    assert.equal(resolvePermissionOptionId(customOptions, "allow"), "permit_once");
    assert.equal(resolvePermissionOptionId(customOptions, "deny"), "forbid_always");
    assert.equal(
      resolvePermissionOptionId(
        [
          { option_id: "always", kind: "allow_always" },
          { option_id: "once", kind: "allow_once" }
        ],
        "allow"
      ),
      "once"
    );
    assert.equal(resolvePermissionOptionId([{ option_id: "allow", name: "Allow", kind: "allow_for_an_hour" }], "allow"), null);
    assert.equal(resolvePermissionOptionId([], "deny"), null);

    const parsed = { raw_id: "99", options: customOptions };
    const answer = (outcome) => ({ jsonrpc: "2.0", id: "99", result: { outcome } });
    assert.deepEqual(buildPermissionResponse(parsed, { decision: "allow" }), answer({ outcome: "selected", optionId: "permit_once" }));
    assert.deepEqual(buildPermissionResponse(parsed, { decision: "deny" }), answer({ outcome: "selected", optionId: "forbid_always" }));
    assert.deepEqual(buildPermissionResponse(parsed, { decision: "cancel" }), answer({ outcome: "cancelled" }));
    assert.deepEqual(buildPermissionCancelledResponse(7), { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "cancelled" } } });

    const denyOnly = { raw_id: "100", options: [{ option_id: "deny", name: "Deny", kind: "reject_once" }] };
    assert.throws(() => buildPermissionResponse(denyOnly, { decision: "allow" }), { code: "INVALID_PARAMS", retryable: false });
  });
});

describe("lib/acp-client.mjs (ACP stdio client)", () => {
  it("strips GEMINI_API_KEY and GOOGLE_API_KEY and refuses forbidden flags", () => {
    assert.deepEqual(STRIPPED_ENV_KEYS, ["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    const built = buildAgyChildEnv({
      PATH: "/usr/bin",
      GEMINI_API_KEY: "secret-1",
      GOOGLE_API_KEY: "secret-2",
      CUSTOM_OK: "yes"
    });
    assert.equal("GEMINI_API_KEY" in built, false);
    assert.equal("GOOGLE_API_KEY" in built, false);
    assert.equal(built.CUSTOM_OK, "yes");

    for (const badFlag of ["--sandbox", "--settings", "--settings={}", "--dangerously-skip-permissions"]) {
      assert.throws(
        () => createAcpClient({ agyBin: FAKE_ACP, extraArgs: [badFlag] }),
        (err) => err.code === "INVALID_PARAMS"
      );
    }
  });

  it("spawns fake-acp with stripped API keys, no forbidden flags, initializes, and runs a normal prompt", async () => {
    const dir = tempDir();
    const recordFile = path.join(dir, "record.ndjson");

    const client = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: {
          ...process.env,
          GEMINI_API_KEY: "should-be-stripped",
          GOOGLE_API_KEY: "should-be-stripped",
          FAKE_ACP_RECORD_FILE: recordFile
        }
      })
    );

    assert.equal(client.alive, true);
    assert.ok(Number.isInteger(client.pid));

    const init = await client.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.equal(client.agentCapabilities.promptCapabilities.embeddedContext, true);
    assert.equal(client.agentInfo.name, "Antigravity ACP Server");

    const updates = [];
    client.on("update", (u) => updates.push(u));

    const sess = await client.sessionNew({ cwd: dir, additionalDirectories: [path.join(dir, "extra")] });
    assert.ok(sess.sessionId);
    assert.deepEqual(sess._meta.antigravity.additionalDirectories, [path.join(dir, "extra")]);
    assert.equal(sess._meta.antigravity.systemPromptAppendApplied, false);

    const { rpcId, promise } = await client.prompt(sess.sessionId, {
      text: "Hello ACP",
      embeddedContext: [{ uri: "diff:///working-tree", mime_type: "text/x-diff", text: "+hello" }]
    });
    assert.ok(Number.isInteger(rpcId));
    const res = await promise;
    assert.equal(res.stopReason, "end_turn");

    const textChunk = updates.find((u) => u.update?.sessionUpdate === "agent_message_chunk");
    assert.ok(textChunk.update.content.text.includes("OK: Hello ACP"));
    assert.ok(textChunk.update.content.text.includes("EMBEDDED:+hello"));
    assert.equal(textChunk.update.content.text.includes("SYS:"), false);

    // Confirm recorded spawn had stripped API keys and only `acp` argv
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8").trim());
    assert.deepEqual(record.argv, ["acp"]);
    assert.equal(record.keyEnv.GEMINI_API_KEY, false);
    assert.equal(record.keyEnv.GOOGLE_API_KEY, false);

    await client.sessionClose(sess.sessionId);
    await client.close();
    assert.equal(client.alive, false);
  });

  it("gates _meta.antigravity.systemPrompt.append on both explicit input and agent capability", async () => {
    const dir = tempDir();

    // Enabled capability + explicit append -> applied
    const c1 = trackClient(createAcpClient({ agyBin: FAKE_ACP, cwd: dir }));
    await c1.initialize();
    const s1 = await c1.sessionNew({ cwd: dir, systemPromptAppend: "BE_CONCISE" });
    assert.equal(s1._meta.antigravity.systemPromptAppendApplied, true);
    const updates1 = [];
    c1.on("update", (u) => updates1.push(u));
    const { promise: p1 } = await c1.prompt(s1.sessionId, { text: "Check" });
    await p1;
    assert.ok(
      updates1.some((u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text.includes("SYS:BE_CONCISE"))
    );

    // Disabled capability + explicit append -> omitted
    const c2 = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, FAKE_ACP_DISABLE_SYSTEM_PROMPT_APPEND: "1" }
      })
    );
    await c2.initialize();
    const s2 = await c2.sessionNew({ cwd: dir, systemPromptAppend: "SHOULD_NOT_SEND" });
    assert.equal(s2._meta.antigravity.systemPromptAppendApplied, false);
  });

  it("emits permission_request with the string id, also for an unknown shape, and answers by option.kind", async () => {
    const dir = tempDir();
    const client = trackClient(createAcpClient({ agyBin: FAKE_ACP, cwd: dir }));
    await client.initialize();
    const sess = await client.sessionNew({ cwd: dir });

    const seenPerms = [];
    client.on("permission_request", ({ rawMessage, parsed }) => {
      seenPerms.push({ rawMessage, parsed });
      const reply = buildPermissionResponse(parsed, { decision: "allow" });
      client.sendResponse(reply.id, reply.result);
    });

    const updates = [];
    client.on("update", (u) => updates.push(u));

    const { promise: p1 } = await client.prompt(sess.sessionId, { text: "[perm-custom-options:echo CUSTOM_OK]" });
    const r1 = await p1;
    assert.equal(r1.stopReason, "end_turn");
    assert.equal(seenPerms.length, 1);
    assert.equal(typeof seenPerms[0].rawMessage.id, "string");
    assert.equal(seenPerms[0].parsed.raw_id, "1");
    assert.equal(seenPerms[0].parsed.shape, "v1");
    assert.ok(
      updates.some((u) => u.update?.sessionUpdate === "agent_message_chunk" && u.update.content.text.includes("Executed: echo CUSTOM_OK"))
    );

    const { promise: p2 } = await client.prompt(sess.sessionId, { text: "[perm-unknown]" });
    assert.equal((await p2).stopReason, "end_turn");
    assert.equal(seenPerms[1].parsed.shape, "unknown");
    assert.deepEqual(seenPerms[1].parsed.raw_payload, seenPerms[1].rawMessage.params);
  });

  it("flushes session/cancel BEFORE permission cancelled response on wire", async () => {
    const dir = tempDir();
    const orderLog = path.join(dir, "order.log");
    const client = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, FAKE_ACP_ORDER_LOG: orderLog }
      })
    );
    await client.initialize();
    const sess = await client.sessionNew({ cwd: dir });

    const permArrived = new Promise((resolve) => {
      client.once("permission_request", resolve);
    });

    const { promise: promptPromise } = await client.prompt(sess.sessionId, { text: "[perm:sleep 30]" });
    const { parsed } = await permArrived;

    // Flush cancel FIRST, then send cancelled response
    await client.cancel(sess.sessionId);
    const cancelResp = buildPermissionCancelledResponse(parsed.raw_id);
    await client.sendResponse(cancelResp.id, cancelResp.result);

    const res = await promptPromise;
    assert.equal(res.stopReason, "cancelled");

    // Allow fake-acp to finish writing the second line
    await new Promise((r) => setTimeout(r, 30));
    const lines = fs.readFileSync(orderLog, "utf8").trim().split("\n");
    assert.equal(lines[0], "session/cancel");
    assert.equal(lines[1], `response:string:${parsed.raw_id}:cancelled`);
  });

  it("supports elicitation_request, sessionResume, sessionList, setConfigOption, and mid-turn steer rpcId", async () => {
    const dir = tempDir();
    const storeFile = path.join(dir, "store.json");
    const client = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, FAKE_ACP_STORE_FILE: storeFile }
      })
    );
    await client.initialize();
    const sess = await client.sessionNew({ cwd: dir });

    // Elicitation event
    client.once("elicitation_request", ({ rawMessage }) => {
      assert.equal(typeof rawMessage.id, "string");
      client.sendResponse(rawMessage.id, { action: "decline" });
    });
    const { promise: elicitP } = await client.prompt(sess.sessionId, { text: "[elicit]" });
    const elicitRes = await elicitP;
    assert.equal(elicitRes.stopReason, "end_turn");

    // setConfigOption + sessionList
    const cfg = await client.setConfigOption(sess.sessionId, "mode", "accept-edits");
    assert.equal(cfg.configOptions.find((c) => c.id === "mode").currentValue, "accept-edits");
    const listed = await client.sessionList({ cwd: dir });
    assert.equal(listed.sessions.length, 1);

    // Mid-turn steer exposes distinct rpcId so caller tracks superseded_prompt_ids
    const p1 = await client.prompt(sess.sessionId, { text: "[slow:2000]" });
    const p2 = await client.prompt(sess.sessionId, { text: "Steer now" });
    assert.notEqual(p1.rpcId, p2.rpcId);
    const [r1, r2] = await Promise.all([p1.promise, p2.promise]);
    assert.equal(r1.stopReason, "end_turn");
    assert.equal(r2.stopReason, "end_turn");

    await client.sessionClose(sess.sessionId);
    await client.close();

    // Cross-process resume
    const client2 = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, FAKE_ACP_STORE_FILE: storeFile }
      })
    );
    await client2.initialize();
    const resumed = await client2.sessionResume({ sessionId: sess.sessionId, cwd: dir });
    assert.equal(resumed.sessionId, sess.sessionId);
    assert.equal(resumed.modes.currentModeId, "default");
  });

  it("handles child crash by rejecting pending RPCs with ACP_ERROR and emitting exit", async () => {
    const dir = tempDir();
    const client = trackClient(createAcpClient({ agyBin: FAKE_ACP, cwd: dir }));
    await client.initialize();
    const sess = await client.sessionNew({ cwd: dir });

    const exited = new Promise((resolve) => client.once("exit", resolve));
    const { promise } = await client.prompt(sess.sessionId, { text: "[crash]" });
    await assert.rejects(promise, (err) => err.code === "ACP_ERROR");
    const info = await exited;
    assert.equal(info.code, 1);
    assert.equal(client.alive, false);
  });

  it("falls back to SIGTERM and SIGKILL in close() when child ignores EOF / SIGTERM", async () => {
    const dir = tempDir();
    const cTerm = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, FAKE_ACP_IGNORE_EOF: "1" }
      })
    );
    await cTerm.initialize();
    const resTerm = await cTerm.close({ graceMs: 120 });
    assert.equal(cTerm.alive, false);
    assert.equal(resTerm.killed, false);

    const cKill = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, FAKE_ACP_IGNORE_EOF: "1", FAKE_ACP_IGNORE_SIGTERM: "1" }
      })
    );
    await cKill.initialize();
    const resKill = await cKill.close({ graceMs: 80 });
    assert.equal(cKill.alive, false);
    assert.equal(resKill.killed, true);
  });

  it("reports the exit soon, also when a command that agy started keeps the pipes open", async () => {
    const spawnFn = (bin, args, options) => spawn("/bin/sh", ["-c", "sleep 5 & exit 3"], options);
    const client = trackClient(createAcpClient({ agyBin: "agy", cwd: "/tmp", env: process.env, spawnFn }));
    const startedAt = Date.now();
    const { code } = await new Promise((resolve) => client.once("exit", resolve));
    assert.equal(code, 3);
    assert.ok(Date.now() - startedAt < 2_000, `after ${Date.now() - startedAt} ms`);
  });

  it("spawns with shell:false, detached:true, stdio pipes, and stripped API keys via spawnFn", async () => {
    const dir = tempDir();
    const calls = [];
    const client = trackClient(
      createAcpClient({
        agyBin: FAKE_ACP,
        cwd: dir,
        env: { ...process.env, GEMINI_API_KEY: "x", GOOGLE_API_KEY: "y" },
        spawnFn: (bin, args, opts) => {
          calls.push({ bin, args, opts });
          return spawn(bin, args, opts);
        }
      })
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["acp"]);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.detached, true);
    assert.deepEqual(calls[0].opts.stdio, ["pipe", "pipe", "pipe"]);
    assert.equal("GEMINI_API_KEY" in calls[0].opts.env, false);
    assert.equal("GOOGLE_API_KEY" in calls[0].opts.env, false);
    await client.initialize();
    await client.close();
  });

  it("handles ENOENT spawn failure and rejects invalid embeddedContext blocks with INVALID_PARAMS", async () => {
    const dir = tempDir();
    const badClient = trackClient(createAcpClient({ agyBin: "/nonexistent/agy-bin-missing", cwd: dir }));
    await assert.rejects(badClient.initialize(), (err) => err.code === "ACP_ERROR");
    assert.equal(badClient.alive, false);

    const okClient = trackClient(createAcpClient({ agyBin: FAKE_ACP, cwd: dir }));
    await okClient.initialize();
    const sess = await okClient.sessionNew({ cwd: dir });

    await assert.rejects(
      okClient.prompt(sess.sessionId, { text: "hi", embeddedContext: [{ uri: "file:///a", text: "a", blob: "YQ==" }] }),
      (err) => err.code === "INVALID_PARAMS"
    );
    const { promise: blobP } = await okClient.prompt(sess.sessionId, {
      text: "blob check",
      embeddedContext: [{ uri: "file:///bin", mime_type: "application/octet-stream", blob: "AQID" }]
    });
    const blobRes = await blobP;
    assert.equal(blobRes.stopReason, "end_turn");
  });

  it("sends protocol version 1 and the capabilities of the bridge in initialize", async () => {
    const { client, wire } = faultyClient();
    await client.initialize();
    assert.deepEqual(wire[0].params, {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: { name: "antigravity-bridge", version: "unknown" }
    });
  });

  it("U+2028 and U+2029 in a prompt and in an answer arrive unchanged", async () => {
    for (const raw_separators of [false, true]) {
      const { client, cwd } = faultyClient({ raw_separators });
      await client.initialize();
      const { sessionId } = await client.sessionNew({ cwd });
      let answer = "";
      client.on("update", ({ update }) => {
        if (update.sessionUpdate === "agent_message_chunk") answer += update.content.text;
      });
      const text = "[ls] one\u2028two\u2029three";
      const { promise } = await client.prompt(sessionId, { text }, { timeoutMs: 3000 });
      assert.equal((await promise).stopReason, "end_turn");
      assert.equal(answer, `OK: ${text} a\u2028b\u2029c`);
    }
  });

  it("sends additionalDirectories in session/new and session/resume, and leaves an empty list out", async () => {
    const { client, wire, cwd } = faultyClient();
    await client.initialize();
    const directories = ["/extra/one", "/extra/two"];
    const { sessionId } = await client.sessionNew({ cwd, additionalDirectories: directories });
    await client.sessionResume({ sessionId, cwd, additionalDirectories: directories });
    await client.sessionNew({ cwd, additionalDirectories: [] });
    await client.sessionResume({ sessionId, cwd });
    const sent = wire.slice(1).map(({ method, params }) => [method, params.additionalDirectories]);
    assert.deepEqual(sent, [
      ["session/new", directories],
      ["session/resume", directories],
      ["session/new", undefined],
      ["session/resume", undefined]
    ]);
    assert.deepEqual(wire[2].params, { sessionId, cwd, mcpServers: [], additionalDirectories: directories });
  });

  it("initialize refuses another protocol version and an agy without resume or close", async () => {
    const { client } = faultyClient({ initialize: { protocolVersion: 2, omit: ["close"] } });
    await assert.rejects(client.initialize(), {
      code: "AGY_INCOMPATIBLE",
      details: { protocol_version: 2, missing: ["close"], agy_version: "1.5.28" }
    });

    for (const [capabilities, missing] of [
      [{ resume: {}, close: null }, ["close"]],
      [{ resume: false, close: {} }, ["resume"]],
      [undefined, ["resume", "close"]]
    ]) {
      const scripted = scriptedClient((message, send) => send({ jsonrpc: "2.0", id: message.id, result: initializeResult(capabilities) }));
      await assert.rejects(scripted.client.initialize(), {
        code: "AGY_INCOMPATIBLE",
        details: { protocol_version: 1, missing, agy_version: "1.6.0" }
      });
      await scripted.client.close();
    }
  });

  it("a request that is not answered in time rejects with ACP_TIMEOUT, its late answer is ignored, and the child stays", async () => {
    const { client, cwd } = faultyClient({ delay_ms: { "session/new": 150 }, hang: ["session/list"] });
    await client.initialize();
    await assert.rejects(client.sessionNew({ cwd }, { timeoutMs: 40 }), {
      code: "ACP_TIMEOUT",
      details: { method: "session/new", timeout_ms: 40 }
    });
    await assert.rejects(client.sessionList({}, { timeoutMs: 40 }), { code: "ACP_TIMEOUT" });
    const { sessionId } = await client.sessionNew({ cwd }, { timeoutMs: 5000 });
    assert.ok(sessionId);
    assert.equal(client.alive, true);
  });

  it("requests have a limit of 60 seconds by default, and session/prompt has none", async (t) => {
    assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 60_000);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { client } = scriptedClient(() => {});
    const outcomes = [];
    const requests = [
      ["initialize", client.initialize()],
      ["session/new", client.sessionNew({ cwd: "/tmp" })],
      ["session/resume", client.sessionResume({ sessionId: "c", cwd: "/tmp" })],
      ["session/list", client.sessionList()],
      ["session/close", client.sessionClose("c")],
      ["session/set_config_option", client.setConfigOption("c", "mode", "plan")],
      ["session/prompt", client.prompt("c", { text: "hi" }).then(({ promise }) => promise)]
    ];
    for (const [method, request] of requests) request.catch((error) => outcomes.push([method, error.code, error.details.method]));
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    t.mock.timers.tick(59_999);
    await settle();
    assert.deepEqual(outcomes, []);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(outcomes, requests.slice(0, -1).map(([method]) => [method, "ACP_TIMEOUT", method]));
    t.mock.timers.tick(60 * 60_000);
    await settle();
    assert.equal(outcomes.length, requests.length - 1);
    t.mock.timers.reset();
    await client.close();
    await settle();
    assert.deepEqual(outcomes.at(-1), ["session/prompt", "ACP_ERROR", undefined]);
  });

  it("the time limit also covers a child that does not read its input", async () => {
    const { client } = scriptedClient(() => {}, { blockedStdin: true });
    await assert.rejects(client.sessionNew({ cwd: "/tmp" }, { timeoutMs: 30 }), { code: "ACP_TIMEOUT" });
    await assert.rejects(client.prompt("c", { text: "hi" }, { timeoutMs: 30 }), { code: "ACP_TIMEOUT" });
  });

  it("prompt and cancel write their line before they return", async () => {
    const { client, wire, cwd } = faultyClient();
    await client.initialize();
    const { sessionId } = await client.sessionNew({ cwd });
    const sent = client.prompt(sessionId, { text: "[slow:5000]" });
    assert.equal(wire.at(-1).method, "session/prompt");
    const flushed = client.cancel(sessionId);
    assert.deepEqual(wire.at(-1), { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    await flushed;
    const { rpcId, promise } = await sent;
    assert.equal(rpcId, wire.at(-2).id);
    assert.equal((await promise).stopReason, "cancelled");
  });

  it("a folder that does not exist is INVALID_PARAMS for cwd, and a missing program is ACP_ERROR", async () => {
    const cwd = path.join(tempDir(), "gone");
    const noFolder = trackClient(createAcpClient({ agyBin: FAKE_ACP, cwd }));
    await assert.rejects(noFolder.initialize(), (error) => error.code === "INVALID_PARAMS" && error.details.field === "cwd");
    await assert.rejects(noFolder.sessionList(), (error) => error.code === "INVALID_PARAMS" && error.details.field === "cwd");

    const noProgram = trackClient(createAcpClient({ agyBin: "/nonexistent/agy", cwd: tempDir() }));
    await assert.rejects(noProgram.initialize(), { code: "ACP_ERROR" });
  });

  it("a JSON-RPC error rejects with ACP_ERROR, rpc_code and rpc_data", async () => {
    const { client } = scriptedClient((message, send) =>
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32002, message: "Session not found", data: { id: "c" } } })
    );
    await assert.rejects(client.sessionResume({ sessionId: "c", cwd: "/tmp" }), {
      code: "ACP_ERROR",
      message: "Session not found",
      details: { rpc_code: -32002, rpc_data: { id: "c" } }
    });
    const { promise } = await client.prompt("c", { text: "hi" });
    await assert.rejects(promise, { code: "ACP_ERROR", details: { rpc_code: -32002, rpc_data: { id: "c" } } });
    await client.close();
  });

  it("an exit rejects every open request with exit_code and signal", async () => {
    const { client, cwd } = faultyClient({ hang: ["session/list"] });
    await client.initialize();
    const { sessionId } = await client.sessionNew({ cwd });
    const list = client.sessionList();
    const { promise } = await client.prompt(sessionId, { text: "[crash-kill]" });
    for (const request of [list, promise]) {
      await assert.rejects(request, { code: "ACP_ERROR", details: { exit_code: null, signal: "SIGKILL" } });
    }
  });

  it("answers an unknown request with -32601 and survives lines that are not JSON-RPC", async () => {
    const answers = [];
    const { client, send } = scriptedClient((message) => answers.push(message));
    for (const odd of [null, [], "x", {}, { id: {}, method: "fs/read_text_file" }, { method: "unknown/notification" }]) send(odd);
    send({ jsonrpc: "2.0", id: "9", method: "terminal/create", params: {} });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(answers, [{ jsonrpc: "2.0", id: "9", error: { code: -32601, message: "Method not found: terminal/create" } }]);
    await client.close();
  });

  it("emits stderr line by line", async () => {
    const { client, cwd } = faultyClient();
    const lines = [];
    client.on("stderr", (line) => lines.push(line));
    const exited = new Promise((resolve) => client.once("exit", resolve));
    await client.initialize();
    const { sessionId } = await client.sessionNew({ cwd });
    const { promise } = await client.prompt(sessionId, { text: "[crash]" });
    await assert.rejects(promise, { code: "ACP_ERROR" });
    await exited;
    assert.deepEqual(lines, ["fake-acp: simulated crash"]);
  });
});
