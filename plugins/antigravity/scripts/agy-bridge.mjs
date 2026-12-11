#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// The CLI of the bridge (docs/contracts.md §5.5): run, reply, cancel and status over the daemon,
// the read-only `doctor`, and `mcp`, which serves the same four verbs as a stdio MCP server.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS, callDaemonRpc } from "./lib/daemon-client.mjs";
import { formatDoctorText, runDoctor } from "./lib/doctor.mjs";
import { createBridgeError, serializeError } from "./lib/errors.mjs";
import { readBridgeVersion } from "./lib/session-state.mjs";
import { runMcpStdio } from "./mcp-server.mjs";

const USAGE_EXIT = 2;
const OP_ERROR_EXIT = 1;
const OK_EXIT = 0;

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
    this.isUsageError = true;
  }
}

function isEpipeLike(err) {
  return (
    err?.code === "EPIPE" ||
    err?.code === "ECONNRESET" ||
    err?.code === "ERR_STREAM_DESTROYED"
  );
}

function safeWrite(stream, text) {
  if (!stream || stream.destroyed || stream.writableEnded) return false;
  try {
    stream.write(text, "utf8");
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseNonNegativeInt(raw, flagName) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`${flagName} must be a non-negative integer (got ${JSON.stringify(raw)}).`);
  }
  const num = Number(raw.trim());
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new CliUsageError(`${flagName} must be a non-negative integer (got ${JSON.stringify(raw)}).`);
  }
  return num;
}

function parseNonNegativeNumber(raw, flagName) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new CliUsageError(`${flagName} must be a non-negative number (got ${JSON.stringify(raw)}).`);
  }
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < 0) {
    throw new CliUsageError(`${flagName} must be a non-negative number (got ${JSON.stringify(raw)}).`);
  }
  return num;
}

function parsePositiveNumber(raw, flagName) {
  const num = parseNonNegativeNumber(raw, flagName);
  if (num === 0) throw new CliUsageError(`${flagName} must be greater than 0.`);
  return num;
}

const cancelledError = () =>
  createBridgeError("CANCELLED", "The caller cancelled this call.", { cause: "aborted", cancel_sent: false });

function readStreamToString(stream, signal) {
  return new Promise((resolve, reject) => {
    if (!stream) {
      resolve("");
      return;
    }
    if (signal?.aborted) {
      reject(cancelledError());
      return;
    }
    const chunks = [];
    let settled = false;

    const cleanup = () => {
      stream.off?.("data", onData);
      stream.off?.("end", onEnd);
      stream.off?.("error", onError);
      signal?.removeEventListener?.("abort", onAbort);
    };

    const onData = (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isEpipeLike(err)) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } else {
        reject(err);
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        stream.pause?.();
        if (stream === process.stdin) {
          stream.unref?.();
        }
      } catch {
        // ignore
      }
      reject(cancelledError());
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    stream.resume?.();
  });
}

function tryReadExistingFile(candidatePath) {
  if (typeof candidatePath !== "string" || candidatePath.length === 0 || candidatePath.includes("\0")) {
    return null;
  }
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return null;
    return fs.readFileSync(candidatePath, "utf8");
  } catch {
    return null;
  }
}

function readFileUri(uri) {
  let filePath;
  try {
    filePath = fileURLToPath(uri);
  } catch (err) {
    throw new CliUsageError(`Invalid --context file URI ${JSON.stringify(uri)}: ${err.message}`);
  }
  const text = tryReadExistingFile(filePath);
  if (text === null) {
    throw new CliUsageError(`--context file URI does not point to an existing readable file: ${uri}`);
  }
  return text;
}

/**
 * Parse a `--context` flag into an ACP embedded_context entry `{ uri, text }`.
 * Accepts:
 *   - `<uri>=<path-or-text>`: if RHS is a `file://` URI or the path of an existing
 *     readable file, reads its UTF-8 text; otherwise treats RHS as inline text.
 *   - `file://<absolute-path>` (shorthand without `=`): reads the referenced file.
 */
function parseContextArg(raw, baseCwd) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new CliUsageError("--context value must be non-empty (<uri=path-or-text> or file:// URI).");
  }

  const eqIdx = raw.indexOf("=");
  if (eqIdx === -1) {
    if (raw.startsWith("file://")) return { uri: raw, text: readFileUri(raw) };
    throw new CliUsageError(
      `Invalid --context value ${JSON.stringify(raw)}: expected <uri=path-or-text> or a readable file:// URI.`
    );
  }

  const uri = raw.slice(0, eqIdx).trim();
  const rhs = raw.slice(eqIdx + 1);
  if (uri.length === 0) {
    throw new CliUsageError(`Invalid --context value ${JSON.stringify(raw)}: URI before '=' cannot be empty.`);
  }

  if (rhs.startsWith("file://")) return { uri, text: readFileUri(rhs) };
  if (rhs.length > 0 && !rhs.includes("\n") && !rhs.includes("\r") && !rhs.includes("\0")) {
    const fileText = tryReadExistingFile(path.resolve(baseCwd, rhs));
    if (fileText !== null) {
      return { uri, text: fileText };
    }
  }

  return { uri, text: rhs };
}

