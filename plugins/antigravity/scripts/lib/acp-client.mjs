// SPDX-License-Identifier: MIT
//
// ACP JSON-RPC 2.0 client for the official `agy acp` over stdio (protocol version 1).
// Keeps the exact type of JSON-RPC ids, removes the API keys from the child's
// environment, and never passes `--sandbox`, `--settings` or
// `--dangerously-skip-permissions`.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import process from "node:process";
import { parsePermissionRequest } from "./acp-permissions.mjs";
import { createBridgeError } from "./errors.mjs";
import { createLineSplitter, toJsonLine } from "./ndjson.mjs";

export const STRIPPED_ENV_KEYS = Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

const PROTOCOL_VERSION = 1;
const REQUIRED_SESSION_CAPABILITIES = ["resume", "close"];
const FORBIDDEN_FLAGS = new Set(["--sandbox", "--settings", "--dangerously-skip-permissions"]);

/** How long after `exit` the rest of the output may still arrive: a grandchild can keep the pipes open. */
const DRAIN_MS = 250;
/** How long a failed write waits for the child's exit, which says more about the cause than EPIPE. */
const WRITE_FAILURE_GRACE_MS = 500;

/** Return a shallow env copy omitting `GEMINI_API_KEY` and `GOOGLE_API_KEY`. */
export function buildAgyChildEnv(baseEnv = process.env) {
  const out = { ...baseEnv };
  for (const key of STRIPPED_ENV_KEYS) {
    delete out[key];
  }
  return out;
}

function invalidParams(message, field, reason) {
  return createBridgeError("INVALID_PARAMS", message, { field, reason });
}

function validateExtraArgs(extraArgs) {
  const args = extraArgs.map(String);
  for (const arg of args) {
    const flag = arg.split("=", 1)[0];
    if (FORBIDDEN_FLAGS.has(flag)) {
      throw invalidParams(`Forbidden agy flag "${flag}" is not permitted.`, "extraArgs", `forbidden flag ${flag}`);
    }
  }
  return args;
}

function requireSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw invalidParams("sessionId must be a non-empty string.", "sessionId", "missing sessionId");
  }
}

function signalProcessOrGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
    } catch {
      // already gone
    }
  }
}

function buildPromptBlocks({ text, embeddedContext }) {
  if (embeddedContext != null && !Array.isArray(embeddedContext)) {
    throw invalidParams("embeddedContext must be an array.", "embeddedContext", "expected array");
  }
  const blocks = (embeddedContext ?? []).map((item, i) => {
    if (typeof item?.uri !== "string" || item.uri.length === 0) {
      throw invalidParams(`embeddedContext[${i}] must include a non-empty string uri.`, `embeddedContext[${i}].uri`, "missing or invalid uri");
    }
    const hasText = item.text !== undefined;
    if (hasText === (item.blob !== undefined)) {
      throw invalidParams(
        `embeddedContext[${i}] must specify exactly one of text or blob.`,
        `embeddedContext[${i}]`,
        "must provide exactly one of text or blob"
      );
    }
    return {
      type: "resource",
      resource: {
        uri: item.uri,
        ...(item.mime_type ? { mimeType: item.mime_type } : {}),
        ...(hasText ? { text: String(item.text) } : { blob: String(item.blob) })
      }
    };
  });
  if (text != null) {
    blocks.push({ type: "text", text: String(text) });
  }
  if (blocks.length === 0) {
    throw invalidParams("Prompt must include text or embeddedContext.", "prompt", "empty prompt content");
  }
  return blocks;
}

