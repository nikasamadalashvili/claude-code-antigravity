#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Deterministic fake `agy` for automated tests (0 live quota spend). Commands:
//   --version
//   usage --json
//   conversations clean --yes <id>
//   acp   (ACP protocol version 1; plays the behaviour in docs/conventions.md Section 3.5)
//
// Prompt triggers and the fault object (FAKE_ACP_FAULTS, FAKE_ACP_FAULTS_FILE)
// are described in docs/contracts.md Section 5.2. `skip` and `times` of an
// injected error are counted from when that error first appears: per process for
// ACP methods, and for commands, which are a new process each time, in
// `<FAKE_ACP_FAULTS_FILE>.counts`.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { createLineSplitter, toJsonLine } from "../plugins/antigravity/scripts/lib/ndjson.mjs";

const CORE_BUILTIN_COMMANDS = Object.freeze([
  { name: "goal", description: "Work autonomously toward a long-running goal." },
  { name: "compact", description: "Compact conversation context." },
  { name: "schedule", description: "Schedule a recurring or delayed job." },
  { name: "browser", description: "Control browser automation." },
  { name: "plan", description: "Plan carefully before executing a task." },
  { name: "grill-me", description: "Interview to resolve design decisions." },
  { name: "teamwork", description: "Coordinate multi-agent teamwork." },
  { name: "learn", description: "Persist learnings for future sessions." },
  { name: "boost", description: "Boost deep multi-pass reasoning." },
  { name: "swarm", description: "Launch a multi-agent swarm." },
  { name: "agy-customizations", description: "Inspect and create Antigravity customizations." },
  { name: "antigravity-guide", description: "Guide and reference for Antigravity CLI." },
  { name: "run-workflow", description: "Run a multi-agent Python workflow script." }
]);

const DEFAULT_USER_SKILLS = Object.freeze([
  { name: "jira-ticket-authoring", description: "Compose well-formatted Jira ticket descriptions." },
  { name: "dotnet-conventions", description: "Write C# 14 / .NET 10 backend code." },
  { name: "bruno-test-writer", description: "Write and review Bruno API tests." },
  { name: "azure-sql-query", description: "Read-only query Azure SQL databases." },
  { name: "openspec-propose", description: "Propose a new OpenSpec change." }
]);

const MODEL_CATALOG = Object.freeze([
  { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [], defaultEffort: null },
  { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [], defaultEffort: null },
  { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)", efforts: [], defaultEffort: null }
]);

const ALLOWED_MODES = Object.freeze([
  { id: "default", name: "Default", description: "Ask before edits and commands." },
  { id: "accept-edits", name: "Accept Edits", description: "Automatically accept workspace file edits." },
  { id: "plan", name: "Plan", description: "Plan carefully before making changes." },
  { id: "auto", name: "Auto", description: "Autonomous mode." }
]);

const DEFAULT_MODEL = "gemini-4-neon";
const DEFAULT_MODE = "default";

/** How long a process lives on when it was told to hang or to ignore the end of its input. */
const MAX_LINGER_MS = 600_000;

function titleCase(str) {
  return str.length > 0 ? str[0].toUpperCase() + str.slice(1) : str;
}

function buildAvailableModels(catalog) {
  const out = [];
  for (const spec of catalog) {
    if (spec.efforts.length === 0) {
      out.push({ modelId: spec.id, name: spec.name });
    } else {
      for (const effort of spec.efforts) {
        out.push({ modelId: `${spec.id}-${effort}`, name: `${spec.name} (${titleCase(effort)})` });
      }
    }
  }
  return out;
}

function buildConfigOptions(session, catalog) {
  const efforts = catalog.find((m) => m.id === session.model)?.efforts ?? [];
  const opts = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: catalog.map((m) => ({ value: m.id, name: m.name }))
    }
  ];
  if (efforts.length > 0) {
    opts.push({
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: session.thought_level,
      options: efforts.map((e) => ({ value: e, name: titleCase(e) }))
    });
  }
  opts.push({
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: session.mode,
    options: ALLOWED_MODES.map((m) => ({ value: m.id, name: m.name }))
  });
  return opts;
}

function buildModelsBlock(session, catalog) {
  return {
    currentModelId: session.thought_level ? `${session.model}-${session.thought_level}` : session.model,
    availableModels: buildAvailableModels(catalog)
  };
}

function buildModesBlock(session) {
  return {
    currentModeId: session.mode,
    availableModes: ALLOWED_MODES.map((m) => ({ ...m }))
  };
}

function makeTurnUsage(inputTokens = 1200, outputTokens = 150) {
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens: 400,
    cachedWriteTokens: 0,
    thoughtTokens: 45,
    totalTokens: inputTokens + outputTokens + 45
  };
}

function defaultUsagePayload(env = process.env) {
  const zeroGemini = env.FAKE_ACP_QUOTA_ZERO === "1";
  const zero3p = env.FAKE_ACP_3P_QUOTA_ZERO === "1";
  return {
    conversation_id: "",
    status: "SUCCESS",
    response: "Gemini Models\tWeekly Limit Remaining\t65%\t2026-12-13T16:19:56Z\n",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description:
              "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.6506,
                reset_time: "2026-12-13T16:19:56Z"
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: zeroGemini ? 0 : 0.2309,
                reset_time: "2026-12-11T07:00:00Z"
              }
            ]
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.993,
                reset_time: null
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: zero3p ? 0 : 0.986,
                reset_time: zero3p ? "2026-12-11T09:00:00Z" : null
              }
            ]
          }
        ]
      }
    }
  };
}