function parseSubcommandArgs(subArgs, options, { allowPositionals = false } = {}) {
  try {
    return parseArgs({
      args: subArgs,
      options: {
        ...options,
        help: { type: "boolean", short: "h", default: false }
      },
      allowPositionals,
      strict: true
    });
  } catch (err) {
    throw new CliUsageError(err?.message ?? "Invalid command arguments.");
  }
}

function buildMainHelpText(version) {
  return [
    `agy-bridge v${version} — Antigravity ACP bridge CLI & stdio MCP server`,
    "",
    "Usage:",
    "  agy-bridge <command> [options]",
    "  agy-bridge --version",
    "  agy-bridge --help",
    "",
    "Commands:",
    "  run      Start a session, continue it, steer its running turn, or poll it (at most 110 s)",
    "  reply    Answer pending permission requests and questions",
    "  cancel   Stop the turn of a session; with --close, close the session for good",
    "  status   Show the daemon, sessions, quota, write locks, models and skills (spends no quota)",
    "  doctor   Check this Mac and print the setup text for each harness (changes nothing)",
    "  mcp      Run the stdio MCP server",
    "",
    "Exit codes:",
    "  0  Success",
    "  1  Error (with --json: { ok: false, error } on stdout)",
    "  2  Wrong arguments",
    "",
    "`agy-bridge <command> --help` lists the options of a command."
  ].join("\n") + "\n";
}

function buildSubcommandHelpText(subcommand, version) {
  switch (subcommand) {
    case "run":
      return [
        `agy-bridge run (v${version})`,
        "",
        "Usage:",
        "  agy-bridge run [options] [prompt...]",
        "",
        "Options:",
        "  --session <id>                 Session to continue, steer or poll (without a prompt)",
        "  --cwd <dir>                    Working directory of a new session (default: the current one)",
        "  --mode <mode>                  accept-edits (default for a new session), default or plan",
        "  --model <model>                A model id that `status` lists",
        "  --thought-level <level>        A reasoning effort that `status` lists for the model",
        "  --add-dir <dir>                One more folder to work in (repeatable, new session only)",
        "  --system-prompt-append <text>  Text to append to the system prompt (new session only)",
        "  --context <uri=path-or-text>   File or text to send before the prompt (repeatable; also file://...)",
        "  --steer                        Send the prompt into the running turn",
        "  --allow-heavy-workflow         Allow /boost, /swarm, /goal, /teamwork, /learn and /run-workflow",
        "  --force                        Start although another session is writing in the same checkout",
        "  --cursor <n>                   Return only events and running text after this cursor",
        `  --timeout <sec>                Longest wait (default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}, 0 = do not wait)`,
        "  --max-turn <sec>               Cancel this turn after that much running time (default 1800)",
        "  --idle-ttl <sec>               The session sleeps after that time without a turn (default 600)",
        "  --background                   Return at once; Ctrl+C does not cancel the turn",
        "  --prompt-stdin                 Read the prompt from stdin, also with --session",
        "  --json                         Print the result as JSON",
        "  -h, --help                     Show this help"
      ].join("\n") + "\n";
    case "reply":
      return [
        `agy-bridge reply (v${version})`,
        "",
        "Usage:",
        "  agy-bridge reply --session <id> [options]",
        "",
        "Options:",
        "  --session <id>         Session that has the requests (required)",
        "  --request <id>         request_id to answer",
        "  --allow                Allow a permission request",
        "  --deny                 Deny a permission request",
        "  --cancel               Cancel a permission request or a question",
        "  --scope <once|session> With --allow: also allow the same command later in this session",
        "  --accept               Answer a question, with the responses in --answers-json or on stdin",
        "  --decline              Decline a question; agy goes on without an answer",
        "  --answers-json <json>  Responses by question id, one reply object, or an array of answers",
        "  --cursor <n>           Return only events and running text after this cursor",
        `  --timeout <sec>        Longest wait (default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}, 0 = do not wait)`,
        "  --json                 Print the result as JSON",
        "  -h, --help             Show this help"
      ].join("\n") + "\n";
    case "cancel":
      return [
        `agy-bridge cancel (v${version})`,
        "",
        "Usage:",
        "  agy-bridge cancel --session <id> [--close] [--json]",
        "",
        "Options:",
        "  --session <id>  Session to cancel (required)",
        "  --close         Also close the session for good",
        "  --json          Print the result as JSON",
        "  -h, --help      Show this help"
      ].join("\n") + "\n";
    case "status":
      return [
        `agy-bridge status (v${version})`,
        "",
        "Usage:",
        "  agy-bridge status [options]",
        "",
        "Options:",
        "  --session <id>         Show one session in detail",
        "  --cwd <dir>            List only the sessions of this checkout",
        "  --include-closed       List closed sessions too",
        "  --cursor <n>           With --session: return only events after this cursor",
        "  --skills-query <term>  Search the installed skills",
        "  --refresh-quota        Read the quota again (spends none, takes up to 10 s)",
        "  --json                 Print the result as JSON",
        "  -h, --help             Show this help"
      ].join("\n") + "\n";
    case "doctor":
      return [
        `agy-bridge doctor (v${version})`,
        "",
        "Usage:",
        "  agy-bridge doctor [--json]",
        "",
        "Checks macOS, Node, agy, quota and the daemon. Starts nothing, writes no file, spends no quota.",
        "",
        "Options:",
        "  --json      Print the report as JSON",
        "  -h, --help  Show this help"
      ].join("\n") + "\n";
    case "mcp":
      return [
        `agy-bridge mcp (v${version})`,
        "",
        "Usage:",
        "  agy-bridge mcp",
        "",
        "Runs the stdio MCP server with the tools run, reply, cancel and status.",
        "",
        "Options:",
        "  -h, --help  Show this help"
      ].join("\n") + "\n";
    default:
      return buildMainHelpText(version);
  }
}