/** Start an `agy acp` child and return the client for it: an EventEmitter with the ACP methods. */
export function createAcpClient({ agyBin, cwd = process.cwd(), env = process.env, clientInfo = {}, spawnFn = spawn, extraArgs = [] } = {}) {
  const bin = agyBin || env.AGY_BRIDGE_AGY_BIN || process.env.AGY_BRIDGE_AGY_BIN || "agy";
  const child = spawnFn(bin, ["acp", ...validateExtraArgs(extraArgs)], {
    cwd,
    env: buildAgyChildEnv(env),
    detached: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  const emitter = new EventEmitter();
  const openRequests = new Map(); // rpc id -> { method, timer, written, answered }
  let nextRpcId = 1;
  let alive = true;
  let finalized = false;
  let exitInfo = null;
  let spawnError = null;
  let drainTimer = null;
  let agentCapabilities = null;
  let agentInfo = null;
  const exited = Promise.withResolvers();

  /** Why a request cannot be answered any more. */
  function exitError(method) {
    const details = { exit_code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null };
    if (!spawnError) {
      return createBridgeError("ACP_ERROR", `agy acp exited before answering ${method} (code=${details.exit_code}, signal=${details.signal})`, details);
    }
    // A missing folder and a missing program give the same ENOENT.
    if (spawnError.code === "ENOENT" && !fs.existsSync(cwd)) {
      return invalidParams(`The folder "${cwd}" does not exist.`, "cwd", "folder does not exist");
    }
    return createBridgeError("ACP_ERROR", `agy acp could not be started: ${spawnError.message}`, { ...details, cause: spawnError.message });
  }

  function closeRequest(rpcId) {
    const request = openRequests.get(rpcId);
    if (!request) return null;
    openRequests.delete(rpcId);
    clearTimeout(request.timer);
    return request;
  }

  function failRequest(rpcId, error) {
    const request = closeRequest(rpcId);
    request?.written.reject(error);
    request?.answered.reject(error);
  }

  function finalize(code, signal) {
    if (finalized) return;
    finalized = true;
    alive = false;
    clearTimeout(drainTimer);
    exitInfo = { code: code ?? null, signal: signal ?? null };
    stdoutLines.end();
    stderrLines.end();
    for (const [rpcId, { method }] of openRequests) {
      failRequest(rpcId, exitError(method));
    }
    exited.resolve();
    emitter.emit("exit", exitInfo);
  }

  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream.on("error", () => {
      // EPIPE and ECONNRESET: the exit of the child says what happened
    });
  }

  child.on("error", (error) => {
    spawnError = error;
    finalize(null, null);
  });
  child.on("exit", (code, signal) => {
    alive = false;
    exitInfo = { code, signal };
    if (!finalized) drainTimer = setTimeout(() => finalize(code, signal), DRAIN_MS);
  });
  child.on("close", (code, signal) => finalize(code, signal));

  /** Write one message. The write happens before this returns; the promise resolves when it is flushed. */
  function write(message) {
    const { promise, resolve, reject } = Promise.withResolvers();
    if (!alive || child.stdin.writableEnded || child.stdin.destroyed) {
      reject(exitError(message.method ?? "a response"));
      return promise;
    }
    child.stdin.write(toJsonLine(message), (error) => {
      if (error) reject(createBridgeError("ACP_ERROR", `Failed writing to agy acp: ${error.message}`, { cause: error.code ?? error.message }));
      else resolve();
    });
    return promise;
  }

  /** Send a request. Both promises in the result reject when it fails before the line was flushed. */
  function sendRequest(method, params, timeoutMs) {
    const rpcId = nextRpcId;
    nextRpcId += 1;
    const request = { method, timer: null, written: Promise.withResolvers(), answered: Promise.withResolvers() };
    // Each caller awaits only one of the two.
    request.written.promise.catch(() => {});
    request.answered.promise.catch(() => {});
    openRequests.set(rpcId, request);
    if (timeoutMs !== undefined) {
      request.timer = setTimeout(() => {
        failRequest(
          rpcId,
          createBridgeError("ACP_TIMEOUT", `agy acp did not answer ${method} within ${timeoutMs} ms.`, { method, timeout_ms: timeoutMs })
        );
      }, Math.max(0, timeoutMs));
    }
    write({ jsonrpc: "2.0", id: rpcId, method, params }).then(request.written.resolve, (error) => {
      if (finalized || !alive) failRequest(rpcId, error);
      else setTimeout(() => failRequest(rpcId, error), WRITE_FAILURE_GRACE_MS).unref();
    });
    return { rpcId, written: request.written.promise, answered: request.answered.promise };
  }

  const request = (method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) => sendRequest(method, params, timeoutMs).answered;

  function respond(rawId, body) {
    const flushed = write({ jsonrpc: "2.0", id: rawId, ...body });
    flushed.catch(() => {});
    return flushed;
  }

  const sendResponse = (rawId, result) => respond(rawId, { result });
  const sendError = (rawId, { code = -32603, message = "Internal error", data } = {}) => respond(rawId, { error: { code, message, data } });

  function handleAnswer(msg) {
    const open = closeRequest(msg.id);
    if (!open) return;
    open.written.resolve();
    if (!msg.error) {
      open.answered.resolve(msg.result);
      return;
    }
    const { code, message, data } = msg.error;
    open.answered.reject(
      createBridgeError("ACP_ERROR", message || `agy acp answered ${open.method} with error ${code}`, {
        rpc_code: code,
        ...(data !== undefined ? { rpc_data: data } : {})
      })
    );
  }

  /**
   * Events wait for their turn behind the answers that came before them: the promise of an
   * answer needs a step to reach its reader, also when the next line is in the same chunk.
   */
  const emitInOrder = (name, data) => queueMicrotask(() => emitter.emit(name, data));

  function handleLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg === null || typeof msg !== "object") return;

    const hasId = typeof msg.id === "string" || typeof msg.id === "number";
    if (typeof msg.method !== "string") {
      if (hasId) handleAnswer(msg);
    } else if (!hasId) {
      if (msg.method === "session/update") {
        emitInOrder("update", { sessionId: msg.params?.sessionId ?? null, update: msg.params?.update ?? null });
      }
    } else if (msg.method === "session/request_permission") {
      emitInOrder("permission_request", { rawMessage: msg, parsed: parsePermissionRequest(msg) });
    } else if (msg.method === "elicitation/create") {
      emitInOrder("elicitation_request", { rawMessage: msg });
    } else {
      sendError(msg.id, { code: -32601, message: `Method not found: ${msg.method}` });
    }
  }

  const stdoutLines = createLineSplitter(handleLine);
  child.stdout.on("data", stdoutLines.push);
  const stderrLines = createLineSplitter((line) => {
    if (line.trim()) emitter.emit("stderr", line);
  });
  child.stderr.on("data", stderrLines.push);

  /** Wait for the exit, at most `ms`. */
  async function exitsWithin(ms) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const done = await Promise.race([exited.promise.then(() => true), timeout]);
    clearTimeout(timer);
    return done;
  }

  const client = Object.assign(emitter, {
    async initialize({ timeoutMs } = {}) {
      const result = await request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} }
          },
          clientInfo: { name: "antigravity-bridge", version: "unknown", ...clientInfo }
        },
        timeoutMs
      );
      agentCapabilities = result?.agentCapabilities ?? {};
      agentInfo = result?.agentInfo ?? null;

      const missing = REQUIRED_SESSION_CAPABILITIES.filter((name) => !agentCapabilities.sessionCapabilities?.[name]);
      if (result?.protocolVersion !== PROTOCOL_VERSION || missing.length > 0) {
        const details = { protocol_version: result?.protocolVersion ?? null, missing, agy_version: agentInfo?.version ?? null };
        throw createBridgeError(
          "AGY_INCOMPATIBLE",
          `agy ${details.agy_version ?? "(unknown version)"} does not fit this bridge: protocol version ${details.protocol_version}, missing: ${missing.join(", ") || "nothing"}.`,
          details
        );
      }
      return result;
    },

    async sessionNew({ cwd: sessionCwd = cwd, additionalDirectories = [], systemPromptAppend } = {}, { timeoutMs } = {}) {
      const params = { cwd: sessionCwd, mcpServers: [] };
      if (additionalDirectories.length > 0) params.additionalDirectories = additionalDirectories;
      if (systemPromptAppend && agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true) {
        params._meta = { antigravity: { systemPrompt: { append: systemPromptAppend } } };
      }
      return request("session/new", params, timeoutMs);
    },

    async sessionResume({ sessionId, cwd: sessionCwd = cwd, additionalDirectories = [] }, { timeoutMs } = {}) {
      requireSessionId(sessionId);
      const params = { sessionId, cwd: sessionCwd, mcpServers: [] };
      if (additionalDirectories.length > 0) params.additionalDirectories = additionalDirectories;
      return request("session/resume", params, timeoutMs);
    },

    /** Replays the whole conversation as updates. The bridge uses it only to learn if a conversation exists. */
    async sessionLoad({ sessionId, cwd: sessionCwd = cwd }, { timeoutMs } = {}) {
      requireSessionId(sessionId);
      return request("session/load", { sessionId, cwd: sessionCwd, mcpServers: [] }, timeoutMs);
    },

    async sessionList({ cwd: filterCwd, cursor } = {}, { timeoutMs } = {}) {
      return request("session/list", { cwd: filterCwd, cursor }, timeoutMs);
    },

    async sessionClose(sessionId, { timeoutMs } = {}) {
      requireSessionId(sessionId);
      return request("session/close", { sessionId }, timeoutMs);
    },

    async setConfigOption(sessionId, configId, value, { timeoutMs } = {}) {
      requireSessionId(sessionId);
      return request("session/set_config_option", { sessionId, configId, value }, timeoutMs);
    },

    /**
     * Writes the prompt before it returns. Resolves with `{ rpcId, promise }` when the line is flushed;
     * the returned promise also has both as properties, for callers that need them in the same step.
     */
    prompt(sessionId, { text, embeddedContext } = {}, { timeoutMs } = {}) {
      let sent;
      try {
        requireSessionId(sessionId);
        sent = sendRequest("session/prompt", { sessionId, prompt: buildPromptBlocks({ text, embeddedContext }) }, timeoutMs);
      } catch (error) {
        return Promise.reject(error);
      }
      const handle = { rpcId: sent.rpcId, promise: sent.answered };
      return Object.assign(sent.written.then(() => handle), handle);
    },

    /** Writes the notification before it returns; the promise resolves when it is flushed. */
    async cancel(sessionId) {
      requireSessionId(sessionId);
      await write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    },

    sendResponse,
    sendError,

    /** End the child: close its stdin, then SIGTERM, then SIGKILL to its process group. */
    async close({ graceMs = 3000 } = {}) {
      child.stdin.end();
      let killed = false;
      if (!(await exitsWithin(Math.min(Math.max(50, graceMs), 1000)))) {
        signalProcessOrGroup(child.pid, "SIGTERM");
        if (!(await exitsWithin(Math.max(50, graceMs)))) {
          killed = true;
          signalProcessOrGroup(child.pid, "SIGKILL");
          if (!(await exitsWithin(1000))) finalize(null, "SIGKILL");
        }
      }
      return { ...exitInfo, killed };
    }
  });

  return Object.defineProperties(client, {
    pid: { enumerable: true, get: () => child.pid ?? null },
    agentCapabilities: { enumerable: true, get: () => agentCapabilities },
    agentInfo: { enumerable: true, get: () => agentInfo },
    alive: { enumerable: true, get: () => alive }
  });
}
