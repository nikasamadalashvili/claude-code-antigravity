// SPDX-License-Identifier: MIT
// Unit and integration tests for lib/preflight.mjs (Task 1.3).
// Runs strictly against tests/fake-acp.mjs or mocked runCmd (0 real `agy` calls).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { afterEach, describe, it } from "node:test";
import {
  MEASURED_AGY_VERSION,
  MIN_AGY_VERSION,
  MIN_NODE_MAJOR,
  USAGE_CACHE_TTL_MS,
  USAGE_FAILURE_TTL_MS,
  USAGE_LOW_FRACTION,
  USAGE_LOW_TTL_MS,
  USAGE_TIMEOUT_MS,
  VERSION_TIMEOUT_MS,
  checkAgyVersion,
  checkNodeVersion,
  checkPlatform,
  checkQuotaFloor,
  cleanEmptyConversation,
  compareVersions,
  createQuotaReader,
  findQuotaGroupForModel,
  isSignInError,
  parseUsageJson,
  parseVersion,
  readUsage,
  runPreflight
} from "../plugins/antigravity/scripts/lib/preflight.mjs";
import { TESTS_DIR, makeTempDir, rmrf } from "./helpers.mjs";

const FAKE_ACP = path.join(TESTS_DIR, "fake-acp.mjs");
const tempDirs = [];

