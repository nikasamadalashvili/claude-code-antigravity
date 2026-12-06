// SPDX-License-Identifier: Apache-2.0
// Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/scripts/session-lifecycle-hook.mjs. Modified for antigravity-plugin-cc.
//
// Session hooks for the antigravity plugin. The plugin is installed user-wide, so these run in
// every Claude Code session. They must stay silent: SessionStart stdout becomes model context.
//
//   SessionStart: append `export ANTIGRAVITY_BRIDGE_SESSION_ID='<id>'` to $CLAUDE_ENV_FILE.
//   SessionEnd:   run `node <bridge> _session-end <id>`, ignoring its output and exit code, except
//                 after /clear or /resume. Claude Code gives SessionEnd hooks about 1.5 s in all,
//                 whatever the timeout below says; the bridge call only writes stop requests.
//
// Both print nothing and always exit 0.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SESSION_ID_ENV = "ANTIGRAVITY_BRIDGE_SESSION_ID";
const SESSION_END_TIMEOUT_MS = 4000;
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(SCRIPTS_DIR, "antigravity-bridge.mjs");

function readHookInput() {
  if (process.stdin.isTTY) {
    return {};
  }
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === "object" ? parsed : {};
}

function usableSessionId(value) {
  // Printable ASCII only: the value goes into a shell file and a process argument.
  return typeof value === "string" && /^[\x21-\x7e]{1,256}$/.test(value) ? value : null;
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function handleSessionStart(input) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  const sessionId = usableSessionId(input.session_id);
  if (!envFile || !sessionId) {
    return;
  }
  fs.appendFileSync(envFile, `export ${SESSION_ID_ENV}=${shellEscape(sessionId)}\n`, "utf8");
}

// `/clear` and interactive `/resume` also fire SessionEnd (Claude Code hooks
// docs, SessionEnd reason table), but the user is still working: keep their
// background runs. Every other reason means the session is really over.
const KEEP_RUNS_REASONS = new Set(["clear", "resume"]);

function handleSessionEnd(input) {
  if (KEEP_RUNS_REASONS.has(input.reason)) {
    return;
  }
  const sessionId = usableSessionId(input.session_id) ?? usableSessionId(process.env[SESSION_ID_ENV]);
  if (!sessionId || !fs.existsSync(BRIDGE)) {
    return;
  }
  let cwd;
  try {
    cwd = typeof input.cwd === "string" && fs.statSync(input.cwd).isDirectory() ? input.cwd : undefined;
  } catch {
    cwd = undefined;
  }
  spawnSync(process.execPath, [BRIDGE, "_session-end", sessionId], {
    cwd,
    stdio: "ignore",
    timeout: SESSION_END_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true
  });
}

function main() {
  let input = {};
  try {
    input = readHookInput();
  } catch {
    input = {};
  }
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";
  if (eventName === "SessionStart") {
    handleSessionStart(input);
  } else if (eventName === "SessionEnd") {
    handleSessionEnd(input);
  }
}

try {
  main();
} catch {
  // Silent by design: a hook failure must never reach the session.
}
process.exitCode = 0;