function formatPct(fraction) {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return "n/a";
  return `${Math.round(fraction * 100)}%`;
}

function formatQuotaLines(quota) {
  const groups = Array.isArray(quota?.groups) ? quota.groups : [];
  if (groups.length === 0) return [];
  const lines = ["Quota:"];
  for (const group of groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const parts = buckets.map((b) => {
      const label = b.window || b.id || "bucket";
      const pct = formatPct(b.remaining_fraction);
      const reset = b.reset_time ? ` (resets ${b.reset_time})` : "";
      return `${label} ${pct}${reset}`;
    });
    lines.push(`  - ${group.name}: ${parts.join(", ") || "no buckets"}`);
  }
  return lines;
}

function formatErrorLines({ code, message, action }) {
  return [`Error [${code}]: ${message}`, ...(action ? [`What to do: ${action}`] : [])];
}

/** One open request. One that did not fit into the result has only its id, kind and message. */
function formatRequestLines(item) {
  const isQuestion = item.kind === "question";
  const head = `  - [${item.kind}] request_id=${item.request_id}`;
  if (item.too_large) {
    const ways = isQuestion ? "declined or cancelled (--decline, --cancel)" : "denied or cancelled (--deny, --cancel)";
    return [`${head} ${item.message}`, `      This request is too large to show, so it can only be ${ways}.`];
  }
  if (!isQuestion) {
    const target = item.command ?? item.path ?? item.title ?? "";
    return [`${head} tool=${item.tool_name ?? "unknown"} ${target}`.trimEnd()];
  }
  const questions = item.questions.map(({ id, prompt, options, allow_other }) => {
    const choices = options.map(({ option_id, label }) => `${option_id}:${label}`).join(", ");
    return `      ${id}: ${prompt}${choices ? ` [${choices}]` : ""}${allow_other ? " (or other_text)" : ""}`;
  });
  return [`${head} ${item.message}`, ...questions];
}

function formatCommandLines(title, commands = []) {
  if (commands.length === 0) return [];
  return ["", `${title}:`, ...commands.map(({ pid, command }) => `  - pid ${pid}: ${command}`)];
}

function formatTurnResponseText(turn) {
  const { pending_requests: pending = [], denied_actions: denied = [], warnings = [], config, usage } = turn;
  const settings = [config?.model, config?.thought_level, config?.mode].filter(Boolean).join(" / ");
  const endReason = turn.end_reason ? ` (${turn.end_reason})` : "";
  const lines = [`Session: ${turn.session_id}  Status: ${turn.status}${endReason}${settings ? `  [${settings}]` : ""}`];

  if (turn.response_text) lines.push("", turn.response_text);

  if (pending.length > 0) {
    const total = turn.pending_total;
    lines.push("", `Pending requests (${total ? `${pending.length} of ${total}` : pending.length}):`);
    lines.push(...pending.flatMap(formatRequestLines));
    lines.push(`Reply with: agy-bridge reply --session ${turn.session_id} --request <id> ...`);
    if (total) lines.push("Answer these first, then poll to see the others.");
  }
  if (denied.length > 0) {
    lines.push("", "Denied actions:");
    for (const { request_id, tool_name, command, path: file, title } of denied) {
      lines.push(`  - request_id=${request_id} tool=${tool_name ?? "unknown"} ${command ?? file ?? title ?? ""}`.trimEnd());
    }
  }
  lines.push(...formatCommandLines("Background commands", turn.background_commands));
  lines.push(...formatCommandLines("Stopped commands", turn.stopped_commands));
  if (turn.error) lines.push("", ...formatErrorLines(turn.error));
  if (warnings.length > 0) lines.push("", "Warnings:", ...warnings.map((warning) => `  - ${warning}`));
  if (turn.truncated) lines.push("", `This result was cut to fit. The full log: ${turn.events_path}`);

  const context = usage?.context_used != null ? `  Context: ${usage.context_used}/${usage.context_size}` : "";
  lines.push("", `Cursor: ${turn.cursor}${context}`);
  return `${lines.join("\n")}\n`;
}

function formatCancelText(result) {
  const endReason = result.end_reason ? ` (${result.end_reason})` : "";
  const lines = [`Session: ${result.session_id}  Status: ${result.previous_status ?? "none"} -> ${result.status}${endReason}`];
  if (result.closed) lines.push("The session is closed for good.");
  lines.push(...formatCommandLines("Background commands", result.background_commands));
  lines.push(...formatCommandLines("Stopped commands", result.stopped_commands));
  return `${lines.join("\n")}\n`;
}

