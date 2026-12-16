// SPDX-License-Identifier: MIT
// Tests for lib/doctor.mjs, against tests/fake-acp.mjs, stand-ins and scripted daemons.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, it } from "node:test";

import { callDaemonRpc } from "../plugins/antigravity/scripts/lib/daemon-client.mjs";
import {
  SUPPORTED_HARNESSES,
  UNTESTED_HARNESSES,
  formatDoctorText,
  runDoctor
} from "../plugins/antigravity/scripts/lib/doctor.mjs";
import { createBridgeError } from "../plugins/antigravity/scripts/lib/errors.mjs";
import { processStartTime } from "../plugins/antigravity/scripts/lib/process.mjs";
import { readBridgeVersion, writeDaemonMeta } from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { FAKE_ACP, REPO_ROOT, makeBridgeEnv, makeTempDir, rmrf, startScriptedDaemon, stopDaemon, waitFor } from "./helpers.mjs";

const VERSION = readBridgeVersion();
const NO_DAEMON = {
  ok: true,
  running: false,
  responsive: false,
  pid: null,
  bridge_version: null,
  socket_protocol: null,
  state_root: null,
  active_turns: 0,
  daemon_upgrade_pending: false
};

const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
});

function setUp(extra) {
  const context = makeBridgeEnv(extra);
  cleanups.push(() => rmrf(context.root));
  return context;
}

/** Every file below `dir`, with its size and times, to show that nothing was written. */
function listFiles(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const { size, mtimeMs } = fs.lstatSync(file);
      return `${file} ${size} ${mtimeMs}`;
    })
    .sort();
}