function tempDir(prefix = "agy-preflight-test-") {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

/** The environment for the fake; `recordFile` gets one line for each command that was started. */
function fakeEnv(extra = {}) {
  return { ...process.env, ...extra };
}

const recordsOf = (recordFile) =>
  fs
    .readFileSync(recordFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

/** What a command runner returns. */
const commandResult = (overrides = {}) => ({
  command: "agy",
  args: [],
  status: 0,
  signal: null,
  stdout: "",
  stderr: "",
  error: null,
  ...overrides
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmrf(tempDirs.pop());
  }
});

describe("lib/preflight.mjs constants, platform, Node & version helpers", () => {
  it("exports expected constants", () => {
    assert.equal(MIN_NODE_MAJOR, 22);
    assert.equal(MIN_AGY_VERSION, "1.5.28");
    assert.equal(MEASURED_AGY_VERSION, "1.5.29");
    assert.equal(VERSION_TIMEOUT_MS, 5_000);
    assert.equal(USAGE_TIMEOUT_MS, 10_000);
    assert.equal(USAGE_CACHE_TTL_MS, 300_000);
    assert.equal(USAGE_LOW_TTL_MS, 60_000);
    assert.equal(USAGE_LOW_FRACTION, 0.05);
    assert.equal(USAGE_FAILURE_TTL_MS, 60_000);
  });

  it("validates macOS (darwin) platform and rejects others with PLATFORM_UNSUPPORTED", () => {
    assert.deepEqual(checkPlatform("darwin"), { ok: true, platform: "darwin" });
    const bad = checkPlatform("linux");
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "PLATFORM_UNSUPPORTED");
    assert.deepEqual(bad.details, { platform: "linux" });
  });

  it("validates Node >= 22 and rejects older versions with NODE_UNSUPPORTED", () => {
    assert.equal(checkNodeVersion("22.0.0").ok, true);
    assert.equal(checkNodeVersion("24.12.0").ok, true);
    const old = checkNodeVersion("20.19.1");
    assert.equal(old.ok, false);
    assert.equal(old.code, "NODE_UNSUPPORTED");
    assert.deepEqual(old.details, { version: "20.19.1", min_major: 22 });
  });

  it("parses and compares semantic versions", () => {
    assert.deepEqual(parseVersion("agy 1.5.28"), [1, 5, 28]);
    assert.deepEqual(parseVersion("1.5.16"), [1, 5, 16]);
    assert.equal(parseVersion("invalid"), null);
    assert.equal(compareVersions("1.5.16", "1.5.16"), 0);
    assert.equal(compareVersions("1.5.15", "1.5.16"), -1);
    assert.equal(compareVersions("1.5.28", "1.5.16"), 1);
    assert.equal(Number.isNaN(compareVersions("bad", "1.5.16")), true);
  });

  it("agy 1.5.27 is refused", async () => {
    const result = await checkAgyVersion({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_VERSION: "1.5.27" }) });
    assert.equal(result.ok, false);
    assert.equal(result.code, "AGY_VERSION_UNSUPPORTED");
    assert.equal(result.version, "1.5.27");
    assert.equal(result.untested, false);
    assert.deepEqual(result.details, { version: "1.5.27", min_version: "1.5.28" });
  });

  it("agy 1.5.28 and 1.5.29 are accepted as tested", async () => {
    for (const version of ["1.5.28", "1.5.29"]) {
      const result = await checkAgyVersion({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_VERSION: version }) });
      assert.deepEqual(result, { ok: true, bin: FAKE_ACP, version, untested: false });
    }
  });

  it("a newer agy is accepted as untested", async () => {
    for (const version of ["1.5.30", "1.6.0", "2.0.0"]) {
      const result = await checkAgyVersion({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_VERSION: version }) });
      assert.deepEqual(result, { ok: true, bin: FAKE_ACP, version, untested: true });
    }
  });

  it("the version check runs without the API keys and looks agy up in the caller's PATH", async () => {
    const dir = tempDir();
    const recordFile = path.join(dir, "record.ndjson");
    fs.symlinkSync(FAKE_ACP, path.join(dir, "agy"));
    const env = fakeEnv({
      // only the fake and node are in reach, never an installed agy
      PATH: `${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      GEMINI_API_KEY: "secret",
      GOOGLE_API_KEY: "secret",
      FAKE_ACP_RECORD_FILE: recordFile
    });
    delete env.AGY_BRIDGE_AGY_BIN;
    const result = await checkAgyVersion({ env });
    assert.equal(result.ok, true);
    assert.equal(result.bin, "agy");
    const [record] = recordsOf(recordFile);
    assert.equal(record.env_keys.includes("GEMINI_API_KEY"), false);
    assert.equal(record.env_keys.includes("GOOGLE_API_KEY"), false);
  });

  it("a missing agy is AGY_NOT_FOUND, a missing folder is INVALID_PARAMS for cwd", async () => {
    const missing = await checkAgyVersion({ agyBin: "/nonexistent/agy-does-not-exist" });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "AGY_NOT_FOUND");
    assert.deepEqual(missing.details, { bin: "/nonexistent/agy-does-not-exist" });

    const cwd = path.join(tempDir(), "gone");
    for (const result of [
      await checkAgyVersion({ agyBin: FAKE_ACP, cwd }),
      await runPreflight({ agyBin: FAKE_ACP, cwd, platform: "darwin", nodeVersion: "24.12.0" })
    ]) {
      assert.equal(result.ok, false);
      assert.equal(result.code, "INVALID_PARAMS");
      assert.equal(result.details.field, "cwd");
    }
  });

  it("an agy that fails or prints no version is AGY_VERSION_UNSUPPORTED", async () => {
    const failing = await checkAgyVersion({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_VERSION_FAIL: "1" }) });
    assert.equal(failing.code, "AGY_VERSION_UNSUPPORTED");
    assert.equal(failing.details.version, null);
    const unreadable = await checkAgyVersion({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_VERSION: "nightly" }) });
    assert.equal(unreadable.code, "AGY_VERSION_UNSUPPORTED");
    assert.deepEqual(unreadable.details, { version: null, min_version: "1.5.28" });
  });

  it("a version check that gets no answer is STARTUP_TIMEOUT with its step, and does not block the event loop", async () => {
    const env = fakeEnv({ FAKE_ACP_FAULTS: JSON.stringify({ hang: ["--version"] }) });
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    const result = await checkAgyVersion({ agyBin: FAKE_ACP, env, timeoutMs: 300 });
    clearInterval(timer);
    assert.equal(result.code, "STARTUP_TIMEOUT");
    assert.deepEqual(result.details, { step: "version_check", timeout_seconds: 0.3 });
    assert.ok(ticks >= 5, `only ${ticks} ticks`);
  });
});

describe("lib/preflight.mjs usage parsing, caching, quota floor, and cleanup", () => {
  const sampleRaw = {
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Carbon)",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.65, reset_time: "2026-12-13T16:19:56Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.23, reset_time: "2026-12-11T07:00:00Z" }
            ]
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.99, reset_time: null },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0, reset_time: "2026-12-11T09:00:00Z" }
            ]
          }
        ]
      }
    }
  };

  it("parses dual-bucket usage JSON and maps models to the correct quota group", () => {
    const parsed = parseUsageJson(JSON.stringify(sampleRaw));
    assert.equal(parsed.groups.length, 2);
    assert.deepEqual(parsed.groups[0].models, ["Gemini 4 Neon", "Gemini 4 Hydrogen", "Orchestrator (Carbon)"]);
    assert.equal(parsed.groups[0].buckets[0].remaining_fraction, 0.65);

    assert.equal(findQuotaGroupForModel(parsed, null), null);
    assert.equal(findQuotaGroupForModel(parsed, undefined), null);
    assert.equal(findQuotaGroupForModel(parsed, "gemini-4-hydrogen-low").name, "Gemini Models");
    assert.equal(findQuotaGroupForModel(parsed, "claude-sonnet-5-5").name, "Claude and GPT models");
    assert.equal(
      findQuotaGroupForModel(parsed, "custom-slug", [{ modelId: "custom-slug", name: "Claude Opus 5.5 (Low)" }]).name,
      "Claude and GPT models"
    );
    assert.equal(findQuotaGroupForModel(parsed, "unknown-model-xyz"), null);
  });

  it("enforces quota floor per model group with required QUOTA_EXHAUSTED details", () => {
    const parsed = parseUsageJson(sampleRaw);
    assert.deepEqual(checkQuotaFloor(parsed, null), { ok: true, group: null });
    assert.equal(checkQuotaFloor(parsed, "gemini-4-hydrogen").ok, true);

    const exhausted = checkQuotaFloor(parsed, "claude-sonnet-5-5");
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.code, "QUOTA_EXHAUSTED");
    assert.equal(exhausted.group, "Claude and GPT models");
    assert.deepEqual(exhausted.details, {
      group: "Claude and GPT models",
      bucket_id: "3p-5h",
      window: "5h",
      remaining_fraction: 0,
      reset_time: "2026-12-11T09:00:00Z"
    });
  });

  it("readUsage reads once, without the API keys and without writing a file", async () => {
    const dir = tempDir();
    const recordFile = path.join(dir, "record.ndjson");
    const result = await readUsage({
      agyBin: FAKE_ACP,
      now: () => Date.parse("2026-12-11T02:00:00.000Z"),
      env: fakeEnv({ GEMINI_API_KEY: "secret", GOOGLE_API_KEY: "secret", FAKE_ACP_RECORD_FILE: recordFile, ANTIGRAVITY_BRIDGE_STATE: dir })
    });
    assert.equal(result.ok, true);
    assert.equal(result.usage.fetched_at, "2026-12-11T02:00:00.000Z");
    assert.equal(result.usage.stale, false);
    assert.equal(result.usage.groups.length, 2);
    const records = recordsOf(recordFile);
    assert.deepEqual(records.map((record) => record.argv), [["usage", "--json"]]);
    assert.equal(records[0].env_keys.includes("GEMINI_API_KEY"), false);
    assert.deepEqual(fs.readdirSync(dir), ["record.ndjson"]);
  });

  it("reports AGY_AUTH_REQUIRED when agy usage --json fails with sign-in error", async () => {
    const res = await readUsage({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_USAGE_FAIL: "1" }) });
    assert.equal(res.ok, false);
    assert.equal(res.usage, null);
    assert.equal(res.code, "AGY_AUTH_REQUIRED");
    assert.ok(res.details.stderr.includes("sign in"));
  });

  it("a network error that names oauth2.googleapis.com is not reported as signed out", async () => {
    const stderr = "Post https://oauth2.googleapis.com/token: dial tcp: lookup oauth2.googleapis.com: no such host";
    const env = fakeEnv({ FAKE_ACP_FAULTS: JSON.stringify({ error: { usage: { exit_code: 1, stderr } } }) });
    const result = await readUsage({ agyBin: FAKE_ACP, env });
    assert.equal(result.ok, false);
    assert.equal(result.code, "ACP_ERROR");
    assert.deepEqual(result.details, { exit_code: 1, stderr });

    const quota = await createQuotaReader({ stateRoot: tempDir() }).get({ agyBin: FAKE_ACP, env });
    assert.deepEqual(quota, { usage: null, known: false, error: null });
  });

  it("isSignInError is true only for text that says that nobody is signed in", () => {
    for (const text of [
      "Error: Please sign in to view account usage.",
      "You are not signed in.",
      "You have been signed out",
      "Not logged in. Run `agy` to log in.",
      "login required",
      "Error: not authenticated",
      "rpc error: code = Unauthenticated",
      "login.google.com: you are not signed in."
    ]) {
      assert.equal(isSignInError(text), true, text);
    }
    for (const text of [
      "",
      undefined,
      "Post https://oauth2.googleapis.com/token: dial tcp: no such host",
      "sign in failed: Post https://accounts.google.com/o/oauth2/token: net/http: TLS handshake timeout",
      "Get https://login.example.com/quota: 503 Service Unavailable",
      "could not reach login.google.com",
      "error: login.google.com: 503 Service Unavailable",
      "x509: certificate signed by unknown authority",
      "authorization server returned 500",
      "could not read credentials file",
      "quota service unavailable"
    ]) {
      assert.equal(isSignInError(text), false, String(text));
    }
  });

  it("readUsage reports a timeout, a missing agy and unreadable output without throwing", async () => {
    const hang = fakeEnv({ FAKE_ACP_FAULTS: JSON.stringify({ hang: ["usage"] }) });
    const timedOut = await readUsage({ agyBin: FAKE_ACP, env: hang, timeoutMs: 300 });
    assert.equal(timedOut.code, "ACP_ERROR");
    assert.match(timedOut.error, /did not finish/);
    assert.equal((await readUsage({ agyBin: "/nonexistent/agy" })).code, "AGY_NOT_FOUND");
    const garbled = await readUsage({ agyBin: FAKE_ACP, env: fakeEnv({ FAKE_ACP_USAGE_JSON: "oops" }) });
    assert.equal(garbled.code, "ACP_ERROR");
    const throwing = await readUsage({
      runCmd: () => {
        throw new Error("boom");
      }
    });
    assert.equal(throwing.ok, false);
    assert.match(throwing.error, /boom/);
  });

  it("cleans unused conversations via agy conversations clean --yes <id> with stripped API keys", async () => {
    const dir = tempDir();
    const cleanedLog = path.join(dir, "cleaned.log");
    const recordFile = path.join(dir, "record.ndjson");

    const res = await cleanEmptyConversation("conv-empty-42", {
      agyBin: FAKE_ACP,
      env: fakeEnv({ GEMINI_API_KEY: "secret", GOOGLE_API_KEY: "secret", FAKE_ACP_CLEANED_LOG: cleanedLog, FAKE_ACP_RECORD_FILE: recordFile })
    });
    assert.deepEqual(res, { ok: true, conversation_id: "conv-empty-42" });
    assert.equal(fs.readFileSync(cleanedLog, "utf8"), "conv-empty-42\n");
    const [record] = recordsOf(recordFile);
    assert.deepEqual(record.argv, ["conversations", "clean", "--yes", "conv-empty-42"]);
    assert.equal(record.env_keys.includes("GEMINI_API_KEY"), false);

    // An id that could be read as a flag is not passed on.
    assert.equal((await cleanEmptyConversation("--evil", { agyBin: FAKE_ACP })).ok, false);
  });

  it("cleanEmptyConversation has its own limit of 10 seconds and reports a timeout as a failure", async () => {
    let limit;
    const limited = await cleanEmptyConversation("conv-1", {
      runCmd: (command, args, options) => {
        limit = options.timeoutMs;
        return commandResult({ command, args, error: Object.assign(new Error("agy did not finish within 10000 ms"), { code: "ETIMEDOUT" }) });
      }
    });
    assert.equal(limit, 10_000);
    assert.equal(limited.ok, false);
    assert.equal(limited.conversation_id, "conv-1");
    assert.match(limited.error, /did not finish/);

    const env = fakeEnv({ FAKE_ACP_FAULTS: JSON.stringify({ hang: ["conversations clean"] }) });
    const started = Date.now();
    const hung = await cleanEmptyConversation("conv-2", { agyBin: FAKE_ACP, env, timeoutMs: 300 });
    assert.ok(Date.now() - started < 5_000);
    assert.equal(hung.ok, false);

    const rejected = await cleanEmptyConversation("conv-3", { runCmd: () => Promise.reject(new Error("boom")) });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /boom/);
  });

  it("runPreflight checks platform, Node and agy in this order, and reads no quota", async () => {
    const recordFile = path.join(tempDir(), "record.ndjson");
    const env = fakeEnv({ FAKE_ACP_RECORD_FILE: recordFile, FAKE_ACP_QUOTA_ZERO: "1" });
    const options = { agyBin: FAKE_ACP, env, platform: "darwin", nodeVersion: "24.12.0" };

    const ok = await runPreflight(options);
    assert.deepEqual(ok, {
      ok: true,
      platform: { ok: true, platform: "darwin" },
      node: { ok: true, version: "24.12.0", major: 24 },
      agy: { ok: true, bin: FAKE_ACP, version: "1.5.28", untested: false }
    });

    const platFail = await runPreflight({ ...options, platform: "win32", nodeVersion: "20.11.0" });
    assert.equal(platFail.ok, false);
    assert.equal(platFail.code, "PLATFORM_UNSUPPORTED");
    assert.equal(platFail.node, null);

    const nodeFail = await runPreflight({ ...options, nodeVersion: "20.11.0" });
    assert.equal(nodeFail.code, "NODE_UNSUPPORTED");
    assert.deepEqual(nodeFail.details, { version: "20.11.0", min_major: 22 });
    assert.equal(nodeFail.agy, null);

    const agyFail = await runPreflight({ ...options, env: { ...env, FAKE_ACP_VERSION: "1.5.27" } });
    assert.equal(agyFail.code, "AGY_VERSION_UNSUPPORTED");
    assert.equal(agyFail.agy.version, "1.5.27");
    assert.deepEqual(recordsOf(recordFile).map((record) => record.argv[0]), ["--version", "--version"]);
  });
});

describe("createQuotaReader", () => {
  const START = Date.parse("2026-12-11T02:00:00.000Z");
  const usageJson = (geminiFraction, otherFraction = 0.9) =>
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              description: "Models within this group: Gemini 4 Neon",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8 },
                { id: "gemini-5h", window: "5h", remaining_fraction: geminiFraction }
              ]
            },
            {
              name: "Claude and GPT models",
              description: "Models within this group: Claude Opus 5.5",
              buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: otherFraction }]
            }
          ]
        }
      }
    });

  /** A reader with its own clock. `answers` are the command results, the last one repeats. */
  function setup(answers, { stateRoot = tempDir() } = {}) {
    const clock = { now: START };
    const calls = [];
    const reader = createQuotaReader({
      stateRoot,
      now: () => clock.now,
      runCmd: async (command, args) => {
        const answer = answers[Math.min(calls.length, answers.length - 1)];
        calls.push(args);
        return typeof answer === "function" ? answer() : commandResult({ command, args, ...answer });
      }
    });
    return { reader, clock, calls, stateRoot };
  }

  const OFFLINE = { status: 1, stderr: "dial tcp: no such host" };
  const SIGNED_OUT = { status: 1, stderr: "Please sign in." };

  it("a failed usage read continues with quota_unknown and is not repeated for 60 seconds", async () => {
    const { reader, clock, calls } = setup([OFFLINE, OFFLINE, { stdout: usageJson(0.5) }]);
    const unknown = { usage: null, known: false, error: null };
    assert.deepEqual(await reader.get({ model: "gemini-4-neon" }), unknown);
    clock.now += 59_999;
    assert.deepEqual(await reader.get({ model: "gemini-4-neon" }), unknown);
    assert.deepEqual(await reader.get({ refresh: true }), unknown);
    assert.equal(calls.length, 1);

    clock.now += 1;
    assert.deepEqual(await reader.get(), unknown);
    assert.equal(calls.length, 2);
    clock.now += 60_000;
    assert.equal((await reader.get()).known, true);
    assert.equal(calls.length, 3);
  });

  it("a read that hangs is a failed read", async () => {
    const timeout = { status: 1, signal: "SIGKILL", error: Object.assign(new Error("agy did not finish"), { code: "ETIMEDOUT" }) };
    const { reader, calls } = setup([timeout]);
    assert.deepEqual(await reader.get(), { usage: null, known: false, error: null });
    await reader.get();
    assert.equal(calls.length, 1);
  });

  it("serves data for 5 minutes, saves it with mode 0600, and a new reader finds it", async () => {
    const { reader, clock, calls, stateRoot } = setup([{ stdout: usageJson(0.5) }]);
    const first = await reader.get({ model: "gemini-4-neon" });
    assert.equal(first.known, true);
    assert.equal(first.error, null);
    assert.equal(first.usage.stale, false);
    assert.equal(first.usage.fetched_at, "2026-12-11T02:00:00.000Z");

    const file = path.join(stateRoot, "cache", "usage.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["fetched_at", "groups"]);

    clock.now += USAGE_CACHE_TTL_MS;
    assert.equal((await reader.get({ model: "gemini-4-neon" })).known, true);
    assert.equal(calls.length, 1);

    const next = setup([{ stdout: usageJson(0.4) }], { stateRoot });
    next.clock.now = clock.now;
    assert.equal((await next.reader.get({ model: "gemini-4-neon" })).usage.fetched_at, first.usage.fetched_at);
    assert.equal(next.calls.length, 0);

    clock.now += 1;
    assert.equal((await reader.get({ model: "gemini-4-neon" })).usage.fetched_at, new Date(clock.now).toISOString());
    assert.equal(calls.length, 2);
  });

  it("a group with a bucket below 5 percent is read again after 1 minute, the other group is not", async () => {
    const { reader, clock, calls } = setup([{ stdout: usageJson(0.049, 0.05) }]);
    await reader.get({ model: "gemini-4-neon" });
    clock.now += USAGE_LOW_TTL_MS;
    await reader.get({ model: "gemini-4-neon" });
    assert.equal(calls.length, 1);
    clock.now += 1;
    await reader.get({ model: "claude-opus-5-5" });
    await reader.get({ model: null });
    assert.equal(calls.length, 1);
    await reader.get({ model: "gemini-4-neon" });
    assert.equal(calls.length, 2);
  });

  it("refresh: true reads fresh data again, and after a failure the last values come back as stale", async () => {
    const { reader, clock, calls } = setup([{ stdout: usageJson(0.5) }, OFFLINE]);
    const first = await reader.get();
    clock.now += 1000;
    const failed = await reader.get({ refresh: true });
    assert.equal(calls.length, 2);
    assert.deepEqual(failed, { usage: { ...first.usage, stale: true }, known: false, error: null });
    // The data is still fresh enough for a call that does not ask for a refresh.
    assert.equal((await reader.get()).known, true);
    assert.equal(calls.length, 2);
  });

  it("signed out is an error and is not remembered", async () => {
    const { reader, calls } = setup([SIGNED_OUT, { stdout: usageJson(0.5) }]);
    const signedOut = await reader.get();
    assert.equal(signedOut.known, false);
    assert.equal(signedOut.error.code, "AGY_AUTH_REQUIRED");
    assert.deepEqual(signedOut.error.details, { stderr: "Please sign in." });
    assert.equal(typeof signedOut.error.message, "string");
    assert.equal((await reader.get()).known, true);
    assert.equal(calls.length, 2);
  });

  it("parallel calls share one read", async () => {
    let finish;
    const answer = new Promise((resolve) => {
      finish = () => resolve(commandResult({ stdout: usageJson(0.5) }));
    });
    const { reader, calls } = setup([() => answer]);
    const pending = [reader.get(), reader.get({ refresh: true }), reader.get({ model: "gemini-4-neon" })];
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reader.peek(), null);
    finish();
    assert.deepEqual((await Promise.all(pending)).map((result) => result.known), [true, true, true]);
    assert.equal(calls.length, 1);
  });

  it("peek never starts a command and marks values older than 5 minutes as stale", async () => {
    const { reader, clock, calls, stateRoot } = setup([{ stdout: usageJson(0.5) }]);
    assert.equal(reader.peek(), null);
    await reader.get();
    assert.equal(reader.peek().stale, false);
    clock.now += USAGE_CACHE_TTL_MS + 1;
    assert.equal(reader.peek().stale, true);
    const next = setup([OFFLINE], { stateRoot });
    assert.equal(next.reader.peek().groups.length, 2);
    assert.equal(calls.length + next.calls.length, 1);
  });

  it("values with a time in the future are stale and read again", async () => {
    const { reader, clock, calls } = setup([{ stdout: usageJson(0.5) }]);
    await reader.get();
    clock.now -= 1;
    assert.equal(reader.peek().stale, true);
    assert.equal((await reader.get()).usage.fetched_at, new Date(clock.now).toISOString());
    assert.equal(calls.length, 2);
  });

  it("a damaged cache file, and one that cannot be written, do not stop a read", async () => {
    const stateRoot = tempDir();
    fs.mkdirSync(path.join(stateRoot, "cache"));
    fs.writeFileSync(path.join(stateRoot, "cache", "usage.json"), '{"fetched_at":"2026-12-11T01:59:59.000Z","groups":[null]}');
    const damaged = setup([{ stdout: usageJson(0.5) }], { stateRoot });
    assert.equal(damaged.reader.peek(), null);
    assert.equal((await damaged.reader.get()).known, true);

    const blocked = tempDir();
    fs.writeFileSync(path.join(blocked, "cache"), "a file, not a folder");
    const unwritable = setup([{ stdout: usageJson(0.5) }], { stateRoot: blocked });
    assert.equal((await unwritable.reader.get()).known, true);
    assert.equal((await unwritable.reader.get()).known, true);
    assert.equal(unwritable.calls.length, 1);
  });
});