function formatStatusText(result) {
  const { daemon, session, sessions, leases = [], matching_skills: skills, warnings = [] } = result;
  const lines = [
    `Daemon: pid ${daemon.pid}  version ${daemon.bridge_version}  active turns: ${daemon.active_turns}`,
    `Socket: ${daemon.socket_path}`
  ];
  if (daemon.daemon_upgrade_pending) lines.push("A newer bridge restarts this daemon when it is no longer busy.");

  const quotaLines = formatQuotaLines(result.quota);
  if (quotaLines.length > 0) lines.push("", ...quotaLines);

  if (session) {
    lines.push("", formatTurnResponseText(session).trimEnd());
    if (session.lease_held) lines.push("Write lock: held");
  } else {
    const total = result.sessions_total;
    lines.push("", `Sessions (${total > sessions.length ? `${sessions.length} of ${total}` : sessions.length}):`);
    if (sessions.length === 0) lines.push("  (none)");
    for (const { session_id, status, config, pending_count, lease_held, cwd, title } of sessions) {
      const notes = [config?.mode, pending_count > 0 && `${pending_count} pending`, lease_held && "write lock"].filter(Boolean);
      lines.push(`  - ${session_id}  ${status}  [${notes.join(", ")}]  ${cwd}${title ? `  ${title}` : ""}`);
    }
  }

  if (leases.length > 0) {
    lines.push("", "Write locks:", ...leases.map((lease) => `  - ${lease.checkout_root}: session ${lease.session_id}`));
  }
  if (skills) {
    lines.push("", `Matching skills (${skills.length}):`);
    lines.push(...skills.map(({ name, description }) => `  - ${name}${description ? `: ${description}` : ""}`));
  } else if (result.user_skills_count > 0) {
    lines.push("", `Installed skills: ${result.user_skills_count} (search them with --skills-query <term>).`);
  }
  if (warnings.length > 0) lines.push("", "Warnings:", ...warnings.map((warning) => `  - ${warning}`));
  return `${lines.join("\n")}\n`;
}

function formatErrorText(error) {
  const { valid_values: validValues, reset_time: resetTime } = error.details;
  const lines = formatErrorLines(error);
  if (validValues?.length > 0) lines.push(`Valid values: ${validValues.join(", ")}`);
  if (resetTime) lines.push(`Reset time: ${resetTime}`);
  return `${lines.join("\n")}\n`;
}

