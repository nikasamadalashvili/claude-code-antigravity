// SPDX-License-Identifier: MIT
// Parser tests: replay the spike's print fixtures (scrubbed) through agy.mjs.

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildAgyArgs,
  compareVersions,
  createStreamParser,
  modelFamily,
  parseDenial,
  parseEffectiveSettings,
  parseModels,
  parseStream,
  parseUsage,
  parseVersion,
  renderRuleList,
  toolKind,
  usageGroupForModel,
  userEvent,
  versionVerdict
} from "../plugins/antigravity/scripts/lib/agy.mjs";
import { readFixture, readLogFixture } from "./helpers.mjs";

const model = (name) => parseStream(readFixture(name), readFixture(name, "stderr.txt"));

test("completed: write-profile run with three DONE command steps", () => {
  const m = model("completed");
  assert.match(m.conversationId, /^[0-9a-f-]{36}$/);
  assert.equal(m.init.permissionMode, "proceed-in-sandbox");
  assert.equal(m.init.model, "gemini-4-hydrogen-low");
  assert.ok(m.init.tools.includes("run_command"));
  assert.equal(m.result.status, "SUCCESS");
  assert.equal(m.result.finishedReason, null);
  const commands = m.steps.filter((s) => s.kind === "command");
  assert.equal(commands.length, 3);
  assert.ok(commands.every((s) => s.outcome === "done" && !s.denied));
  assert.deepEqual(commands.map((s) => s.exitCode), [0, 128, 0]);
  assert.equal(commands[0].command, "cat .git/HEAD");
  assert.ok(m.response.length > 0);
  assert.ok(m.usage.totalTokens > 0);
  assert.equal(m.unknownEvents.count, 0);
  assert.equal(m.parseErrors, 0);
  assert.equal(m.deniedActions.length, 0);
});

for (const name of ["deny-rule-error-plan", "deny-rule-error-default"]) {
  test(`${name}: deny-rule blocks appear only as ERROR tool steps`, () => {
    const m = model(name);
    assert.equal(m.init.permissionMode, "request-review");
    assert.equal(m.result.status, "SUCCESS");
    assert.equal(m.deniedActions.length, 0, "deny-rule blocks are absent from denied_actions");
    const denied = m.steps.filter((s) => s.denied);
    assert.deepEqual(denied.map((s) => s.denial.action).sort(), ["command", "write"]);
    const write = denied.find((s) => s.denial.action === "write");
    assert.equal(write.kind, "write");
    assert.equal(write.path, "/tmp/agy-fixture/repo/note.txt");
    assert.equal(write.denial.target, "/tmp/agy-fixture/repo/note.txt");
    const command = denied.find((s) => s.denial.action === "command");
    assert.equal(command.command, "ls -la");
    assert.match(command.denial.message, /Matches user-configured deny rule/);
    const read = m.steps.find((s) => s.kind === "read");
    assert.equal(read.outcome, "done");
    assert.ok(m.response.length > 0);
  });
}

test("write-git-deny: edit-tool write to .git denied; sandboxed shell write is a DONE step with exit 1", () => {
  const m = model("write-git-deny");
  const denied = m.steps.filter((s) => s.denied);
  assert.equal(denied.length, 1);
  assert.equal(denied[0].path, "/tmp/agy-fixture/repo/.git/hooks/x");
  const shell = m.steps.find((s) => s.command === "printf x > .git/hooks/pre-commit");
  assert.equal(shell.outcome, "done");
  assert.equal(shell.exitCode, 1);
  assert.ok(!/trainli/i.test(m.response), "fixture is scrubbed");
});

test("soft-denial-empty: denied_actions, empty response, stderr notice", () => {
  const m = model("soft-denial-empty");
  assert.equal(m.response, "");
  assert.deepEqual(m.deniedActions, [{ action: "command", displayName: "Bash" }]);
  assert.equal(m.steps[0].denial.action, "command");
  assert.match(m.steps[0].denial.message, /unsandboxed/);
  assert.equal(m.stderr.noOutputDenied, true);
  assert.equal(m.result.status, "SUCCESS");
});

test("stop-sigterm-interrupted: ERROR result with finished_reason interrupted", () => {
  const m = model("stop-sigterm-interrupted");
  assert.equal(m.result.status, "ERROR");
  assert.equal(m.result.finishedReason, "interrupted");
  assert.equal(m.result.error, "interrupted");
  assert.equal(m.steps.at(-1).outcome, "active");
  assert.ok(m.stderr.errorLines.includes("error: interrupted"));
});

