#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Stdio MCP server of the bridge: four tools over the daemon (docs/contracts.md §6).
// It speaks MCP 2026-07-28 (`server/discover`) and the older `initialize` handshake on one
// connection, in any order. It keeps no state: its exit ends no session.
// Only JSON-RPC messages go to stdout.

import fs from "node:fs";
import process from "node:process";

import { DETACH, MAX_WAIT_SECONDS, callDaemonRpc } from "./lib/daemon-client.mjs";
import { serializeError } from "./lib/errors.mjs";
import { createLineSplitter, toJsonLine } from "./lib/ndjson.mjs";
import { readBridgeVersion } from "./lib/session-state.mjs";

export const MCP_SUPPORTED_VERSIONS = Object.freeze([
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);

const DEFAULT_LEGACY_VERSION = "2025-11-25";
const VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_NAME = "antigravity-bridge";
const INSTRUCTIONS =
  "Bridge to local Antigravity CLI (agy) via 4 tools: run, reply, cancel, status. Every run/reply returns in <=110s.";
const CACHE_HINTS = { ttlMs: 3_600_000, cacheScope: "private" };
/** Fields between client and daemon that a caller may not set. */
const INTERNAL_FIELDS = ["call_id", "cancel_on_disconnect", "stream_progress"];
const CLOSE_GRACE_MS = 1_000;

const ELICITATION_RESPONSE_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    option_id: {
      type: "string",
      description: "One choice: option_id from the question's options."
    },
    option_ids: {
      type: "array",
      items: { type: "string" },
      description: "Several choices, for a question with multi_select."
    },
    label: {
      type: "string",
      description: "One choice, by its label."
    },
    labels: {
      type: "array",
      items: { type: "string" },
      description: "Several choices, by their labels."
    },
    other_text: {
      type: "string",
      description: "Free text, not together with an option or label."
    }
  },
  additionalProperties: false
};

