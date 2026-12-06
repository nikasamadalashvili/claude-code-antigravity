#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Fake agy for tests. Replays the spike's print fixtures and imitates the agy
// behaviour the bridge depends on: init before reading stdin, the
// effective-settings log line, one turn per process, SIGTERM → interrupted.
// Under the read-only profile (no `--mode accept-edits`) real agy denies every
// command (fixtures deny-rule-error-*), so replays of fixtures recorded with the
// write profile (completed, unknown-event) leave out their finished commands;
// a breach comes only from the write-file scenario.
//
// Environment knobs:
//   FAKE_AGY_SCENARIO   completed (default) | <any fixture name> | hang | leave-child |
//                       setsid-child-hang | write-file | no-exit-after-result | ignore-sigterm | crash
//   FAKE_AGY_LOG        normal (default) | missing | mismatch | no-grants-line
//   FAKE_AGY_GRANTS     present → the grants line reports project grants
//   FAKE_AGY_NO_SANDBOX 1 → report request-review when proceed-in-sandbox was asked for
//   FAKE_AGY_RECORD     file to append {argv, cwd, stdin, keyEnv} JSON lines to; keyEnv says, as
//                       booleans only, whether GEMINI_API_KEY / GOOGLE_API_KEY reached agy
//   FAKE_AGY_CHILD_PID_FILE  where leave-child / setsid-child-hang write the child's pid
//   FAKE_AGY_WRITE_PATH file that write-file modifies (and reports as a DONE write step)
//   FAKE_AGY_VERSION, FAKE_AGY_USAGE_FAIL=1, FAKE_AGY_QUOTA_ZERO=1, FAKE_AGY_INIT_DELAY_MS

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "print");
const argv = process.argv.slice(2);
const env = process.env;
const out = (line) => process.stdout.write(`${typeof line === "string" ? line : JSON.stringify(line)}\n`);

const MODELS = [
  ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
  ["gemini-4-neon-medium", "Gemini 4 Neon (Medium)"],
  ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
  ["gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"],
  ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
  ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"]
];

function usageJson() {
  const zero = env.FAKE_AGY_QUOTA_ZERO === "1";
  return {
    conversation_id: "",
    status: "SUCCESS",
    response: "Gemini Models\tWeekly Limit Remaining\t97%\t2026-12-13T16:19:56Z\n",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.97, reset_time: "2026-12-13T16:19:56Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: zero ? 0 : 0.96, reset_time: "2026-12-06T21:19:56Z" }
            ]
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [{ id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }]
          }
        ]
      }
    }
  };
}

function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function readSettings() {
  const raw = flag("--settings");
  if (!raw) return {};
  try {
    return JSON.parse(raw.trim().startsWith("{") ? raw : fs.readFileSync(raw, "utf8"));
  } catch {
    return {};
  }
}