function formatJsonOutput(payload) {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function parseReplyPayload({ values, jsonInput }) {
  const decisionFlags = [
    values.allow ? "allow" : null,
    values.deny ? "deny" : null,
    values.cancel ? "cancel" : null
  ].filter(Boolean);
  const actionFlags = [
    values.accept ? "accept" : null,
    values.decline ? "decline" : null
  ].filter(Boolean);

  const totalActionFlags = decisionFlags.length + actionFlags.length;
  if (totalActionFlags > 1) {
    throw new CliUsageError("Specify at most one of --allow, --deny, --cancel, --accept, --decline.");
  }

  if (values.scope !== undefined) {
    if (values.scope !== "once" && values.scope !== "session") {
      throw new CliUsageError(`--scope must be "once" or "session" (got ${JSON.stringify(values.scope)}).`);
    }
    if (!values.allow) {
      throw new CliUsageError("--scope can only be used with --allow.");
    }
  }

  const rpcParams = {
    session_id: values.session
  };

  let parsedJson = null;
  if (jsonInput !== null) {
    try {
      parsedJson = JSON.parse(jsonInput);
    } catch (err) {
      throw new CliUsageError(`Invalid JSON for reply answers: ${err.message}`);
    }
  }

  // Case 1: Batched answers[] (JSON array or { answers: [...] })
  if (Array.isArray(parsedJson)) {
    if (totalActionFlags > 0 || values.request !== undefined || values.scope !== undefined) {
      throw new CliUsageError("Cannot combine a batched answers array with single-request flags (--request/--allow/--deny/--cancel/--accept/--decline/--scope).");
    }
    if (parsedJson.length === 0) {
      throw new CliUsageError("Batched answers array must not be empty.");
    }
    rpcParams.answers = parsedJson;
    return rpcParams;
  }

  if (isPlainObject(parsedJson) && Array.isArray(parsedJson.answers) && totalActionFlags === 0) {
    if (values.request !== undefined || values.scope !== undefined) {
      throw new CliUsageError("Cannot combine an { answers: [...] } payload with --request or --scope.");
    }
    if (parsedJson.answers.length === 0) {
      throw new CliUsageError("Batched answers array must not be empty.");
    }
    rpcParams.answers = parsedJson.answers;
    return rpcParams;
  }

  // Case 2: Permission / cancel / decline single-request flags
  if (values.allow || values.deny || values.cancel || values.decline) {
    if (parsedJson !== null) {
      throw new CliUsageError("--answers-json / stdin JSON is only valid with --accept or batched answers.");
    }
    if (!values.request) {
      throw new CliUsageError("--request <id> is required with --allow, --deny, --cancel, or --decline.");
    }
    rpcParams.request_id = values.request;
    if (values.allow) {
      rpcParams.decision = "allow";
      if (values.scope) rpcParams.scope = values.scope;
    } else if (values.deny) {
      rpcParams.decision = "deny";
    } else if (values.decline) {
      rpcParams.action = "decline";
    } else if (values.cancel) {
      // Daemon checks `decision` for permission requests and `action` for question requests.
      rpcParams.decision = "cancel";
      rpcParams.action = "cancel";
    }
    return rpcParams;
  }

  // Case 3: Elicitation --accept with responses JSON
  if (values.accept) {
    if (!isPlainObject(parsedJson)) {
      throw new CliUsageError("--accept requires a JSON object of question responses via --answers-json or stdin.");
    }
    const keys = Object.keys(parsedJson);
    const isEnvelope =
      isPlainObject(parsedJson.responses) &&
      keys.every((k) => k === "request_id" || k === "action" || k === "responses");
    const requestId = values.request ?? (isEnvelope && typeof parsedJson.request_id === "string" ? parsedJson.request_id : undefined);
    if (!requestId) {
      throw new CliUsageError("--request <id> is required with --accept (unless request_id is in the JSON object).");
    }
    rpcParams.request_id = requestId;
    rpcParams.action = "accept";
    rpcParams.responses = isEnvelope ? parsedJson.responses : parsedJson;
    return rpcParams;
  }

  // Case 4: Single-item JSON object without explicit action flags
  if (isPlainObject(parsedJson)) {
    const requestId = values.request ?? (typeof parsedJson.request_id === "string" ? parsedJson.request_id : undefined);
    if (!requestId) {
      throw new CliUsageError("Reply JSON object requires request_id (or pass --request <id>).");
    }
    rpcParams.request_id = requestId;
    if (typeof parsedJson.decision === "string") {
      rpcParams.decision = parsedJson.decision;
      if (typeof parsedJson.scope === "string") rpcParams.scope = parsedJson.scope;
      return rpcParams;
    }
    if (typeof parsedJson.action === "string") {
      rpcParams.action = parsedJson.action;
      if (parsedJson.responses !== undefined) rpcParams.responses = parsedJson.responses;
      return rpcParams;
    }
    if (isPlainObject(parsedJson.responses)) {
      rpcParams.action = "accept";
      rpcParams.responses = parsedJson.responses;
      return rpcParams;
    }
    // Convenience: if --request was explicitly passed with a bare responses map like {"q1":{"option_id":"2"}}
    if (values.request && Object.keys(parsedJson).length > 0) {
      rpcParams.action = "accept";
      rpcParams.responses = parsedJson;
      return rpcParams;
    }
    throw new CliUsageError("Reply JSON object must specify decision, action, responses, or answers[].");
  }

  throw new CliUsageError(
    "reply requires --answers-json, JSON on stdin, or --request <id> with --allow|--deny|--cancel|--accept|--decline."
  );
}

/**
 * Execute the `agy-bridge` CLI and return an integer exit code (0, 1, or 2).
 *
 * @param {string[]} [argv]
 * @param {object} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const receivedAt = Date.now();
  const args = Array.isArray(argv) ? argv : [];
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const baseCwd = typeof io.cwd === "string" && io.cwd.length > 0 ? io.cwd : process.cwd();
  const stdinIsTTY = io.stdinIsTTY !== undefined ? Boolean(io.stdinIsTTY) : Boolean(stdin?.isTTY);
  const callRpc = io.callRpc ?? callDaemonRpc;
  const runDoctorFn = io.runDoctorFn ?? runDoctor;
  const formatDoctorTextFn = io.formatDoctorTextFn ?? formatDoctorText;
  const runMcpStdioFn = io.runMcpStdioFn ?? runMcpStdio;
  const isProcessStdio = stdin === process.stdin && stdout === process.stdout;
  // Ctrl+C ends every other command as usual.
  const registerSignals = (io.registerSignals ?? isProcessStdio) && ["run", "reply", "cancel", "status"].includes(args[0]);

  const version = readBridgeVersion();

  // Fast-path `mcp` before attaching extra stdout/signal handlers so zero stdout pollution occurs
  // and `runMcpStdio` exclusively owns stdio framing and lifecycle signals.
  if (args[0] === "mcp") {
    let parsed;
    try {
      parsed = parseSubcommandArgs(args.slice(1), {}, { allowPositionals: true });
    } catch (err) {
      safeWrite(stderr, `Usage error: ${err.message}\n`);
      return USAGE_EXIT;
    }
    if (parsed.values.help) {
      safeWrite(stdout, buildSubcommandHelpText("mcp", version));
      return OK_EXIT;
    }
    if (parsed.positionals.length > 0) {
      safeWrite(stderr, `Usage error: unexpected argument(s) for mcp: ${parsed.positionals.join(" ")}\n`);
      return USAGE_EXIT;
    }
    await runMcpStdioFn({
      stdin,
      stdout,
      env,
      ...(io.callRpc ? { callRpc: io.callRpc } : {})
    });
    return OK_EXIT;
  }

  // Attach clean EPIPE-safe stream error handlers for non-MCP commands
  const onStdoutError = (err) => {
    if (!isEpipeLike(err)) {
      safeWrite(stderr, `stdout error: ${err?.message ?? String(err)}\n`);
    }
  };
  const onStderrError = () => {
    // ignore broken stderr
  };
  stdout?.on?.("error", onStdoutError);
  stderr?.on?.("error", onStderrError);

  const abortController = new AbortController();
  let interruptedSignal = null;
  const onSignal = (sig) => {
    interruptedSignal = sig;
    try {
      abortController.abort(sig);
    } catch {
      // ignore
    }
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");

  if (registerSignals) {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }

  let jsonMode = false;

  try {
    if (args.length === 0) {
      safeWrite(stderr, buildMainHelpText(version));
      return USAGE_EXIT;
    }

    // Top-level flags (--version, --help)
    if (args[0].startsWith("-")) {
      let top;
      try {
        top = parseArgs({
          args,
          options: {
            help: { type: "boolean", short: "h", default: false },
            version: { type: "boolean", short: "V", default: false },
            json: { type: "boolean", default: false }
          },
          allowPositionals: true,
          strict: true
        });
      } catch (err) {
        throw new CliUsageError(err?.message ?? "Invalid top-level option.");
      }

      if (top.values.help) {
        safeWrite(stdout, buildMainHelpText(version));
        return OK_EXIT;
      }
      if (top.values.version) {
        if (top.positionals.length > 0) {
          throw new CliUsageError(`Unexpected argument(s) with --version: ${top.positionals.join(" ")}`);
        }
        if (top.values.json) {
          safeWrite(stdout, formatJsonOutput({ name: "agy-bridge", version }));
        } else {
          safeWrite(stdout, `agy-bridge ${version}\n`);
        }
        return OK_EXIT;
      }
      throw new CliUsageError("Missing subcommand. Run `agy-bridge --help` for usage.");
    }

    const subcommand = args[0];
    const subArgs = args.slice(1);

    if (subcommand === "help") {
      if (subArgs.length === 0) {
        safeWrite(stdout, buildMainHelpText(version));
        return OK_EXIT;
      }
      if (subArgs.length === 1 && ["run", "reply", "cancel", "status", "doctor", "mcp"].includes(subArgs[0])) {
        safeWrite(stdout, buildSubcommandHelpText(subArgs[0], version));
        return OK_EXIT;
      }
      throw new CliUsageError(`Unknown command "${subArgs[0]}". Run \`agy-bridge --help\` for usage.`);
    }

    // ---- Subcommand: run ----
    if (subcommand === "run") {
      const { values, positionals } = parseSubcommandArgs(
        subArgs,
        {
          session: { type: "string" },
          cwd: { type: "string" },
          mode: { type: "string" },
          model: { type: "string" },
          "thought-level": { type: "string" },
          "add-dir": { type: "string", multiple: true },
          "system-prompt-append": { type: "string" },
          context: { type: "string", multiple: true },
          steer: { type: "boolean", default: false },
          "allow-heavy-workflow": { type: "boolean", default: false },
          force: { type: "boolean", default: false },
          cursor: { type: "string" },
          timeout: { type: "string" },
          "max-turn": { type: "string" },
          "idle-ttl": { type: "string" },
          background: { type: "boolean", default: false },
          "prompt-stdin": { type: "boolean", default: false },
          json: { type: "boolean", default: false }
        },
        { allowPositionals: true }
      );

      if (values.help) {
        safeWrite(stdout, buildSubcommandHelpText("run", version));
        return OK_EXIT;
      }
      jsonMode = Boolean(values.json);

      if (values.session !== undefined && values.session.trim().length === 0) {
        throw new CliUsageError("--session must be a non-empty string.");
      }
      if (values.mode !== undefined && values.mode.trim().length === 0) {
        throw new CliUsageError("--mode must be a non-empty string.");
      }

      const hasSession = typeof values.session === "string" && values.session.length > 0;
      const hasPositionalPrompt = positionals.length > 0;

      if (hasPositionalPrompt && values["prompt-stdin"]) {
        throw new CliUsageError("Cannot combine positional prompt arguments with --prompt-stdin.");
      }

      let promptText;
      if (hasPositionalPrompt) {
        promptText = positionals.join(" ");
      } else if (values["prompt-stdin"] || (!stdinIsTTY && !hasSession)) {
        const rawStdin = await readStreamToString(stdin, abortController.signal);
        const cleaned = rawStdin.replace(/\r?\n$/, "");
        if (cleaned.trim().length > 0) {
          promptText = cleaned;
        }
      }

      if (!hasSession && !promptText) {
        throw new CliUsageError(
          "Prompt is required when creating a new session. Pass prompt text as arguments or pipe via stdin."
        );
      }
      if (values.steer && !promptText) {
        throw new CliUsageError("Prompt is required when --steer is set.");
      }
      if ((hasPositionalPrompt || values["prompt-stdin"]) && !promptText) {
        throw new CliUsageError("The prompt is empty. To poll the session, leave out the prompt and --prompt-stdin.");
      }

      const rpcParams = {};
      if (hasSession) {
        rpcParams.session_id = values.session;
      }
      if (values.cwd !== undefined) {
        if (values.cwd.trim().length === 0) {
          throw new CliUsageError("--cwd must be a non-empty directory path.");
        }
        rpcParams.cwd = path.resolve(baseCwd, values.cwd);
      } else if (!hasSession) {
        rpcParams.cwd = baseCwd;
      }
      if (promptText !== undefined) {
        rpcParams.prompt = promptText;
      }
      if (values.mode !== undefined) {
        rpcParams.mode = values.mode;
      }
      if (values.model !== undefined) {
        if (values.model.trim().length === 0) {
          throw new CliUsageError("--model must be a non-empty string.");
        }
        rpcParams.model = values.model;
      }
      if (values["thought-level"] !== undefined) {
        if (values["thought-level"].trim().length === 0) {
          throw new CliUsageError("--thought-level must be a non-empty string.");
        }
        rpcParams.thought_level = values["thought-level"];
      }
      if (Array.isArray(values["add-dir"]) && values["add-dir"].length > 0) {
        rpcParams.additional_directories = values["add-dir"].map((dir) => {
          if (dir.trim().length === 0) {
            throw new CliUsageError("--add-dir must be a non-empty directory path.");
          }
          return path.resolve(baseCwd, dir);
        });
      }
      if (values["system-prompt-append"] !== undefined && values["system-prompt-append"].length > 0) {
        rpcParams.system_prompt_append = values["system-prompt-append"];
      }
      if (Array.isArray(values.context) && values.context.length > 0) {
        rpcParams.embedded_context = values.context.map((raw) => parseContextArg(raw, baseCwd));
      }
      if (values.steer) {
        rpcParams.steer = true;
      }
      if (values["allow-heavy-workflow"]) {
        rpcParams.allow_heavy_workflow = true;
      }
      if (values.force) {
        rpcParams.force = true;
      }
      if (values.cursor !== undefined) {
        rpcParams.cursor = parseNonNegativeInt(values.cursor, "--cursor");
      }
      if (values["max-turn"] !== undefined) {
        rpcParams.max_turn_seconds = parsePositiveNumber(values["max-turn"], "--max-turn");
      }
      if (values["idle-ttl"] !== undefined) {
        rpcParams.idle_ttl_seconds = parseNonNegativeNumber(values["idle-ttl"], "--idle-ttl");
      }
      const parsedTimeout =
        values.timeout !== undefined ? parseNonNegativeNumber(values.timeout, "--timeout") : undefined;
      if (values.background) {
        rpcParams.timeout_seconds = 0;
        rpcParams.cancel_on_disconnect = false;
      } else {
        if (parsedTimeout !== undefined) {
          rpcParams.timeout_seconds = parsedTimeout;
        }
        rpcParams.cancel_on_disconnect = true;
      }

      const result = await callRpc("run", rpcParams, {
        env,
        receivedAt,
        signal: abortController.signal
      });
      safeWrite(stdout, jsonMode ? formatJsonOutput(result) : formatTurnResponseText(result));
      return OK_EXIT;
    }

    // ---- Subcommand: reply ----
    if (subcommand === "reply") {
      const { values, positionals } = parseSubcommandArgs(
        subArgs,
        {
          session: { type: "string" },
          request: { type: "string" },
          allow: { type: "boolean", default: false },
          deny: { type: "boolean", default: false },
          cancel: { type: "boolean", default: false },
          scope: { type: "string" },
          accept: { type: "boolean", default: false },
          decline: { type: "boolean", default: false },
          "answers-json": { type: "string" },
          cursor: { type: "string" },
          timeout: { type: "string" },
          json: { type: "boolean", default: false }
        },
        { allowPositionals: true }
      );

      if (values.help) {
        safeWrite(stdout, buildSubcommandHelpText("reply", version));
        return OK_EXIT;
      }
      jsonMode = Boolean(values.json);

      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument(s) for reply: ${positionals.join(" ")}`);
      }
      if (!values.session || values.session.trim().length === 0) {
        throw new CliUsageError("--session <id> is required for reply.");
      }

      let jsonInput = null;
      if (values["answers-json"] !== undefined) {
        jsonInput = values["answers-json"];
      } else {
        const hasSelfContainedFlag = Boolean(values.allow || values.deny || values.cancel || values.decline);
        if (!hasSelfContainedFlag && !stdinIsTTY) {
          const rawStdin = await readStreamToString(stdin, abortController.signal);
          if (rawStdin.trim().length > 0) {
            jsonInput = rawStdin.trim();
          }
        }
      }

      const rpcParams = parseReplyPayload({ values, jsonInput });
      if (values.cursor !== undefined) {
        rpcParams.cursor = parseNonNegativeInt(values.cursor, "--cursor");
      }
      if (values.timeout !== undefined) {
        rpcParams.timeout_seconds = parseNonNegativeNumber(values.timeout, "--timeout");
      }
      rpcParams.cancel_on_disconnect = true;

      const result = await callRpc("reply", rpcParams, {
        env,
        receivedAt,
        signal: abortController.signal
      });
      safeWrite(stdout, jsonMode ? formatJsonOutput(result) : formatTurnResponseText(result));
      return OK_EXIT;
    }

    // ---- Subcommand: cancel ----
    if (subcommand === "cancel") {
      const { values, positionals } = parseSubcommandArgs(
        subArgs,
        {
          session: { type: "string" },
          close: { type: "boolean", default: false },
          json: { type: "boolean", default: false }
        },
        { allowPositionals: true }
      );

      if (values.help) {
        safeWrite(stdout, buildSubcommandHelpText("cancel", version));
        return OK_EXIT;
      }
      jsonMode = Boolean(values.json);

      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument(s) for cancel: ${positionals.join(" ")}`);
      }
      if (!values.session || values.session.trim().length === 0) {
        throw new CliUsageError("--session <id> is required for cancel.");
      }

      const rpcParams = {
        session_id: values.session,
        ...(values.close ? { close: true } : {})
      };
      const result = await callRpc("cancel", rpcParams, {
        env,
        receivedAt,
        signal: abortController.signal
      });
      safeWrite(stdout, jsonMode ? formatJsonOutput(result) : formatCancelText(result));
      return OK_EXIT;
    }

    // ---- Subcommand: status ----
    if (subcommand === "status") {
      const { values, positionals } = parseSubcommandArgs(
        subArgs,
        {
          session: { type: "string" },
          cwd: { type: "string" },
          "include-closed": { type: "boolean", default: false },
          cursor: { type: "string" },
          "skills-query": { type: "string" },
          "refresh-quota": { type: "boolean", default: false },
          json: { type: "boolean", default: false }
        },
        { allowPositionals: true }
      );

      if (values.help) {
        safeWrite(stdout, buildSubcommandHelpText("status", version));
        return OK_EXIT;
      }
      jsonMode = Boolean(values.json);

      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument(s) for status: ${positionals.join(" ")}`);
      }

      const rpcParams = {};
      if (values.session !== undefined) {
        if (values.session.trim().length === 0) {
          throw new CliUsageError("--session must be a non-empty string.");
        }
        rpcParams.session_id = values.session;
      }
      if (values.cwd !== undefined) {
        if (values.cwd.trim().length === 0) {
          throw new CliUsageError("--cwd must be a non-empty directory path.");
        }
        rpcParams.cwd = path.resolve(baseCwd, values.cwd);
      }
      if (values["include-closed"]) {
        rpcParams.include_closed = true;
      }
      if (values.cursor !== undefined) {
        rpcParams.cursor = parseNonNegativeInt(values.cursor, "--cursor");
      }
      if (values["skills-query"] !== undefined) {
        rpcParams.skills_query = values["skills-query"];
      }
      if (values["refresh-quota"]) {
        rpcParams.refresh_quota = true;
      }

      const result = await callRpc("status", rpcParams, {
        env,
        receivedAt,
        signal: abortController.signal
      });
      safeWrite(stdout, jsonMode ? formatJsonOutput(result) : formatStatusText(result));
      return OK_EXIT;
    }

    // ---- Subcommand: doctor ----
    if (subcommand === "doctor") {
      const { values, positionals } = parseSubcommandArgs(
        subArgs,
        {
          json: { type: "boolean", default: false }
        },
        { allowPositionals: true }
      );

      if (values.help) {
        safeWrite(stdout, buildSubcommandHelpText("doctor", version));
        return OK_EXIT;
      }
      jsonMode = Boolean(values.json);

      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument(s) for doctor: ${positionals.join(" ")}`);
      }

      const report = await runDoctorFn({
        env
      });
      safeWrite(stdout, jsonMode ? formatJsonOutput(report) : formatDoctorTextFn(report));
      return report?.ok ? OK_EXIT : OP_ERROR_EXIT;
    }

    throw new CliUsageError(`Unknown command "${subcommand}". Run \`agy-bridge --help\` for usage.`);
  } catch (err) {
    if (err?.isUsageError) {
      safeWrite(stderr, `Usage error: ${err.message}\n`);
      return USAGE_EXIT;
    }

    const error = serializeError(interruptedSignal ? cancelledError() : err);
    if (jsonMode) {
      safeWrite(stdout, formatJsonOutput({ ok: false, error }));
    } else {
      safeWrite(stderr, formatErrorText(error));
    }
    return OP_ERROR_EXIT;
  } finally {
    if (registerSignals) {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
    stdout?.off?.("error", onStdoutError);
    stderr?.off?.("error", onStderrError);
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync.native(import.meta.filename) ===
      fs.realpathSync.native(process.argv[1])
    );
  } catch {
    return path.resolve(import.meta.filename) === path.resolve(process.argv[1]);
  }
}

if (isDirectRun()) {
  if (process.argv[2] !== "mcp") {
    process.stdout.on("error", (err) => {
      if (!isEpipeLike(err)) {
        safeWrite(process.stderr, `stdout error: ${err?.message ?? String(err)}\n`);
      }
    });
    process.stderr.on("error", () => {});
  }
  // Exit when the output is written: after Ctrl+C, a start of the daemon may still be in progress.
  const exit = (code) => process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
  runCli(process.argv.slice(2)).then(exit, (err) => {
    safeWrite(process.stderr, `Error: ${err?.message ?? String(err)}\n`);
    exit(OP_ERROR_EXIT);
  });
}