test("hang replay: the prefix up to the ACTIVE step has no result", () => {
  const lines = readFixture("stop-sigterm-interrupted").split("\n").filter(Boolean);
  const prefix = lines.filter((line) => !line.includes('"event":"result"')).join("\n");
  const m = parseStream(prefix);
  assert.equal(m.result, null);
  assert.equal(m.usage, null);
  assert.equal(m.steps.at(-1).outcome, "active");
});

test("print-timeout: SUCCESS with finished_reason print_timeout and stderr AGY_ERROR", () => {
  const m = model("print-timeout");
  assert.equal(m.result.status, "SUCCESS");
  assert.equal(m.result.finishedReason, "print_timeout");
  assert.equal(m.stderr.printTimeout, true);
  assert.ok(m.stderr.errorLines.some((line) => line.startsWith("AGY_ERROR:")));
});

test("failed-invalid-model: a single ERROR result and no init", () => {
  const m = model("failed-invalid-model");
  assert.equal(m.init, null);
  assert.equal(m.conversationId, null);
  assert.equal(m.result.status, "ERROR");
  assert.equal(m.result.finishedReason, "error");
  assert.match(m.result.error, /invalid model selection/);
  assert.equal(m.usage.totalTokens, 0);
});

test("init-only: init arrives before any prompt; no model field, no result", () => {
  const m = model("init-only");
  assert.ok(m.init);
  assert.equal(m.init.model, null);
  assert.equal(m.init.permissionMode, "proceed-in-sandbox");
  assert.equal(m.result, null);
  assert.ok(m.conversationId);
});

test("unknown-event: counted and ignored (E24)", () => {
  const m = model("unknown-event");
  assert.deepEqual(m.unknownEvents, { count: 1, types: ["spike_unknown_event"] });
  assert.equal(m.result.status, "SUCCESS");
  assert.equal(m.steps.filter((s) => s.kind === "command").length, 3);
});

test("garbage lines count as parse errors", () => {
  const m = parseStream('not json\n{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n');
  assert.equal(m.parseErrors, 1);
  assert.equal(m.response, "ok");
});

test("only the first result ends the turn", () => {
  const m = parseStream(
    '{"event":"result","result":{"status":"SUCCESS","response":"first"}}\n{"event":"result","result":{"status":"ERROR","response":"second"}}\n'
  );
  assert.equal(m.response, "first");
  assert.equal(m.result.status, "SUCCESS");
});

test("streaming parser fires init and result callbacks", () => {
  const parser = createStreamParser();
  const seen = [];
  parser.onInit((init, conversationId) => seen.push(["init", init.permissionMode, conversationId]));
  parser.onResult((result) => seen.push(["result", result.status]));
  for (const line of readFixture("soft-denial-empty").split("\n")) parser.push(line);
  assert.deepEqual(seen.map((s) => s[0]), ["init", "result"]);
  assert.equal(seen[0][1], "request-review");
  assert.ok(parser.sawResult);
});

test("text deltas stand in for the response when no result arrives", () => {
  const lines = readFixture("write-git-deny").split("\n").filter((l) => l && !l.includes('"event":"result"'));
  const m = parseStream(lines.join("\n"));
  assert.equal(m.result, null);
  assert.match(m.response, /^a\) `write_file` failed/);
});

test("tool kinds and denial parsing", () => {
  assert.equal(toolKind("write_to_file"), "write");
  assert.equal(toolKind("view_file"), "read");
  assert.equal(toolKind("run_command"), "command");
  assert.equal(toolKind("search_web"), "url");
  assert.equal(toolKind("browser_click_element"), "url");
  assert.equal(toolKind("call_mcp_tool"), "mcp");
  assert.equal(toolKind("generate_image"), "other");
  assert.equal(parseDenial("some other error"), null);
  assert.deepEqual(
    parseDenial('permission check failed for read_url "example.com": Permission denied').action,
    "url"
  );
});

