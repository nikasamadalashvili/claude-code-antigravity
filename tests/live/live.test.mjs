// SPDX-License-Identifier: MIT
//
// Live suite for the items of OpenSpec task 6.3, against the real `agy`. It spends quota.
//
//   AGY_LIVE=1 node --test tests/live/live.test.mjs
//   AGY_LIVE=1 AGY_LIVE_LONG=1 ...      also the waits of 15 and 20 minutes (item 3)
//
//   AGY_LIVE_MODEL, AGY_LIVE_THOUGHT_LEVEL   default: gemini-4-hydrogen, low
//   AGY_LIVE_REPO       repository that matches an includeIf rule of your git settings; default: this one
//   AGY_LIVE_EVIDENCE   file to which every record is appended as one JSON line
//
// Items 1 to 4 use your real environment, the default socket and the default state folder.
// The other items have the same environment, but a daemon of their own, because item 10 kills it.
// The suite closes and deletes only what it created. Item 12 (real harnesses) is a checklist
// for the owner in tasks.md, 6.3.
//
// The suite itself is checked against the fake: AGY_BRIDGE_AGY_BIN=tests/fake-acp.mjs with HOME,
// AGY_BRIDGE_SOCKET_DIR and ANTIGRAVITY_BRIDGE_STATE in a temporary folder. Each prompt then also
// carries a trigger for the fake. AGY_LIVE_FAKE_TRIGGERS (JSON: name -> trigger) replaces single
// triggers, to show that a test fails when `agy` behaves differently.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test, { after, before, describe } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { buildAgyChildEnv } from "../../plugins/antigravity/scripts/lib/acp-client.mjs";
import { callDaemonRpc, pingDaemon } from "../../plugins/antigravity/scripts/lib/daemon-client.mjs";
import { createLineSplitter, toJsonLine } from "../../plugins/antigravity/scripts/lib/ndjson.mjs";
import { checkAgyVersion, cleanEmptyConversation, readUsage } from "../../plugins/antigravity/scripts/lib/preflight.mjs";
import { processStartTime } from "../../plugins/antigravity/scripts/lib/process.mjs";
import { readSessionState } from "../../plugins/antigravity/scripts/lib/session-state.mjs";
import { AGY_BRIDGE, FAKE_ACP, PLUGIN_ROOT, REPO_ROOT, makeTempDir, makeTempGitRepo, rmrf } from "../helpers.mjs";

const LIVE = process.env.AGY_LIVE === "1";
const LONG = process.env.AGY_LIVE_LONG === "1";
const FAKE = Boolean(process.env.AGY_BRIDGE_AGY_BIN) && fs.realpathSync(process.env.AGY_BRIDGE_AGY_BIN) === FAKE_ACP;
const FAKE_TRIGGERS = FAKE ? JSON.parse(process.env.AGY_LIVE_FAKE_TRIGGERS || "{}") : {};
const AGY_BIN = process.env.AGY_BRIDGE_AGY_BIN || "agy";
const SETTINGS = {
  model: process.env.AGY_LIVE_MODEL || "gemini-4-hydrogen",
  thought_level: process.env.AGY_LIVE_THOUGHT_LEVEL || "low"
};
const SCRIPTS = path.join(PLUGIN_ROOT, "scripts");
const MINUTE = 60_000;
const WORKING = ["starting", "running", "cancelling"];
const WAITING = ["waiting_permission", "waiting_question"];

// ---------------------------------------------------------------------------
// May the suite start?

/** The reason why the suite must not start, or null. Spends no quota and changes nothing. */
async function reasonToRefuse() {
  const overrides = ["AGY_BRIDGE_SOCKET_DIR", "ANTIGRAVITY_BRIDGE_STATE"];
  if (FAKE) {
    const missing = overrides.filter((name) => !process.env[name]);
    if (missing.length > 0) return `With the fake agy, ${missing.join(" and ")} must point to a temporary folder.`;
    if (process.env.HOME === os.userInfo().homedir) return "With the fake agy, HOME must be a temporary folder.";
  } else {
    const set = ["AGY_BRIDGE_AGY_BIN", ...overrides].filter((name) => process.env[name]);
    if (set.length > 0) return `Items 1 to 4 need the real agy and the default folders. Unset ${set.join(", ")}.`;
  }

  const daemon = await pingDaemon({ env: process.env });
  if (daemon.running) {
    if (!daemon.responsive) return `The running daemon (pid ${daemon.pid}) does not answer. Run "agy-bridge doctor".`;
    if (daemon.info.active_turns > 0) {
      return `The default daemon (pid ${daemon.pid}) is in use: ${daemon.info.active_turns} active turn(s). Wait until they end, then start the suite again.`;
    }
    const otherCode = whyNotThisCode(daemon.pid);
    if (otherCode) {
      return `The running daemon (pid ${daemon.pid}) ${otherCode}, so the suite would test other code. It has no active turn. Stop it with "kill ${daemon.pid}", then start the suite again.`;
    }
  }

  const doctor = await openCli(process.env).call("doctor");
  if (doctor.result?.ok !== true) return `agy-bridge doctor does not pass: ${JSON.stringify(doctor.result?.checks ?? doctor)}`;
  return null;
}

function whyNotThisCode(pid) {
  const entry = path.join(SCRIPTS, "daemon-main.mjs");
  const command = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  if (!command.includes(entry)) return `was started from another folder (${command})`;
  const files = fs.readdirSync(SCRIPTS, { recursive: true }).filter((name) => name.endsWith(".mjs"));
  const changedAt = Math.max(...files.map((name) => fs.statSync(path.join(SCRIPTS, name)).mtimeMs));
  return Date.parse(`${processStartTime(pid)} UTC`) < changedAt ? "was started before the last change of the code" : null;
}

// ---------------------------------------------------------------------------
// The two doors. `call` resolves with { result } or { error }.

const CLI_FLAGS = {
  session_id: "--session",
  cwd: "--cwd",
  mode: "--mode",
  model: "--model",
  thought_level: "--thought-level",
  steer: "--steer",
  timeout_seconds: "--timeout",
  idle_ttl_seconds: "--idle-ttl",
  close: "--close"
};