const ELICITATION_RESPONSES_SCHEMA = {
  type: "object",
  description: "Answers by question id (q1, q2, ...). Required with accept.",
  additionalProperties: ELICITATION_RESPONSE_ENTRY_SCHEMA
};

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** The order is fixed, so that a client can keep the list in its prompt cache. */
export const MCP_TOOL_DEFINITIONS = deepFreeze([
  {
    name: "run",
    description: "Start an Antigravity CLI (agy) session, continue one with a new prompt, steer its running turn, or poll it (session_id without prompt). Returns within 110 s. With status starting or running the turn goes on: poll again. With status waiting_permission or waiting_question, answer pending_requests with reply.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session to continue, steer or poll. Omit to start a new session."
        },
        cwd: {
          type: "string",
          description: "Working directory. Required for a new session, ignored on an existing one."
        },
        prompt: {
          type: "string",
          description: "Prompt to send. Required for a new session and with steer; omit to poll."
        },
        mode: {
          type: "string",
          enum: ["accept-edits", "default", "plan"],
          description: "Permission mode. Default: accept-edits for a new session, else the mode the session has."
        },
        model: {
          type: "string",
          description: "A model id that status lists in config_options."
        },
        thought_level: {
          type: "string",
          description: "A reasoning effort that status lists for the model."
        },
        additional_directories: {
          type: "array",
          items: { type: "string" },
          description: "More folders to work in. New session only."
        },
        system_prompt_append: {
          type: "string",
          description: "Text to append to the system prompt. New session only."
        },
        embedded_context: {
          type: "array",
          description: "File contents or diffs to send before the prompt.",
          items: {
            type: "object",
            properties: {
              uri: {
                type: "string",
                description: "Resource URI (e.g. file:///path/to/file or diff:///working-tree)."
              },
              text: {
                type: "string",
                description: "UTF-8 text content (specify exactly one of text or blob)."
              },
              blob: {
                type: "string",
                description: "Base64-encoded binary content (specify exactly one of text or blob)."
              },
              mime_type: {
                type: "string",
                description: "Optional MIME type (e.g. text/plain, text/x-diff)."
              }
            },
            required: ["uri"],
            additionalProperties: false
          }
        },
        steer: {
          type: "boolean",
          description: "Default false. Send the prompt into the running turn."
        },
        allow_heavy_workflow: {
          type: "boolean",
          description: "Default false. Needed for a prompt that starts with /boost, /swarm, /goal, /teamwork, /learn or /run-workflow. Ask the user first: these spend much quota."
        },
        force: {
          type: "boolean",
          description: "Default false. Start although another session is writing in the same checkout."
        },
        cursor: {
          type: "integer",
          minimum: 0,
          description: "Return only events and running text after this cursor. Default: start of the current turn."
        },
        timeout_seconds: {
          type: "number",
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: "Longest wait in seconds, default 90. 0 returns at once."
        },
        max_turn_seconds: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Cancel this turn after that many seconds of running, default 1800."
        },
        idle_ttl_seconds: {
          type: "number",
          minimum: 0,
          description: "Seconds without a turn after which the session sleeps, default 600. The next prompt wakes it."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "reply",
    description: "Answer one or more pending_requests of a session, then wait like run. Returns within 110 s.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session that has the pending requests."
        },
        answers: {
          type: "array",
          minItems: 1,
          description: "Several answers at once. Omit when you answer one request with the fields next to session_id.",
          items: {
            type: "object",
            properties: {
              request_id: {
                type: "string",
                description: "request_id from pending_requests."
              },
              decision: {
                type: "string",
                enum: ["allow", "deny", "cancel"],
                description: "Answer to a permission request."
              },
              scope: {
                type: "string",
                enum: ["once", "session"],
                description: "With allow. Default once; session also allows the same command later in this session."
              },
              action: {
                type: "string",
                enum: ["accept", "decline", "cancel"],
                description: "Answer to a question; accept needs responses."
              },
              responses: ELICITATION_RESPONSES_SCHEMA
            },
            required: ["request_id"],
            additionalProperties: false
          }
        },
        request_id: {
          type: "string",
          description: "One answer: request_id from pending_requests."
        },
        decision: {
          type: "string",
          enum: ["allow", "deny", "cancel"],
          description: "One answer, to a permission request."
        },
        scope: {
          type: "string",
          enum: ["once", "session"],
          description: "With allow. Default once; session also allows the same command later in this session."
        },
        action: {
          type: "string",
          enum: ["accept", "decline", "cancel"],
          description: "One answer, to a question; accept needs responses."
        },
        responses: ELICITATION_RESPONSES_SCHEMA,
        cursor: {
          type: "integer",
          minimum: 0,
          description: "Return only events and running text after this cursor. Default: start of the current turn."
        },
        timeout_seconds: {
          type: "number",
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: "Longest wait in seconds, default 90. 0 returns at once."
        }
      },
      required: ["session_id"],
      additionalProperties: false
    }
  },
  {
    name: "cancel",
    description: "Stop the turn of a session, also while it starts or waits for an answer. With close: true, close the session for good.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Session to cancel or close."
        },
        close: {
          type: "boolean",
          description: "Default false. A closed session cannot be continued."
        }
      },
      required: ["session_id"],
      additionalProperties: false
    }
  },
  {
    name: "status",
    description: "Show the daemon, the sessions, quota, write locks and what agy offers (models, modes, commands, skills). Read-only, spends no quota. Models, modes and commands are unknown (null) before the first session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Show one session in detail. Omit to list the 20 newest."
        },
        cwd: {
          type: "string",
          description: "List only the sessions of this checkout."
        },
        include_closed: {
          type: "boolean",
          description: "Default false. List closed sessions too."
        },
        cursor: {
          type: "integer",
          minimum: 0,
          description: "With session_id: return only events after this cursor."
        },
        skills_query: {
          type: "string",
          description: "Search the installed skills by a part of their name or description."
        },
        refresh_quota: {
          type: "boolean",
          description: "Default false. Read the quota again, which takes up to 10 s."
        }
      },
      additionalProperties: false
    }
  }
]);