function readStoreFile(storeFile) {
  if (!storeFile) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Change the store under a lock, because several fakes may share one file. */
function updateStoreFile(storeFile, change) {
  fs.mkdirSync(path.dirname(storeFile), { recursive: true, mode: 0o700 });
  const lock = `${storeFile}.lock`;
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // a fake that was killed while it held the lock leaves it behind
      if (Date.now() > deadline) break;
      blockFor(2);
    }
  }
  try {
    const store = readStoreFile(storeFile);
    change(store);
    const tmp = `${storeFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, storeFile);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function blockFor(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function appendLogLine(logPath, line) {
  if (!logPath) return;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${line}\n`, { encoding: "utf8" });
}

function parseUserSkills(env) {
  if (env.FAKE_ACP_USER_SKILLS_JSON) {
    try {
      const parsed = JSON.parse(env.FAKE_ACP_USER_SKILLS_JSON);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through
    }
  }
  return DEFAULT_USER_SKILLS.map((s) => ({ ...s }));
}

function isPathInsideDir(targetPath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** The fault object of docs/contracts.md Section 5.2. The file wins over the variable. */
function readFaults(env) {
  const file = env.FAKE_ACP_FAULTS_FILE;
  if (file && fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // the test may be writing the file right now
      blockFor(20);
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }
  }
  return env.FAKE_ACP_FAULTS ? JSON.parse(env.FAKE_ACP_FAULTS) : {};
}

/** The injected error for this request, or null. `counts` is changed: { [method]: { rule, seen } }. */
function takeInjectedError(faults, method, counts, configId) {
  const error = faults.error?.[method];
  if (!error || (error.config_id !== undefined && error.config_id !== configId)) return null;
  const rule = JSON.stringify(error);
  const seen = counts[method]?.rule === rule ? counts[method].seen : 0;
  counts[method] = { rule, seen: seen + 1 };
  const skip = error.skip ?? 0;
  return seen >= skip && seen < skip + (error.times ?? Infinity) ? error : null;
}

/** An error that the fake answers a request with. */
function rpcError(code, message) {
  return Object.assign(new Error(message), { rpc: { code, message } });
}

/**
 * Create a self-contained programmatic fake ACP state machine.
 * Used both by the CLI `acp` subcommand and directly in unit tests.
 */