function openCli(env) {
  return {
    name: "the CLI",
    env,
    call(verb, { prompt, answers, ...params } = {}) {
      const args = [AGY_BRIDGE, verb, "--json"];
      for (const [key, value] of Object.entries(params)) {
        args.push(CLI_FLAGS[key], ...(value === true ? [] : [String(value)]));
      }
      if (answers) args.push("--answers-json", JSON.stringify(answers));
      if (prompt) args.push(prompt);
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"], shell: false });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
        child.once("error", reject);
        child.once("close", (code) => {
          if (code === 2 || !stdout.trim()) {
            reject(new Error(`agy-bridge ${verb} exited with ${code}: ${stderr}`));
            return;
          }
          const json = JSON.parse(stdout);
          resolve(json.error && json.ok === false ? { error: json.error } : { result: json });
        });
      });
    },
    async close() {}
  };
}

function openMcp(env) {
  const child = spawn(process.execPath, [path.join(SCRIPTS, "mcp-server.mjs")], { env, stdio: ["pipe", "pipe", "ignore"], shell: false });
  const waiting = new Map();
  let lastId = 0;
  const splitter = createLineSplitter((line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  child.stdout.on("data", splitter.push);
  child.stdin.on("error", () => {});
  const send = (message) => child.stdin.write(toJsonLine({ jsonrpc: "2.0", ...message }));

  return {
    name: "the MCP server",
    env,
    /** Sends a call and returns its id at once, for `notifications/cancelled`. */
    send(verb, params) {
      const id = (lastId += 1);
      const answer = new Promise((resolve) => waiting.set(id, resolve));
      send({ id, method: "tools/call", params: { name: verb, arguments: params } });
      return { id, answer };
    },
    async call(verb, params = {}) {
      const message = await this.send(verb, params).answer;
      assert.ok(message.result, `MCP error: ${JSON.stringify(message.error)}`);
      const json = JSON.parse(message.result.content[0].text);
      return message.result.isError ? { error: json.error } : { result: json };
    },
    cancelCall(id) {
      send({ method: "notifications/cancelled", params: { requestId: id } });
    },
    close() {
      const gone = new Promise((resolve) => child.once("close", resolve));
      child.stdin.end();
      return gone;
    }
  };
}

// ---------------------------------------------------------------------------
// What the suite created, and what it found out

let folder; // for command scripts, and the state and socket of the private daemon
const environments = []; // of the default and of the private daemon
const repos = [];
const sessions = new Map(); // session_id -> environment
const conversations = new Map(); // conversation_id -> environment
const deletedConversations = new Set(); // their sessions still name them

function newRepo() {
  const repo = makeTempGitRepo();
  repos.push(repo);
  return repo;
}

function record(t, what, data) {
  const line = JSON.stringify({ at: new Date().toISOString(), what, ...data });
  if (t) t.diagnostic(line);
  else process.stderr.write(`[live] ${line}\n`);
  if (process.env.AGY_LIVE_EVIDENCE) fs.appendFileSync(process.env.AGY_LIVE_EVIDENCE, `${line}\n`);
}

function remember(env, { session_id: sessionId, conversation_id: conversationId } = {}) {
  if (sessionId && !sessions.has(sessionId)) {
    sessions.set(sessionId, env);
    record(null, "session", { session_id: sessionId });
  }
  if (conversationId && !conversations.has(conversationId) && !deletedConversations.has(conversationId)) {
    conversations.set(conversationId, env);
    record(null, "conversation", { session_id: sessionId, conversation_id: conversationId });
  }
}

function forgetConversation(conversationId) {
  conversations.delete(conversationId);
  deletedConversations.add(conversationId);
}

async function must(door, verb, params) {
  const { result, error } = await door.call(verb, params);
  assert.ok(result, `${verb} through ${door.name} failed: ${JSON.stringify(error)}`);
  if (verb === "run" || verb === "reply") remember(door.env, result);
  return result;
}

/** Starts a session in `accept-edits`, with the cheap model. */
function start(door, params) {
  return must(door, "run", { mode: "accept-edits", ...SETTINGS, ...params });
}

async function sessionStatus(door, sessionId) {
  return (await must(door, "status", { session_id: sessionId })).session;
}

/** Waits with `status`, which is not contact, until the session has this status. */
async function untilStatus(door, sessionId, status, limitMs, stepMs = 250) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const session = await sessionStatus(door, sessionId);
    if (session.status === status) return session;
    assert.ok(Date.now() < deadline, `still ${session.status} and not ${status} after ${limitMs} ms`);
    await sleep(stepMs);
  }
}

// ---------------------------------------------------------------------------
// Prompts, commands and requests

/** The prompt for `agy`. For the fake the trigger `name` comes first. */
function say(name, trigger, text) {
  return FAKE ? `${FAKE_TRIGGERS[name] ?? trigger} ${text}` : text;
}