const TOOL_NAMES = new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name));
const TURN_TOOLS = new Set(["run", "reply"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isRequestId = (id) => typeof id === "string" || Number.isFinite(id);

function toolResult(payload, isError) {
  return { resultType: "complete", content: [{ type: "text", text: JSON.stringify(payload) }], isError };
}

/**
 * The server on a pair of streams. `start()` returns a promise that resolves when the server has closed:
 * at the end of `stdin`, on a broken `stdout`, or after `close()`.
 */
export function createMcpServer({
  stdin,
  stdout,
  env = process.env,
  callRpc = callDaemonRpc,
  bridgeVersion = readBridgeVersion()
}) {
  const calls = new Set(); // tool calls that have not returned: { id, controller, done }
  const closed = Promise.withResolvers();
  let isClosing = false;

  const send = (message) => stdout.write(toJsonLine({ jsonrpc: "2.0", ...message }));
  const sendError = (id, code, message, data) => send({ id, error: { code, message, data } });

  function startCall(id, { name, arguments: args = {}, _meta }, receivedAt) {
    const isTurnCall = TURN_TOOLS.has(name);
    const controller = new AbortController();
    const params = { ...args };
    for (const field of INTERNAL_FIELDS) delete params[field];
    if (isTurnCall) params.cancel_on_disconnect = false;

    const progressToken = _meta?.progressToken;
    let progress = 0;
    const onProgress = (data) => {
      if (controller.signal.aborted) return;
      progress = data.progress > progress ? data.progress : progress + 1;
      const { message, total } = data;
      send({ method: "notifications/progress", params: { progressToken, progress, total, message } });
    };

    const call = { id, controller };
    calls.add(call);
    call.done = callRpc(name, params, {
      env,
      receivedAt,
      signal: controller.signal,
      cancelOnAbort: isTurnCall,
      onProgress: isTurnCall && progressToken != null ? onProgress : undefined
    })
      .then(
        (result) => toolResult(result, false),
        (error) => toolResult({ ok: false, error: serializeError(error) }, true)
      )
      .then((result) => {
        calls.delete(call);
        if (!controller.signal.aborted) send({ id, result });
      });
  }

  function handleRequest(id, method, params, receivedAt) {
    if (["server/discover", "tools/list", "tools/call"].includes(method)) {
      const requested = params?._meta?.[VERSION_META_KEY];
      if (requested !== undefined && !MCP_SUPPORTED_VERSIONS.includes(requested)) {
        sendError(id, -32022, "Unsupported protocol version", { supported: MCP_SUPPORTED_VERSIONS, requested });
        return;
      }
    }
    const serverInfo = { name: SERVER_NAME, version: bridgeVersion };
    switch (method) {
      case "server/discover":
        send({
          id,
          result: {
            resultType: "complete",
            supportedVersions: MCP_SUPPORTED_VERSIONS,
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
            instructions: INSTRUCTIONS,
            ...CACHE_HINTS
          }
        });
        break;
      case "initialize": {
        const requested = params?.protocolVersion;
        send({
          id,
          result: {
            resultType: "complete",
            protocolVersion: MCP_SUPPORTED_VERSIONS.includes(requested) ? requested : DEFAULT_LEGACY_VERSION,
            capabilities: { tools: {} },
            serverInfo,
            instructions: INSTRUCTIONS
          }
        });
        break;
      }
      case "ping":
        send({ id, result: { resultType: "complete" } });
        break;
      case "tools/list":
        send({ id, result: { resultType: "complete", ...CACHE_HINTS, tools: MCP_TOOL_DEFINITIONS } });
        break;
      case "tools/call":
        if (!TOOL_NAMES.has(params?.name)) sendError(id, -32602, `Unknown tool: ${params?.name}`);
        else if (params.arguments !== undefined && !isObject(params.arguments)) {
          sendError(id, -32602, "The arguments of a tool must be an object.");
        } else startCall(id, params, receivedAt);
        break;
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  function handleLine(line) {
    if (isClosing || line.trim() === "") return;
    const receivedAt = Date.now();
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    const isRequest = isObject(message) && message.jsonrpc === "2.0" && typeof message.method === "string";
    if (isRequest && message.id === undefined) {
      if (message.method === "notifications/cancelled") {
        for (const call of calls) {
          if (call.id === message.params?.requestId) call.controller.abort();
        }
      }
    } else if (isRequest && isRequestId(message.id)) {
      handleRequest(message.id, message.method, message.params, receivedAt);
    } else {
      sendError(isRequestId(message?.id) ? message.id : null, -32600, "Invalid Request");
    }
  }

  /** Leave the running turns alone, let cancels that are under way arrive, and resolve `start()`. */
  function close() {
    if (isClosing) return;
    isClosing = true;
    const lastWork = [new Promise((resolve) => stdout.write("", resolve))];
    for (const { controller, done } of calls) {
      if (controller.signal.aborted) lastWork.push(done);
      else controller.abort(DETACH);
    }
    const timer = setTimeout(closed.resolve, CLOSE_GRACE_MS);
    Promise.all(lastWork).then(() => {
      clearTimeout(timer);
      closed.resolve();
    });
  }

  function start() {
    const splitter = createLineSplitter(handleLine);
    stdin.on("data", splitter.push);
    stdin.on("end", () => {
      splitter.end();
      close();
    });
    stdin.on("close", close);
    stdin.on("error", close);
    stdout.on("error", close);
    return closed.promise;
  }

  return { start, close };
}

/** Serve on stdin and stdout. On the process's own streams it handles SIGINT and SIGTERM, and exits at the end. */
export async function runMcpStdio({ stdin = process.stdin, stdout = process.stdout, ...options } = {}) {
  const server = createMcpServer({ stdin, stdout, ...options });
  const ownsProcess = stdin === process.stdin;
  if (ownsProcess) {
    process.on("SIGINT", server.close);
    process.on("SIGTERM", server.close);
  }
  await server.start();
  if (ownsProcess) process.exit(0);
}

function isDirectRun() {
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(import.meta.filename);
  } catch {
    return false;
  }
}

if (isDirectRun()) runMcpStdio();