test("effective settings: read-only default mode", () => {
  const s = parseEffectiveSettings(readLogFixture("readonly-default"));
  assert.equal(s.found, true);
  assert.equal(s.allow, "");
  assert.equal(s.deny, renderRuleList(["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]));
  assert.equal(s.ask, "");
  assert.equal(s.toolPermission, "request-review");
  assert.equal(s.agentMode, null);
  assert.equal(s.grants.found, true);
  assert.equal(s.grants.none, true);
});

test("effective settings: plan and accept-edits mode lines", () => {
  assert.equal(parseEffectiveSettings(readLogFixture("readonly-plan")).agentMode, "plan");
  const w = parseEffectiveSettings(readLogFixture("write-accept-edits"));
  assert.equal(w.agentMode, "accept-edits");
  assert.equal(w.toolPermission, "proceed-in-sandbox");
  assert.equal(w.deny, "write_file(/tmp/agy-fixture/repo/.git)");
});

test("effective settings: rules with spaces are kept verbatim", () => {
  const s = parseEffectiveSettings(readLogFixture("saved-lists"));
  assert.equal(s.allow, renderRuleList(["command(echo GLOBAL_OK)"]));
  assert.equal(s.ask, "command(echo GLOBAL_ASK)");
  assert.equal(s.grants.found, false);
});

test("effective settings: missing line", () => {
  const s = parseEffectiveSettings(readLogFixture("missing-settings"));
  assert.equal(s.found, false);
  assert.equal(s.deny, null);
  assert.equal(s.toolPermission, null);
  assert.equal(parseEffectiveSettings("").found, false);
});

test("effective settings: project grants present", () => {
  const s = parseEffectiveSettings(
    'I1 cli_setting_manager.go:238] ApplyProjectPermissionGrants: applied 2 grants for project "demo"\n'
  );
  assert.equal(s.grants.found, true);
  assert.equal(s.grants.none, false);
});

const MODELS = `Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
`;

test("models and families", () => {
  const models = parseModels(MODELS);
  assert.equal(models.length, 5);
  assert.deepEqual(models[0], { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" });
  assert.deepEqual(modelFamily("gemini-4-neon-xhigh"), { family: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(modelFamily("gemini-pro-orchestrator"), { family: "gemini-pro-orchestrator", effort: null });
  assert.deepEqual(modelFamily("claude-opus-5-5-low"), { family: "claude-opus-5-5", effort: "low" });
});

const USAGE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon)",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.97, reset_time: "2026-12-13T16:19:56Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-06T21:19:56Z" }
          ]
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }]
        }
      ]
    }
  }
});

test("usage groups and model lookup", () => {
  const usage = parseUsage(USAGE);
  assert.equal(usage.groups.length, 2);
  assert.deepEqual(usage.groups[0].models.slice(0, 2), ["Gemini 4 Neon", "Gemini 4 Carbon"]);
  assert.equal(usage.groups[0].buckets[1].remainingFraction, 0);
  const models = parseModels(MODELS);
  assert.equal(usageGroupForModel(usage, "gemini-4-hydrogen-low", models).name, "Gemini Models");
  assert.equal(usageGroupForModel(usage, "claude-opus-5-5-low", models).name, "Claude and GPT models");
  assert.equal(usageGroupForModel(usage, "Orchestrator (Carbon)", models).name, "Gemini Models");
  assert.throws(() => parseUsage("not json"));
});

test("version rule", () => {
  assert.deepEqual(parseVersion("1.5.25\n"), [1, 5, 25]);
  assert.equal(compareVersions("1.5.24", "1.5.25"), -1);
  assert.equal(compareVersions("1.10.0", "1.5.25"), 1);
  assert.equal(versionVerdict("1.5.25").ok, true);
  assert.equal(versionVerdict("1.5.25").warning, null);
  assert.equal(versionVerdict("1.5.23").ok, false);
  assert.match(versionVerdict("1.6.0").warning, /newer than the tested version/);
  assert.equal(versionVerdict("garbage").ok, false);
});

test("argv never carries the prompt, -p or --print-timeout", () => {
  const args = buildAgyArgs({
    profileArgs: ["--sandbox", "--disable-slash-commands"],
    settingsJson: { useG1Credits: false },
    logFile: "/tmp/x/agy.log",
    model: "gemini-4-hydrogen-low",
    addDirs: ["/tmp/other"],
    conversationId: "abc"
  });
  assert.deepEqual(args.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.ok(!args.includes("-p") && !args.includes("--print") && !args.includes("--print-timeout"));
  assert.equal(args[args.indexOf("--settings") + 1], '{"useG1Credits":false}');
  assert.equal(args[args.indexOf("--conversation") + 1], "abc");
  assert.equal(args[args.indexOf("--add-dir") + 1], "/tmp/other");
  assert.deepEqual(JSON.parse(userEvent("hi\nthere")), { event: "user", message: { content: "hi\nthere" } });
});

test("review-json-schema (live, 2026-12-07): structured_output carries the schema object", () => {
  const m = model("review-json-schema");
  assert.equal(m.result.status, "SUCCESS");
  assert.equal(m.structuredOutput.verdict, "needs-attention");
  assert.equal(m.structuredOutput.findings[0].file, "calc.py");
  assert.ok(m.response.length > 0);
  assert.equal(parseStream(readFixture("completed")).structuredOutput, null);
});