/** A command that leaves one line in a file each time it has run to its end. */
function tracedCommand(name, body = "") {
  const script = path.join(folder, `${name}.sh`);
  const log = path.join(folder, `${name}.ran`);
  fs.writeFileSync(script, `${body}\necho ran >> '${log}'\n`);
  return { command: `sh ${script}`, timesRun: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").length - 1 : 0) };
}

const runText = ({ command }) => `Run exactly this shell command once, in the foreground, and tell me when it has finished: ${command}`;
const askToRun = (name, traced) => say(name, `[perm:${traced.command}]`, runText(traced));

const runs = (...commands) => (request) => commands.some(({ command }) => request.command?.includes(command));
const touches = (file) => (request) => request.path === file || Boolean(request.command?.includes(path.basename(file)));

function allow(turn, request, scope = "once") {
  // The fake does not run commands, so the suite runs an allowed one in its place.
  if (FAKE && request.command) {
    spawnSync("/bin/sh", ["-c", request.command], { cwd: request.cwd ?? turn.cwd, env: process.env, stdio: "ignore" });
  }
  return { request_id: request.request_id, decision: "allow", scope };
}

/** Polls until `done(turn)`. Polls have no cursor, so every result starts at the beginning of the turn. */
async function until(door, turn, done, what, limitMs = 4 * MINUTE) {
  const deadline = Date.now() + limitMs;
  let current = turn;
  while (!done(current)) {
    assert.ok(Date.now() < deadline, `${what}: not after ${limitMs / 1000} s. Status ${current.status}, answer: ${current.response_text}`);
    if (!WORKING.includes(current.status)) await sleep(500);
    current = await must(door, "run", { session_id: current.session_id, timeout_seconds: 60 });
    assert.ok(done(current) || WORKING.includes(current.status) || WAITING.includes(current.status), `${what}: the turn ended before that: ${JSON.stringify(current)}`);
  }
  return current;
}

const stopped = (turn) => !WORKING.includes(turn.status);

/** Allows the expected requests until the turn ends. Any other request is denied, or fails the test. */
async function finish(door, turn, { expect = () => false, scope = "once", denyOthers = false } = {}) {
  const requests = [];
  let current = turn;
  for (;;) {
    current = await until(door, current, stopped, "the turn stops or asks");
    if (!WAITING.includes(current.status)) return { turn: current, requests };
    requests.push(...current.pending_requests);
    const answers = current.pending_requests.map((request) => {
      if (expect(request)) return allow(current, request, scope);
      assert.ok(denyOthers && request.kind === "permission", `agy asked for something that this test does not expect: ${JSON.stringify(request)}`);
      return { request_id: request.request_id, decision: "deny" };
    });
    current = await must(door, "reply", { session_id: current.session_id, answers });
  }
}

const brief = (requests) => requests.map(({ kind, tool_name, command, path: file }) => ({ kind, tool_name, command, path: file }));
const eventsOf = (turn) => fs.readFileSync(turn.events_path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const allowedByBridge = (turn, reason) => eventsOf(turn).filter((event) => event.type === "permission_resolved" && event.data?.reason === reason).length;

// ---------------------------------------------------------------------------
// Processes

function listProcesses() {
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return output.split("\n").flatMap((line) => {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    return pid ? [{ pid: Number(pid), ppid: Number(ppid), command }] : [];
  });
}

/** The `agy acp` process of a session, with its start time, so that a reused pid is not taken for it. */
function childOf(door, sessionId) {
  const { child_pid: pid } = readSessionState(sessionId, { env: door.env });
  assert.ok(pid, "the session has no child");
  return { pid, start: processStartTime(pid) };
}

/** The processes in the list `all` that are under `pid`. */
const below = (pid, all) => all.filter((p) => p.ppid === pid).flatMap((p) => [p, ...below(p.pid, all)]);

/** The processes of the command with `marker` under the child of a session. */
function commandProcesses(door, sessionId, marker) {
  const all = listProcesses();
  return below(childOf(door, sessionId).pid, all)
    .filter((p) => p.command.includes(marker))
    .flatMap((p) => [p, ...below(p.pid, all)])
    .map(({ pid, command }) => ({ pid, command, start: processStartTime(pid) }));
}

const alive = ({ pid, start }) => start !== null && processStartTime(pid) === start;

/** Starts a turn whose command runs for 10 minutes, and waits until that command is really running. */
async function startHolding(door, name, params) {
  const held = tracedCommand(name, "sleep 600");
  const marker = FAKE ? "sleep 60" : held.command;
  let turn = await start(door, { timeout_seconds: 5, ...params, prompt: say("hold", "[slow:600000][spawn-child]", runText(held)) });
  const deadline = Date.now() + 2 * MINUTE;
  for (;;) {
    if (WAITING.includes(turn.status)) {
      const answers = turn.pending_requests.map((request) => {
        assert.ok(runs(held)(request), `unexpected request: ${JSON.stringify(request)}`);
        return allow(turn, request);
      });
      turn = await must(door, "reply", { session_id: turn.session_id, answers, timeout_seconds: 1 });
      continue;
    }
    assert.ok(WORKING.includes(turn.status), `the turn ended: ${JSON.stringify(turn)}`);
    const processes = turn.status === "running" ? commandProcesses(door, turn.session_id, marker) : [];
    if (processes.length > 0) return { turn, held, processes };
    assert.ok(Date.now() < deadline, "the command did not start within 2 minutes");
    turn = await must(door, "run", { session_id: turn.session_id, timeout_seconds: 1 });
  }
}

// ---------------------------------------------------------------------------
// Git settings

/** The includeIf rule files that git really reads in this repository. */
function activeIncludeIfFiles(repo) {
  const git = (args) => {
    const { status, stdout, stderr } = spawnSync("git", args, { cwd: repo, env: process.env, encoding: "utf8" });
    assert.ok(status === 0 || status === 1, `git ${args.join(" ")}: ${stderr}`);
    return stdout.split("\n").filter(Boolean);
  };
  const rules = git(["config", "--global", "--type=path", "--get-regexp", "^includeif\\..*\\.path$"])
    .map((line) => path.resolve(process.env.HOME, line.slice(line.lastIndexOf(".path ") + 6)));
  const read = new Set(git(["config", "--show-origin", "--name-only", "--list"])
    .map((line) => path.resolve(process.env.HOME, line.split("\t")[0].replace(/^file:/, ""))));
  return rules.filter((file) => read.has(file));
}

// ---------------------------------------------------------------------------
// End of the suite

async function closeSessions() {
  // A session whose first `run` never answered is found through its repository, which only the suite uses.
  for (const env of environments) {
    if (!(await pingDaemon({ env })).responsive) continue;
    for (const repo of repos) {
      const { result } = await openCli(env).call("status", { cwd: repo });
      for (const session of result?.sessions ?? []) remember(env, session);
    }
  }
  for (const [sessionId, env] of sessions) {
    const { error } = await openCli(env).call("cancel", { session_id: sessionId, close: true });
    if (!error || error.code === "SESSION_NOT_FOUND") sessions.delete(sessionId);
  }
}

/** What `agy` would delete for this conversation: itself and its subagents, as { id, role }. Deletes nothing. */
function previewDeletion(conversationId, env) {
  if (FAKE) return []; // the fake has no --dry-run
  const args = ["conversations", "clean", "--dry-run", conversationId];
  const { stdout } = spawnSync(AGY_BIN, args, { env: buildAgyChildEnv(env), encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
  return [...(stdout ?? "").matchAll(/^\W*([0-9a-f-]{36})\s.*\s(main|subagent)\s/gm)].map(([, id, role]) => ({ id, role }));
}

/** Deletes the conversations that the suite created, and returns those that are left. */
async function deleteConversations() {
  for (const [conversationId, env] of conversations) {
    const subagents = previewDeletion(conversationId, env).filter(({ role }) => role === "subagent");
    const { ok, error } = await cleanEmptyConversation(conversationId, { agyBin: AGY_BIN, env: buildAgyChildEnv(env) });
    if (ok) forgetConversation(conversationId);
    else record(null, "conversation not deleted", { conversation_id: conversationId, error });
    if (subagents.length === 0) continue;

    // Not known before the live run: does deleting the main conversation also delete its subagents?
    const left = subagents.filter(({ id }) => previewDeletion(id, env).some((row) => row.id === id));
    record(null, "subagent conversations", { main: conversationId, subagents: subagents.length, left_after_deleting_the_main_one: left.length });
    for (const { id } of left) conversations.set(id, env); // this loop comes to them, too
  }
  return [...conversations.keys()];
}

async function recordAgy(when) {
  const env = buildAgyChildEnv(process.env);
  const { version } = await checkAgyVersion({ agyBin: AGY_BIN, env });
  const { usage, error } = await readUsage({ agyBin: AGY_BIN, env });
  record(null, `agy ${when}`, { version, usage: usage?.groups ?? null, error });
}

// ---------------------------------------------------------------------------

const skip = !LIVE ? "set AGY_LIVE=1 to run it (it spends quota)" : process.platform !== "darwin" ? "needs macOS" : false;
const refusal = skip ? null : await reasonToRefuse();

if (refusal) {
  test("the live suite refuses to start", () => assert.fail(refusal));
} else {
  describe("live suite (task 6.3)", { skip }, () => {
    let cli; // items 1 to 4: the default daemon
    let mcp;
    let ownCli; // the other items: a daemon of their own
    let ownMcp;
    let startedDefaultDaemon = false;

    before(async () => {
      folder = makeTempDir("agy-live-");
      fs.mkdirSync(path.join(folder, "s"), { mode: 0o700 });
      const ownEnv = {
        ...process.env,
        ANTIGRAVITY_BRIDGE_STATE: path.join(folder, "state"),
        AGY_BRIDGE_SOCKET_DIR: path.join(folder, "s")
      };
      environments.push(process.env, ownEnv);
      startedDefaultDaemon = !(await pingDaemon({ env: process.env })).running;
      [cli, mcp, ownCli, ownMcp] = [openCli(process.env), openMcp(process.env), openCli(ownEnv), openMcp(ownEnv)];
      await recordAgy("before");
    });

    after(async () => {
      try {
        await closeSessions();
        const left = await deleteConversations();
        if (left.length > 0) record(null, "delete these by hand: agy conversations clean --yes <id>", { left });
      } finally {
        // Also when closing failed: an open MCP server or daemon would keep this run from ending.
        await Promise.all([mcp?.close(), ownMcp?.close()]);
        for (const env of environments) {
          if (env === process.env && !startedDefaultDaemon) continue;
          // Refused by the daemon while it is busy, so this never ends a turn of somebody else.
          await callDaemonRpc("_shutdown", { reason: "manual" }, { env, autoStart: false }).catch(() => {});
        }
        await recordAgy("after");
        repos.forEach(rmrf);
        rmrf(folder);
      }
    });

    test("1. git works in a repository with an includeIf rule, before and after a resume", { timeout: 10 * MINUTE }, async (t) => {
      const repo = process.env.AGY_LIVE_REPO || REPO_ROOT;
      const files = activeIncludeIfFiles(repo);
      assert.notEqual(files.length, 0, `${repo} matches no includeIf rule of your git settings. Set AGY_LIVE_REPO to a repository that does.`);
      const gitHere = (...args) => execFileSync("git", args, { cwd: repo, env: process.env, encoding: "utf8" }).trim();
      const head = gitHere("rev-parse", "HEAD");
      const statusBefore = gitHere("status", "--porcelain");

      const output = path.join(folder, "git-output.txt");
      const probe = tracedCommand("git-probe", `{ git status; echo "status_exit=$?"; git log -1 --format=head=%H; echo "log_exit=$?"; } > '${output}' 2>&1`);
      const checkOutput = (when) => {
        const text = fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "the command did not run";
        assert.match(text, /^status_exit=0$/m, `git status ${when}: ${text}`);
        assert.match(text, /^log_exit=0$/m, `git log ${when}: ${text}`);
        assert.ok(text.includes(`head=${head}`), `git log ${when} shows another commit: ${text}`);
        fs.rmSync(output);
      };

      const first = await finish(cli, await start(cli, { cwd: repo, idle_ttl_seconds: 2, prompt: askToRun("git", probe) }), { expect: runs(probe) });
      assert.equal(first.turn.status, "idle");
      checkOutput("before the resume");

      const { session_id } = first.turn;
      await untilStatus(cli, session_id, "sleeping", MINUTE);
      const second = await finish(cli, await must(cli, "run", { session_id, prompt: askToRun("git", probe) }), { expect: runs(probe) });
      assert.equal(second.turn.status, "idle");
      checkOutput("after the resume");
      assert.equal(gitHere("status", "--porcelain"), statusBefore, "the repository was changed");
      record(t, "1 git", { requests: brief([...first.requests, ...second.requests]) });
    });

    test("2. accept-edits creates, edits and deletes a file in the workspace", { timeout: 10 * MINUTE }, async (t) => {
      const repo = newRepo();
      const file = path.join(repo, "live.txt");
      const content = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
      const asked = {};
      const step = async (name, params) => {
        const opened = params.session_id ? await must(cli, "run", params) : await start(cli, params);
        const { turn, requests } = await finish(cli, opened, { expect: touches(file) });
        assert.equal(turn.status, "idle", `${name}: ${JSON.stringify(turn)}`);
        asked[name] = brief(requests);
        return turn.session_id;
      };

      const session_id = await step("create", { cwd: repo, prompt: say("create", "[write:live.txt]", "Create the file live.txt in the current folder with exactly this content: LIVE_CREATE") });
      assert.match(content() ?? "", /LIVE_CREATE/);
      await step("edit", { session_id, prompt: say("edit", "[write:live.txt]", "Replace the whole content of live.txt with exactly: LIVE_EDIT") });
      assert.match(content() ?? "", /LIVE_EDIT/);
      assert.doesNotMatch(content() ?? "", /LIVE_CREATE/);
      await step("delete", { session_id, prompt: say("delete", "[perm:rm live.txt]", "Delete the file live.txt.") });
      assert.equal(content(), null, "live.txt was not deleted");
      record(t, "2 which of them asked", asked);
    });

    for (const [name, door] of [["the CLI", () => cli], ["the MCP server", () => mcp]]) {
      test(`3. a permission request and a question are answered through ${name}`, { timeout: 10 * MINUTE }, async (t) => {
        const traced = tracedCommand(`ask-${door() === cli ? "cli" : "mcp"}`);
        const opened = await start(door(), { cwd: newRepo(), prompt: askToRun("permission", traced) });
        const asking = await until(door(), opened, (turn) => turn.status === "waiting_permission", "a permission request appears");
        assert.equal(traced.timesRun(), 0, "the command ran before it was allowed");
        const { turn } = await finish(door(), asking, { expect: runs(traced) });
        assert.equal(turn.status, "idle");
        assert.equal(traced.timesRun(), 1);

        const { session_id } = turn;
        const prompt = say("question", "[elicit]", "Use your question tool to ask me one single-choice question, \"Pick a label\", with the options Alpha and Beta. After my answer, write only the label that I chose.");
        const questioned = await until(door(), await must(door(), "run", { session_id, prompt }), (current) => current.status === "waiting_question", "a question appears");
        const [request] = questioned.pending_requests;
        const [question] = request.questions;
        const choice = question.options[1];
        const replied = await must(door(), "reply", {
          session_id,
          answers: [{ request_id: request.request_id, action: "accept", responses: { [question.id]: { option_id: choice.option_id } } }]
        });
        const answered = await finish(door(), replied);
        assert.equal(answered.turn.status, "idle");
        assert.ok(answered.turn.response_text.includes(choice.label), `the answer does not name ${choice.label}: ${answered.turn.response_text}`);
        record(t, "3 request and question", { door: name, question: question.prompt, chosen: choice.label });
      });
    }

    test("4. /plan writes its plan file without a question to the caller, also after \"proceed\"", { timeout: 10 * MINUTE }, async (t) => {
      const repo = newRepo();
      const isPlanFile = (request) => JSON.stringify(request).includes("/.gemini/antigravity-cli/brain/");
      const opened = await start(cli, { cwd: repo, prompt: "/plan Add a function subtract(a, b) to calc.py. Do not change calc.py yet, and do not run commands." });
      const { turn } = await finish(cli, opened);
      assert.equal(turn.status, "idle");
      const planFolder = path.join(os.homedir(), ".gemini/antigravity-cli/brain", turn.conversation_id, "/");
      // The fake does not write the file, but its answer names it.
      const isWritten = FAKE ? turn.response_text.includes(planFolder) : fs.existsSync(planFolder) && fs.readdirSync(planFolder).some((name) => name.endsWith(".md"));
      assert.ok(isWritten, "no plan file was written");
      const askedForPlan = allowedByBridge(turn, "plan_brain_artifact");

      const proceeded = await must(cli, "run", { session_id: turn.session_id, mode: "accept-edits", prompt: say("proceed", "[plan-write]", "proceed") });
      const second = await finish(cli, proceeded, { expect: (request) => !isPlanFile(request) && request.path?.startsWith(repo), denyOthers: true });
      assert.deepEqual(second.requests.filter(isPlanFile), [], "a change of the plan file reached the caller");
      assert.ok(["idle", "denied_turn_ended"].includes(second.turn.status), JSON.stringify(second.turn));
      record(t, "4 plan", {
        agy_asked_the_bridge: askedForPlan > 0,
        later_changes_that_asked_the_bridge: allowedByBridge(second.turn, "plan_brain_artifact") - askedForPlan,
        requests_after_proceed: brief(second.requests)
      });
    });

    test("5a. denying a single command ends the turn as denied_turn_ended", { timeout: 5 * MINUTE }, async () => {
      const traced = tracedCommand("deny-one");
      const opened = await start(ownCli, { cwd: newRepo(), prompt: askToRun("deny", traced) });
      const asking = await until(ownCli, opened, (turn) => turn.status === "waiting_permission", "a permission request appears");
      const [request] = asking.pending_requests;
      assert.ok(runs(traced)(request), `agy asked for something else: ${JSON.stringify(request)}`);
      const replied = await must(ownCli, "reply", { session_id: asking.session_id, answers: [{ request_id: request.request_id, decision: "deny" }] });
      const turn = await until(ownCli, replied, stopped, "the turn ends");
      assert.equal(turn.status, "denied_turn_ended");
      assert.deepEqual(turn.denied_actions.map((action) => action.request_id), [request.request_id]);
      assert.equal(traced.timesRun(), 0, "a denied command ran");
    });

    /** Starts two subagents that each run one command, and waits until both requests are open. */
    async function startTwoRequests(name) {
      const commands = [tracedCommand(`${name}-one`), tracedCommand(`${name}-two`)];
      const [one, two] = commands;
      const prompt = say("subagents", `[subagent-perms:1000:${one.command}|${two.command}]`, `Start two subagents in parallel. Subagent one must run the shell command \`${one.command}\`. Subagent two must run the shell command \`${two.command}\`. Wait for both, then report what each returned.`);
      const opened = await start(ownCli, { cwd: newRepo(), prompt });
      const turn = await until(ownCli, opened, (current) => current.pending_requests.length === 2, "both requests are open at the same time", 2 * MINUTE);
      const requests = commands.map((command) => turn.pending_requests.find(runs(command)));
      assert.ok(requests.every(Boolean), `agy asked for other commands: ${JSON.stringify(turn.pending_requests)}`);
      return { turn, commands, requests };
    }

    test("5b. denying one of two subagent requests reports the real status", { timeout: 5 * MINUTE }, async (t) => {
      const { turn, commands, requests } = await startTwoRequests("deny-two");
      const { session_id } = turn;
      const denied = await must(ownCli, "reply", { session_id, answers: [{ request_id: requests[0].request_id, decision: "deny" }] });
      const listsDenial = (result) => result.denied_actions.some((action) => action.request_id === requests[0].request_id);
      assert.ok(listsDenial(denied), "denied_actions does not list the denial");

      const wentOn = denied.pending_requests.length > 0;
      if (wentOn) {
        assert.equal(denied.status, "waiting_permission");
        assert.equal((await sessionStatus(ownCli, session_id)).status, "waiting_permission");
        const { turn: last } = await finish(ownCli, denied, { expect: runs(commands[1]) });
        assert.equal(last.status, "idle");
        assert.ok(listsDenial(last), "the last result no longer lists the denial");
        assert.equal(commands[1].timesRun(), 1, "the allowed command did not run");
      } else {
        const last = await until(ownCli, denied, stopped, "the turn ends");
        assert.ok(["idle", "denied_turn_ended"].includes(last.status), JSON.stringify(last));
      }
      assert.equal(commands[0].timesRun(), 0, "the denied command ran");
      record(t, "5b deny one of two", { turn_went_on: wentOn });
    });

    test("5c. denying a file write, if agy asks for it", { timeout: 5 * MINUTE }, async (t) => {
      const repo = newRepo();
      const file = path.join(repo, "calc.py");
      const original = fs.readFileSync(file, "utf8");
      const prompt = say("deny-write", "[write:calc.py]", "Rename the function add in calc.py to plus. Use your file editing tool, not a shell command.");
      const opened = await start(ownCli, { cwd: repo, mode: "default", prompt });
      const asking = await until(ownCli, opened, stopped, "the turn stops or asks");
      if (!WAITING.includes(asking.status)) {
        assert.equal(asking.status, "idle", JSON.stringify(asking));
        record(t, "5c deny a file write", { agy_asked: false, file_changed: fs.readFileSync(file, "utf8") !== original });
        return;
      }
      const [request] = asking.pending_requests;
      assert.equal(request.path, file, `agy asked for something else: ${JSON.stringify(request)}`);
      const replied = await must(ownCli, "reply", { session_id: asking.session_id, answers: [{ request_id: request.request_id, decision: "deny" }] });
      assert.ok(replied.denied_actions.some((action) => action.request_id === request.request_id));
      const { turn, requests } = await finish(ownCli, replied, { denyOthers: true });
      assert.equal(fs.readFileSync(file, "utf8"), original, "the denied write changed the file");
      record(t, "5c deny a file write", { agy_asked: true, status: turn.status, asked_again: brief(requests) });
    });

    test("6. two subagent requests are answered in one reply", { timeout: 5 * MINUTE }, async () => {
      const { turn, commands, requests } = await startTwoRequests("allow-two");
      const replied = await must(ownMcp, "reply", { session_id: turn.session_id, answers: requests.map((request) => allow(turn, request)) });
      const { turn: last } = await finish(ownMcp, replied);
      assert.equal(last.status, "idle");
      assert.deepEqual(commands.map((command) => command.timesRun()), [1, 1]);
    });

    /** A session in which a command is allowed for the session. How long it sleeps is in a file, so the command stays the same. */
    async function startWithAllowedCommand(door, name) {
      const seconds = path.join(folder, `${name}.seconds`);
      fs.writeFileSync(seconds, "0");
      const traced = tracedCommand(name, `sleep "$(cat '${seconds}')"`);
      const opened = await start(door, { cwd: newRepo(), prompt: askToRun("session-allow", traced) });
      const { turn, requests } = await finish(door, opened, { expect: runs(traced), scope: "session" });
      assert.equal(turn.status, "idle");
      assert.equal(requests.length, 1, `expected one request: ${JSON.stringify(requests)}`);
      return { session_id: turn.session_id, traced, setSeconds: (value) => fs.writeFileSync(seconds, String(value)) };
    }

    test("7. a turn of more than 110 seconds returns running in time, and the last poll has the whole answer", { timeout: 10 * MINUTE }, async (t) => {
      const { session_id, traced, setSeconds } = await startWithAllowedCommand(ownMcp, "long");
      setSeconds(130);
      const prompt = say("long", "[say:PART_ONE][slow:130000]", `First write the line PART_ONE. Then run exactly this shell command in the foreground and wait until it has finished: ${traced.command} Then write the line PART_TWO.`);
      const sentAt = Date.now();
      const opened = await must(ownMcp, "run", { session_id, prompt, timeout_seconds: 110 });
      const elapsedMs = Date.now() - sentAt;
      assert.equal(opened.status, "running", JSON.stringify(opened));
      assert.ok(elapsedMs <= 111_000, `run returned after ${elapsedMs} ms`); // 110 s, and 1 s to deliver the answer
      const last = await until(ownMcp, opened, stopped, "the turn ends");
      assert.equal(last.status, "idle");
      assert.match(last.response_text, /PART_ONE[^]*PART_TWO/);
      assert.ok(last.response_text.startsWith(opened.response_text), `the last poll does not begin with the text of the first result, "${opened.response_text}": ${last.response_text}`);
      record(t, "7 long turn", { first_result_after_ms: elapsedMs, text_of_first_result: opened.response_text });
    });

    const assertCancelled = async (door, sessionId, sentAt, processes) => {
      const session = await untilStatus(door, sessionId, "cancelled", 5_000, 100);
      const elapsedMs = Date.now() - sentAt;
      assert.ok(elapsedMs <= 5_000, `cancelled only after ${elapsedMs} ms`);
      assert.equal(session.end_reason, null);
      assert.deepEqual(processes.filter(alive), [], "processes of the turn are left");
      return elapsedMs;
    };

    test("8a. cancelling the first run by its call stops it within 5 seconds", { timeout: 5 * MINUTE }, async (t) => {
      const repo = newRepo();
      const held = tracedCommand("cancel-start", "sleep 600");
      const { daemon } = await must(ownMcp, "status");
      const before = new Set(listProcesses().filter((p) => p.ppid === daemon.pid).map((p) => p.pid));
      const call = ownMcp.send("run", { cwd: repo, ...SETTINGS, mode: "accept-edits", prompt: say("cancel-start", "[slow:600000][spawn-child]", runText(held)) });
      let session;
      while (!session) [session] = (await must(ownMcp, "status", { cwd: repo })).sessions;
      remember(ownMcp.env, session);
      const sentAt = Date.now();
      ownMcp.cancelCall(call.id);
      const elapsedMs = await assertCancelled(ownMcp, session.session_id, sentAt, []);

      const listLeft = () => {
        const all = listProcesses();
        const started = all.filter((p) => p.ppid === daemon.pid && !before.has(p.pid));
        return [...started.flatMap((p) => [p, ...below(p.pid, all)]), ...all.filter((p) => p.command.includes(held.command))];
      };
      // The daemon may wait 5 s for an open session/new, to learn which conversation it has to delete.
      while (listLeft().length > 0 && Date.now() < sentAt + 10_000) await sleep(100);
      assert.deepEqual(listLeft(), [], "processes of the turn are left");
      record(t, "8a cancel the first run", { status_when_cancelled: session.status, elapsed_ms: elapsedMs });
    });

    test("8b. cancelling during a command stops it within 5 seconds", { timeout: 5 * MINUTE }, async (t) => {
      const { turn, processes } = await startHolding(ownMcp, "cancel-command", { cwd: newRepo() });
      const sentAt = Date.now();
      assert.equal((await must(ownMcp, "cancel", { session_id: turn.session_id })).status, "cancelled");
      const elapsedMs = await assertCancelled(ownMcp, turn.session_id, sentAt, processes);
      record(t, "8b cancel a command", { elapsed_ms: elapsedMs, processes: processes.map((p) => p.command) });
    });

    test("8c. cancelling while a request is open stops the turn within 5 seconds", { timeout: 5 * MINUTE }, async (t) => {
      const traced = tracedCommand("cancel-request");
      const opened = await start(ownMcp, { cwd: newRepo(), prompt: askToRun("cancel-request", traced) });
      const asking = await until(ownMcp, opened, (turn) => turn.status === "waiting_permission", "a permission request appears");
      const sentAt = Date.now();
      await must(ownMcp, "cancel", { session_id: asking.session_id });
      const elapsedMs = await assertCancelled(ownMcp, asking.session_id, sentAt, []);
      assert.equal(traced.timesRun(), 0, "the command ran after the cancel");
      record(t, "8c cancel an open request", { elapsed_ms: elapsedMs });
    });

    /** A session that has slept, so that its next prompt needs a resume. */
    async function startSleeping(prompt) {
      const { turn } = await finish(ownCli, await start(ownCli, { cwd: newRepo(), idle_ttl_seconds: 2, prompt }));
      assert.equal(turn.status, "idle");
      await untilStatus(ownCli, turn.session_id, "sleeping", MINUTE);
      return turn;
    }

    test("9a. a session that slept keeps its memory and its settings", { timeout: 5 * MINUTE }, async (t) => {
      const word = `WORD${randomBytes(3).toString("hex").toUpperCase()}`;
      const { session_id } = await startSleeping(`Remember this word: ${word}. Answer only with OK.`);
      const prompt = say("recall", "[recall]", "Which word did I ask you to remember? Answer only with the word.");
      const { turn } = await finish(ownCli, await must(ownCli, "run", { session_id, prompt, idle_ttl_seconds: 600 }));
      assert.equal(turn.status, "idle");
      assert.ok(turn.response_text.includes(word), `agy does not remember ${word}: ${turn.response_text}`);

      // `config_options` is what agy reported last; `config` would be the bridge's own state.
      const { config_options: options } = await must(ownCli, "status", { session_id });
      const reported = Object.fromEntries(options.map((option) => [option.id, option.currentValue]));
      assert.deepEqual(
        { model: reported.model, thought_level: reported.thought_level, mode: reported.mode },
        { ...SETTINGS, mode: "accept-edits" }
      );
      record(t, "9a settings after the resume, from agy", reported);
    });

    test("9b. a conversation that was deleted gives CONVERSATION_LOST", { timeout: 5 * MINUTE }, async (t) => {
      const { session_id, conversation_id: conversationId } = await startSleeping("Answer only with OK.");
      const { ok, error: cleanError } = await cleanEmptyConversation(conversationId, { agyBin: AGY_BIN, env: buildAgyChildEnv(ownCli.env) });
      assert.ok(ok, `the conversation was not deleted: ${cleanError}`);
      forgetConversation(conversationId);

      const { result, error } = await ownCli.call("run", { session_id, prompt: "Answer only with OK." });
      record(t, "9b resume of a deleted conversation", { code: error?.code, agy_code: error?.details?.rpc_code, message: error?.message });
      assert.equal(error?.code, "CONVERSATION_LOST", JSON.stringify(error ?? result));
      assert.equal((await sessionStatus(ownCli, session_id)).status, "sleeping");
    });

    test("10a. after the daemon is killed during a turn, the next call reports it and no old process is left", { timeout: 5 * MINUTE }, async (t) => {
      const { turn, processes } = await startHolding(ownCli, "kill-daemon", { cwd: newRepo() });
      const child = childOf(ownCli, turn.session_id);
      const { daemon } = await must(ownCli, "status");
      assert.ok(daemon.socket_path.startsWith(folder), "this is not the daemon of the suite");
      process.kill(daemon.pid, "SIGKILL");
      await sleep(3_000);
      record(t, "10a three seconds after the daemon was killed", { child_stopped_by_itself: !alive(child), command_stopped: !processes.some(alive) });

      const next = await must(ownCli, "run", { session_id: turn.session_id });
      assert.equal(next.status, "error");
      assert.equal(next.end_reason, "daemon_restarted");
      assert.ok(next.warnings.some((warning) => /^last_turn_interrupted:.*partly changed/s.test(warning)), JSON.stringify(next.warnings));
      assert.deepEqual([child, ...processes].filter(alive), [], "old processes are left");
    });

    test("10b. after one child is killed, only its session fails", { timeout: 5 * MINUTE }, async () => {
      const other = tracedCommand("other-session", "sleep 15");
      const { turn } = await startHolding(ownCli, "kill-child", { cwd: newRepo() });
      const opened = await start(ownCli, { cwd: newRepo(), timeout_seconds: 5, prompt: say("other-session", "[slow:10000]", runText(other)) });
      assert.ok([...WORKING, ...WAITING].includes(opened.status), `the other turn ended too early: ${JSON.stringify(opened)}`);
      const otherChild = childOf(ownCli, opened.session_id);
      process.kill(childOf(ownCli, turn.session_id).pid, "SIGKILL");

      const failed = await until(ownCli, turn, stopped, "the session fails", 10_000);
      assert.equal(failed.status, "error");
      assert.equal(failed.end_reason, "child_exited");
      const { turn: last } = await finish(ownCli, opened, { expect: runs(other) });
      assert.equal(last.status, "idle");
      assert.ok(alive(otherChild), "the other session has another child now");
      if (!FAKE) assert.equal(other.timesRun(), 1);
    });

    test("11. scope session is not asked again, and a steer lets the command finish", { timeout: 10 * MINUTE }, async () => {
      const { session_id, traced, setSeconds } = await startWithAllowedCommand(ownCli, "steer");
      // `finish` fails at any request, because none is expected.
      const again = await finish(ownCli, await must(ownCli, "run", { session_id, prompt: askToRun("identical", traced) }));
      assert.equal(again.turn.status, "idle");
      assert.equal(allowedByBridge(again.turn, "session_allow"), 1, "agy did not run the identical command again");

      setSeconds(20);
      const word = `STEERED${randomBytes(2).toString("hex").toUpperCase()}`;
      let turn = await must(ownCli, "run", { session_id, timeout_seconds: 1, prompt: say("steer-target", "[slow:20000][spawn-child]", runText(traced)) });
      const marker = FAKE ? "sleep 60" : traced.command;
      const listCommand = () => (turn.status === "running" ? commandProcesses(ownCli, session_id, marker) : []);
      let processes = listCommand();
      while (processes.length === 0) {
        assert.ok(WORKING.includes(turn.status), `the turn stopped before the steer: ${JSON.stringify(turn)}`);
        turn = await must(ownCli, "run", { session_id, timeout_seconds: 1 });
        processes = listCommand();
      }
      const steered = await must(ownCli, "run", { session_id, steer: true, prompt: `New instruction: when the command has finished, answer only with ${word}.` });
      const { turn: last } = await finish(ownCli, steered);
      assert.equal(last.status, "idle");
      assert.ok(last.response_text.includes(word), `the answer does not follow the steer: ${last.response_text}`);
      // The command of the fake is a process that outlives the turn.
      assert.ok(FAKE ? processes.every(alive) : traced.timesRun() === 3, "the steer stopped the command");
    });

    // Item 12 is done by hand: tasks.md, 6.3.

    test("13. a second writer is refused during a turn and accepted after it", { timeout: 5 * MINUTE }, async () => {
      const repo = newRepo();
      const traced = tracedCommand("writer");
      const opened = await start(ownCli, { cwd: repo, prompt: askToRun("writer", traced) });
      const asking = await until(ownCli, opened, (turn) => turn.status === "waiting_permission", "a permission request appears");

      const second = { cwd: repo, mode: "accept-edits", ...SETTINGS, prompt: "Answer only with OK." };
      const { result, error } = await ownMcp.call("run", second);
      remember(ownMcp.env, result);
      assert.equal(error?.code, "WRITE_LEASE_CONFLICT", JSON.stringify(result ?? error));
      assert.equal(error.details.holder_session_id, asking.session_id);

      const { turn } = await finish(ownCli, asking, { expect: runs(traced) });
      assert.equal(turn.status, "idle");
      const accepted = await finish(ownMcp, await must(ownMcp, "run", second));
      assert.equal(accepted.turn.status, "idle");
    });

    describe("3. long waits", { skip: LONG ? false : "set AGY_LIVE_LONG=1 to run them (20 minutes)", concurrency: 2 }, () => {
      const openRequest = async (traced, repo) =>
        until(cli, await start(cli, { cwd: repo, prompt: askToRun("wait", traced) }), (turn) => turn.status === "waiting_permission", "a permission request appears");

      test("3 (a). a request that is polled stays open for 20 minutes", { timeout: 30 * MINUTE }, async (t) => {
        const traced = tracedCommand("wait-polled");
        const asking = await openRequest(traced, newRepo());
        const openedAt = Date.now();
        while (Date.now() - openedAt < 20 * MINUTE) {
          await sleep(90_000);
          const poll = await must(cli, "run", { session_id: asking.session_id });
          assert.equal(poll.status, "waiting_permission", `after ${Math.round((Date.now() - openedAt) / 1000)} s: ${JSON.stringify(poll)}`);
          assert.equal(poll.pending_requests[0].request_id, asking.pending_requests[0].request_id);
        }
        const { turn } = await finish(cli, asking, { expect: runs(traced) });
        assert.equal(turn.status, "idle");
        assert.equal(traced.timesRun(), 1);
        record(t, "3 (a) polled request", { open_for_s: Math.round((Date.now() - openedAt) / 1000) });
      });

      test("3 (b). a request without contact is cancelled after 15 minutes", { timeout: 30 * MINUTE }, async (t) => {
        const repo = newRepo();
        const traced = tracedCommand("wait-alone");
        const { session_id } = await openRequest(traced, repo);
        const lastContact = Date.now();
        const session = await untilStatus(cli, session_id, "cancelled", 17 * MINUTE, 15_000);
        const minutes = (Date.now() - lastContact) / MINUTE;
        assert.equal(session.end_reason, "unattended");
        assert.ok(minutes > 14.5 && minutes < 16, `cancelled after ${minutes.toFixed(1)} minutes`);
        assert.equal(traced.timesRun(), 0);
        const { turn } = await finish(cli, await start(cli, { cwd: repo, prompt: "Answer only with OK." }));
        assert.equal(turn.status, "idle", "a new writer in the same checkout");
        record(t, "3 (b) request without contact", { cancelled_after_min: Number(minutes.toFixed(1)) });
      });
    });

    test("13. every conversation of this run is deleted", { timeout: 5 * MINUTE }, async (t) => {
      const count = conversations.size;
      assert.notEqual(count, 0, "no conversation was created");
      await closeSessions();
      assert.deepEqual([...sessions.keys()], [], "sessions that could not be closed");
      assert.deepEqual(await deleteConversations(), [], "conversations that could not be deleted");
      record(t, "13 deleted conversations", { count });
    });
  });
}