function fixtureLines(name) {
  return fs
    .readFileSync(path.join(FIXTURES, `${name}.stdout.ndjson`), "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => !line.startsWith('{"event":"init"'));
}

// Drop every line of the run_command steps that finished (DONE) in a fixture.
function withoutFinishedCommands(lines) {
  const parsed = lines.map((line) => {
    try {
      return JSON.parse(line).step_update ?? null;
    } catch {
      return null;
    }
  });
  const drop = new Set(parsed.filter((s) => s?.step_type === "tool" && s.tool_name === "run_command" && s.state === "DONE").map((s) => s.step_index));
  return lines.filter((_, i) => !(parsed[i]?.step_type === "tool" && drop.has(parsed[i].step_index)));
}

function retag(line, conversationId) {
  return line.replace(/"conversation_id":"[0-9a-f-]{36}"/g, `"conversation_id":"${conversationId}"`);
}

function writeLog(settings) {
  const logFile = flag("--log-file");
  if (!logFile) return;
  const mode = env.FAKE_AGY_LOG ?? "normal";
  const lines = [`I1207 00:00:00.000000       1 resolver.go:85] Model resolved via default`];
  const perms = settings.permissions ?? {};
  let deny = perms.deny ?? [];
  if (mode === "mismatch") deny = deny.slice(1);
  let toolPermission = settings.toolPermission ?? "request-review";
  if (env.FAKE_AGY_NO_SANDBOX === "1" && toolPermission === "proceed-in-sandbox") toolPermission = "request-review";
  if (mode !== "missing") {
    lines.push(
      `I1207 00:00:00.100000       1 cli_setting_manager.go:99] CLI settings initialized: permissions=&{Allow:[${(perms.allow ?? []).join(" ")}] Deny:[${deny.join(" ")}] Ask:[${(perms.ask ?? []).join(" ")}] V2Migrated:false}, toolPermission=${toolPermission}`
    );
  }
  const agentMode = flag("--mode") ?? settings.agentMode;
  if (agentMode) lines.push(`I1207 00:00:00.100100       1 printmode.go:922] Print mode: applying agent mode ${agentMode}`);
  lines.push(`I1207 00:00:00.200000       1 server.go:1250] Conversation using project ID: default-cli-project`);
  if (mode !== "no-grants-line") {
    lines.push(
      env.FAKE_AGY_GRANTS === "present"
        ? `I1207 00:00:00.210000       1 cli_setting_manager.go:238] ApplyProjectPermissionGrants: applied 1 grants for project "CLI Project"`
        : `I1207 00:00:00.210000       1 cli_setting_manager.go:238] ApplyProjectPermissionGrants: no grants for project "CLI Project", cleared project permissions`
    );
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, `${lines.join("\n")}\n`);
  return toolPermission;
}

function spawnDetachedChild() {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  child.unref();
  if (env.FAKE_AGY_CHILD_PID_FILE) fs.writeFileSync(env.FAKE_AGY_CHILD_PID_FILE, String(child.pid));
  return child.pid;
}

async function printMode() {
  const settings = readSettings();
  const conversationId = flag("--conversation") ?? randomUUID();
  const toolPermission = writeLog(settings) ?? settings.toolPermission ?? "request-review";
  if (env.FAKE_AGY_INIT_DELAY_MS) await new Promise((r) => setTimeout(r, Number(env.FAKE_AGY_INIT_DELAY_MS)));
  out({
    event: "init",
    conversation_id: conversationId,
    init: { model: flag("--model") ?? "gemini-4-neon-high", cwd: process.cwd(), tools: ["run_command", "write_to_file", "view_file"], permission_mode: toolPermission }
  });

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const stdin = Buffer.concat(chunks).toString("utf8");
  if (env.FAKE_AGY_RECORD) {
    const keyEnv = { GEMINI_API_KEY: "GEMINI_API_KEY" in env, GOOGLE_API_KEY: "GOOGLE_API_KEY" in env };
    fs.appendFileSync(env.FAKE_AGY_RECORD, `${JSON.stringify({ argv, cwd: process.cwd(), stdin, keyEnv })}\n`);
  }
  const userLine = stdin.split("\n").find((line) => line.includes('"event":"user"'));
  if (!userLine) return 0; // no prompt: init only, exit 0 (spike P2)

  const scenario = env.FAKE_AGY_SCENARIO ?? "completed";
  const readOnly = flag("--mode") !== "accept-edits";
  const replay = (name) => {
    const lines = fixtureLines(name);
    for (const line of readOnly ? withoutFinishedCommands(lines) : lines) out(retag(line, conversationId));
  };
  const hangUntilTerm = (ignore = false) =>
    new Promise(() => {
      const interrupted = () => {
        out({ event: "result", result: { conversation_id: conversationId, status: "ERROR", response: "", error: "interrupted", finished_reason: "interrupted", usage: { total_tokens: 100 } } });
        process.stderr.write("error: interrupted\n");
        process.exit(1);
      };
      process.on("SIGTERM", ignore ? () => {} : interrupted);
      setInterval(() => {}, 1000);
    });

  switch (scenario) {
    case "hang": {
      for (const line of fixtureLines("stop-sigterm-interrupted").filter((l) => !l.includes('"event":"result"'))) out(retag(line, conversationId));
      return hangUntilTerm();
    }
    case "ignore-sigterm":
      return hangUntilTerm(true);
    case "setsid-child-hang":
      spawnDetachedChild();
      return hangUntilTerm();
    case "leave-child":
      // like spike P5b: agy starts a command, keeps going a while, then exits and leaves it running
      spawnDetachedChild();
      await new Promise((r) => setTimeout(r, 1500));
      replay("completed");
      return 0;
    case "no-exit-after-result":
      replay("completed");
      setInterval(() => {}, 1000);
      return new Promise(() => {});
    case "crash":
      process.kill(process.pid, "SIGKILL");
      return 1;
    case "write-file": {
      const target = env.FAKE_AGY_WRITE_PATH;
      if (target) fs.appendFileSync(target, "agy was here\n");
      out({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 1, state: "DONE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: target } } } });
      out({ event: "result", result: { conversation_id: conversationId, status: "SUCCESS", response: "I wrote the file.", usage: { total_tokens: 1234 } } });
      return 0;
    }
    default: {
      const metaFile = path.join(FIXTURES, `${scenario}.meta.json`);
      const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      replay(scenario);
      const stderrFile = path.join(FIXTURES, `${scenario}.stderr.txt`);
      if (fs.existsSync(stderrFile)) process.stderr.write(fs.readFileSync(stderrFile, "utf8"));
      return meta.exit?.code ?? 0;
    }
  }
}

async function main() {
  if (argv[0] === "--version") {
    if (env.FAKE_AGY_VERSION_DELAY_MS) await new Promise((r) => setTimeout(r, Number(env.FAKE_AGY_VERSION_DELAY_MS)));
    out(env.FAKE_AGY_VERSION ?? "1.5.25");
    return 0;
  }
  if (argv[0] === "usage") {
    if (env.FAKE_AGY_USAGE_FAIL === "1") {
      process.stderr.write("Error: Please sign in to view account usage.\n");
      return 1;
    }
    out(argv.includes("--json") ? usageJson() : "Gemini Models\tWeekly Limit Remaining\t97%\t2026-12-13T16:19:56Z");
    return 0;
  }
  if (argv[0] === "models") {
    out("Fetching available models...");
    for (const [slug, name] of MODELS) out(`${slug}\t${name}`);
    return 0;
  }
  if (argv[0] === "conversations" && argv[1] === "list") {
    out("Saved conversations: 1 (total 0.5 MB)\n\nID                                    SIZE      MODIFIED          STATUS  TITLE");
    out("11111111-2222-3333-4444-555555555555  512.0 KB  2026-12-06 20:20  idle    Reply with exactly: AGY_OK");
    return 0;
  }
  return printMode();
}

main().then(
  (code) => process.exit(code ?? 0),
  (error) => {
    process.stderr.write(`fake-agy: ${error.stack ?? error}\n`);
    process.exit(2);
  }
);
