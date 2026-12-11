// SPDX-License-Identifier: MIT
// Tests for scripts/agy-bridge.mjs: `runCli` with stand-ins, and the CLI as a process with a scripted
// daemon or with the real daemon and tests/fake-acp.mjs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { PassThrough } from "node:stream";
import { after, afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import { runCli } from "../plugins/antigravity/scripts/agy-bridge.mjs";
import { callDaemonRpc } from "../plugins/antigravity/scripts/lib/daemon-client.mjs";
import { listProcesses } from "../plugins/antigravity/scripts/lib/process.mjs";
import { readBridgeVersion } from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { AGY_BRIDGE, makeBridgeEnv, makeTempGitRepo, pause, rmrf, startScriptedDaemon, stopDaemon, waitFor } from "./helpers.mjs";

function makeMemoryIo({ stdinText = null, stdinIsTTY = true, cwd = process.cwd(), env = process.env, ...rest } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let stdoutText = "";
  let stderrText = "";

  stdout.on("data", (c) => {
    stdoutText += c.toString("utf8");
  });
  stderr.on("data", (c) => {
    stderrText += c.toString("utf8");
  });

  if (stdinText !== null) {
    stdin.end(stdinText, "utf8");
  }

  return {
    io: {
      stdin,
      stdout,
      stderr,
      stdinIsTTY,
      cwd,
      env,
      registerSignals: false,
      ...rest
    },
    stdin,
    stdout,
    stderr,
    getStdout: () => stdoutText,
    getStderr: () => stderrText
  };
}

describe("agy-bridge CLI unit tests", () => {
  const unitTmpDirs = [];
  after(() => {
    while (unitTmpDirs.length > 0) rmrf(unitTmpDirs.pop());
  });

  it("has executable mode 0755 and #!/usr/bin/env node shebang", () => {
    const st = fs.statSync(AGY_BRIDGE);
    assert.ok((st.mode & 0o111) !== 0, "agy-bridge.mjs must be executable");
    const firstLine = fs.readFileSync(AGY_BRIDGE, "utf8").split("\n")[0];
    assert.equal(firstLine, "#!/usr/bin/env node");
  });

  it("handles --version, -V, --version --json, and --help for all subcommands (exit 0)", async () => {
    const ver = readBridgeVersion();

    const v1 = makeMemoryIo();
    assert.equal(await runCli(["--version"], v1.io), 0);
    assert.equal(v1.getStdout().trim(), `agy-bridge ${ver}`);

    const v2 = makeMemoryIo();
    assert.equal(await runCli(["--version", "--json"], v2.io), 0);
    assert.deepEqual(JSON.parse(v2.getStdout()), { name: "agy-bridge", version: ver });

    for (const argv of [
      ["--help"],
      ["-h"],
      ["help"],
      ["help", "run"],
      ["run", "--help"],
      ["reply", "--help"],
      ["cancel", "--help"],
      ["status", "--help"],
      ["doctor", "--help"],
      ["mcp", "--help"]
    ]) {
      const h = makeMemoryIo();
      assert.equal(await runCli(argv, h.io), 0, `expected exit 0 for ${argv.join(" ")}`);
      assert.ok(h.getStdout().length > 20);
      assert.equal(h.getStderr(), "");
    }
  });

  it("returns exit code 2 on CLI argument usage errors", async () => {
    const badInvocations = [
      [],
      ["unknown-cmd"],
      ["--bogus-flag"],
      ["run", "--unknown-flag", "hi"],
      ["run"], // missing prompt for new session when TTY
      ["run", "--session", "s1", "--steer"], // missing prompt for steer
      ["run", "--prompt-stdin", "positional prompt"], // conflict
      ["run", "--cursor", "-1", "hi"],
      ["run", "--cursor", "abc", "hi"],
      ["run", "--timeout", "-5", "hi"],
      ["run", "--idle-ttl", "NaN", "hi"],
      ["run", "--context", "missing-equals", "hi"],
      ["run", "--context", "=empty-uri", "hi"],
      ["run", "--context", "file:///nonexistent-agy-cli-path-xyz.txt", "hi"],
      ["reply"], // missing --session
      ["reply", "--session", "s1"], // missing decision / answers
      ["reply", "--session", "s1", "--request", "1", "--allow", "--deny"], // conflict
      ["reply", "--session", "s1", "--request", "1", "--allow", "--scope", "forever"], // invalid scope
      ["reply", "--session", "s1", "--request", "1", "--deny", "--scope", "session"], // scope with deny
      ["reply", "--session", "s1", "--allow"], // missing --request
      ["reply", "--session", "s1", "--answers-json", "{invalid-json"],
      ["reply", "--session", "s1", "--answers-json", "[]"],
      ["reply", "--session", "s1", "extra-positional"],
      ["cancel"], // missing --session
      ["cancel", "--session", "s1", "extra"],
      ["status", "extra"],
      ["status", "--cursor", "1.5"],
      ["doctor", "extra"],
      ["mcp", "extra"],
      ["mcp", "--bad-flag"]
    ];

    for (const argv of badInvocations) {
      const h = makeMemoryIo({ stdinIsTTY: true });
      const code = await runCli(argv, h.io);
      assert.equal(code, 2, `expected exit 2 for [${argv.join(" ")}], got ${code} (stderr=${h.getStderr()})`);
      assert.ok(h.getStderr().length > 0, `expected stderr message for [${argv.join(" ")}]`);
    }
  });

  it("maps run flags, --context (file, inline, file://), --background, and stdin rules accurately", async () => {
    const { root: tmp } = makeBridgeEnv();
    unitTmpDirs.push(tmp);
    const ctxFile = path.join(tmp, "snippet.txt");
    fs.writeFileSync(ctxFile, "FILE_CTX_CONTENT", "utf8");
    const fileUri = pathToFileURL(ctxFile).href;

    const calls = [];
    const stubRpc = async (method, params) => {
      calls.push({ method, params });
      return {
        session_id: "sess-1",
        status: "idle",
        config: { model: "gemini-4-hydrogen", thought_level: "low", mode: "accept-edits" },
        response_text: "Hello!",
        pending_requests: [],
        denied_actions: [],
        cursor: 4,
        usage: { context_used: 100, context_size: 1000 },
        warnings: []
      };
    };

    // 1. Foreground new session with full options + mixed --context variants
    const h1 = makeMemoryIo({ cwd: tmp, callRpc: stubRpc });
    const code1 = await runCli(
      [
        "run",
        "--mode", "default",
        "--model", "gemini-4-hydrogen",
        "--thought-level", "low",
        "--add-dir", "./extra1",
        "--add-dir", "./extra2",
        "--system-prompt-append", "Be terse.",
        "--context", `diff:///a=${ctxFile}`,
        "--context", "note:///inline=INLINE_TEXT=WITH=EQUALS",
        "--context", fileUri,
        "--context", `doc:///uri-rhs=${fileUri}`,
        "--cursor", "2",
        "--timeout", "45",
        "--idle-ttl", "120",
        "--allow-heavy-workflow",
        "--force",
        "--json",
        "hello", "world"
      ],
      h1.io
    );
    assert.equal(code1, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "run");
    assert.deepEqual(calls[0].params, {
      cwd: tmp,
      prompt: "hello world",
      mode: "default",
      model: "gemini-4-hydrogen",
      thought_level: "low",
      additional_directories: [path.join(tmp, "extra1"), path.join(tmp, "extra2")],
      system_prompt_append: "Be terse.",
      embedded_context: [
        { uri: "diff:///a", text: "FILE_CTX_CONTENT" },
        { uri: "note:///inline", text: "INLINE_TEXT=WITH=EQUALS" },
        { uri: fileUri, text: "FILE_CTX_CONTENT" },
        { uri: "doc:///uri-rhs", text: "FILE_CTX_CONTENT" }
      ],
      allow_heavy_workflow: true,
      force: true,
      cursor: 2,
      idle_ttl_seconds: 120,
      timeout_seconds: 45,
      cancel_on_disconnect: true
    });
    assert.equal(JSON.parse(h1.getStdout()).session_id, "sess-1");

    // 2. --background sets timeout_seconds: 0 and cancel_on_disconnect: false
    const h2 = makeMemoryIo({ cwd: tmp, callRpc: stubRpc });
    assert.equal(await runCli(["run", "--background", "run bg"], h2.io), 0);
    assert.equal(calls[1].params.timeout_seconds, 0);
    assert.equal(calls[1].params.cancel_on_disconnect, false);
    assert.match(h2.getStdout(), /Session: sess-1/);

    // 3. Stdin prompt reading when non-TTY and --session omitted
    const h3 = makeMemoryIo({ cwd: tmp, stdinText: "from piped stdin\n", stdinIsTTY: false, callRpc: stubRpc });
    assert.equal(await runCli(["run", "--json"], h3.io), 0);
    assert.equal(calls[2].params.prompt, "from piped stdin");

    // 4. Non-TTY with --session and NO --prompt-stdin polls WITHOUT reading stdin!
    const openStdin = new PassThrough(); // deliberately never ended
    const h4 = makeMemoryIo({ cwd: tmp, stdinIsTTY: false, callRpc: stubRpc });
    h4.io.stdin = openStdin;
    assert.equal(await runCli(["run", "--session", "sess-1", "--cursor", "3", "--json"], h4.io), 0);
    assert.equal(calls[3].params.session_id, "sess-1");
    assert.equal(calls[3].params.prompt, undefined);
    assert.equal(calls[3].params.cursor, 3);

    // 5. Non-TTY with --session AND --prompt-stdin DOES read stdin
    const h5 = makeMemoryIo({ cwd: tmp, stdinText: "follow-up via stdin\n", stdinIsTTY: false, callRpc: stubRpc });
    assert.equal(await runCli(["run", "--session", "sess-1", "--prompt-stdin", "--json"], h5.io), 0);
    assert.equal(calls[4].params.session_id, "sess-1");
    assert.equal(calls[4].params.prompt, "follow-up via stdin");
  });

  it("an empty prompt for an existing session is refused, and only a call without a prompt polls", async () => {
    const calls = [];
    const callRpc = async (method, params) => {
      calls.push(params);
      return {};
    };
    for (const [args, stdinText] of [
      [["--prompt-stdin"], ""],
      [["--prompt-stdin"], "\n"],
      [[""], null]
    ]) {
      const h = makeMemoryIo({ stdinText, stdinIsTTY: false, callRpc });
      assert.equal(await runCli(["run", "--session", "s1", ...args], h.io), 2);
      assert.match(h.getStderr(), /^Usage error: The prompt is empty\./);
    }
    assert.deepEqual(calls, []);

    const poll = makeMemoryIo({ stdinText: "", stdinIsTTY: false, callRpc });
    assert.equal(await runCli(["run", "--session", "s1"], poll.io), 0);
    assert.deepEqual(calls, [{ session_id: "s1", cancel_on_disconnect: true }]);
  });

  it("--context refuses a file:// URI after the = that cannot be read, and takes any other text as it is", async () => {
    const calls = [];
    const callRpc = async (method, params) => {
      calls.push(params);
      return {};
    };
    for (const uri of ["file:///nonexistent-agy-cli-path-xyz.txt", "file://"]) {
      const h = makeMemoryIo({ callRpc });
      assert.equal(await runCli(["run", "--context", `diff:///working-tree=${uri}`, "hi"], h.io), 2);
      assert.match(h.getStderr(), /^Usage error: --context file URI does not point to an existing readable file: file:\/\//);
    }
    assert.deepEqual(calls, []);

    const h = makeMemoryIo({ callRpc });
    assert.equal(await runCli(["run", "--context", "diff:///working-tree=/nonexistent-agy-cli-path-xyz.txt", "hi"], h.io), 0);
    assert.deepEqual(calls[0].embedded_context, [{ uri: "diff:///working-tree", text: "/nonexistent-agy-cli-path-xyz.txt" }]);
  });

  it("maps reply flags, batched --answers-json, and non-TTY stdin JSON accurately", async () => {
    const calls = [];
    const stubRpc = async (method, params) => {
      calls.push({ method, params });
      return { session_id: params.session_id, status: "idle", response_text: "ok", pending_requests: [], denied_actions: [], cursor: 2 };
    };

    // Single permission allow with scope session
    const r1 = makeMemoryIo({ callRpc: stubRpc });
    assert.equal(await runCli(["reply", "--session", "s1", "--request", "1", "--allow", "--scope", "session"], r1.io), 0);
    assert.deepEqual(calls[0].params, {
      session_id: "s1",
      request_id: "1",
      decision: "allow",
      scope: "session",
      cancel_on_disconnect: true
    });

    // Single cancel sets both decision and action to cancel
    const r2 = makeMemoryIo({ callRpc: stubRpc });
    assert.equal(await runCli(["reply", "--session", "s1", "--request", "2", "--cancel"], r2.io), 0);
    assert.equal(calls[1].params.decision, "cancel");
    assert.equal(calls[1].params.action, "cancel");

    // Elicitation --accept via --answers-json
    const r3 = makeMemoryIo({ callRpc: stubRpc });
    assert.equal(
      await runCli(["reply", "--session", "s1", "--request", "3", "--accept", "--answers-json", '{"q1":{"option_id":"2"}}'], r3.io),
      0
    );
    assert.deepEqual(calls[2].params, {
      session_id: "s1",
      request_id: "3",
      action: "accept",
      responses: { q1: { option_id: "2" } },
      cancel_on_disconnect: true
    });

    // Batched answers[] via non-TTY stdin
    const batch = [
      { request_id: "1", decision: "allow" },
      { request_id: "2", decision: "deny" }
    ];
    const r4 = makeMemoryIo({ stdinText: JSON.stringify(batch), stdinIsTTY: false, callRpc: stubRpc });
    assert.equal(await runCli(["reply", "--session", "s1", "--json"], r4.io), 0);
    assert.deepEqual(calls[3].params.answers, batch);
  });

  it("formats operational/daemon errors with exit code 1 (JSON on stdout with --json, message on stderr otherwise)", async () => {
    const failingRpc = async () => {
      const err = new Error("Heavy workflow blocked");
      err.code = "HEAVY_WORKFLOW_BLOCKED";
      err.details = { command: "boost", required_flag: "allow_heavy_workflow" };
      throw err;
    };

    const j = makeMemoryIo({ callRpc: failingRpc });
    assert.equal(await runCli(["run", "--json", "/boost x"], j.io), 1);
    const parsed = JSON.parse(j.getStdout());
    assert.deepEqual(parsed, {
      ok: false,
      error: {
        code: "HEAVY_WORKFLOW_BLOCKED",
        message: "Heavy workflow blocked",
        details: { command: "boost", required_flag: "allow_heavy_workflow" },
        retryable: false,
        action: "Ask the user. If they agree, send the same call with `allow_heavy_workflow: true`."
      }
    });
    assert.equal(j.getStderr(), "");

    const t = makeMemoryIo({ callRpc: failingRpc });
    assert.equal(await runCli(["run", "/boost x"], t.io), 1);
    assert.equal(t.getStdout(), "");
    assert.match(t.getStderr(), /^Error \[HEAVY_WORKFLOW_BLOCKED\]: Heavy workflow blocked\nWhat to do: Ask the user\./);
  });

  it("maps doctor exit code to 0 when report.ok and 1 when !report.ok", async () => {
    const okRun = makeMemoryIo({
      runDoctorFn: async () => ({ ok: true, bridge_version: "0.1.1", checks: {} }),
      formatDoctorTextFn: () => "READY\n"
    });
    assert.equal(await runCli(["doctor"], okRun.io), 0);
    assert.equal(okRun.getStdout(), "READY\n");

    const failRun = makeMemoryIo({
      runDoctorFn: async () => ({ ok: false, bridge_version: "0.1.1", checks: {} })
    });
    assert.equal(await runCli(["doctor", "--json"], failRun.io), 1);
    assert.equal(JSON.parse(failRun.getStdout()).ok, false);
  });

  it("every verb has its own --help, and no help names an internal field", async () => {
    const flags = {
      run: ["--session", "--cwd", "--mode", "--model", "--thought-level", "--add-dir", "--system-prompt-append", "--context", "--steer",
        "--allow-heavy-workflow", "--force", "--cursor", "--timeout", "--max-turn", "--idle-ttl", "--background", "--prompt-stdin", "--json"],
      reply: ["--session", "--request", "--allow", "--deny", "--cancel", "--scope", "--accept", "--decline", "--answers-json", "--cursor", "--timeout", "--json"],
      cancel: ["--session", "--close", "--json"],
      status: ["--session", "--cwd", "--include-closed", "--cursor", "--skills-query", "--refresh-quota", "--json"],
      doctor: ["--json"],
      mcp: []
    };
    const helpOf = async (argv) => {
      const h = makeMemoryIo();
      assert.equal(await runCli(argv, h.io), 0);
      return h.getStdout();
    };
    const main = await helpOf(["--help"]);
    for (const [verb, names] of Object.entries(flags)) {
      const text = await helpOf([verb, "--help"]);
      assert.match(text, new RegExp(`agy-bridge ${verb}`));
      assert.deepEqual([...new Set(text.match(/--[a-z][a-z-]+/g))].sort(), [...names, "--help"].sort(), verb);
      for (const help of [main, text]) assert.doesNotMatch(help, /call_id|cancel_on_disconnect|stream_progress/);
    }
    const runHelp = await helpOf(["run", "--help"]);
    assert.match(runHelp, /\/run-workflow/);
    assert.doesNotMatch(runHelp, /\/schedule/, "/schedule is refused with or without the flag");
  });

  it("text output shows a request that is too large, and how many requests are open", async () => {
    const turn = {
      session_id: "s1",
      status: "waiting_permission",
      response_text: "",
      pending_requests: [
        { request_id: "g2-1", kind: "permission", message: "Write a very long file", too_large: true },
        { request_id: "g2-2", kind: "question", message: "Pick one of 800", too_large: true }
      ],
      pending_total: 9,
      cursor: 3
    };
    for (const [argv, result] of [
      [["run", "--session", "s1"], turn],
      [["reply", "--session", "s1", "--request", "1", "--allow"], turn],
      [
        ["status", "--session", "s1"],
        { daemon: { pid: 1, bridge_version: "0.1.1", active_turns: 1, socket_path: "/s" }, session: turn, sessions: null, leases: [] }
      ]
    ]) {
      const h = makeMemoryIo({ callRpc: async () => result });
      assert.equal(await runCli(argv, h.io), 0, h.getStderr());
      const text = h.getStdout();
      assert.match(text, /Pending requests \(2 of 9\)/);
      assert.match(text, /\[permission\] request_id=g2-1 Write a very long file\n.*too large.*only be denied or cancelled/);
      assert.match(text, /\[question\] request_id=g2-2 Pick one of 800\n.*too large.*only be declined or cancelled/);
      assert.doesNotMatch(text, /undefined|unknown/);
    }
  });

  it("text output shows end_reason, error with action, warnings and background commands", async () => {
    const h = makeMemoryIo({
      callRpc: async () => ({
        session_id: "s1",
        status: "sleeping",
        end_reason: "child_exited",
        prompt_sent: false,
        response_text: "",
        pending_requests: [],
        denied_actions: [],
        background_commands: [{ pid: 54399, command: "npm run dev", started_at: "t" }],
        stopped_commands: [{ pid: 1, command: "npm run old", started_at: "t" }],
        warnings: ["prompt_not_sent: The last prompt was not sent."],
        error: { code: "STARTUP_TIMEOUT", message: "Too slow.", details: {}, retryable: true, action: "Try once more." },
        cursor: 3
      })
    });
    assert.equal(await runCli(["run", "--session", "s1"], h.io), 0);
    const text = h.getStdout();
    assert.match(text, /Status: sleeping \(child_exited\)/);
    assert.match(text, /Error \[STARTUP_TIMEOUT\]: Too slow\.\nWhat to do: Try once more\./);
    assert.match(text, /prompt_not_sent: The last prompt was not sent\./);
    assert.match(text, /Background commands:\n {2}- pid 54399: npm run dev/);
    assert.match(text, /Stopped commands:\n {2}- pid 1: npm run old/);
  });

  it("counts the wait from the start of the command, and passes --max-turn on", async () => {
    const seen = [];
    const callRpc = async (method, params, options) => {
      seen.push({ method, params, options });
      return {};
    };
    const before = Date.now();
    const stdin = new PassThrough();
    const h = makeMemoryIo({ callRpc, stdinIsTTY: false });
    h.io.stdin = stdin;
    const running = runCli(["run", "--max-turn", "60"], h.io);
    const entered = Date.now();
    setTimeout(() => stdin.end("slow stdin"), 150);
    assert.equal(await running, 0);
    assert.equal(seen[0].params.max_turn_seconds, 60);
    assert.ok(seen[0].options.receivedAt >= before && seen[0].options.receivedAt <= entered);

    for (const value of ["0", "-1", "x"]) {
      const bad = makeMemoryIo({ callRpc });
      assert.equal(await runCli(["run", "--max-turn", value, "hi"], bad.io), 2);
    }
  });

  it("handles EPIPE errors on stdout without uncaught exceptions", async () => {
    const h = makeMemoryIo({
      callRpc: async () => ({ daemon: { pid: 1, bridge_version: "0.1.1", active_sessions: 0 }, sessions: [] })
    });
    // Simulate a broken pipe error during write
    h.stdout.write = () => {
      const e = new Error("write EPIPE");
      e.code = "EPIPE";
      h.stdout.emit("error", e);
      throw e;
    };
    const code = await runCli(["status", "--json"], h.io);
    assert.equal(code, 0);
  });
});

describe("agy-bridge as a process", () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()();
  });

  /** Starts the CLI. `exited` resolves with { code, signal, stdout, stderr }. */
  function start(args, { env, cwd, stdin = "ignore" }) {
    const child = spawn(process.execPath, [AGY_BRIDGE, ...args], { env, cwd, stdio: [stdin, "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exited = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    return { child, exited };
  }

  function setUp(extra = {}) {
    const { root, cwd, env } = makeBridgeEnv(extra);
    cleanups.push(() => rmrf(root));
    cleanups.push(() => stopDaemon(env));
    const run = (args, options = {}) => start(args, { env, cwd, ...options }).exited;
    const json = async (args, options) => {
      const { code, stdout, stderr } = await run([...args, "--json"], options);
      assert.equal(code, 0, stdout + stderr);
      return JSON.parse(stdout);
    };
    const errorOf = async (args, options) => {
      const { code, stdout } = await run([...args, "--json"], options);
      assert.equal(code, 1, stdout);
      const { ok, error } = JSON.parse(stdout);
      assert.equal(ok, false);
      return error;
    };
    const status = (params = {}) => callDaemonRpc("status", params, { env, autoStart: false });
    const session = async (session_id) => {
      const id = session_id ?? (await status({ include_closed: true }).catch(() => null))?.sessions[0]?.session_id;
      return id ? (await status({ session_id: id })).session : null;
    };
    return { root, cwd, env, run, json, errorOf, status, session };
  }

  it("doctor exits with 0 when ready and 1 when not, and starts no daemon", async () => {
    const { env, run, json } = setUp();
    const report = await json(["doctor"]);
    assert.equal(report.ok, true);
    assert.equal(report.checks.daemon.running, false);
    assert.deepEqual(fs.readdirSync(env.AGY_BRIDGE_SOCKET_DIR), []);
    assert.deepEqual(fs.readdirSync(env.ANTIGRAVITY_BRIDGE_STATE), []);

    const text = await run(["doctor"]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /: READY/);

    const failed = await run(["doctor", "--json"], { env: { ...env, FAKE_ACP_VERSION: "1.5.27" } });
    assert.equal(failed.code, 1);
    assert.equal(JSON.parse(failed.stdout).checks.agy.code, "AGY_VERSION_UNSUPPORTED");
  });

  it("refuses heavy workflows, /schedule and auto mode, and allows a heavy workflow with the flag", async () => {
    const { json, errorOf } = setUp();
    assert.equal((await errorOf(["run", "/boost ship it"])).code, "HEAVY_WORKFLOW_BLOCKED");
    assert.equal((await errorOf(["run", "--allow-heavy-workflow", "/schedule daily"])).code, "WORKFLOW_UNSUPPORTED");
    const mode = await errorOf(["run", "--mode", "auto", "hello"]);
    assert.equal(mode.code, "MODE_UNSUPPORTED");
    assert.match(mode.action, /allowed_modes/);
    assert.match((await json(["run", "--allow-heavy-workflow", "/boost ship it"])).response_text, /\/boost ship it/);
  });

  it("starts a session with settings and context, and status shows it", async () => {
    const { root, cwd, json } = setUp();
    const diff = path.join(root, "diff.txt");
    fs.writeFileSync(diff, "DIFF_BODY_42");
    const started = await json([
      "run", "--cwd", cwd, "--model", "gemini-4-hydrogen", "--thought-level", "low",
      "--system-prompt-append", "ALPHA_SYS", "--context", `diff:///patch=${diff}`, "--context", "note:///k=INLINE_99",
      "inspect-context"
    ]);
    assert.equal(started.status, "idle");
    assert.deepEqual(started.config, { model: "gemini-4-hydrogen", thought_level: "low", mode: "accept-edits" });
    assert.match(started.response_text, /EMBEDDED:DIFF_BODY_42,INLINE_99/);
    assert.match(started.response_text, /SYS:ALPHA_SYS/);

    const list = await json(["status", "--cwd", cwd, "--skills-query", "jira"]);
    assert.deepEqual(list.sessions.map(({ session_id }) => session_id), [started.session_id]);
    assert.ok(list.matching_skills.some(({ name }) => name === "jira-ticket-authoring"));

    const closed = await json(["cancel", "--session", started.session_id, "--close"]);
    assert.deepEqual([closed.status, closed.closed], ["closed", true]);
    assert.equal((await json(["status"])).sessions.length, 0);
    assert.equal((await json(["status", "--include-closed"])).sessions.length, 1);
  });

  it("answers permission requests: allow for the session, deny, and several at once", async () => {
    const { json } = setUp();
    const asked = await json(["run", "[perm:echo ONE]"]);
    assert.equal(asked.status, "waiting_permission");
    const { session_id } = asked;
    const next = (...args) => json(["run", "--session", session_id, ...args]);
    const reply = (...args) => json(["reply", "--session", session_id, ...args]);

    const allowed = await reply("--request", asked.pending_requests[0].request_id, "--allow", "--scope", "session");
    assert.equal(allowed.status, "idle");
    assert.match(allowed.response_text, /Executed: echo ONE/);
    assert.equal((await next("[perm:echo ONE]")).status, "idle", "the same command is not asked again");

    const second = await next("[perm:echo TWO]");
    const denied = await reply("--request", second.pending_requests[0].request_id, "--deny");
    assert.equal(denied.status, "denied_turn_ended");
    assert.deepEqual(denied.denied_actions.map(({ command }) => command), ["echo TWO"]);

    const both = await next("[concurrent-perms]");
    assert.equal(both.pending_requests.length, 2);
    const answers = both.pending_requests.map(({ request_id }) => ({ request_id, decision: "allow" }));
    assert.match((await reply("--answers-json", JSON.stringify(answers))).response_text, /SUB_1, SUB_2/);

    const last = await next("[perm:echo THREE]");
    const cancelled = await reply("--request", last.pending_requests[0].request_id, "--cancel");
    assert.deepEqual(cancelled.pending_requests, []);
  });

  it("answers questions: accept, decline and cancel", async () => {
    const { json } = setUp();
    const asked = await json(["run", "[elicit]"]);
    assert.equal(asked.status, "waiting_question");
    const { session_id } = asked;
    const askAgain = async () => (await json(["run", "--session", session_id, "[elicit]"])).pending_requests[0].request_id;
    const reply = (request, ...args) => json(["reply", "--session", session_id, "--request", request, ...args]);

    const accepted = await reply(
      asked.pending_requests[0].request_id, "--accept", "--answers-json", '{"q1":{"option_id":"2"},"q2":{"labels":["Cat","Bird"]}}'
    );
    assert.match(accepted.response_text, /Question 1: Blue; Question 2: Cat, Bird/);
    assert.match((await reply(await askAgain(), "--decline")).response_text, /skipped the question/);
    assert.deepEqual((await reply(await askAgain(), "--cancel")).pending_requests, []);
  });

  it("--background returns at once, a poll gets the answer, and --steer changes the running turn", async () => {
    const { json, session } = setUp();
    const background = await json(["run", "--background", "[slow:400]"]);
    assert.ok(["starting", "running"].includes(background.status), background.status);
    const { session_id } = background;
    const polled = await json(["run", "--session", session_id, "--cursor", String(background.cursor), "--timeout", "10"]);
    assert.equal(polled.status, "idle");
    assert.match(polled.response_text, /Slow command finished/);

    await json(["run", "--session", session_id, "--background", "[slow:20000]"]);
    await waitFor(async () => (await session(session_id)).status === "running", "the turn");
    const steered = await json(["run", "--session", session_id, "--steer", "pivot to tests"]);
    assert.equal(steered.status, "idle");
    assert.match(steered.response_text, /Steered: pivot to tests/);
  });

  it("a second writer in the checkout is refused while a turn runs, unless it uses --force", async () => {
    const { json, errorOf, run } = setUp();
    const repo = makeTempGitRepo();
    cleanups.push(() => rmrf(repo));
    const first = await json(["run", "--cwd", repo, "--background", "[slow:20000]"]);

    const refused = await errorOf(["run", "--cwd", repo, "second"]);
    assert.equal(refused.code, "WRITE_LEASE_CONFLICT");
    assert.equal(refused.details.holder_session_id, first.session_id);
    assert.equal(refused.retryable, true);
    assert.match((await run(["status"])).stdout, new RegExp(`Write locks:\n  - ${repo}: session ${first.session_id}`));

    assert.equal((await json(["run", "--cwd", repo, "--force", "second"])).status, "idle");
    await json(["cancel", "--session", first.session_id]);
    assert.equal((await json(["run", "--cwd", repo, "third"])).status, "idle", "an idle session holds nothing");
  });

  it("a caller with another state folder gets STATE_DIR_MISMATCH with both paths and what to do", async () => {
    const { root, env, json, errorOf, run } = setUp();
    await json(["status"]);
    const other = path.join(root, "other-state");
    const otherEnv = { ...env, ANTIGRAVITY_BRIDGE_STATE: other };

    const error = await errorOf(["run", "hello"], { env: otherEnv });
    assert.equal(error.code, "STATE_DIR_MISMATCH");
    assert.equal(error.details.client_state_root, other);
    assert.equal(error.details.daemon_state_root, env.ANTIGRAVITY_BRIDGE_STATE);

    const { code, stdout, stderr } = await run(["run", "hello"], { env: otherEnv });
    assert.deepEqual([code, stdout], [1, ""]);
    assert.ok(stderr.includes(other) && stderr.includes(env.ANTIGRAVITY_BRIDGE_STATE));
    assert.match(stderr, /What to do: Use the same `ANTIGRAVITY_BRIDGE_STATE`/);
    assert.equal((await json(["status"])).sessions.length, 0);
  });

  it("reads a prompt from stdin, and prints text for people", async () => {
    const { cwd, env, run } = setUp();
    const { child, exited } = start(["run", "--json"], { env, cwd, stdin: "pipe" });
    child.stdin.end("prompt from stdin\n");
    const { session_id, response_text } = JSON.parse((await exited).stdout);
    assert.match(response_text, /prompt from stdin/);

    const text = await run(["run", "--session", session_id, "hello there"]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^Session: \S+ {2}Status: idle/);
    const list = await run(["status"]);
    assert.match(list.stdout, /^Daemon: pid \d+ {2}version \S+ {2}active turns: 0\n/);
    assert.ok(list.stdout.includes(session_id));
    assert.doesNotMatch(list.stdout + text.stdout, /undefined/);
    const closed = await run(["cancel", "--session", session_id, "--close"]);
    assert.match(closed.stdout, /Status: idle -> closed\nThe session is closed for good\./);

    const wrong = await run(["no-such-command"]);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /Usage error/);
  });

  it("`agy-bridge mcp` is the MCP server", async () => {
    const { cwd, env } = setUp();
    const { child, exited } = start(["mcp"], { env, cwd, stdin: "pipe" });
    for (const [id, method, params] of [
      ["d", "server/discover", {}],
      ["i", "initialize", { protocolVersion: "2025-11-25" }],
      ["s", "tools/call", { name: "status", arguments: {} }]
    ]) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }
    let lines = [];
    let seen = "";
    child.stdout.on("data", (chunk) => {
      seen += chunk;
      lines = seen.split("\n").filter(Boolean);
    });
    await waitFor(() => lines.length === 3, "three answers");
    child.stdin.end();
    const { code, stdout } = await exited;
    assert.equal(code, 0);
    const answers = Object.fromEntries(stdout.trim().split("\n").map((line) => JSON.parse(line)).map((answer) => [answer.id, answer.result]));
    assert.equal(answers.d.resultType, "complete");
    assert.equal(answers.i.serverInfo.version, readBridgeVersion());
    assert.ok(JSON.parse(answers.s.content[0].text).daemon.pid > 1);
  });

  describe("Ctrl+C", () => {
    async function interrupt({ child, exited }) {
      const startedAt = performance.now();
      child.kill("SIGINT");
      const { code, signal, stdout } = await exited;
      assert.deepEqual([code, signal], [1, null]);
      assert.equal(JSON.parse(stdout).error.code, "CANCELLED");
      assert.ok(performance.now() - startedAt < 1_000, "the command ends at once");
    }
    const untilCancelled = (session, id) =>
      waitFor(async () => (await session(id)).status === "cancelled", "the session to be cancelled", 5_000);

    it("cancels a new session that is still starting, and agy gets no prompt", async () => {
      const { cwd, env, session } = setUp({ FAKE_ACP_FAULTS: JSON.stringify({ delay_ms: { "session/new": 2_000 } }) });
      const command = start(["run", "--json", "[slow:20000]"], { env, cwd });
      await waitFor(async () => (await session())?.status === "starting", "the start");
      await interrupt(command);
      await untilCancelled(session);
      assert.equal((await session()).prompt_sent, false);
    });

    it("cancels the turn of a run, and its command is gone", async () => {
      const { root } = makeBridgeEnv();
      cleanups.push(() => rmrf(root));
      const pidFile = path.join(root, "child-pid");
      const { cwd, env, session, status } = setUp({ FAKE_ACP_CHILD_PID_FILE: pidFile });
      const command = start(["run", "--json", "[slow:20000] [spawn-child]"], { env, cwd });
      await waitFor(async () => (await session())?.status === "running" && fs.existsSync(pidFile), "the command");
      const { pid } = (await status()).daemon;
      await interrupt(command);
      await untilCancelled(session);
      const commandPid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.equal(listProcesses().some((row) => row.pid === commandPid), false);
      assert.equal((await status()).daemon.pid, pid);
    });

    it("cancels the turn that a poll waits on", async () => {
      const { cwd, env, json, session } = setUp();
      const { session_id } = await json(["run", "--background", "[slow:20000]"]);
      await waitFor(async () => (await session(session_id)).status === "running", "the turn");
      const poll = start(["run", "--session", session_id, "--json"], { env, cwd });
      await pause(400);
      await interrupt(poll);
      await untilCancelled(session, session_id);
    });

    it("cancels the turn that a reply waits on", async () => {
      // the end of the prompt is held back, so the turn goes on after the answer
      const faults = { error: { "session/prompt": { code: -32000, message: "late", after_ms: 20_000 } } };
      const { cwd, env, json, session } = setUp({ FAKE_ACP_FAULTS: JSON.stringify(faults) });
      const { session_id, pending_requests } = await json(["run", "[perm:echo ONE]"]);
      const reply = start(
        ["reply", "--session", session_id, "--request", pending_requests[0].request_id, "--allow", "--json"],
        { env, cwd }
      );
      await waitFor(async () => (await session(session_id)).status === "running", "the turn to go on");
      await interrupt(reply);
      await untilCancelled(session, session_id);
    });

    it("with --background cancels nothing", async () => {
      const { root, cwd, env } = makeBridgeEnv();
      cleanups.push(() => rmrf(root));
      const daemon = await startScriptedDaemon(env);
      cleanups.push(daemon.close);
      const command = start(["run", "--background", "--json", "x"], { env, cwd });
      await waitFor(() => daemon.calls("run").length === 1, "run to arrive");
      await interrupt(command);
      const [run] = daemon.calls("run");
      await waitFor(() => run.socket.destroyed, "the connection to close");
      assert.deepEqual([run.params.cancel_on_disconnect, run.params.timeout_seconds], [false, 0]);
      assert.deepEqual(daemon.requests.map(({ method }) => method), ["_ping", "run"]);
    });

    it("ends doctor like any other command", async () => {
      const { root, cwd, env } = makeBridgeEnv({ FAKE_ACP_FAULTS: JSON.stringify({ delay_ms: { usage: 3_000 } }) });
      cleanups.push(() => rmrf(root));
      const record = path.join(root, "record.ndjson");
      const { child, exited } = start(["doctor"], { env: { ...env, FAKE_ACP_RECORD_FILE: record }, cwd });
      await waitFor(() => fs.existsSync(record) && fs.readFileSync(record, "utf8").includes('"usage"'), "the quota read");
      child.kill("SIGINT");
      const { code, signal, stdout } = await exited;
      assert.deepEqual([code, signal, stdout], [null, "SIGINT", ""]);
    });

    it("ends the command at once while the daemon is being started", async () => {
      const { root, cwd, env } = makeBridgeEnv();
      cleanups.push(() => rmrf(root));
      fs.writeFileSync(path.join(env.AGY_BRIDGE_SOCKET_DIR, "daemon.lock"), JSON.stringify({ pid: process.pid, start: null }));
      const command = start(["run", "--json", "x"], { env, cwd });
      await pause(300);
      await interrupt(command);
    });
  });
});
