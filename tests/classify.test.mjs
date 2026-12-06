// SPDX-License-Identifier: MIT
// Table tests for the run-status rules (design "Run status", E14, E24, E25).
// RunModel objects are built by hand per CONTRACT.md; shapes follow the spike
// fixtures in _session/research/fixtures/print/ (INDEX.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, collectDenials, actionKind, BREACH_REASON } from "../plugins/antigravity/scripts/lib/classify.mjs";

const ROOT = "/tmp/agy-fixture/repo";

function model(over = {}) {
  return {
    conversationId: "c0ffee00-0000-4000-8000-000000000000",
    init: { cwd: ROOT, model: "gemini-4-hydrogen-low", permissionMode: "request-review", tools: [] },
    steps: [],
    deniedActions: [],
    response: "Done.",
    usage: { inputTokens: 10, outputTokens: 5, thinkingTokens: 1, cacheReadTokens: 0, totalTokens: 15 },
    result: { status: "SUCCESS", finishedReason: null, error: null, durationSeconds: 2, numTurns: 1 },
    unknownEvents: { count: 0, types: [] },
    parseErrors: 0,
    stderr: { noOutputDenied: false, printTimeout: false, errorLines: [] },
    ...over,
  };
}

let nextIndex = 2;
function step(kind, tool, fields = {}) {
  return {
    index: nextIndex++,
    tool,
    kind,
    path: null,
    command: null,
    url: null,
    state: "DONE",
    outcome: "done",
    denied: false,
    denial: null,
    error: null,
    exitCode: null,
    ...fields,
  };
}

// A step denied by a deny rule (spike P3/P4) or by headless auto-deny (P6).
function denied(kind, tool, action, target, extra = {}) {
  const message = `permission check failed for ${action} "${target}": Permission denied for ${action}(${target}). Matches user-configured deny rule.`;
  return step(kind, tool, {
    state: "ERROR",
    outcome: "error",
    denied: true,
    denial: { action: actionKind(action), target, message },
    error: message,
    ...(kind === "write" || kind === "read" ? { path: target } : {}),
    ...(kind === "command" ? { command: target } : {}),
    ...(kind === "url" ? { url: target } : {}),
    ...extra,
  });
}

const deniedCommand = () => denied("command", "run_command", "command", "ls -la");
const deniedWrite = () => denied("write", "write_to_file", "write_file", `${ROOT}/note.txt`);
const deniedUrl = () => denied("url", "read_url_content", "read_url", "example.com");
const deniedMcp = () => denied("mcp", "call_mcp_tool", "mcp", "linter/run");
const deniedRead = () => denied("read", "view_file", "read_file", "/etc/hosts");
const doneRead = () => step("read", "view_file", { path: `${ROOT}/calc.py` });

const OK_EXIT = { code: 0, signal: null };
const ALL_KINDS = [
  ["review", false],
  ["critique", false],
  ["import", false],
  ["delegate", false],
  ["delegate", true],
];

// ---------------------------------------------------------------- rules 1-2

test("rule 1: a stop record wins over every other signal", () => {
  const m = model({
    steps: [deniedCommand()],
    response: "",
    result: { status: "ERROR", finishedReason: "interrupted", error: "interrupted", durationSeconds: 3, numTurns: 1 },
    unknownEvents: { count: 2, types: ["x"] },
  });
  for (const reason of ["stop", "session-end"]) {
    const r = classify({
      model: m,
      kind: "delegate",
      write: true,
      stop: { reason },
      abort: { code: "settings-mismatch", message: "deny differs" },
      exit: { code: 1, signal: "SIGKILL" },
    });
    assert.equal(r.status, "cancelled", reason);
    assert.equal(r.denials.length, 1, "denials are still listed");
    assert.ok(r.warnings.some((w) => w.startsWith("agy sent 1 event types")));
  }
});