describe("the checks", () => {
  it("a working Mac passes every check, and doctor starts no daemon and writes no file", async () => {
    const records = path.join(makeTempDir("agy-doc-"), "records.ndjson");
    cleanups.push(() => rmrf(path.dirname(records)));
    const { root, env } = setUp({ GEMINI_API_KEY: "g", GOOGLE_API_KEY: "g", FAKE_ACP_RECORD_FILE: records });
    const before = listFiles(root);

    const report = await runDoctor({ env });

    assert.equal(report.ok, true);
    assert.equal(report.bridge_version, VERSION);
    const { usage, socket, ...others } = report.checks;
    assert.deepEqual(others, {
      platform: { ok: true, platform: "darwin" },
      node: { ok: true, version: process.versions.node },
      agy: { ok: true, bin: FAKE_ACP, version: "1.5.28", untested: false },
      daemon: NO_DAEMON
    });
    assert.equal(usage.ok, true);
    assert.deepEqual(usage.groups.map(({ name }) => name), ["Gemini Models", "Claude and GPT models"]);
    const socketPath = path.join(env.AGY_BRIDGE_SOCKET_DIR, "daemon.sock");
    assert.deepEqual(socket, { ok: true, socket_path: socketPath, byte_length: Buffer.byteLength(socketPath), max_bytes: 103 });

    assert.deepEqual(listFiles(root), before);
    const started = fs.readFileSync(records, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(started.map(({ argv }) => argv.join(" ")), ["--version", "usage --json"]);
    for (const { env_keys: keys } of started) {
      assert.equal(keys.includes("GEMINI_API_KEY") || keys.includes("GOOGLE_API_KEY"), false);
    }
  });

  it("a newer agy passes with a notice that it is untested", async () => {
    const { env } = setUp({ FAKE_ACP_VERSION: "1.5.30" });
    const report = await runDoctor({ env });
    assert.equal(report.ok, true);
    assert.deepEqual(report.checks.agy, { ok: true, bin: FAKE_ACP, version: "1.5.30", untested: true });
    assert.match(report.notes.agy_version, /1\.5\.30 is newer than 1\.5\.29.*not fully measured/);
    assert.match(formatDoctorText(report), /\[PASS\] agy: .* 1\.5\.30 .*untested/);
  });

  it("an old agy fails with the found and the minimum version", async () => {
    const { env } = setUp({ FAKE_ACP_VERSION: "1.5.27" });
    const { ok, checks } = await runDoctor({ env });
    assert.equal(ok, false);
    assert.equal(checks.agy.ok, false);
    assert.equal(checks.agy.code, "AGY_VERSION_UNSUPPORTED");
    assert.match(checks.agy.error, /1\.5\.27.*1\.5\.28/);
  });

  it("a missing agy fails, and its quota is not asked", async () => {
    const { env } = setUp();
    const { ok, checks } = await runDoctor({ env, agyBin: "/nonexistent/agy" });
    assert.equal(ok, false);
    assert.equal(checks.agy.code, "AGY_NOT_FOUND");
    assert.equal(checks.agy.bin, "/nonexistent/agy");
    assert.deepEqual([checks.usage.ok, checks.usage.code, checks.usage.groups], [false, "AGY_NOT_FOUND", []]);
  });

  it("signed out and offline are two different failures", async () => {
    const usageFailure = (stderr) => JSON.stringify({ error: { usage: { exit_code: 1, stderr } } });
    const signedOut = setUp({ FAKE_ACP_FAULTS: usageFailure("You are not signed in.") });
    const offline = setUp({
      FAKE_ACP_FAULTS: usageFailure("Post https://oauth2.googleapis.com/token: dial tcp: no such host")
    });
    const first = (await runDoctor({ env: signedOut.env })).checks.usage;
    assert.equal(first.code, "AGY_AUTH_REQUIRED");
    assert.match(first.error, /Run `agy`/);
    const second = (await runDoctor({ env: offline.env })).checks.usage;
    assert.equal(second.ok, false);
    assert.equal(second.code, "ACP_ERROR");
    assert.match(second.error, /no such host/);
  });

  it("another platform and an old Node fail", async () => {
    const { env } = setUp();
    const { ok, checks } = await runDoctor({ env, platform: "linux", nodeVersion: "20.19.0" });
    assert.equal(ok, false);
    assert.equal(checks.platform.code, "PLATFORM_UNSUPPORTED");
    assert.equal(checks.node.code, "NODE_UNSUPPORTED");
    assert.match(checks.node.error, /22/);
  });

  it("a socket path of 104 bytes or more fails, and the daemon is not asked", async () => {
    const { root, env } = setUp();
    env.AGY_BRIDGE_SOCKET_DIR = path.join(root, "a".repeat(95));
    fs.mkdirSync(env.AGY_BRIDGE_SOCKET_DIR);
    const { ok, checks } = await runDoctor({ env, ping: () => assert.fail("not asked") });
    assert.equal(ok, false);
    assert.equal(checks.socket.code, "SOCKET_PATH_TOO_LONG");
    assert.ok(checks.socket.byte_length > 103);
    assert.deepEqual(checks.daemon, NO_DAEMON);
  });

  it("finds the socket folder of the macOS user when no test folder is set", async () => {
    const base = makeTempDir("agy-confstr-");
    cleanups.push(() => rmrf(base));
    const { env } = setUp();
    delete env.AGY_BRIDGE_SOCKET_DIR;
    const { checks } = await runDoctor({
      env,
      uid: 501,
      execFileSyncFn: (command, args) => {
        assert.deepEqual([command, ...args], ["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"]);
        return `${base}/\n`;
      },
      ping: async () => ({ running: false, responsive: false, pid: null, info: null })
    });
    assert.equal(checks.socket.socket_path, path.join(base, "agy-bridge-501", "daemon.sock"));
    assert.deepEqual(fs.readdirSync(base), []);
  });

  it("uses the given runCmd for both commands", async () => {
    const { env } = setUp();
    const commands = [];
    const { ok } = await runDoctor({
      env,
      agyBin: "stand-in",
      runCmd: async (command, args) => {
        commands.push([command, ...args]);
        const stdout = args[0] === "--version" ? "agy 1.5.28\n" : JSON.stringify({ groups: [] });
        return { command, args, status: 0, signal: null, stdout, stderr: "", error: null };
      }
    });
    assert.equal(ok, true);
    assert.deepEqual(commands, [["stand-in", "--version"], ["stand-in", "usage", "--json"]]);
  });
});

describe("the daemon check", () => {
  async function checkWith(info) {
    const { env } = setUp();
    const daemon = await startScriptedDaemon(env, { info: typeof info === "function" ? info(env) : info });
    cleanups.push(daemon.close);
    const report = await runDoctor({ env });
    return { env, daemon, report, check: report.checks.daemon };
  }

  it("shows a running daemon, also an older one that waits for its restart", async () => {
    const { env, daemon, report, check } = await checkWith({
      pid: 4711,
      bridge_version: "0.0.9",
      active_turns: 2,
      busy: true,
      daemon_upgrade_pending: true
    });
    assert.equal(report.ok, true);
    assert.deepEqual(check, {
      ok: true,
      running: true,
      responsive: true,
      pid: 4711,
      bridge_version: "0.0.9",
      socket_protocol: 1,
      state_root: env.ANTIGRAVITY_BRIDGE_STATE,
      active_turns: 2,
      daemon_upgrade_pending: true
    });
    assert.deepEqual(daemon.requests.map(({ method }) => method), ["_ping"]);
    assert.match(formatDoctorText(report), /\[PASS\] daemon: running \(pid 4711, version 0\.0\.9, active turns: 2.*\)/);
  });

  it("doctor reports a hung daemon as a failure", async () => {
    const { env } = setUp();
    const socketPath = path.join(env.AGY_BRIDGE_SOCKET_DIR, "daemon.sock");
    const listener = `require("node:net").createServer(() => {}).listen(${JSON.stringify(socketPath)}, () => console.log("up"))`;
    const child = spawn(process.execPath, ["-e", listener], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    await once(child.stdout, "data");
    writeDaemonMeta({ pid: child.pid, start: processStartTime(child.pid), bridge_version: VERSION }, { env });
    process.kill(child.pid, "SIGSTOP");

    const startedAt = performance.now();
    const report = await runDoctor({ env });
    assert.ok(performance.now() - startedAt < 4_000);

    const { daemon } = report.checks;
    assert.equal(report.ok, false);
    assert.deepEqual([daemon.ok, daemon.running, daemon.responsive, daemon.pid], [false, true, false, child.pid]);
    assert.equal(daemon.code, "DAEMON_UNAVAILABLE");
    assert.match(daemon.error, new RegExp(`${child.pid}`));
    const text = formatDoctorText(report);
    assert.match(text, /NOT READY/);
    assert.match(text, new RegExp(`\\[FAIL\\] daemon: .*${child.pid}`));
  });

  it("a daemon with another state folder or socket protocol is a failure", async () => {
    const elsewhere = await checkWith({ state_root: "/elsewhere" });
    assert.equal(elsewhere.report.ok, false);
    assert.equal(elsewhere.check.code, "STATE_DIR_MISMATCH");
    assert.match(elsewhere.check.error, /\/elsewhere/);
    assert.ok(elsewhere.check.error.includes(elsewhere.env.ANTIGRAVITY_BRIDGE_STATE));

    const otherProtocol = await checkWith({ socket_protocol: 2, pid: 4711 });
    assert.equal(otherProtocol.check.code, "DAEMON_VERSION_MISMATCH");
    assert.equal(otherProtocol.check.pid, 4711);
  });

  it("a daemon that does not know _ping, and a socket that may not be opened, are failures", async () => {
    const { env } = setUp();
    const unknown = await runDoctor({ env, ping: async () => ({ running: true, responsive: true, pid: 12, info: null }) });
    assert.equal(unknown.checks.daemon.code, "DAEMON_VERSION_MISMATCH");
    assert.equal(unknown.checks.daemon.pid, 12);

    const blocked = await runDoctor({
      env,
      ping: async () => {
        throw createBridgeError("DAEMON_UNAVAILABLE", "connect EPERM", { socket_path: "/s", cause: "EPERM", pid: null });
      }
    });
    assert.equal(blocked.ok, false);
    assert.deepEqual([blocked.checks.daemon.code, blocked.checks.daemon.error], ["DAEMON_UNAVAILABLE", "connect EPERM"]);
  });
});

describe("notes, snippets and text", () => {
  it("has a snippet for every harness, and lists supported and untested ones apart", async () => {
    assert.deepEqual(SUPPORTED_HARNESSES, ["claude_code", "codex_cli", "grok_build"]);
    assert.deepEqual(UNTESTED_HARNESSES, ["opencode", "gemini_cli", "hermes"]);
    const { env } = setUp();
    const report = await runDoctor({ env });
    assert.deepEqual(Object.keys(report.snippets), [...SUPPORTED_HARNESSES, ...UNTESTED_HARNESSES]);
    for (const [harness, snippet] of Object.entries(report.snippets)) assert.match(snippet, /agy-bridge/, harness);
    assert.match(report.snippets.claude_code, /\/plugin install antigravity@antigravity-plugin-cc/);
    assert.match(report.snippets.codex_cli, /\[mcp_servers\.antigravity\]/);
    const envVars = 'env_vars = ["SSH_AUTH_SOCK", "XDG_STATE_HOME", "ANTIGRAVITY_BRIDGE_STATE"]';
    assert.ok(report.snippets.codex_cli.split("\n").includes(envVars), report.snippets.codex_cli);
    assert.ok(fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8").includes(`\n${envVars}\n`), "README.md has the same line");
    assert.match(report.snippets.grok_build, /grok plugin install antigravity --trust/);
    assert.match(report.snippets.grok_build, /grok mcp add antigravity -- agy-bridge mcp/);
    assert.match(report.snippets.opencode, /"type": "local"/);
    assert.match(report.snippets.gemini_cli, /gemini extensions install/);
    assert.match(report.snippets.hermes, /mcp_servers:/);

    const text = formatDoctorText(report);
    const order = ["Supported harnesses", "Claude Code", "Codex CLI", "Grok Build", "Untested harnesses", "OpenCode", "Gemini CLI", "Hermes"];
    const positions = order.map((heading) => text.indexOf(`\n--- ${heading} ---`) + 1 || text.indexOf(`\n${heading}`) + 1);
    assert.ok(positions.every((position) => position > 0), JSON.stringify(positions));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    assert.match(text, /READY/);
    assert.match(text, /Gemini Models: weekly 65%/);
  });

  it("says that Codex needs the MCP server, and what useG1Credits does", async () => {
    const { env } = setUp();
    const { notes } = await runDoctor({ env });
    assert.match(notes.codex, /MCP server/);
    assert.match(notes.codex, /not measured/);
    for (const text of [notes.credits, formatDoctorText(await runDoctor({ env }))]) {
      assert.match(text, /useG1Credits/);
      assert.match(text, /paid AI credits/);
      assert.match(text, /off by default/);
      assert.match(text, /does not read/);
    }
    assert.equal(notes.agy_version, null);
  });
});

it("doctor and run agree on whether agy is found", async () => {
  // `agy-of-caller` exists only in the PATH of the second caller, and is the fake.
  const { root, cwd, env } = setUp({ AGY_BRIDGE_AGY_BIN: "agy-of-caller" });
  cleanups.push(() => stopDaemon(env));
  const bins = ["without", "with"].map((name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.symlinkSync(process.execPath, path.join(dir, "node"));
    return dir;
  });
  fs.symlinkSync(FAKE_ACP, path.join(bins[1], "agy-of-caller"));
  const [without, having] = bins.map((dir) => ({ ...env, PATH: `${dir}:/usr/bin:/bin` }));

  // the caller without agy comes first and starts the daemon
  const refused = await callDaemonRpc("run", { cwd, prompt: "x" }, { env: without }).catch((error) => error);
  assert.equal(refused.code, "AGY_NOT_FOUND");
  assert.equal((await runDoctor({ env: without })).checks.agy.code, "AGY_NOT_FOUND");

  assert.equal((await runDoctor({ env: having })).checks.agy.ok, true);
  const { session_id } = await callDaemonRpc("run", { cwd, prompt: "x" }, { env: having });
  await waitFor(
    async () => (await callDaemonRpc("run", { session_id }, { env: having })).status === "idle",
    "the turn of the second caller"
  );
});