export function createFakeAcpState(options = {}) {
  const env = options.env ?? process.env;
  const storeFile = options.storeFile ?? env.FAKE_ACP_STORE_FILE ?? null;
  const orderLog = options.orderLog ?? env.FAKE_ACP_ORDER_LOG ?? null;
  const version = options.version ?? env.FAKE_ACP_VERSION ?? "1.5.28";
  const tier = options.tier ?? env.FAKE_ACP_TIER ?? "g1-pro-tier";
  const userSkills = options.userSkills ?? parseUserSkills(env);
  const supportsSystemPromptAppend =
    options.supportsSystemPromptAppend !== undefined
      ? Boolean(options.supportsSystemPromptAppend)
      : env.FAKE_ACP_DISABLE_SYSTEM_PROMPT_APPEND !== "1";

  const sessions = new Map();
  const ownedIds = new Set(); // sessions that this process has changed; the others are only a copy of the store
  const activeTurns = new Map(); // sessionId -> turn
  const childProcesses = new Map(); // sessionId -> ChildProcess[], may outlive a turn
  const pendingServerRequests = new Map(); // string id -> { pendingIds, resolve }
  const timers = new Set(); // everything that does not belong to a turn
  const errorCounts = {};
  let faults = readFaults(env);
  let nextServerReqId = 1;
  let nextCallSeq = 1;

  function loadStoreIntoMemory() {
    if (!storeFile) return;
    for (const id of [...sessions.keys()]) {
      if (!ownedIds.has(id)) sessions.delete(id);
    }
    for (const [id, data] of Object.entries(readStoreFile(storeFile))) {
      if (!ownedIds.has(id)) sessions.set(id, data);
    }
  }

  function persist(session) {
    ownedIds.add(session.sessionId);
    if (!storeFile) return;
    updateStoreFile(storeFile, (store) => {
      store[session.sessionId] = session;
    });
  }

  function findSession(sessionId) {
    loadStoreIntoMemory();
    const session = sessions.get(sessionId);
    if (!session) throw rpcError(-32002, `Session not found: ${sessionId}`);
    return session;
  }

  function modelCatalog() {
    return MODEL_CATALOG.filter((m) => !faults.remove_models?.includes(m.id));
  }

  function resetSettings(session) {
    const catalog = modelCatalog();
    const spec = catalog.find((m) => m.id === DEFAULT_MODEL) ?? catalog[0];
    session.model = spec.id;
    session.thought_level = spec.defaultEffort;
    session.mode = DEFAULT_MODE;
  }

  /** Run `fn` after `ms`; at once, in the same step, when `ms` is 0. Timers of a turn stop when it settles. */
  function after(ms, fn, owner = timers) {
    if (!(ms > 0)) {
      fn();
      return;
    }
    const timer = setTimeout(() => {
      owner.delete(timer);
      fn();
    }, ms);
    owner.add(timer);
  }

  function emitUpdate(emit, sessionId, update) {
    emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update }
    });
  }

  function emitText(emit, sessionId, text, messageId = "step-1") {
    emitUpdate(emit, sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId,
      content: { type: "text", text }
    });
  }

  function emitToolStatus(emit, sessionId, toolCallId, status) {
    emitUpdate(emit, sessionId, { sessionUpdate: "tool_call_update", toolCallId, status });
  }

  function emitCommands(emit, sessionId, times) {
    const availableCommands = [...CORE_BUILTIN_COMMANDS, ...userSkills];
    for (let i = 0; i < times; i += 1) {
      emitUpdate(emit, sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands
      });
    }
  }

  function emitContextUsage(emit, session) {
    emitUpdate(emit, session.sessionId, {
      sessionUpdate: "usage_update",
      used: session.contextUsed,
      size: 1048576
    });
  }

  function sendServerRequest(emit, pendingIds, method, params) {
    const id = String(nextServerReqId++);
    pendingIds.add(id);
    const answer = new Promise((resolve) => {
      pendingServerRequests.set(id, { pendingIds, resolve });
    });
    emit({ jsonrpc: "2.0", id, method, params });
    return answer;
  }

  /** Ask for permission. Resolves with "allow", "deny" or "cancel"; anything that is not an offered allow is a deny. */
  async function requestPermission(emit, { sessionId, pendingIds }, { toolCallId, name, kind, title, args, locations, content, customOptions, unknownShape }) {
    const offered = customOptions
      ? [
          { optionId: "grant_once_custom", name: "Grant Once", kind: "allow_once" },
          { optionId: "block_once_custom", name: "Block Once", kind: "reject_once" }
        ]
      : [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ];
    const params = unknownShape
      ? { sessionId, title, subject: { type: "something_new" }, options: offered }
      : {
          sessionId,
          toolCall: {
            sessionUpdate: "tool_call",
            toolCallId,
            name,
            args,
            status: "pending",
            kind,
            title,
            rawInput: { ...args },
            ...(locations ? { locations } : {}),
            ...(content ? { content } : {})
          },
          options: offered
        };
    const result = await sendServerRequest(emit, pendingIds, "session/request_permission", params);
    if (result?.outcome?.outcome === "cancelled") return "cancel";
    const chosen = offered.find((o) => o.optionId === result?.outcome?.optionId);
    return chosen?.kind === "allow_once" ? "allow" : "deny";
  }

  function settleTurn(emit, turn, stopReason, usage = makeTurnUsage()) {
    // A turn with an injected error plays to its end, and then waits for the error.
    if (turn.failsLater && stopReason === "end_turn") return;
    answerPrompt(emit, turn, { result: { stopReason, usage } });
  }

  function failTurnAfter(emit, turn, { after_ms, code, message }) {
    turn.failsLater = true;
    after(after_ms, () => answerPrompt(emit, turn, { error: { code, message } }), turn.timers);
  }

  function answerPrompt(emit, turn, answer) {
    if (turn.settled) return;
    turn.settled = true;
    for (const timer of turn.timers) clearTimeout(timer);
    turn.timers.clear();
    for (const reqId of turn.pendingIds) {
      pendingServerRequests.delete(reqId);
    }
    turn.pendingIds.clear();
    if (activeTurns.get(turn.sessionId) === turn) {
      activeTurns.delete(turn.sessionId);
    }
    emit({ jsonrpc: "2.0", id: turn.rpcId, ...answer });
  }

  /** The normal end of a turn: the answer, the new context size, then `end_turn`. */
  function finishTurn(emit, turn, text, contextTokens, usage) {
    const session = sessions.get(turn.sessionId);
    if (text !== null) emitText(emit, turn.sessionId, replyText(session, text, turn.resources));
    session.contextUsed += contextTokens;
    emitContextUsage(emit, session);
    persist(session);
    settleTurn(emit, turn, "end_turn", usage);
  }

  function replyText(session, baseText, resources) {
    let text = baseText;
    if (resources.length > 0) {
      const embedded = resources.map((r) => r.text ?? r.blob ?? "").join(",");
      text += ` | EMBEDDED:${embedded}`;
    }
    if (session.systemPromptAppend) {
      text += ` | SYS:${session.systemPromptAppend}`;
    }
    return text;
  }

  /** Report what happened to a tool call after its permission was answered. A denied one is shortly `in_progress` first. */
  function emitDecision(emit, sessionId, toolCallId, decision) {
    if (decision !== "cancel") emitToolStatus(emit, sessionId, toolCallId, "in_progress");
    emitToolStatus(emit, sessionId, toolCallId, decision === "allow" ? "completed" : "failed");
  }

  /** A denied last request ends the turn within 10 ms, without any text. */
  function endEmpty(emit, turn) {
    after(5, () => settleTurn(emit, turn, "end_turn", makeTurnUsage(600, 0)), turn.timers);
  }

  function spawnSleep(sessionId, seconds) {
    const child = spawn("sleep", [String(seconds)], { detached: true, stdio: "ignore", shell: false });
    child.unref();
    childProcesses.set(sessionId, [...(childProcesses.get(sessionId) ?? []), child]);
    if (env.FAKE_ACP_CHILD_PID_FILE) {
      fs.writeFileSync(env.FAKE_ACP_CHILD_PID_FILE, String(child.pid), "utf8");
    }
  }

  function stopSessionWork(emit, sessionId) {
    for (const child of childProcesses.get(sessionId) ?? []) {
      if (env.FAKE_ACP_LEAVE_CHILD === "1") continue;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    childProcesses.delete(sessionId);
    const turn = activeTurns.get(sessionId);
    if (!turn) return;
    if (turn.toolCallId) emitToolStatus(emit, sessionId, turn.toolCallId, "failed");
    settleTurn(emit, turn, "cancelled");
  }

  function createTurn(sessionId, rpcId, resources) {
    const turn = { sessionId, rpcId, resources, settled: false, failsLater: false, pendingIds: new Set(), timers: new Set(), toolCallId: null };
    activeTurns.set(sessionId, turn);
    return turn;
  }

  function steerTurn(emit, session, activeTurn, rpcId, promptText, resources, lateError) {
    if (activeTurn.pendingIds.size > 0) {
      throw rpcError(
        -32603,
        `Can't add this prompt to session ${session.sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`
      );
    }

    // Prompt #1 resolves as end_turn after about 5 ms. The command keeps running,
    // and prompt #2 gets its result in chunks with different message ids.
    for (const timer of activeTurn.timers) clearTimeout(timer);
    activeTurn.timers.clear();
    activeTurn.failsLater = false;
    after(5, () => settleTurn(emit, activeTurn, "end_turn", makeTurnUsage(400, 10)));
    const turn = createTurn(session.sessionId, rpcId, resources);
    turn.toolCallId = activeTurn.toolCallId;
    if (lateError) failTurnAfter(emit, turn, lateError);
    after(
      35,
      () => {
        if (turn.toolCallId) emitToolStatus(emit, session.sessionId, turn.toolCallId, "completed");
        emitText(emit, session.sessionId, "Command finished. ", "step-4");
        emitText(emit, session.sessionId, replyText(session, `Steered: ${promptText}`, resources), "step-6");
        finishTurn(emit, turn, null, 900, makeTurnUsage(1500, 210));
      },
      turn.timers
    );
  }

  function startPrompt(emit, rpcId, params, { delayMs, lateError }) {
    const session = findSession(params.sessionId);
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const promptText = blocks
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    const resources = blocks.filter((block) => block?.type === "resource" && block.resource).map((block) => block.resource);

    const activeTurn = activeTurns.get(session.sessionId);
    if (activeTurn) {
      if (delayMs > 0) after(delayMs, () => answerWith(emit, rpcId, () => startPrompt(emit, rpcId, params, { delayMs: 0, lateError })));
      else steerTurn(emit, session, activeTurn, rpcId, promptText, resources, lateError);
      return;
    }

    session.turns += 1;
    session.memory.push(promptText);
    if (!session.title && promptText.trim()) {
      session.title = promptText.trim().slice(0, 60);
    }
    session.updatedAt = new Date().toISOString();
    persist(session);

    // The turn exists from now on, so session/cancel also ends a delayed prompt.
    const turn = createTurn(session.sessionId, rpcId, resources);
    const play = () => {
      if (lateError) failTurnAfter(emit, turn, lateError);
      playPrompt(emit, session, turn, promptText);
    };
    after(delayMs, play, turn.timers);
  }

  function playPrompt(emit, session, turn, promptText) {
    const scenario = env.FAKE_ACP_SCENARIO || "";

    if (promptText.includes("[crash-kill]") || scenario === "crash-kill") {
      process.kill(process.pid, "SIGKILL");
      return;
    }
    if (promptText.includes("[crash]") || scenario === "crash") {
      process.stderr.write("fake-acp: simulated crash\n");
      process.exit(1);
    }

    const firstText = /\[say:([^\]]+)\]/.exec(promptText)?.[1];
    if (firstText) emitText(emit, session.sessionId, firstText);

    const permissionCwd = /\[perm-cwd:([^\]]+)\]/.exec(promptText)?.[1];
    const askForCommand = (command, extra = {}) =>
      requestPermission(emit, turn, {
        name: "run_command",
        kind: "execute",
        title: command,
        args: { CommandLine: command, ...(permissionCwd ? { Cwd: permissionCwd } : {}) },
        ...extra
      });

    if (promptText.includes("[concurrent-perms]") || scenario === "concurrent-permissions") {
      playConcurrentPermissions(emit, turn, askForCommand);
      return;
    }
    const subagents = /\[subagent-perms(?::(\d+))?(?::([^\]|]+)\|([^\]]+))?\]/.exec(promptText);
    if (subagents) {
      const [, gapMs = 50, first = "echo SUB_1", second = "echo SUB_2"] = subagents;
      playSubagentPermissions(emit, turn, askForCommand, Number(gapMs), { SUB_1: first, SUB_2: second });
      return;
    }
    if (promptText.includes("[sequential-perms]")) {
      playSequentialPermissions(emit, turn, askForCommand);
      return;
    }

    const permission = /\[perm(?:-custom-options)?(?::([^\]]+))?\]/.exec(promptText);
    const unknownShape = promptText.includes("[perm-unknown]");
    if (permission || unknownShape || scenario === "permission") {
      const command = permission?.[1] || "echo ACP_OK";
      playPermission(emit, turn, {
        ask: (toolCallId) => askForCommand(command, { toolCallId, unknownShape, customOptions: promptText.includes("[perm-custom-options") }),
        onAllow: () => `Executed: ${command}`
      });
      return;
    }

    const fileWrite = parseFileWrite(session, promptText, scenario);
    if (fileWrite) {
      playFileWrite(emit, turn, fileWrite);
      return;
    }

    if (promptText.includes("[elicit]") || promptText.includes("[question]") || scenario === "elicitation") {
      playElicitation(emit, turn);
      return;
    }

    const background = /\[bg-child(?::(\d+))?\]/.exec(promptText);
    if (background) {
      spawnSleep(session.sessionId, 600);
      playCommand(emit, turn, { title: "sleep 600 &", durationMs: Number(background[1] ?? 100), text: "Background command started" });
      return;
    }
    const slow = /\[slow(?::(\d+))?\]/.exec(promptText);
    if (slow || promptText.includes("[steer-target]") || scenario === "slow") {
      const durationMs = Number(slow?.[1] ?? env.FAKE_ACP_SLOW_MS ?? 5000);
      if (promptText.includes("[spawn-child]") || env.FAKE_ACP_SPAWN_CHILD === "1") spawnSleep(session.sessionId, 60);
      playCommand(emit, turn, { title: `sleep ${Math.ceil(durationMs / 1000)}`, durationMs, text: `Slow command finished: ${promptText}` });
      return;
    }

    if (/^\s*\/compact\b/i.test(promptText)) {
      finishTurn(emit, turn, null, -Math.ceil(session.contextUsed / 2), makeTurnUsage(200, 0));
      return;
    }

    const chunks = /\[chunks:(\d+)(?::(\d+))?\]/.exec(promptText);
    if (chunks) {
      playChunks(emit, turn, Number(chunks[1]), Number(chunks[2] ?? 100));
      return;
    }

    let answer = `OK: ${promptText}`;
    if (promptText.includes("[recall]")) answer = `RECALL: ${session.memory.slice(0, -1).join(" | ")}`;
    if (promptText.includes("[ls]")) answer += " a b c";
    emitUpdate(emit, session.sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking..." }
    });
    finishTurn(emit, turn, answer, 1024);

    const late = /\[late-perm:(\d+)\]/.exec(promptText);
    if (late) after(Number(late[1]), () => playLatePermission(emit, session.sessionId));
  }

  /** One request: allowed -> `onAllow()` gives the answer, denied -> empty end. */
  async function playPermission(emit, turn, { ask, onAllow }) {
    turn.toolCallId = `call_${nextCallSeq++}`;
    const decision = await ask(turn.toolCallId);
    if (turn.settled) return;
    emitDecision(emit, turn.sessionId, turn.toolCallId, decision);
    if (decision === "cancel") settleTurn(emit, turn, "cancelled");
    else if (decision === "deny") endEmpty(emit, turn);
    else finishTurn(emit, turn, onAllow(), 1000);
  }

  /** Two requests at once. The first deny ends the turn although the other request is open. */
  function playConcurrentPermissions(emit, turn, askForCommand) {
    let open = 2;
    for (const name of ["SUB_1", "SUB_2"]) {
      const toolCallId = `call_sub_${nextCallSeq++}`;
      askForCommand(`echo ${name}`, { toolCallId }).then((decision) => {
        if (turn.settled) return;
        emitDecision(emit, turn.sessionId, toolCallId, decision);
        open -= 1;
        if (decision === "cancel") settleTurn(emit, turn, "cancelled");
        else if (decision === "deny") endEmpty(emit, turn);
        else if (open === 0) finishTurn(emit, turn, "Concurrent commands allowed: SUB_1, SUB_2", 1200);
      });
    }
  }

  /** Two subagents that ask `gapMs` apart. A deny leaves the turn and the other request alone. */
  function playSubagentPermissions(emit, turn, askForCommand, gapMs, commands) {
    const outcomes = {};
    const ask = async (name) => {
      const toolCallId = `call_sub_${nextCallSeq++}`;
      const decision = await askForCommand(commands[name], { toolCallId });
      if (turn.settled) return;
      emitDecision(emit, turn.sessionId, toolCallId, decision);
      if (decision === "cancel") {
        settleTurn(emit, turn, "cancelled");
        return;
      }
      outcomes[name] = decision === "allow" ? "allowed" : "denied";
      if (outcomes.SUB_1 && outcomes.SUB_2) {
        finishTurn(emit, turn, `Subagents finished: SUB_1 ${outcomes.SUB_1}, SUB_2 ${outcomes.SUB_2}`, 1200);
      }
    };
    ask("SUB_1");
    after(gapMs, () => ask("SUB_2"), turn.timers);
  }

  /** Two commands from one step. The second request comes only after the first was answered. */
  async function playSequentialPermissions(emit, turn, askForCommand) {
    const outcomes = [];
    let decision;
    for (const name of ["SEQ_1", "SEQ_2"]) {
      const toolCallId = `call_seq_${nextCallSeq++}`;
      decision = await askForCommand(`echo ${name}`, { toolCallId });
      if (turn.settled) return;
      emitDecision(emit, turn.sessionId, toolCallId, decision);
      if (decision === "cancel") {
        settleTurn(emit, turn, "cancelled");
        return;
      }
      outcomes.push(`${name} ${decision === "allow" ? "allowed" : "denied"}`);
    }
    if (decision === "deny") endEmpty(emit, turn);
    else finishTurn(emit, turn, `Commands finished: ${outcomes.join(", ")}`, 1200);
  }

  async function playLatePermission(emit, sessionId) {
    const toolCallId = `call_late_${nextCallSeq++}`;
    const decision = await requestPermission(
      emit,
      { sessionId, pendingIds: new Set() },
      { toolCallId, name: "run_command", kind: "execute", title: "echo LATE", args: { CommandLine: "echo LATE" } }
    );
    emitDecision(emit, sessionId, toolCallId, decision);
  }

  /** What a prompt wants to write: the plan file, `[write:<path>]` or `[write-file:<path>]`; null for other prompts. */
  function parseFileWrite(session, promptText, scenario) {
    if (/^\s*\/plan\b/i.test(promptText) || promptText.includes("[plan-write]")) {
      const brainRoot = env.FAKE_ACP_BRAIN_ROOT || path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
      const target = path.join(brainRoot, session.sessionId, "implementation_plan.md");
      const silent = session.mode === "accept-edits" && version.localeCompare("1.5.29", "en", { numeric: true }) >= 0;
      const answer = `Plan written to ${target}. Review and reply to proceed.`;
      return { target, asks: !silent, newText: "# Implementation Plan\n", answer, silentAnswer: answer };
    }
    const write = /\[write:([^\]]+)\]/.exec(promptText);
    if (write) {
      const target = path.resolve(session.cwd, write[1]);
      const newText = `Written by fake-acp: ${promptText}\n`;
      const save = () => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, newText);
      };
      const answer = `Wrote ${target}`;
      return { target, asks: session.mode === "default" && fs.existsSync(target), newText, answer, silentAnswer: answer, save };
    }
    const writeFile = /\[write-file(?::([^\]]+))?\]/.exec(promptText);
    if (writeFile || scenario === "write-file") {
      const target = writeFile?.[1] || path.join(session.cwd, "a.txt");
      const silent = session.mode === "accept-edits" && isPathInsideDir(target, session.cwd);
      return { target, asks: !silent, newText: "updated\n", answer: `Wrote ${target}`, silentAnswer: `Wrote ${target} without prompt` };
    }
    return null;
  }

  function playFileWrite(emit, turn, { target, asks, newText, answer, silentAnswer, save = () => {} }) {
    const title = `Write ${path.basename(target)}`;
    const locations = [{ path: target }];
    if (asks) {
      playPermission(emit, turn, {
        ask: (toolCallId) =>
          requestPermission(emit, turn, {
            toolCallId,
            name: "write_file",
            kind: "edit",
            title,
            args: { Path: target },
            locations,
            content: [{ type: "diff", path: target, newText }]
          }),
        onAllow: () => {
          save();
          return answer;
        }
      });
      return;
    }
    save();
    emitUpdate(emit, turn.sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: `call_write_${nextCallSeq++}`,
      name: "write_file",
      kind: "edit",
      status: "completed",
      title,
      locations
    });
    finishTurn(emit, turn, silentAnswer, 800);
  }

  async function playElicitation(emit, turn) {
    const colors = { 1: "Red", 2: "Blue" };
    const pets = { 1: "Cat", 2: "Dog", 3: "Bird" };
    const choices = (map) => Object.entries(map).map(([value, title]) => ({ const: value, title }));
    const reply = await sendServerRequest(emit, turn.pendingIds, "elicitation/create", {
      sessionId: turn.sessionId,
      toolCallId: `call_elicit_${nextCallSeq++}`,
      mode: "form",
      message: "The agent has a question.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick a color", oneOf: choices(colors) },
          q1_other: { type: "string", title: "Other", description: "Custom color" },
          q2: { type: "array", title: "Pick pets", items: { anyOf: choices(pets) } },
          q2_other: { type: "string", title: "Other", description: "Custom pet" }
        }
      }
    });
    if (turn.settled) return;
    if (reply?.action === "cancel") {
      settleTurn(emit, turn, "cancelled");
      return;
    }
    if (reply?.action === "decline") {
      finishTurn(emit, turn, "You skipped the question; continuing cleanly.", 700);
      return;
    }
    const content = reply?.content ?? {};
    // Both q1 and q1_other are passed on when both are sent.
    const color = [colors[content.q1] ?? content.q1, content.q1_other].filter((v) => v !== undefined);
    const chosenPets = [...(content.q2 ?? []).map((v) => pets[v] ?? v), content.q2_other].filter((v) => v !== undefined);
    finishTurn(emit, turn, `Question 1: ${color.join(", ") || "none"}; Question 2: ${chosenPets.join(", ") || "none"}`, 950);
  }

  /** A command that runs without asking: the target for steer, cancel and timeout tests. */
  function playCommand(emit, turn, { title, durationMs, text }) {
    turn.toolCallId = `call_cmd_${nextCallSeq++}`;
    emitUpdate(emit, turn.sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: turn.toolCallId,
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      title
    });
    after(
      durationMs,
      () => {
        emitToolStatus(emit, turn.sessionId, turn.toolCallId, "completed");
        finishTurn(emit, turn, text, 1100);
      },
      turn.timers
    );
  }

  /** Stream `count` chunks in batches, so that a cancel can arrive in between. Each one starts with its number. */
  function playChunks(emit, turn, count, size) {
    let next = 0;
    const stream = () => {
      if (turn.settled) return;
      for (const end = Math.min(next + 200, count); next < end; next += 1) {
        emitText(emit, turn.sessionId, `${next} `.padEnd(size, "x").slice(0, size));
      }
      if (next < count) setImmediate(stream);
      else finishTurn(emit, turn, null, 1024);
    };
    stream();
  }

  function setConfigOption(session, configId, value) {
    const refuse = (valid) => rpcError(-32602, `Invalid ${configId} "${value}". Valid values: ${valid.join(", ") || "(none)"}`);
    const catalog = modelCatalog();
    if (configId === "model") {
      const spec = catalog.find((m) => m.id === value);
      if (!spec) throw refuse(catalog.map((m) => m.id));
      session.model = spec.id;
      if (!spec.efforts.includes(session.thought_level)) session.thought_level = spec.defaultEffort;
    } else if (configId === "thought_level") {
      const efforts = catalog.find((m) => m.id === session.model)?.efforts ?? [];
      if (!efforts.includes(value)) throw refuse(efforts);
      session.thought_level = value;
    } else if (configId === "mode") {
      if (!ALLOWED_MODES.some((m) => m.id === value)) throw refuse(ALLOWED_MODES.map((m) => m.id));
      session.mode = value;
    } else {
      throw rpcError(-32602, `Unknown configId "${configId}".`);
    }
  }

  function describeSession(session) {
    const catalog = modelCatalog();
    return {
      sessionId: session.sessionId,
      models: buildModelsBlock(session, catalog),
      modes: buildModesBlock(session),
      configOptions: buildConfigOptions(session, catalog)
    };
  }

  /** Each returns the result of the method or throws an rpcError. */
  const methods = {
    initialize() {
      const sessionCapabilities = { resume: {}, close: {}, list: {}, fork: {}, additionalDirectories: true };
      for (const name of faults.initialize?.omit ?? []) delete sessionCapabilities[name];
      return {
        protocolVersion: faults.initialize?.protocolVersion ?? 1,
        agentInfo: { name: "Antigravity ACP Server", version },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
          sessionCapabilities,
          _meta: {
            antigravity: {
              tier,
              systemPrompt: { append: supportsSystemPromptAppend },
              autoReview: true
            }
          }
        }
      };
    },

    "session/new"(params, emit) {
      const appendText = params._meta?.antigravity?.systemPrompt?.append;
      const session = {
        sessionId: randomUUID(),
        cwd: params.cwd || process.cwd(),
        additionalDirectories: params.additionalDirectories ?? [],
        systemPromptAppend: typeof appendText === "string" && appendText.length > 0 ? appendText : null,
        turns: 0,
        memory: [],
        title: null,
        updatedAt: new Date().toISOString(),
        contextUsed: 0
      };
      resetSettings(session);
      sessions.set(session.sessionId, session);
      persist(session);

      emitCommands(emit, session.sessionId, 3);
      emitContextUsage(emit, session);
      return {
        ...describeSession(session),
        _meta: {
          antigravity: {
            tier,
            additionalDirectories: session.additionalDirectories,
            systemPromptAppendApplied: Boolean(session.systemPromptAppend)
          }
        }
      };
    },

    // agy 1.5.29 does not say here that a conversation is missing. Only session/load does.
    "session/resume"(params, emit) {
      loadStoreIntoMemory();
      const session = sessions.get(params.sessionId);
      if (!session) throw rpcError(-32603, `Failed to read session ${params.sessionId}; retry, or load it with session/load`);
      resetSettings(session);
      if (params.cwd) session.cwd = params.cwd;
      session.additionalDirectories = params.additionalDirectories ?? [];
      persist(session);

      emitCommands(emit, session.sessionId, 1);
      emitContextUsage(emit, session);
      return { ...describeSession(session), _meta: { antigravity: { tier } } };
    },

    "session/load"(params) {
      return describeSession(findSession(params.sessionId));
    },

    "session/list"(params) {
      loadStoreIntoMemory();
      // Sessions without a turn are left out.
      const listed = [...sessions.values()].filter((s) => s.turns > 0 && (!params.cwd || s.cwd === params.cwd));
      return { sessions: listed.map(({ sessionId, cwd, title, updatedAt }) => ({ sessionId, cwd, title, updatedAt })) };
    },

    "session/close"(params, emit) {
      stopSessionWork(emit, params.sessionId);
      return {};
    },

    "session/set_config_option"(params, emit) {
      const session = findSession(params.sessionId);
      setConfigOption(session, params.configId, params.value);
      persist(session);
      emitCommands(emit, session.sessionId, 3);
      return { configOptions: buildConfigOptions(session, modelCatalog()) };
    }
  };

  /** Answer request `id` with what `run` returns or throws. `undefined` means that the answer comes later. */
  function answerWith(emit, id, run) {
    let result;
    try {
      result = run();
    } catch (error) {
      if (!error.rpc) throw error;
      emit({ jsonrpc: "2.0", id, error: error.rpc });
      return;
    }
    if (result !== undefined) emit({ jsonrpc: "2.0", id, result });
  }

  function handleMessage(msg, emit) {
    if (!msg || typeof msg !== "object") return;
    faults = readFaults(env);
    const { id, method, params = {} } = msg;
    const hasId = id !== undefined && id !== null;

    if (typeof method !== "string") {
      if (!hasId) return;
      const label = msg.result?.outcome?.outcome ?? msg.result?.action ?? "error";
      appendLogLine(orderLog, `response:${typeof id}:${id}:${label}`);
      // The key is a string, so an answer with a number as id finds nothing.
      const request = pendingServerRequests.get(id);
      if (!request) return;
      pendingServerRequests.delete(id);
      request.pendingIds.delete(id);
      request.resolve(msg.result);
      return;
    }

    if (!hasId) {
      if (method !== "session/cancel") return;
      appendLogLine(orderLog, "session/cancel");
      if (!faults.ignore_cancel) stopSessionWork(emit, params.sessionId);
      return;
    }

    if (faults.hang?.includes(method)) return;
    const delayMs = faults.delay_ms?.[method] ?? 0;
    const injected = takeInjectedError(faults, method, errorCounts, params.configId);
    const lateError = injected?.after_ms > 0 ? injected : null;
    const emitInjected = () => emit({ jsonrpc: "2.0", id, error: { code: injected.code, message: injected.message } });
    if (injected && !lateError) {
      after(delayMs, emitInjected);
    } else if (method === "session/prompt") {
      answerWith(emit, id, () => startPrompt(emit, id, params, { delayMs, lateError }));
    } else if (lateError) {
      after(delayMs, () => {
        methods[method](params, emit);
        after(lateError.after_ms, emitInjected);
      });
    } else if (Object.hasOwn(methods, method)) {
      after(delayMs, () => answerWith(emit, id, () => methods[method](params, emit)));
    } else {
      emit({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  function cleanup() {
    for (const turn of activeTurns.values()) {
      turn.settled = true;
      for (const timer of turn.timers) clearTimeout(timer);
    }
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    activeTurns.clear();
    pendingServerRequests.clear();
  }

  return {
    sessions,
    activeTurns,
    handleMessage,
    cleanup,
    get faults() {
      return faults;
    }
  };
}

function runAcpServer() {
  const env = process.env;
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});

  const state = createFakeAcpState({ env });
  const emit = (message) => {
    process.stdout.write(state.faults.raw_separators ? `${JSON.stringify(message)}\n` : toJsonLine(message));
  };
  const splitter = createLineSplitter((line) => {
    if (line.trim()) state.handleMessage(JSON.parse(line), emit);
  });

  process.stdin.on("data", splitter.push);
  process.stdin.on("error", () => {});
  process.stdin.on("close", () => {
    if (env.FAKE_ACP_IGNORE_EOF === "1" || readFaults(env).ignore_eof) {
      setTimeout(() => process.exit(0), MAX_LINGER_MS);
      return;
    }
    state.cleanup();
  });

  process.on("SIGTERM", () => {
    if (env.FAKE_ACP_IGNORE_SIGTERM === "1" || readFaults(env).ignore_sigterm) return;
    process.exit(0);
  });
}

/** Append one line per started process: what it was started with, and the names (never values) of its variables. */
function recordStart(argv, env) {
  if (!env.FAKE_ACP_RECORD_FILE) return;
  appendLogLine(
    env.FAKE_ACP_RECORD_FILE,
    JSON.stringify({
      argv,
      cwd: process.cwd(),
      env_keys: Object.keys(env).sort(),
      PATH: env.PATH ?? null,
      keyEnv: {
        GEMINI_API_KEY: "GEMINI_API_KEY" in env,
        GOOGLE_API_KEY: "GOOGLE_API_KEY" in env
      }
    })
  );
}

function takeInjectedCommandError(faults, name, env) {
  const countsFile = env.FAKE_ACP_FAULTS_FILE ? `${env.FAKE_ACP_FAULTS_FILE}.counts` : null;
  const counts = readStoreFile(countsFile);
  const error = takeInjectedError(faults, name, counts);
  if (countsFile && faults.error?.[name]) fs.writeFileSync(countsFile, JSON.stringify(counts));
  return error;
}

/** Run a command other than `acp`, with the faults for it. */
function runCommandWithFaults(name, env, run) {
  const faults = readFaults(env);
  if (faults.hang?.includes(name)) {
    setTimeout(() => {}, MAX_LINGER_MS);
    return;
  }
  const injected = takeInjectedCommandError(faults, name, env);
  setTimeout(() => {
    if (!injected) {
      run();
      return;
    }
    process.stderr.write(`${injected.stderr ?? ""}\n`);
    process.exitCode = injected.exit_code ?? 1;
  }, faults.delay_ms?.[name] ?? 0);
}

function printVersion(env) {
  if (env.FAKE_ACP_VERSION_FAIL === "1") {
    process.stderr.write("fake-acp: version check failed\n");
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`agy ${env.FAKE_ACP_VERSION || "1.5.28"}\n`);
}

function printUsage(env) {
  if (env.FAKE_ACP_USAGE_FAIL === "1") {
    process.stderr.write("Error: Please sign in to view account usage.\n");
    process.exitCode = 1;
    return;
  }
  const fromFile = env.FAKE_ACP_USAGE_FILE ? fs.readFileSync(env.FAKE_ACP_USAGE_FILE, "utf8").trim() : null;
  process.stdout.write(`${env.FAKE_ACP_USAGE_JSON || fromFile || JSON.stringify(defaultUsagePayload(env))}\n`);
}

function cleanConversation(id, env) {
  if (!id || id.startsWith("-")) {
    process.stderr.write("Error: missing conversation id\n");
    process.exitCode = 2;
    return;
  }
  if (env.FAKE_ACP_STORE_FILE && !readStoreFile(env.FAKE_ACP_STORE_FILE)[id]) {
    process.stderr.write(`Error: conversation "${id}" not found\n`);
    process.exitCode = 1;
    return;
  }
  appendLogLine(env.FAKE_ACP_CLEANED_LOG, id);
  if (env.FAKE_ACP_STORE_FILE) {
    updateStoreFile(env.FAKE_ACP_STORE_FILE, (store) => {
      delete store[id];
    });
  }
  process.stdout.write(`Cleaned ${id}\n`);
}

function runCli() {
  const argv = process.argv.slice(2);
  const env = process.env;
  recordStart(argv, env);

  if (argv[0] === "--version") {
    runCommandWithFaults("--version", env, () => printVersion(env));
  } else if (argv[0] === "usage") {
    runCommandWithFaults("usage", env, () => printUsage(env));
  } else if (argv[0] === "conversations" && argv[1] === "clean") {
    runCommandWithFaults("conversations clean", env, () => cleanConversation(argv.at(-1), env));
  } else if (argv[0] === "acp") {
    runAcpServer();
  } else {
    process.stderr.write(`fake-acp: unsupported subcommand: ${argv.join(" ")}\n`);
    process.exitCode = 2;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(import.meta.filename) === fs.realpathSync.native(process.argv[1]);
  } catch {
    return path.resolve(import.meta.filename) === path.resolve(process.argv[1]);
  }
}

if (isDirectRun()) {
  runCli();
}