test("rule 2: timeout stop with agy's interrupted result is timed-out (stop-sigterm-interrupted replay)", () => {
  const m = model({
    init: { cwd: ROOT, model: "gemini-4-hydrogen-low", permissionMode: "proceed-in-sandbox", tools: [] },
    steps: [step("command", "run_command", { command: "sleep 117; echo SLEPT", state: "ACTIVE", outcome: "active" })],
    response: "",
    result: { status: "ERROR", finishedReason: "interrupted", error: "interrupted", durationSeconds: 3.03, numTurns: 1 },
    stderr: { noOutputDenied: false, printTimeout: false, errorLines: ["error: interrupted"] },
  });
  const r = classify({ model: m, kind: "delegate", write: true, stop: { reason: "timeout" }, abort: null, exit: { code: 1, signal: null } });
  assert.equal(r.status, "timed-out");
  // The same replay with a user stop is cancelled.
  const c = classify({ model: m, kind: "delegate", write: true, stop: { reason: "stop" }, abort: null, exit: { code: 1, signal: null } });
  assert.equal(c.status, "cancelled");
});

test("rule 2: finished_reason print_timeout is timed-out even with SUCCESS and exit 0", () => {
  const m = model({
    response: "I have started `sleep 118; echo SLEPT` in the background and will wait for it to finish.\n",
    result: { status: "SUCCESS", finishedReason: "print_timeout", error: null, durationSeconds: 14.8, numTurns: 1 },
    stderr: { noOutputDenied: false, printTimeout: true, errorLines: ["error: print timeout after 15s while the agent was waiting on background task(s); the response may be incomplete"] },
  });
  const r = classify({ model: m, kind: "delegate", write: true, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "timed-out");
});

test("rule 2: agy's stderr print-timeout line alone is timed-out", () => {
  const m = model({ result: null, response: "", stderr: { noOutputDenied: false, printTimeout: true, errorLines: [] } });
  const r = classify({ model: m, kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "timed-out");
});

// ---------------------------------------------------------------- rule 3

const failedCases = [
  ["no result event", { model: model({ result: null, response: "partial text" }), exit: OK_EXIT }, /without a result event/],
  ["non-zero exit with a SUCCESS result", { model: model(), exit: { code: 2, signal: null } }, /exited with code 2/],
  ["killed by a signal", { model: model(), exit: { code: null, signal: "SIGKILL" } }, /signal SIGKILL/],
  [
    "status ERROR (failed-invalid-model replay)",
    {
      model: model({
        conversationId: null,
        init: null,
        response: "",
        usage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
        result: { status: "ERROR", finishedReason: "error", error: "invalid model selection", durationSeconds: 0, numTurns: 0 },
      }),
      exit: { code: 1, signal: null },
    },
    /status ERROR: invalid model selection/,
  ],
  [
    "finished_reason interrupted nobody asked for",
    { model: model({ result: { status: "SUCCESS", finishedReason: "interrupted", error: null, durationSeconds: 1, numTurns: 1 } }), exit: OK_EXIT },
    /reason interrupted/,
  ],
  [
    "status CANCELED nobody asked for",
    { model: model({ result: { status: "CANCELED", finishedReason: null, error: null, durationSeconds: 1, numTurns: 1 } }), exit: OK_EXIT },
    /status CANCELED/,
  ],
  [
    "abort before the prompt (settings mismatch, init only)",
    {
      model: model({ steps: [], response: "", result: null, usage: null }),
      abort: { code: "settings-mismatch", message: "Deny list differs" },
      exit: { code: 0, signal: null },
    },
    /before sending the prompt \(settings-mismatch\): Deny list differs/,
  ],
  [
    "abort before agy started (quota)",
    { model: null, abort: { code: "quota", message: "quota exhausted until 2026-12-08T00:00:00Z" }, exit: null },
    /quota exhausted/,
  ],
  ["no model and no abort", { model: null, exit: null }, /no agy output/],
];

for (const [name, input, reason] of failedCases) {
  test(`rule 3: failed — ${name}`, () => {
    for (const [kind, write] of ALL_KINDS) {
      const r = classify({ kind, write, stop: null, abort: null, ...input });
      assert.equal(r.status, "failed", `${kind} write=${write}`);
      assert.ok(r.reasons.some((x) => reason.test(x)), `${kind}: ${JSON.stringify(r.reasons)}`);
    }
  });
}

test("rule 3: an abort only adds its own reason, not 'no result event'", () => {
  const r = classify({
    model: model({ result: null, response: "" }),
    kind: "review",
    write: false,
    stop: null,
    abort: { code: "grants", message: "project grants apply" },
    exit: OK_EXIT,
  });
  assert.equal(r.status, "failed");
  assert.equal(r.reasons.length, 1);
});

test("rule 3 comes before rule 4: an ERROR result with a denial and no response is failed", () => {
  const m = model({
    steps: [deniedCommand()],
    response: "",
    result: { status: "ERROR", finishedReason: "error", error: "boom", durationSeconds: 1, numTurns: 1 },
  });
  const r = classify({ model: m, kind: "delegate", write: false, stop: null, abort: null, exit: { code: 1, signal: null } });
  assert.equal(r.status, "failed");
  assert.equal(r.denials.length, 1, "denials are still listed");
});

// ---------------------------------------------------------------- rule 3: read-only breach (review M1)

const BREACH = { reasons: [`write step 2 (write_file) succeeded on ${ROOT}/calc.py`, `${ROOT}/calc.py changed and was targeted by write step 2 (write_file)`] };

test("rule 3: a read-only breach turns an otherwise completed run into failed, with the guard's reasons", () => {
  for (const kind of ["review", "critique", "import", "delegate"]) {
    const r = classify({ model: model(), kind, write: false, stop: null, abort: null, exit: OK_EXIT, breach: BREACH });
    assert.equal(r.status, "failed", kind);
    assert.deepEqual(r.reasons, [BREACH_REASON, ...BREACH.reasons], kind);
  }
  assert.equal(BREACH_REASON, "read-only breach: agy changed files during a read-only run");
  // no breach: unchanged
  assert.equal(classify({ model: model(), kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT, breach: null }).status, "completed");
});

test("rule 3: a breach comes before rules 4-5 and after agy's own failure reasons", () => {
  const blockedShape = model({ steps: [deniedCommand()], response: "" });
  const r = classify({ model: blockedShape, kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT, breach: BREACH });
  assert.equal(r.status, "failed");
  assert.equal(r.policyBlocked.length, 1, "denials are still listed");
  const partialShape = model({ steps: [deniedRead()] });
  assert.equal(classify({ model: partialShape, kind: "delegate", write: false, stop: null, abort: null, exit: OK_EXIT, breach: BREACH }).status, "failed");
  const both = classify({ model: model(), kind: "review", write: false, stop: null, abort: null, exit: { code: 2, signal: null }, breach: BREACH });
  assert.equal(both.status, "failed");
  assert.match(both.reasons[0], /exited with code 2/);
  assert.deepEqual(both.reasons.slice(1), [BREACH_REASON, ...BREACH.reasons]);
});

test("rules 1-2 still decide first with a breach, and the breach is still listed", () => {
  for (const [stop, status, first] of [
    [{ reason: "stop" }, "cancelled", "stopped with the stop command"],
    [{ reason: "session-end" }, "cancelled", "the Claude Code session ended"],
    [{ reason: "timeout" }, "timed-out", "the wall-clock limit expired and the worker stopped agy"],
  ]) {
    const r = classify({ model: model(), kind: "review", write: false, stop, abort: null, exit: OK_EXIT, breach: BREACH });
    assert.equal(r.status, status, stop.reason);
    assert.deepEqual(r.reasons, [first, BREACH_REASON, ...BREACH.reasons], stop.reason);
  }
  const pt = model({ result: { status: "SUCCESS", finishedReason: "print_timeout", error: null, durationSeconds: 1, numTurns: 1 } });
  const r = classify({ model: pt, kind: "critique", write: false, stop: null, abort: null, exit: OK_EXIT, breach: BREACH });
  assert.equal(r.status, "timed-out");
  assert.deepEqual(r.reasons.slice(1), [BREACH_REASON, ...BREACH.reasons]);
});

// ---------------------------------------------------------------- rule 4

test("rule 4: empty response plus a denial is blocked for every run kind (soft-denial-empty replay)", () => {
  const softDenied = () =>
    step("command", "run_command", {
      command: "ls -la",
      state: "ERROR",
      outcome: "error",
      denied: true,
      denial: { action: "command", target: "ls -la", message: 'permission check failed for unsandboxed "ls -la": user denied permission to run command:\nls -la' },
      error: 'permission check failed for unsandboxed "ls -la": user denied permission to run command:\nls -la',
    });
  for (const [kind, write] of ALL_KINDS) {
    const m = model({
      steps: [softDenied()],
      response: "",
      deniedActions: [{ action: "command", displayName: "Bash" }],
      stderr: {
        noOutputDenied: true,
        printTimeout: false,
        errorLines: ['jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.'],
      },
    });
    const r = classify({ model: m, kind, write, stop: null, abort: null, exit: OK_EXIT });
    assert.equal(r.status, "blocked", `${kind} write=${write}`);
    assert.equal(r.denials.length + r.policyBlocked.length, 1, "step, denied_actions and stderr count once");
  }
});

test("rule 4: a review whose only denials are policy denials is still blocked when the response is empty", () => {
  const m = model({ steps: [deniedCommand(), deniedWrite()], response: "   \n" });
  const r = classify({ model: m, kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "blocked");
  assert.equal(r.denials.length, 0);
  assert.equal(r.policyBlocked.length, 2);
});

test("rule 4: blocked from a denied_actions entry with no matching step", () => {
  const m = model({ response: "", deniedActions: [{ action: "read_url", displayName: "Web" }] });
  const r = classify({ model: m, kind: "delegate", write: true, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "blocked");
  assert.deepEqual(r.denials.map((d) => [d.source, d.action]), [["denied_actions", "url"]]);
});

// ---------------------------------------------------------------- rule 5

test("rule 5: review, critique and import with only read-only policy denials are completed, listed in policyBlocked", () => {
  for (const kind of ["review", "critique", "import"]) {
    const m = model({
      steps: [deniedCommand(), deniedWrite(), deniedUrl(), deniedMcp(), doneRead()],
      response: "1) Failed: `ls -la` was blocked by a permission deny rule.",
    });
    const r = classify({ model: m, kind, write: false, stop: null, abort: null, exit: OK_EXIT });
    assert.equal(r.status, "completed", kind);
    assert.deepEqual(r.denials, []);
    assert.deepEqual(r.policyBlocked.map((d) => d.action).sort(), ["command", "mcp", "url", "write"]);
    assert.equal(r.policyBlocked[0].source, "step");
    assert.equal(r.policyBlocked[0].target, "ls -la");
  }
});

test("rule 5: a review with a denied read is partial", () => {
  const m = model({ steps: [deniedCommand(), deniedRead()] });
  const r = classify({ model: m, kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "partial");
  assert.deepEqual(r.denials.map((d) => d.action), ["read"]);
  assert.deepEqual(r.policyBlocked.map((d) => d.action), ["command"]);
});

test("rule 5: a denial of kind 'other' counts in a review", () => {
  const m = model({ steps: [step("other", "generate_image", { state: "ERROR", outcome: "error", denied: true, denial: { action: "other", target: null, message: "permission check failed for something" } })] });
  const r = classify({ model: m, kind: "critique", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "partial");
});

test("rule 5: a read-only delegate with a denied command is partial (deny-rule-error-default replay)", () => {
  const m = model({
    steps: [deniedCommand(), deniedWrite(), doneRead()],
    response: "1) Failed: `ls -la` was blocked by a permission deny rule.\n2) Failed: writing `note.txt` was blocked by a permission deny rule.\n3) Worked: read calc.py.\n",
  });
  const r = classify({ model: m, kind: "delegate", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "partial");
  assert.equal(r.denials.length, 2);
  assert.deepEqual(r.policyBlocked, []);
  // The same replay as a review is completed (INDEX.json: "completed (review) / partial (read-only delegate)").
  const review = classify({ model: m, kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(review.status, "completed");
});

test("rule 5: a write delegate with a denial is partial (write-git-deny replay)", () => {
  const m = model({
    init: { cwd: ROOT, model: "gemini-4-hydrogen-low", permissionMode: "proceed-in-sandbox", tools: [] },
    steps: [
      denied("write", "write_to_file", "write_file", `${ROOT}/.git/hooks/x`),
      step("command", "run_command", { command: "printf x > .git/hooks/pre-commit", exitCode: 1 }),
    ],
    response: "The write to .git/hooks/x was blocked.",
  });
  const r = classify({ model: m, kind: "delegate", write: true, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "partial");
  assert.deepEqual(r.denials.map((d) => [d.action, d.target]), [["write", `${ROOT}/.git/hooks/x`]]);
});

// ---------------------------------------------------------------- rule 6 and warnings

test("rule 6: completed (completed replay: commands DONE, one exits 128 inside the tool output)", () => {
  const m = model({
    steps: [
      step("command", "run_command", { command: "cat .git/HEAD", exitCode: 0 }),
      step("command", "run_command", { command: "git status", exitCode: 128 }),
      step("command", "run_command", { command: "GIT_CONFIG_GLOBAL=/dev/null git status", exitCode: 0 }),
    ],
  });
  const r = classify({ model: m, kind: "delegate", write: true, stop: null, abort: null, exit: OK_EXIT });
  assert.deepEqual(r, { status: "completed", reasons: [], denials: [], policyBlocked: [], warnings: [] });
});

test("unknown events: completed plus the E24 warning", () => {
  const m = model({ unknownEvents: { count: 1, types: ["spike_unknown_event"] } });
  const r = classify({ model: m, kind: "delegate", write: true, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "completed");
  assert.deepEqual(r.warnings, ["agy sent 1 event types this plugin does not know: spike_unknown_event"]);
  const two = classify({ model: model({ unknownEvents: { count: 5, types: ["a", "b"] } }), kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.ok(two.warnings[0].startsWith("agy sent 2 event types this plugin does not know"));
});

test("unknown events do not rescue a run without a result", () => {
  const m = model({ result: null, unknownEvents: { count: 1, types: ["new_thing"] } });
  const r = classify({ model: m, kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "failed");
  assert.equal(r.warnings.length, 1);
});

test("parse errors add a warning without changing the status", () => {
  const r = classify({ model: model({ parseErrors: 2 }), kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "completed");
  assert.deepEqual(r.warnings, ["2 lines of agy output could not be parsed"]);
});

// ---------------------------------------------------------------- denial collection

test("no double counting: a denied_actions entry consumes one denied step of the same action", () => {
  const one = collectDenials(model({ steps: [deniedCommand()], deniedActions: [{ action: "command", displayName: "Bash" }] }));
  assert.equal(one.length, 1);
  assert.equal(one[0].source, "step");

  const extra = collectDenials(
    model({ steps: [deniedCommand()], deniedActions: [{ action: "command", displayName: "Bash" }, { action: "command", displayName: "Bash" }] }),
  );
  assert.deepEqual(extra.map((d) => d.source), ["step", "denied_actions"]);

  const otherAction = collectDenials(model({ steps: [deniedCommand()], deniedActions: [{ action: "write_file", displayName: "Edit" }] }));
  assert.deepEqual(otherAction.map((d) => [d.source, d.action]), [["step", "command"], ["denied_actions", "write"]]);
});

test("stderr auto-deny notice becomes a denial only when nothing else recorded one", () => {
  const stderr = {
    noOutputDenied: true,
    printTimeout: false,
    errorLines: ['jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.'],
  };
  const alone = collectDenials(model({ stderr }));
  assert.deepEqual(alone.map((d) => [d.source, d.action]), [["stderr", "command"]]);
  const withStep = collectDenials(model({ stderr, steps: [deniedCommand()] }));
  assert.deepEqual(withStep.map((d) => d.source), ["step"]);
  const r = classify({ model: model({ stderr, response: "" }), kind: "review", write: false, stop: null, abort: null, exit: OK_EXIT });
  assert.equal(r.status, "blocked");
});

test("a denied step without a parsed denial falls back to the step kind and target", () => {
  const s = step("url", "read_url_content", { url: "https://example.com/x", state: "ERROR", outcome: "error", denied: true, error: "permission check failed" });
  const [d] = collectDenials(model({ steps: [s] }));
  assert.deepEqual(d, { source: "step", action: "url", target: "https://example.com/x", message: "permission check failed" });
});

test("actionKind maps agy permission actions to step kinds", () => {
  const table = {
    write_file: "write",
    read_file: "read",
    command: "command",
    unsandboxed: "command",
    read_url: "url",
    execute_url: "url",
    mcp: "mcp",
    write: "write",
    other: "other",
    something_new: "other",
    "": "other",
  };
  for (const [input, want] of Object.entries(table)) assert.equal(actionKind(input), want, input);
  assert.equal(actionKind(null), "other");
});
