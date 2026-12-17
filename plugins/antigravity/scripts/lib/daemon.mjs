// SPDX-License-Identifier: MIT
//
// The background process that owns all sessions: the four verbs run, reply, cancel
// and status, the turns they start, and the Unix socket (docs/contracts.md §3, §5.4).
//
// A session has at most one turn, in `runtime.turn`. `turn.cancelled` is its token:
// whoever sets it ends the turn, and everyone else looks at it after every wait.
// sendPrompt() is the only place that sends a prompt, endTurn() the only one that
// ends a turn, and describeSession() the only one that builds a result.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { createAcpClient } from "./acp-client.mjs";
import { buildPermissionCancelledResponse, buildPermissionResponse } from "./acp-permissions.mjs";
import { createCapabilityStore, formatUsageTelemetry, loadCapabilitySnapshot, saveCapabilitySnapshot } from "./capabilities.mjs";
import { findWriteHolders, resolveCanonicalCheckout } from "./checkouts.mjs";
import { SOCKET_PROTOCOL } from "./daemon-client.mjs";
import { invalidParams, parseCancelParams, parseReplyParams, parseRunParams, parseStatusParams } from "./daemon-params.mjs";
import {
  INTERRUPTED_TEXT,
  invalidState,
  sessionWarnings,
  toDeniedAction,
  toPermissionItem,
  toQuestionItem,
  toSessionSummary,
  wasInterrupted
} from "./daemon-results.mjs";
import { createCountdown, settlesWithin, startLimitTimer } from "./daemon-timing.mjs";
import { normalizeElicitationRequest, translateElicitationReply } from "./elicitation.mjs";
import { createBridgeError, serializeError } from "./errors.mjs";
import { CANCEL_SETTLE_MS, DEFAULT_IDLE_TTL_SECONDS, applySettings, canWake, createLifecycleManager } from "./lifecycle.mjs";
import { createLineSplitter, toJsonLine } from "./ndjson.mjs";
import {
  DEFAULT_MODE,
  checkHeavyWorkflowGate,
  classifyTurnOutcome,
  evaluateLayer1Permission,
  formatRequestId,
  recordSessionAllow,
  validateMode
} from "./permissions.mjs";
import { checkQuotaFloor, cleanEmptyConversation, compareVersions, createQuotaReader, runPreflight } from "./preflight.mjs";
import { processStartTime, processState } from "./process.mjs";
import { fitResult } from "./results.mjs";
import * as sessionState from "./session-state.mjs";

export { callDaemonRpc, connectOrSpawnDaemon, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from "./daemon-client.mjs";
export { ACTIVE_TURN_STATUSES, SESSION_STATUSES } from "./session-state.mjs";

export const PENDING_COALESCE_MS = 300;
export const SETTLE_MS = 200;
export const STATUS_SESSION_LIMIT = 20;
export const STARTUP_TIMEOUT_SECONDS = 60;
export const UNATTENDED_TTL = 900;
export const DEFAULT_MAX_TURN_SECONDS = 1800;

const HOUSEKEEPING_INTERVAL_MS = 60_000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How long a daemon that stops waits for `agy conversations clean`, and for its last answers. */
const STOP_CLEAN_WAIT_MS = 3_000;
const STOP_ANSWER_WAIT_MS = 1_000;
const TITLE_CHARS = 80;

const VERBS = new Set(["run", "reply", "cancel", "status"]);
const CANCEL_REASONS = new Set(["cancel", "unattended", "max_turn"]);
const LIMIT_REASONS = new Set(["unattended", "max_turn"]);
const CONTINUABLE_STATUSES = ["idle", "denied_turn_ended", "cancelled", "sleeping", "error"];
const PERMISSION_DECISIONS = ["allow", "deny", "cancel"];
const ALLOW_SCOPES = ["once", "session"];
const NOTHING_STOPPED = Object.freeze({ stoppedCommands: [], sweptPids: [] });

const now = () => new Date().toISOString();
const log = (text) => process.stderr.write(`antigravity-daemon: ${text}\n`);

/** Thrown inside a start or a steer whose turn was cancelled. Never leaves the daemon. */
const turnCancelled = () => createBridgeError("TURN_CANCELLED", "The turn was cancelled.");

const childExited = ({ code = null, signal = null } = {}) =>
  createBridgeError("ACP_ERROR", `agy exited unexpectedly (code ${code}, signal ${signal}).`, { exit_code: code, signal });

/** One client connection. `calls` remembers each run and reply, for `cancel` with `call_id`. */
const createConnection = (send = () => {}) => ({ send, calls: new Map(), closed: Promise.withResolvers() });

export function createDaemon({
  env = process.env,
  agyBin,
  bridgeVersion = sessionState.readBridgeVersion(),
  startup_timeout: startupTimeout = STARTUP_TIMEOUT_SECONDS,
  unattended_ttl: unattendedTtl = UNATTENDED_TTL,
  maxTurnSeconds = DEFAULT_MAX_TURN_SECONDS,
  idleTtlSeconds = DEFAULT_IDLE_TTL_SECONDS,
  coalesceMs = PENDING_COALESCE_MS,
  settleMs = SETTLE_MS,
  cancelSettleMs = CANCEL_SETTLE_MS,
  closeGraceMs,
  trackerIntervalMs,
  housekeepingIntervalMs = HOUSEKEEPING_INTERVAL_MS,
  brainRoots,
  onStopped = () => {},
  deps = {}
} = {}) {
  const createClient = deps.createClient ?? createAcpClient;
  const preflight = { runPreflight, createQuotaReader, checkQuotaFloor, cleanEmptyConversation, ...deps.preflight };
  const checkouts = { resolveCanonicalCheckout, findWriteHolders, ...deps.checkouts };
  const stateOps = { ...sessionState, ...deps.state };
  const processOps = { processStartTime, processState, ...deps.processOps };

  const startedAt = now();
  const ownStart = processOps.processStartTime(process.pid);
  const stateRoot = stateOps.resolveStateRoot(env);
  const quotaReader = preflight.createQuotaReader({ stateRoot });
  const daemonCapabilities = createCapabilityStore(loadCapabilitySnapshot(stateRoot));

  const sessions = new Map(); // session_id -> runtime
  const unplacedRuns = new Set(); // calls of new sessions whose folders are being looked up
  const backgroundWork = new Set(); // start tasks and cleanups that a stop waits for
  const openAnswers = new Set();
  const openSockets = new Set();

  let lastLaunch = null; // { env, agyBin } of the last run
  let upgradePending = false;
  let stopping = false;
  let stopped = null;
  let paths = null;
  let server = null;
  let socketIno = null;
  let housekeepingTimer = null;
  let prunedAt = 0;

  const lifecycle =
    deps.lifecycle ??
    createLifecycleManager({
      env,
      createClient,
      stateStore: { ...stateOps, updateSessionState: updateState },
      processOps: deps.processOps,
      trackerIntervalMs,
      closeGraceMs,
      defaultIdleTtlSeconds: idleTtlSeconds,
      onChildExit,
      onHibernate,
      canSleep: (sessionId) => !sessions.get(sessionId)?.turn && !sessions.get(sessionId)?.requests.size
    });

  // ---- Sessions and their files ----

  /** The only place that writes state.json. `closed` is final. */
  function updateState(sessionId, change) {
    const runtime = sessions.get(sessionId);
    const guarded = (current) => {
      const next = change(current);
      return next && current.status === "closed" ? { ...next, status: "closed", closed_at: current.closed_at } : next;
    };
    try {
      const next = stateOps.updateSessionState(sessionId, guarded, { env });
      if (runtime) runtime.state = next;
      return next;
    } catch (error) {
      if (!runtime) return null;
      log(`state.json of session ${sessionId} was not written: ${error.message}`);
      runtime.state = guarded(structuredClone(runtime.state)) ?? runtime.state;
      return runtime.state;
    }
  }

  const save = (runtime, patch) =>
    updateState(runtime.id, (state) => ({ ...state, ...patch, usage: runtime.usage, last_cursor: runtime.lastCursor }));

  function recordEvent(runtime, type, data) {
    try {
      const entry = stateOps.appendSessionEvent(runtime.id, { type, data }, { env });
      runtime.lastCursor = entry.seq;
      if (type !== "thought") runtime.entries.push(entry);
    } catch (error) {
      log(`an event of session ${runtime.id} was not written: ${error.message}`);
    }
  }

  function setStatus(runtime, status, patch = {}) {
    const previous = runtime.state.status;
    save(runtime, { ...patch, status });
    if (runtime.state.status !== previous) recordEvent(runtime, "status", { status: runtime.state.status });
  }

  /** A capability store for one session whose updates also reach the store of the daemon. */
  function createSharedCapabilities() {
    const own = createCapabilityStore();
    const both = (name) => (...args) => {
      own[name](...args);
      daemonCapabilities[name](...args);
    };
    return {
      ...own,
      updateFromSessionResult: both("updateFromSessionResult"),
      updateConfigOptions: both("updateConfigOptions"),
      updateAvailableCommands: both("updateAvailableCommands")
    };
  }

  function createRuntime(state) {
    return {
      id: state.session_id,
      state,
      turn: null,
      startTask: null, // of the latest turn
      isFinishingStart: false, // a cancelled start waits for session/new and closes the child itself
      closing: null, // set by cancel with close: true
      isDeleted: false,
      capabilities: createSharedCapabilities(),
      usage: state.usage,
      entries: [], // events and text after entriesFrom, without thoughts
      entriesFrom: state.turn_start_cursor ?? 0,
      lastCursor: state.last_cursor,
      homeDir: null, // HOME of the child
      agyUntested: false,
      quotaUnreadable: false, // for the last prompt
      notices: [], // warnings that stay until the next prompt is accepted
      updateCount: 0,
      requests: new Map(), // request_id -> { kind, item, parsed | normalized }
      answeredIds: new Set(), // of the current child
      groupTimer: null,
      waiters: new Set(),
      contacts: 0,
      unattendedTimer: null
    };
  }

  function findRuntime(sessionId) {
    const known = sessions.get(sessionId);
    if (known) return known;
    const state = stateOps.readSessionState(sessionId, { env });
    if (!state) throw createBridgeError("SESSION_NOT_FOUND", `Session ${sessionId} does not exist.`, { session_id: sessionId });
    const runtime = createRuntime(state);
    const { events, lastCursor } = stateOps.readSessionEvents(sessionId, { sinceCursor: runtime.entriesFrom, env });
    runtime.entries = events.filter(({ type }) => type !== "thought");
    runtime.lastCursor = Math.max(runtime.lastCursor, lastCursor);
    sessions.set(sessionId, runtime);
    return runtime;
  }

  function isStored(sessionId) {
    if (sessions.has(sessionId)) return true;
    try {
      return stateOps.readSessionState(sessionId, { env }) !== null;
    } catch {
      return false; // not a valid id
    }
  }

  function deleteSession(runtime) {
    runtime.isDeleted = true;
    sessions.delete(runtime.id);
    const folder = stateOps.sessionDir(runtime.id, env);
    try {
      // Without its state the session is gone, also when the folder itself cannot be deleted.
      fs.rmSync(path.join(folder, "state.json"), { force: true });
      fs.rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      log(`the folder of session ${runtime.id} was not deleted: ${error.message}`);
    }
  }

  const activeClient = (runtime) => lifecycle.getActiveChild(runtime.id)?.client ?? null;

  const waitingStatus = (runtime) =>
    [...runtime.requests.values()].some(({ kind }) => kind === "permission") ? "waiting_permission" : "waiting_question";

  /** The status that callers see: a request outside a turn is shown, but not saved. */
  const shownStatus = (runtime) => (!runtime.turn && runtime.requests.size > 0 ? waitingStatus(runtime) : runtime.state.status);

  const stateError = (runtime, reason, expected) =>
    invalidState(
      {
        sessionId: runtime.id,
        status: shownStatus(runtime),
        pendingIds: [...runtime.requests.keys()],
        unattendedMinutes: Math.round(unattendedTtl / 60)
      },
      reason,
      expected
    );

  // ---- Write lock and quota ----

  function listWriteHolders(roots, exceptId = null) {
    const holders = [...sessions.values()]
      .filter(({ turn }) => turn)
      .map(({ id, state, turn }) => ({
        session_id: id,
        turn_active: true,
        mode: turn.mode,
        checkout_roots: state.checkout_roots,
        acquired_at: turn.started_at
      }));
    return checkouts.findWriteHolders(holders, roots, exceptId);
  }

  function checkWriteLock({ roots, mode, force, exceptId = null }) {
    if (mode !== "accept-edits" || force) return;
    const holders = listWriteHolders(roots, exceptId);
    if (holders.length === 0) return;
    const [{ checkout_root, session_id }] = holders;
    throw createBridgeError("WRITE_LEASE_CONFLICT", `Session ${session_id} has an active write turn in ${checkout_root}.`, {
      checkout_root,
      holder_session_id: session_id,
      holders
    });
  }

  /** Throws when the quota of `model` is empty or nobody is signed in. Resolves with whether it could be read. */
  async function checkQuota(runtime, launch, model) {
    const availableModels = runtime.capabilities.getSnapshot().models ?? daemonCapabilities.getSnapshot().models ?? [];
    const { usage, known, error } = await quotaReader.get({ ...launch, model, availableModels });
    if (error) throw createBridgeError(error.code, error.message, error.details);
    if (!known) return false;
    const floor = preflight.checkQuotaFloor(usage, model, availableModels);
    if (!floor.ok) throw createBridgeError(floor.code, floor.error, floor.details);
    return true;
  }

  // ---- Waiting calls and contact ----

  function wakeWaiters(runtime) {
    for (const waiter of runtime.waiters) waiter.wake();
  }

  function reportProgress(runtime, message) {
    for (const waiter of runtime.waiters) waiter.onProgress?.(message);
  }

  /**
   * Wait until the turn of the call ends, requests are open, its time is up, its
   * connection closes, or one of `others` settles.
   */
  async function waitForNews(runtime, call, others = []) {
    if (!call.turn || runtime.turn !== call.turn) return;
    const news = Promise.withResolvers();
    const waiter = { wake: news.resolve, onProgress: call.onProgress };
    runtime.waiters.add(waiter);
    await settlesWithin(Promise.race([news.promise, call.connection.closed.promise, ...others]), call.deadline - Date.now());
    runtime.waiters.delete(waiter);
  }

  /** Do the work of a run or reply. While it waits, the session is attended. */
  async function inContact(runtime, work) {
    runtime.contacts += 1;
    clearTimeout(runtime.unattendedTimer);
    try {
      return await work();
    } finally {
      runtime.contacts -= 1;
      watchUnattended(runtime);
    }
  }

  /** Start the unattended limit from zero, when there is something that nobody attends to. */
  function watchUnattended(runtime) {
    clearTimeout(runtime.unattendedTimer);
    if (runtime.contacts > 0 || (!runtime.turn && runtime.requests.size === 0)) return;
    runtime.unattendedTimer = startLimitTimer(unattendedTtl * 1000, () => {
      if (runtime.turn) cancelTurn(runtime, "unattended");
      else cancelOpenRequests(runtime);
    });
  }

  // ---- The turn ----

  function openTurn(runtime, { kind, mode, maxSeconds }) {
    const turn = {
      kind,
      mode,
      started_at: now(),
      cancelled: null,
      returned: false,
      step: null,
      prompt_ids: [],
      max_turn_seconds: maxSeconds,
      earlierStatus: runtime.state.status,
      isRunning: false, // its first prompt was sent
      failure: null, // the error of a start that failed
      keptResult: null, // of an older prompt that a steer replaced
      hasTextAfterDeny: false,
      commands: new Map(), // tool_call_id -> { kind, isDenied, isRunning }
      interrupted: Promise.withResolvers(), // rejects when waiting on makes no sense any more
      ended: Promise.withResolvers(),
      ending: null, // what the one who set the token does
      task: null
    };
    turn.interrupted.promise.catch(() => {});
    turn.startClock = createCountdown(startupTimeout * 1000, () => onStartupTimeout(runtime, turn));
    turn.runClock = createCountdown(maxSeconds * 1000, () => {
      if (runtime.turn === turn) cancelTurn(runtime, "max_turn");
    });
    const check = () => {
      if (turn.cancelled) throw turnCancelled();
    };
    turn.control = {
      check,
      step(name) {
        check();
        turn.step = name;
      },
      remainingMs: () => turn.startClock.remainingMs()
    };
    runtime.turn = turn;
    return turn;
  }

  /** The only place that ends a turn. Without a `patch` its session is deleted. */
  function endTurn(runtime, turn, patch) {
    if (runtime.turn !== turn) return;
    turn.startClock.pause();
    turn.runClock.pause();
    runtime.turn = null;
    const idle = { idleTtlSeconds: runtime.state.idle_ttl_seconds };
    if (turn.isRunning || !activeClient(runtime)) dropRequests(runtime);
    if (turn.isRunning) {
      lifecycle.markTurnEnded(runtime.id, idle);
      saveCapabilities();
    }
    if (patch) setStatus(runtime, patch.status, patch);
    else deleteSession(runtime);
    if (!turn.isRunning && turn.kind !== "new") lifecycle.resumeIdleTimer(runtime.id, idle);
    turn.ended.resolve();
    wakeWaiters(runtime);
    watchUnattended(runtime);
  }

  function saveCapabilities() {
    try {
      saveCapabilitySnapshot(stateRoot, daemonCapabilities.exportSnapshot());
    } catch (error) {
      log(`cache/capabilities.json was not written: ${error.message}`);
    }
  }

  // ---- Starting a turn ----

  function launchTurn(runtime, turn, request) {
    turn.task = startTurn(runtime, turn, request, runtime.startTask);
    runtime.startTask = turn.task;
    trackWork(turn.task);
  }

  function trackWork(work) {
    backgroundWork.add(work);
    work.finally(() => backgroundWork.delete(work));
  }

  /** Runs as a task of the daemon, not inside the wait of a call. Never rejects. */
  async function startTurn(runtime, turn, request, previousStart) {
    const { control } = turn;
    try {
      if (turn.kind === null) {
        await previousStart;
        let wasLeaving = await lifecycle.awaitHibernation(runtime.id);
        if (activeClient(runtime)?.alive === false) {
          // It has exited, and its exit is not reported yet.
          await lifecycle.closeSessionChild(runtime.id);
          wasLeaving = true;
        }
        control.check();
        if (wasLeaving) turn.earlierStatus = "sleeping";
        turn.kind = activeClient(runtime) ? "warm" : "wake";
      }
      turn.startClock.run();
      if (turn.kind !== "warm") {
        await checkAgy(runtime, turn, request.launch);
        const model = request.model ?? runtime.state.desired_config.model;
        if (model) await checkStartQuota(runtime, turn, request.launch, model);
      }
      if (turn.kind === "new") await openConversation(runtime, turn, request);
      else if (turn.kind === "wake") await wakeChild(runtime, turn, request);
      else await changeSettings(runtime, turn, request);
      turn.step = null;
      await checkStartQuota(runtime, turn, request.launch, runtime.state.desired_config.model);
      sendFirstPrompt(runtime, turn, request);
    } catch (error) {
      turn.startClock.pause(); // the cleanup has its own limits, and the clock must not replace the token meanwhile
      await endFailedStart(runtime, turn, request, error);
    }
  }

  /** Wait for something that may be left alone when the turn is cancelled or the child exits. */
  async function unlessInterrupted(turn, work) {
    const result = await Promise.race([work, turn.interrupted.promise]);
    turn.control.check();
    return result;
  }

  async function checkAgy(runtime, turn, launch) {
    turn.control.step("version_check");
    const { cwd } = runtime.state;
    const checks = await unlessInterrupted(turn, Promise.resolve(preflight.runPreflight({ ...launch, cwd })));
    if (!checks.ok) throw createBridgeError(checks.code, checks.error, checks.details);
    runtime.agyUntested = checks.agy?.untested === true;
    runtime.homeDir = launch.env.HOME || os.homedir();
  }

  /** The startup limit stands still meanwhile: a quota read has its own. */
  async function checkStartQuota(runtime, turn, launch, model) {
    turn.startClock.pause();
    const isKnown = await unlessInterrupted(turn, checkQuota(runtime, launch, model));
    if (!isKnown) runtime.quotaUnreadable = true;
    turn.startClock.run();
  }

  async function openConversation(runtime, turn, request) {
    const { control } = turn;
    const { cwd, additional_directories: additionalDirectories } = runtime.state;
    const client = createClient({ ...request.launch, cwd, clientInfo: { version: bridgeVersion } });
    const registered = lifecycle.registerActiveChild(runtime.id, { client, idleTtlSeconds: runtime.state.idle_ttl_seconds });
    listenTo(runtime, client);
    await registered;

    control.step("initialize");
    await client.initialize({ timeoutMs: control.remainingMs() });
    control.step("session/new");
    const { systemPromptAppend } = request;
    const created = await client.sessionNew({ cwd, additionalDirectories, systemPromptAppend }, { timeoutMs: control.remainingMs() });
    request.conversationId = created.sessionId; // also when the turn was cancelled: it has to be deleted
    control.check();
    lifecycle.setConversationId(runtime.id, created.sessionId);
    const canAppend = client.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
    save(runtime, { conversation_id: created.sessionId, system_prompt_append_set: Boolean(systemPromptAppend) && canAppend });
    if (systemPromptAppend && !canAppend) {
      runtime.notices.push("system_prompt_append_unsupported: agy does not offer system_prompt_append. The session runs without it.");
    }
    runtime.capabilities.updateFromSessionResult(created, { agyVersion: client.agentInfo?.version });

    control.step("settings");
    const { config } = await applySettings(client, created.sessionId, {
      requested: requestedSettings(request),
      saved: { mode: DEFAULT_MODE },
      capabilities: runtime.capabilities,
      control
    });
    saveConfig(runtime, config);
    saveCapabilities();
  }

  async function wakeChild(runtime, turn, request) {
    const { state } = runtime;
    const { client, config, earlyUpdates } = await lifecycle.wakeSession(runtime.id, {
      conversationId: state.conversation_id,
      cwd: state.cwd,
      additionalDirectories: state.additional_directories,
      requested: requestedSettings(request),
      saved: state.desired_config,
      capabilities: runtime.capabilities,
      ...request.launch,
      clientInfo: { version: bridgeVersion },
      idleTtlSeconds: state.idle_ttl_seconds,
      control: turn.control
    });
    listenTo(runtime, client);
    // The settings in early updates are the ones that agy had before they were restored.
    for (const { update } of earlyUpdates) if (update?.sessionUpdate !== "config_option_update") onUpdate(runtime, update);
    turn.control.check();
    saveConfig(runtime, config);
    saveCapabilities();
  }

  async function changeSettings(runtime, turn, request) {
    turn.control.step("settings");
    await applySettings(activeClient(runtime), runtime.state.conversation_id, {
      requested: requestedSettings(request),
      capabilities: runtime.capabilities,
      control: turn.control,
      onApplied: (config) => saveConfig(runtime, config)
    });
  }

  const requestedSettings = ({ model, thoughtLevel, requestedMode }) => ({ model, thought_level: thoughtLevel, mode: requestedMode });

  /** Save the settings that agy uses. */
  function saveConfig(runtime, config) {
    const known = runtime.state.desired_config;
    const next = { ...config, model: config.model ?? known.model, mode: config.mode ?? known.mode };
    save(runtime, { desired_config: next });
    recordEvent(runtime, "config", { config: next });
  }

  /** The last look at the token and the write of the prompt are one step, without a wait in between. */
  function sendFirstPrompt(runtime, turn, request) {
    turn.control.check();
    if (!activeClient(runtime)?.alive) throw childExited();
    if (runtime.requests.size > 0) throw stateError(runtime, "requests_open", CONTINUABLE_STATUSES);
    turn.startClock.pause();
    runtime.entries = [];
    runtime.entriesFrom = runtime.lastCursor;
    runtime.usage = { ...runtime.usage, turn: null };
    setStatus(runtime, "running", {
      prompt_sent: true,
      turn_start_cursor: runtime.lastCursor,
      end_reason: null,
      last_error: null,
      stop_reason: null,
      denied_actions: [],
      steer_not_sent: null,
      title: runtime.state.title ?? request.prompt.trim().slice(0, TITLE_CHARS),
      active_plan: runtime.state.active_plan || request.isPlan || turn.mode === "plan"
    });
    turn.isRunning = true;
    lifecycle.markTurnStarted(runtime.id);
    turn.runClock.run();
    sendPrompt(runtime, turn, request);
  }

  /** The only place that sends a prompt. The line is written before this returns. */
  function sendPrompt(runtime, turn, { prompt: text, embeddedContext }, steer = null) {
    const sent = activeClient(runtime).prompt(runtime.state.conversation_id, { text, embeddedContext });
    sent.catch(() => {}); // `promise` reports the same failure
    const prompt = { id: sent.rpcId, steer, sentAt: Date.now(), updatesBefore: runtime.updateCount };
    turn.prompt_ids.push(prompt.id);
    (sent.promise ?? sent).then(
      (result) => onPromptEnd(runtime, turn, prompt, { result }),
      (error) => onPromptEnd(runtime, turn, prompt, { error })
    );
  }

  // ---- A start that fails or is cancelled ----

  function onStartupTimeout(runtime, turn) {
    if (turn.cancelled || runtime.turn !== turn) return;
    turn.cancelled = "startup_timeout";
    turn.interrupted.reject(turnCancelled());
    lifecycle.closeSessionChild(runtime.id, { sendSessionClose: false }); // ends the open request
  }

  /**
   * Clean up after a start that did not send its prompt. The session changes only when
   * nobody else has taken over the turn: after a cancel, the next turn may already be there.
   */
  async function endFailedStart(runtime, turn, request, cause) {
    const isTimeout = turn.cancelled === "startup_timeout" || cause.code === "ACP_TIMEOUT";
    const error = isTimeout ? startupTimeoutError(turn) : cause;
    const token = turn.cancelled;
    const keepsChild = turn.kind === "warm" && !isTimeout && activeClient(runtime)?.alive === true;

    if (turn.kind !== null && !keepsChild) await lifecycle.closeSessionChild(runtime.id, { sendSessionClose: !isTimeout });
    if (turn.kind === "new") await deleteConversation(request, turn);
    if (turn.cancelled !== token || (token !== null && token !== "startup_timeout")) return;

    turn.failure = error;
    if (turn.kind === "new" && !turn.returned) {
      endTurn(runtime, turn, null);
      return;
    }
    const lastError = serializeError(error, { sessionId: runtime.id });
    recordEvent(runtime, "error", lastError);
    if (turn.kind === "new") endTurn(runtime, turn, { status: "error", conversation_id: null, last_error: lastError });
    else endTurn(runtime, turn, { status: turn.kind === "warm" && !keepsChild ? "sleeping" : turn.earlierStatus, last_error: lastError });
  }

  function startupTimeoutError({ step }) {
    return createBridgeError("STARTUP_TIMEOUT", `agy did not finish the step ${step} within ${startupTimeout} seconds.`, {
      step,
      timeout_seconds: startupTimeout
    });
  }

  /** Delete the conversation of a new session that never got a prompt. */
  async function deleteConversation({ conversationId, launch }, turn) {
    if (!conversationId) {
      if (turn.step === "session/new") log("session/new was given up. An empty agy conversation may be left.");
      return;
    }
    const { ok, error } = await preflight.cleanEmptyConversation(conversationId, launch);
    if (!ok) log(`the empty conversation ${conversationId} was not deleted: ${error}`);
  }

  // ---- Cancel ----

  /** Set the token and end the turn. A second call joins the first. */
  function cancelTurn(runtime, reason) {
    const { turn } = runtime;
    if (turn.cancelled === null || turn.cancelled === "startup_timeout") {
      turn.cancelled = reason;
      turn.interrupted.reject(turnCancelled());
      turn.ending = turn.isRunning ? cancelPrompt(runtime, turn) : cancelStart(runtime, turn);
    }
    return turn.ending;
  }

  function cancelledState(runtime, turn, result = null) {
    const end_reason = LIMIT_REASONS.has(turn.cancelled) ? turn.cancelled : null;
    if (turn.isRunning) return { status: "cancelled", end_reason, stop_reason: result?.stopReason ?? null };
    if (turn.kind === "new") return { status: "cancelled", end_reason, conversation_id: null };
    // Without a child it was waking, or still going to sleep.
    return turn.kind === "warm" || activeClient(runtime) ? { status: "cancelled", end_reason } : { status: "sleeping" };
  }

  async function cancelStart(runtime, turn) {
    let stoppedWork = NOTHING_STOPPED;
    if (turn.kind === null) await lifecycle.awaitHibernation(runtime.id);
    else if (turn.kind === "warm") stoppedWork = await finishSettings(runtime, turn);
    else if (turn.step === "session/new") giveTimeToAnswer(runtime, turn);
    else stoppedWork = await lifecycle.closeSessionChild(runtime.id);
    cancelOpenRequests(runtime);
    endTurn(runtime, turn, cancelledState(runtime, turn));
    return stoppedWork;
  }

  /** Wait for the answer to an open settings change, so that the saved settings are the real ones. */
  async function finishSettings(runtime, turn) {
    if (turn.step !== "settings" || (await settlesWithin(turn.task, cancelSettleMs))) return NOTHING_STOPPED;
    return lifecycle.closeSessionChild(runtime.id, { sendSessionClose: false });
  }

  /** Only the answer to session/new names the conversation that has to be deleted. */
  function giveTimeToAnswer(runtime, turn) {
    runtime.isFinishingStart = true;
    const timer = setTimeout(() => lifecycle.closeSessionChild(runtime.id, { sendSessionClose: false }), cancelSettleMs);
    turn.task.finally(() => {
      clearTimeout(timer);
      runtime.isFinishingStart = false;
    });
  }

  async function cancelPrompt(runtime, turn) {
    const client = activeClient(runtime);
    const requests = [...runtime.requests.values()];
    dropRequests(runtime);
    turn.runClock.pause();
    setStatus(runtime, "cancelling");
    // agy must get session/cancel before the answers. The limit below also covers this write.
    client?.cancel(runtime.state.conversation_id).then(() => requests.forEach((request) => answerCancelled(client, request)), () => {});
    if (await settlesWithin(turn.ended.promise, cancelSettleMs)) return NOTHING_STOPPED;
    const stoppedWork = await lifecycle.closeSessionChild(runtime.id, { sendSessionClose: false });
    endTurn(runtime, turn, cancelledState(runtime, turn));
    return stoppedWork;
  }

  /** End the turn of a daemon that stops, as the recovery of a crash would. */
  function stopTurn(runtime) {
    const { turn } = runtime;
    if (CANCEL_REASONS.has(turn.cancelled)) return turn.ending;
    turn.cancelled = "stopping";
    turn.interrupted.reject(turnCancelled());
    turn.ending = (async () => {
      await lifecycle.awaitHibernation(runtime.id);
      const stoppedWork = await lifecycle.closeSessionChild(runtime.id);
      const message = turn.isRunning
        ? "The daemon was stopped while the turn was running. The turn did not finish, and files may be partly changed."
        : "The daemon was stopped while the session was starting. The prompt was not sent.";
      const action = turn.isRunning ? undefined : "Send the prompt again with `run`.";
      const error = createBridgeError("ACP_ERROR", message, { cause: "daemon_restarted" }, { action });
      endTurn(runtime, turn, {
        status: "error",
        end_reason: "daemon_restarted",
        last_error: serializeError(error, { sessionId: runtime.id }),
        ...(turn.kind === "new" && !turn.isRunning ? { conversation_id: null } : {})
      });
      return stoppedWork;
    })();
    return turn.ending;
  }

  // ---- End of a prompt ----

  async function onPromptEnd(runtime, turn, prompt, outcome) {
    if (runtime.turn !== turn) return;
    const isNewest = turn.prompt_ids.at(-1) === prompt.id;
    turn.prompt_ids = turn.prompt_ids.filter((id) => id !== prompt.id);
    if (outcome.error && !activeClient(runtime)) return; // whoever closed the child, or onChildExit, ends the turn
    if (outcome.error && prompt.steer && !turn.cancelled) {
      const isOtherOpen = turn.prompt_ids.length > 0;
      const cameAtOnce = Date.now() - prompt.sentAt <= settleMs && runtime.updateCount === prompt.updatesBefore;
      if (isOtherOpen || cameAtOnce) {
        refuseSteer(runtime, prompt.steer, outcome.error, { endsTurn: !isOtherOpen });
        if (isOtherOpen) return;
        outcome = turn.keptResult;
      }
    } else if (!isNewest) {
      turn.keptResult = outcome;
      return;
    }
    await finishPrompt(runtime, turn, outcome);
  }

  async function finishPrompt(runtime, turn, { result = null, error = null }) {
    if (error) await lifecycle.closeSessionChild(runtime.id); // the checkout is held until it is gone
    if (turn.cancelled === "stopping") return; // stopTurn ends it
    if (result?.usage) runtime.usage = { ...runtime.usage, turn: formatUsageTelemetry({ turnUsage: result.usage }).usage.turn };
    if (turn.cancelled) endTurn(runtime, turn, cancelledState(runtime, turn, result));
    else if (error) failTurn(runtime, turn, "prompt_error", error);
    else {
      const stopReason = result?.stopReason ?? "end_turn";
      const status = classifyTurnOutcome({
        stopReason,
        deniedActions: runtime.state.denied_actions,
        textAfterLastDeny: turn.hasTextAfterDeny
      });
      endTurn(runtime, turn, { status, stop_reason: stopReason });
    }
  }

  function failTurn(runtime, turn, endReason, error) {
    const lastError = serializeError(error, { sessionId: runtime.id });
    recordEvent(runtime, "error", lastError);
    endTurn(runtime, turn, { status: "error", end_reason: endReason, last_error: lastError });
  }

  /** A child ended that the bridge did not close. Its processes are stopped already. */
  function onChildExit(sessionId, info) {
    const runtime = sessions.get(sessionId);
    if (!runtime) return;
    const { turn } = runtime;
    dropRequests(runtime);
    if (!turn) {
      if (canWake(runtime.state)) setStatus(runtime, "sleeping");
    } else if (!turn.isRunning) {
      if (turn.kind !== null) turn.interrupted.reject(childExited(info)); // else the start wakes the session
    } else if (CANCEL_REASONS.has(turn.cancelled)) {
      endTurn(runtime, turn, cancelledState(runtime, turn));
    } else if (!turn.cancelled) {
      failTurn(runtime, turn, "child_exited", childExited(info));
    }
  }

  function onHibernate(sessionId) {
    const runtime = sessions.get(sessionId);
    if (!runtime) return;
    dropRequests(runtime);
    if (runtime.state.status === "sleeping") recordEvent(runtime, "status", { status: "sleeping" });
  }

  // ---- What agy reports and asks ----

  function listenTo(runtime, client) {
    const ifCurrent = (handle) => (event) => {
      if (activeClient(runtime) === client) handle(event);
    };
    runtime.answeredIds.clear();
    client.on("update", ifCurrent(({ update }) => onUpdate(runtime, update)));
    client.on("permission_request", ifCurrent(({ parsed }) => onPermissionRequest(runtime, client, parsed)));
    client.on("elicitation_request", ifCurrent(({ rawMessage }) => onQuestion(runtime, client, rawMessage)));
  }

  function onUpdate(runtime, update) {
    runtime.updateCount += 1;
    const text = update?.content?.text;
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
        if (!text) return;
        if (runtime.turn) runtime.turn.hasTextAfterDeny = true;
        recordEvent(runtime, "text", { text });
        reportProgress(runtime, "agy is writing");
        return;
      case "agent_thought_chunk":
        if (!text) return;
        recordEvent(runtime, "thought", { text });
        reportProgress(runtime, "agy is thinking");
        return;
      case "tool_call":
        recordEvent(runtime, "tool_call", {
          tool_call_id: update.toolCallId ?? null,
          name: update.name ?? null,
          kind: update.kind ?? null,
          status: update.status ?? null,
          title: update.title ?? null
        });
        trackCommand(runtime, update.toolCallId, update);
        reportProgress(runtime, `Tool ${update.name ?? update.title ?? "call"} ${update.status ?? "started"}`);
        return;
      case "tool_call_update":
        recordEvent(runtime, "tool_update", { tool_call_id: update.toolCallId ?? null, status: update.status ?? null });
        trackCommand(runtime, update.toolCallId, update);
        reportProgress(runtime, `Tool call ${update.status ?? "updated"}`);
        return;
      case "usage_update": {
        const { context_used, context_size } = formatUsageTelemetry({ usageUpdate: update }).usage;
        runtime.usage = { ...runtime.usage, context_used, context_size };
        recordEvent(runtime, "usage", { context_used, context_size });
        return;
      }
      case "available_commands_update":
        runtime.capabilities.updateAvailableCommands(update.availableCommands);
        recordEvent(runtime, "commands", {
          core_count: runtime.capabilities.getCoreCommands().length,
          user_skills_count: runtime.capabilities.getUserSkillsCount()
        });
        return;
      case "session_info_update": {
        if (!update.title) return;
        const title = String(update.title).slice(0, TITLE_CHARS);
        save(runtime, { title });
        recordEvent(runtime, "title", { title });
        return;
      }
      case "config_option_update": {
        if (!Array.isArray(update.configOptions)) return;
        runtime.capabilities.updateConfigOptions(update.configOptions);
        const current = (id) => update.configOptions.find((option) => option?.id === id)?.currentValue ?? null;
        saveConfig(runtime, { model: current("model"), thought_level: current("thought_level"), mode: current("mode") });
        return;
      }
      default:
    }
  }

  /** Tell the lifecycle whether a command runs, so that it recognises the processes it starts. */
  function trackCommand(runtime, toolCallId, { kind, status, isDenied }) {
    const { turn } = runtime;
    if (!turn?.isRunning || !toolCallId) return;
    const command = turn.commands.get(toolCallId) ?? { kind: null, isDenied: false, isRunning: false };
    if (kind) command.kind = kind;
    if (isDenied) command.isDenied = true;
    // after a deny, agy reports the call as in_progress for a moment
    if (status) command.isRunning = status === "in_progress" && command.kind === "execute" && !command.isDenied;
    turn.commands.set(toolCallId, command);
    lifecycle.setCommandRunning(runtime.id, [...turn.commands.values()].some(({ isRunning }) => isRunning));
  }

  const isCancellingPrompt = ({ turn }) => Boolean(turn?.isRunning && turn.cancelled);

  function onPermissionRequest(runtime, client, parsed) {
    if (isCancellingPrompt(runtime)) {
      answerCancelled(client, { kind: "permission", parsed });
      return;
    }
    const { state } = runtime;
    const item = toPermissionItem(parsed, formatRequestId(state.child_generation, parsed.request_id));
    trackCommand(runtime, parsed.tool_call_id, { kind: parsed.tool_kind });
    const verdict = evaluateLayer1Permission(parsed, {
      conversationId: state.conversation_id,
      activePlan: state.active_plan,
      sessionAllows: state.session_allows,
      homeDir: runtime.homeDir ?? undefined,
      brainRoots
    });
    if (verdict.action !== "allow" || !resolvesAllow(client, parsed)) {
      openRequest(runtime, { kind: "permission", item, parsed });
      return;
    }
    recordEvent(runtime, "permission_requested", item);
    recordEvent(runtime, "permission_resolved", { request_id: item.request_id, decision: "allow", auto: true, reason: verdict.reason });
    reportProgress(runtime, `Allowed automatically: ${item.title ?? item.tool_name}`);
  }

  /** Answer with an offered allow. False when agy offers none, and the caller has to decide. */
  function resolvesAllow(client, parsed) {
    try {
      const { id, result } = buildPermissionResponse(parsed, { decision: "allow" });
      client.sendResponse(id, result);
      return true;
    } catch {
      return false;
    }
  }

  function onQuestion(runtime, client, rawMessage) {
    const normalized = normalizeElicitationRequest(rawMessage);
    const request = { kind: "question", normalized };
    if (isCancellingPrompt(runtime)) {
      answerCancelled(client, request);
      return;
    }
    const item = toQuestionItem(normalized, formatRequestId(runtime.state.child_generation, normalized.request_id));
    openRequest(runtime, { ...request, item });
  }

  function openRequest(runtime, request) {
    const { turn } = runtime;
    const { item, kind } = request;
    runtime.requests.set(item.request_id, request);
    recordEvent(runtime, `${kind}_requested`, item);
    if (turn?.isRunning) {
      turn.runClock.pause();
      setStatus(runtime, waitingStatus(runtime));
    } else if (runtime.requests.size === 1) {
      watchUnattended(runtime);
    }
    reportProgress(runtime, kind === "permission" ? `Waiting for permission: ${item.title ?? item.tool_name}` : "Waiting for an answer");
    runtime.groupTimer ??= setTimeout(() => {
      runtime.groupTimer = null;
      if (runtime.turn?.isRunning && runtime.requests.size > 0) wakeWaiters(runtime);
    }, coalesceMs);
  }

  function dropRequests(runtime) {
    clearTimeout(runtime.groupTimer);
    runtime.groupTimer = null;
    runtime.requests.clear();
  }

  function answerCancelled(client, { kind, parsed, normalized }) {
    const { id, result } =
      kind === "permission" ? buildPermissionCancelledResponse(parsed.raw_id) : translateElicitationReply(normalized, { action: "cancel" });
    client.sendResponse(id, result);
  }

  /** Answer the requests outside a turn as cancelled. The earlier status returns. */
  function cancelOpenRequests(runtime) {
    const client = activeClient(runtime);
    if (client) for (const request of runtime.requests.values()) answerCancelled(client, request);
    if (runtime.requests.size > 0) lifecycle.resumeIdleTimer(runtime.id);
    dropRequests(runtime);
    watchUnattended(runtime);
  }

  // ---- Results ----

  function describeSession(runtime, { cursor = null, warnings = [], status = null } = {}) {
    const { id, state } = runtime;
    const from = cursor ?? runtime.entriesFrom;
    const events = state.prompt_sent || cursor !== null ? readEntries(runtime, from) : [];
    const text = runtime.entries.filter(({ type, seq }) => type === "text" && (!runtime.turn || seq > from));
    const quota = formatUsageTelemetry({ quota: quotaReader.peek() }).quota;
    const { available_commands, user_skills_count } = knownCapabilities(runtime).getSnapshot();
    return {
      session_id: id,
      conversation_id: state.conversation_id,
      status: status ?? shownStatus(runtime),
      end_reason: state.end_reason,
      prompt_sent: state.prompt_sent,
      cwd: state.cwd,
      title: state.title,
      config: state.desired_config,
      response_text: state.prompt_sent ? text.map(({ data }) => data.text).join("") : "",
      stop_reason: state.prompt_sent ? state.stop_reason : null,
      pending_requests: [...runtime.requests.values()].map(({ item }) => item),
      denied_actions: state.prompt_sent ? state.denied_actions : [],
      cursor: runtime.lastCursor,
      events: events.filter(({ type }) => type !== "text" && type !== "thought"),
      truncated: false,
      events_path: stateOps.eventsPath(id, { env }),
      background_commands: lifecycle.listBackgroundCommands(id),
      stopped_commands: state.stopped_commands,
      usage: runtime.usage,
      quota,
      available_commands,
      user_skills_count,
      agy_version_untested: runtime.agyUntested,
      warnings: [
        ...new Set(
          sessionWarnings({
            state: { ...state, usage: runtime.usage },
            quota,
            quotaUnreadable: runtime.quotaUnreadable,
            extra: [...warnings, ...runtime.notices]
          })
        )
      ],
      error: state.last_error
    };
  }

  /** Events after `cursor`: from memory for the current turn, else from the log. */
  function readEntries(runtime, cursor) {
    if (cursor >= runtime.entriesFrom) return runtime.entries.filter(({ seq }) => seq > cursor);
    return stateOps.readSessionEvents(runtime.id, { sinceCursor: cursor, env }).events;
  }

  const knownCapabilities = (runtime) =>
    runtime.capabilities.getInfo().source === "none" ? daemonCapabilities : runtime.capabilities;

  /** The result of a run or reply. What sleep or close stopped is reported once. */
  function answerCall(runtime, call, { cursor, warnings = [] }) {
    const { turn } = call;
    if (call.startsTurn) turn.returned = true;
    const wasCancelled = turn && runtime.turn !== turn && CANCEL_REASONS.has(turn.cancelled);
    const result = fitResult(describeSession(runtime, { cursor, warnings, status: wasCancelled ? "cancelled" : null }));
    if (runtime.state.stopped_commands.length > 0) save(runtime, { stopped_commands: [] });
    return result;
  }

  // ---- run ----

  async function handleRun(params, call) {
    const options = parseRunParams(params);
    const requestedMode = options.mode === null ? null : validateMode(options.mode);
    const commands = options.prompt ? checkHeavyWorkflowGate(options.prompt, options.allowHeavyWorkflow).commands : [];
    const launch = { env: call.clientEnv, agyBin: agyBin ?? call.clientEnv.AGY_BRIDGE_AGY_BIN ?? env.AGY_BRIDGE_AGY_BIN ?? "agy" };
    lastLaunch = launch;
    call.deadline += options.waitSeconds * 1000;
    const request = { ...options, requestedMode, isPlan: commands.includes("plan"), launch, conversationId: null };

    if (!options.sessionId) return startSession(request, call);
    const runtime = bindCall(call, findRuntime(options.sessionId));
    return inContact(runtime, () => {
      if (!request.prompt) return pollSession(runtime, request, call);
      return request.steer ? steerTurn(runtime, request, call) : continueSession(runtime, request, call);
    });
  }

  function bindCall(call, runtime) {
    call.sessionId = runtime.id;
    call.runtime = runtime;
    call.turn = runtime.turn;
    return runtime;
  }

  async function startSession(request, call) {
    call.sessionId = randomUUID();
    const mode = request.requestedMode ?? DEFAULT_MODE;
    const record = {
      session_id: call.sessionId,
      conversation_id: null,
      cwd: request.cwd,
      additional_directories: request.additionalDirectories,
      title: request.prompt.trim().slice(0, TITLE_CHARS),
      status: "starting",
      prompt_sent: false,
      desired_config: { model: null, thought_level: null, mode },
      idle_ttl_seconds: request.idleTtlSeconds,
      max_turn_seconds: request.maxTurnSeconds ?? maxTurnSeconds
    };

    unplacedRuns.add(call);
    let roots;
    try {
      roots = await Promise.race([findCheckouts(request), call.interrupted.promise]);
    } finally {
      unplacedRuns.delete(call);
    }
    // No wait from here until the session has its turn.
    if (call.cancelled) return describeNeverStored(record, request);
    if (stopping) throw stoppingError();
    checkWriteLock({ roots, mode, force: request.force });
    const state = stateOps.createSessionState({ ...record, repo_root: roots[0], checkout_roots: roots }, { env });
    const runtime = createRuntime(state);
    sessions.set(runtime.id, runtime);
    recordEvent(runtime, "status", { status: "starting" });
    return inContact(runtime, () => beginTurn(runtime, request, call, { kind: "new", mode }));
  }

  /** The checkouts of all folders of a new session, looked up at the same time. */
  async function findCheckouts({ cwd, additionalDirectories }) {
    const found = await Promise.all([
      checkouts.resolveCanonicalCheckout(cwd),
      ...additionalDirectories.map(async (folder, i) => {
        try {
          return await checkouts.resolveCanonicalCheckout(folder);
        } catch (error) {
          throw createBridgeError(error.code, error.message, { ...error.details, field: `additional_directories[${i}]` });
        }
      })
    ]);
    return [...new Set(found.map(({ checkoutRoot }) => checkoutRoot))];
  }

  /** The result of a call that was cancelled before its session was stored. */
  function describeNeverStored(record, { warnings }) {
    const state = {
      ...record,
      status: "cancelled",
      end_reason: null,
      last_error: null,
      stop_reason: null,
      denied_actions: [],
      stopped_commands: [],
      steer_not_sent: null,
      turn_start_cursor: null,
      last_cursor: 0,
      usage: { context_used: null, context_size: null, turn: null }
    };
    return fitResult(describeSession(createRuntime(state), { warnings }));
  }

  async function continueSession(runtime, request, call) {
    const isInterrupted = wasInterrupted(runtime.state);
    call.turn = null; // beginTurn gives it its own: a refused run has none, and its cancel must not reach another
    try {
      const mode = request.requestedMode ?? runtime.state.desired_config.mode;
      checkContinuable(runtime);
      checkWriteLock({ roots: runtime.state.checkout_roots, mode, force: request.force, exceptId: runtime.id });
      lifecycle.pauseIdleTimer(runtime.id);
      const warnings = isInterrupted ? [...request.warnings, `last_turn_interrupted: ${INTERRUPTED_TEXT}`] : request.warnings;
      return await beginTurn(runtime, { ...request, warnings }, call, { kind: null, mode });
    } catch (error) {
      if (!isInterrupted) throw error;
      const { code, message, details, retryable, action } = error;
      throw createBridgeError(code, `${message} ${INTERRUPTED_TEXT}`, details, { retryable, action });
    }
  }

  function checkContinuable(runtime) {
    const { state, turn } = runtime;
    const refuse = (reason) => {
      throw stateError(runtime, reason, CONTINUABLE_STATUSES);
    };
    if (runtime.closing || state.status === "closed") refuse("closed");
    if (turn && !turn.isRunning) refuse("turn_runs");
    if (runtime.requests.size > 0) refuse("requests_open");
    if (turn) refuse("turn_runs");
    if (state.turn_start_cursor === null) refuse("never_prompted");
  }

  /** Create the turn, save `starting`, and wait for the turn as long as the call has time. */
  async function beginTurn(runtime, request, call, { kind, mode }) {
    const maxSeconds = request.maxTurnSeconds ?? maxTurnSeconds;
    const turn = openTurn(runtime, { kind, mode, maxSeconds });
    bindCall(call, runtime);
    call.startsTurn = true;
    runtime.notices = [];
    runtime.quotaUnreadable = false;
    setStatus(runtime, "starting", {
      prompt_sent: false,
      max_turn_seconds: maxSeconds,
      idle_ttl_seconds: request.idleTtlSeconds ?? runtime.state.idle_ttl_seconds
    });
    launchTurn(runtime, turn, request);

    await waitForNews(runtime, call);
    if (turn.failure) throw turn.failure;
    return answerCall(runtime, call, request);
  }

  async function pollSession(runtime, request, call) {
    if (runtime.turn && runtime.requests.size === 0) await waitForNews(runtime, call);
    if (runtime.isDeleted) throw call.turn.failure;
    return answerCall(runtime, call, request);
  }

  // ---- Steer ----

  async function steerTurn(runtime, request, call) {
    const { turn } = call;
    checkSteerable(runtime, turn);
    const steer = { isWaitedFor: true, isSent: false, error: null, refusal: null, endsTurn: false, isRefused: Promise.withResolvers() };
    const delivery = deliverSteer(runtime, turn, steer, request);
    const warnings = [...request.warnings];
    try {
      await settlesWithin(Promise.race([delivery, call.connection.closed.promise]), call.deadline - Date.now());
      if (steer.error) {
        if (steer.error.code !== "TURN_CANCELLED") throw steer.error;
        await waitForNews(runtime, call);
      } else if (steer.isSent) {
        await waitForSteeredTurn(runtime, call, steer);
      } else {
        warnings.push("steer_not_sent_yet: The steer still waits for the quota check. It is sent later if this turn is still running and no request is open.");
      }
      return answerCall(runtime, call, { ...request, warnings });
    } finally {
      steer.isWaitedFor = false;
    }
  }

  /** Give agy time to refuse the steer, also when the call has no time left, then wait like any other call. */
  async function waitForSteeredTurn(runtime, call, steer) {
    const { turn } = call;
    await settlesWithin(Promise.race([steer.isRefused.promise, turn.ended.promise]), settleMs);
    const isGrouped = runtime.requests.size > 0 && runtime.groupTimer === null;
    if (!steer.refusal && !isGrouped) await waitForNews(runtime, call, [steer.isRefused.promise]);
    if (!steer.refusal) return;
    if (steer.endsTurn) await turn.ended.promise;
    throw steerRefused(runtime, steer.refusal);
  }

  function checkSteerable(runtime, turn) {
    if (runtime.closing || runtime.state.status === "closed") throw stateError(runtime, "closed", ["running"]);
    if (runtime.requests.size > 0) throw steerRefused(runtime);
    if (!turn || runtime.turn !== turn || !turn.isRunning || turn.cancelled || !activeClient(runtime)) {
      throw stateError(runtime, "no_turn", ["running"]);
    }
  }

  function steerRefused(runtime, rpcError = null) {
    const pendingIds = [...runtime.requests.keys()];
    const reason = rpcError ? `agy refused the steer: ${rpcError.message}` : `requests are open: ${pendingIds.join(", ")}.`;
    return createBridgeError("STEER_WHILE_PENDING", `The steer was not used, because ${reason}`, {
      session_id: runtime.id,
      status: shownStatus(runtime),
      pending_request_ids: pendingIds,
      ...(rpcError ? { rpc_code: rpcError.details?.rpc_code ?? null } : {})
    });
  }

  /** Send the steer after the quota check, if the turn it was accepted for can still take it. */
  async function deliverSteer(runtime, turn, steer, request) {
    try {
      const model = runtime.state.desired_config.model;
      const turnEnded = turn.ended.promise.then(() => checkSteerable(runtime, turn));
      const isKnown = await Promise.race([checkQuota(runtime, request.launch, model), turn.interrupted.promise, turnEnded]);
      checkSteerable(runtime, turn);
      if (!isKnown) runtime.quotaUnreadable = true;
      const patch = {};
      if (request.maxTurnSeconds !== null) {
        patch.max_turn_seconds = turn.max_turn_seconds = request.maxTurnSeconds;
        turn.runClock.setLimit(request.maxTurnSeconds * 1000);
      }
      if (request.idleTtlSeconds !== null) patch.idle_ttl_seconds = request.idleTtlSeconds;
      if (request.isPlan) patch.active_plan = true;
      save(runtime, patch);
      sendPrompt(runtime, turn, request, steer);
      steer.isSent = true;
    } catch (error) {
      steer.error = error;
      if (!steer.isWaitedFor) noteLostSteer(runtime, error);
    }
  }

  function refuseSteer(runtime, steer, rpcError, { endsTurn }) {
    steer.refusal = rpcError;
    steer.endsTurn = endsTurn;
    steer.isRefused.resolve();
    if (!steer.isWaitedFor) noteLostSteer(runtime, steerRefused(runtime, rpcError));
  }

  /** The steering call has returned already: the event log and every poll say that its prompt was lost. */
  function noteLostSteer(runtime, error) {
    const reason = error.code === "TURN_CANCELLED" ? "The turn was cancelled before the steer was sent." : error.message;
    save(runtime, { steer_not_sent: reason });
    recordEvent(runtime, "error", serializeError(error.code === "TURN_CANCELLED" ? stateError(runtime, "no_turn", ["running"]) : error));
  }

  // ---- reply ----

  async function handleReply(params, call) {
    const options = parseReplyParams(params);
    call.deadline += options.waitSeconds * 1000;
    const runtime = bindCall(call, findRuntime(options.sessionId));
    return inContact(runtime, async () => {
      const answers = prepareAnswers(runtime, options.answers);
      const { hasDenial, warnings } = sendAnswers(runtime, answers);
      const { turn } = call;
      if (turn && hasDenial) await settlesWithin(turn.ended.promise, settleMs);
      if (turn && runtime.requests.size === 0) await waitForNews(runtime, call);
      return answerCall(runtime, call, { ...options, warnings: [...options.warnings, ...warnings] });
    });
  }

  /** Check all answers before any is sent. */
  function prepareAnswers(runtime, answers) {
    const { turn, state } = runtime;
    const answered = answers.find(({ request_id }) => runtime.answeredIds.has(request_id));
    if (answered) {
      throw createBridgeError("REQUEST_ALREADY_ANSWERED", `The request ${answered.request_id} was already answered.`, {
        session_id: runtime.id,
        request_id: answered.request_id
      });
    }
    if (runtime.requests.size === 0 || (turn && !turn.isRunning)) {
      const isUnattended = !turn && state.end_reason === "unattended";
      const reason = state.status === "closed" ? "closed" : isUnattended ? "unattended" : "no_request";
      throw stateError(runtime, reason, ["waiting_permission", "waiting_question"]);
    }
    return answers.map((answer) => {
      const request = runtime.requests.get(answer.request_id);
      if (!request) throw invalidParams("request_id", `${answer.request_id} is not an open request`);
      return { answer, request, response: buildAnswer(request, answer) };
    });
  }

  function buildAnswer({ kind, parsed, normalized }, { decision, scope = "once", action, responses }) {
    if (kind === "question") return translateElicitationReply(normalized, { action, responses });
    if (!PERMISSION_DECISIONS.includes(decision)) throw invalidParams("decision", `must be one of ${PERMISSION_DECISIONS.join(", ")}`);
    if (!ALLOW_SCOPES.includes(scope ?? "once")) throw invalidParams("scope", `must be one of ${ALLOW_SCOPES.join(", ")}`);
    return buildPermissionResponse(parsed, { decision });
  }

  function sendAnswers(runtime, answers) {
    const { turn } = runtime;
    const client = activeClient(runtime);
    const warnings = [];
    let hasDenial = false;
    for (const { answer, request, response } of answers) {
      const { item, parsed } = request;
      runtime.requests.delete(item.request_id);
      runtime.answeredIds.add(item.request_id);
      if (request.kind === "question") {
        recordEvent(runtime, "question_resolved", { request_id: item.request_id, action: answer.action });
      } else {
        const { decision } = answer;
        if (decision === "allow" && answer.scope === "session") {
          const { allows, recorded } = recordSessionAllow(runtime.state.session_allows, parsed);
          if (recorded) save(runtime, { session_allows: allows });
          else warnings.push(`scope_not_supported: Request ${item.request_id} has no command, so it was allowed once.`);
        }
        if (decision === "deny") {
          hasDenial = true;
          if (turn) turn.hasTextAfterDeny = false;
          save(runtime, { denied_actions: [...runtime.state.denied_actions, toDeniedAction(item)] });
          trackCommand(runtime, item.tool_call_id, { isDenied: true });
        }
        recordEvent(runtime, "permission_resolved", { request_id: item.request_id, decision, auto: false, reason: null });
      }
      client?.sendResponse(response.id, response.result);
    }
    if (turn) {
      setStatus(runtime, runtime.requests.size > 0 ? waitingStatus(runtime) : "running");
      if (runtime.requests.size === 0) turn.runClock.run();
    } else if (runtime.requests.size === 0) {
      lifecycle.resumeIdleTimer(runtime.id);
    }
    return { hasDenial, warnings };
  }

  // ---- cancel ----

  async function handleCancel(params, call) {
    const { sessionId, callId, close } = parseCancelParams(params);
    if (!callId) return cancelSession(bindCall(call, findRuntime(sessionId)), close);
    const target = call.connection.calls.get(callId);
    if (!target) throw invalidParams("call_id", `${callId} is not a run or reply on this connection`);
    return cancelCall(target, close);
  }

  /** Cancel a run or reply, also when it has no turn yet. */
  async function cancelCall(target, close) {
    const { runtime, turn } = target;
    const hadFailed = target.isFinished && !target.cancelled;
    target.cancelled = true;
    target.interrupted.resolve();
    if (runtime ? runtime.isDeleted : hadFailed) {
      throw createBridgeError("SESSION_NOT_FOUND", `The call ${target.id} ended without a session.`, { call_id: target.id });
    }
    if (!runtime) return describeCancel({ session_id: target.sessionId, conversation_id: null, status: "cancelled", end_reason: null }, null);
    if (turn && runtime.turn === turn) return cancelSession(runtime, close);
    return describeCancel({ ...runtime.state, status: shownStatus(runtime) }, shownStatus(runtime));
  }

  async function cancelSession(runtime, close) {
    const previousStatus = shownStatus(runtime);
    let stoppedWork = NOTHING_STOPPED;
    if (close) {
      runtime.closing ??= closeSession(runtime);
      stoppedWork = await runtime.closing;
    } else if (runtime.turn) {
      stoppedWork = await cancelTurn(runtime, "cancel");
    } else {
      cancelOpenRequests(runtime);
    }
    const status = shownStatus(runtime);
    return describeCancel({ ...runtime.state, status }, previousStatus, stoppedWork, lifecycle.listBackgroundCommands(runtime.id));
  }

  const describeCancel = (state, previousStatus, { stoppedCommands, sweptPids } = NOTHING_STOPPED, backgroundCommands = []) => ({
    session_id: state.session_id,
    conversation_id: state.conversation_id,
    previous_status: previousStatus,
    status: state.status,
    end_reason: state.end_reason,
    closed: state.status === "closed",
    background_commands: backgroundCommands,
    stopped_commands: stoppedCommands,
    swept_pids: sweptPids
  });

  /** End the session for good. From the first moment on it takes no new prompt. */
  async function closeSession(runtime) {
    if (runtime.state.status === "closed") return NOTHING_STOPPED;
    const cancelled = runtime.turn ? await cancelTurn(runtime, "cancel") : NOTHING_STOPPED;
    cancelOpenRequests(runtime);
    const closed = runtime.isFinishingStart ? NOTHING_STOPPED : await lifecycle.closeSessionChild(runtime.id);
    setStatus(runtime, "closed", { closed_at: now() });
    stateOps.pruneClosedSessions(runtime.state.repo_key, { env });
    sessions.delete(runtime.id);
    return {
      stoppedCommands: [...cancelled.stoppedCommands, ...closed.stoppedCommands],
      sweptPids: [...cancelled.sweptPids, ...closed.sweptPids]
    };
  }

  // ---- status ----

  async function handleStatus(params, call) {
    const options = parseStatusParams(params);
    const runtime = options.sessionId ? findRuntime(options.sessionId) : null;
    if (runtime) call.sessionId = runtime.id;
    const warnings = [];
    if (options.refreshQuota) {
      const launch = lastLaunch ?? { env, agyBin: agyBin ?? env.AGY_BRIDGE_AGY_BIN ?? "agy" };
      const { known, error } = await quotaReader.get({ ...launch, refresh: true });
      if (!known) warnings.push(`quota_unknown: ${error?.message ?? "The quota could not be read."}`);
    }
    const checkout = options.cwd ? (await checkouts.resolveCanonicalCheckout(options.cwd)).checkoutRoot : null;
    const store = runtime ? knownCapabilities(runtime) : daemonCapabilities;
    const capabilities = store.getInfo();
    if (capabilities.source === "none") {
      warnings.push("capabilities_unknown: Models, modes and commands become known after the first session.");
    }
    const leases = listWriteHolders(null);
    const holdsLock = (sessionId) => leases.some(({ session_id }) => session_id === sessionId);
    return fitResult({
      daemon: describeDaemon(),
      quota: formatUsageTelemetry({ quota: quotaReader.peek() }).quota,
      session: runtime && describeSessionInDetail(runtime, options, holdsLock(runtime.id)),
      ...(runtime ? { sessions: null, sessions_total: null } : listSessions(options, checkout, holdsLock)),
      capabilities,
      ...store.getSnapshot({ skillsQuery: options.skillsQuery ?? undefined }),
      leases,
      warnings
    });
  }

  function describeSessionInDetail(runtime, { cursor }, leaseHeld) {
    const { state } = runtime;
    return {
      ...describeSession(runtime, { cursor }),
      created_at: state.created_at,
      updated_at: state.updated_at,
      session_allows: state.session_allows,
      additional_directories: state.additional_directories,
      active_plan: state.active_plan,
      lease_held: leaseHeld,
      max_turn_seconds: state.max_turn_seconds,
      idle_ttl_seconds: state.idle_ttl_seconds ?? idleTtlSeconds
    };
  }

  function listSessions({ includeClosed }, checkout, holdsLock) {
    const states = stateOps
      .listSessionStates({ env, includeClosed })
      .filter((state) => !checkout || state.checkout_roots.includes(checkout));
    const summaries = states.slice(0, STATUS_SESSION_LIMIT).map((state) => {
      const runtime = sessions.get(state.session_id);
      return toSessionSummary(state, {
        status: runtime ? shownStatus(runtime) : state.status,
        pendingCount: runtime?.requests.size ?? 0,
        leaseHeld: holdsLock(state.session_id)
      });
    });
    return { sessions: summaries, sessions_total: states.length };
  }

  // ---- The daemon as a whole ----

  const countActiveTurns = () => [...sessions.values()].filter(({ turn }) => turn).length;

  const isBusy = () =>
    unplacedRuns.size > 0 ||
    [...sessions.values()].some(({ id, turn, requests }) => turn || requests.size > 0 || lifecycle.listBackgroundCommands(id).length > 0);

  const describeDaemon = () => ({
    pid: process.pid,
    bridge_version: bridgeVersion,
    socket_protocol: SOCKET_PROTOCOL,
    socket_path: getSocketPath(),
    state_root: stateRoot,
    started_at: startedAt,
    active_turns: countActiveTurns(),
    busy: isBusy(),
    daemon_upgrade_pending: upgradePending
  });

  function handlePing() {
    const { socket_path, started_at, ...answer } = describeDaemon();
    return answer;
  }

  function handleShutdown({ reason }) {
    const answer = { active_turns: countActiveTurns(), busy: isBusy() };
    if (answer.busy) return { shutting_down: false, ...answer };
    stopping = true;
    setImmediate(() => stop({ reason }));
    return { shutting_down: true, ...answer };
  }

  const stoppingError = () => createBridgeError("DAEMON_STOPPING", "The daemon is stopping.", { pid: process.pid });

  function checkStateRoot(client) {
    if (!client.state_root || stateOps.canonicalPath(client.state_root) === stateOps.canonicalPath(stateRoot)) return;
    throw createBridgeError(
      "STATE_DIR_MISMATCH",
      `The daemon uses the state folder ${stateRoot}, and this call ${client.state_root}.`,
      { client_state_root: client.state_root, daemon_state_root: stateRoot, pid: process.pid }
    );
  }

  /** Carry out one request. Without a `connection` it has one of its own. */
  async function handleRpc(request, connection = createConnection()) {
    const { id = null, method, client = {} } = request ?? {};
    const params = request?.params ?? {};
    const call = {
      id,
      connection,
      clientEnv: client.env ?? env,
      sessionId: null,
      runtime: null,
      turn: null,
      startsTurn: false,
      deadline: Date.now(),
      onProgress: null,
      cancelsOnDisconnect: params.cancel_on_disconnect === true,
      cancelled: false,
      interrupted: Promise.withResolvers(),
      isFinished: false
    };
    if (method === "run" || method === "reply") {
      if (id !== null) connection.calls.set(String(id), call);
      if (params.stream_progress === true) {
        let progress = 0;
        call.onProgress = (message) => {
          progress += 1;
          connection.send({ id, event: "progress", data: { progress, message } });
        };
      }
    }
    try {
      if (compareVersions(client.version, bridgeVersion) === 1) upgradePending = true;
      if (method === "_ping") return handlePing();
      if (stopping) throw stoppingError();
      if (typeof params !== "object" || Array.isArray(params)) throw invalidParams("params", "must be an object");
      if (method === "_shutdown") return handleShutdown(params);
      if (!VERBS.has(method)) throw invalidParams("method", `${method} is unknown`);
      checkStateRoot(client);
      const handle = { run: handleRun, reply: handleReply, cancel: handleCancel, status: handleStatus }[method];
      return await handle(params, call);
    } catch (error) {
      const sessionId = call.sessionId ?? params.session_id; // the first checks come before the session is looked up
      if (isStored(sessionId)) error.details = { ...error.details, session_id: sessionId };
      throw error;
    } finally {
      call.isFinished = true;
    }
  }

  // ---- The socket ----

  function handleConnection(socket) {
    openSockets.add(socket);
    const write = (message) =>
      new Promise((resolve) => {
        if (socket.writable) socket.write(toJsonLine(message), () => resolve());
        else resolve();
      });
    const connection = createConnection(write);
    const splitter = createLineSplitter((line) => {
      if (!line.trim()) return;
      const answered = answerLine(line, connection).then(write);
      openAnswers.add(answered);
      answered.finally(() => openAnswers.delete(answered));
    });
    socket.on("data", splitter.push);
    socket.on("error", () => {
      // EPIPE or ECONNRESET: `close` follows
    });
    socket.on("close", () => {
      openSockets.delete(socket);
      connection.closed.resolve();
      for (const call of connection.calls.values()) {
        if (call.cancelsOnDisconnect && !call.isFinished) cancelCall(call, false).catch(() => {});
      }
    });
  }

  async function answerLine(line, connection) {
    let request;
    try {
      request = JSON.parse(line);
    } catch (error) {
      return { id: null, ok: false, error: serializeError(invalidParams("body", `not valid JSON (${error.message})`)) };
    }
    const id = request?.id ?? null;
    try {
      return { id, ok: true, result: await handleRpc(request, connection) };
    } catch (error) {
      return { id, ok: false, error: serializeError(error) };
    }
  }

  function getSocketPath() {
    paths ??= stateOps.resolveSocketPaths({ env });
    return paths.socketPath;
  }

  const inodeOf = (file) => fs.statSync(file, { throwIfNoEntry: false })?.ino ?? null;

  /** Does daemon.json name another daemon that still lives? */
  function isOtherDaemonAlive() {
    const meta = stateOps.readDaemonMeta({ metaPath: paths.metaPath });
    return Boolean(meta) && meta.pid !== process.pid && processOps.processState(meta.pid, meta.start ?? null) !== "dead";
  }

  function writeMeta() {
    stateOps.writeDaemonMeta(
      {
        pid: process.pid,
        start: ownStart,
        bridge_version: bridgeVersion,
        socket_protocol: SOCKET_PROTOCOL,
        socket_path: paths.socketPath,
        socket_ino: socketIno,
        started_at: startedAt
      },
      { metaPath: paths.metaPath }
    );
  }

  const removeMeta = () => stateOps.removeDaemonMetaIfOwner(process.pid, { metaPath: paths.metaPath, expectedStart: ownStart });

  async function listen() {
    stateOps.ensureSecureDir(paths.socketDir);
    server = net.createServer(handleConnection);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.socketPath, resolve);
    });
    server.on("error", (error) => log(`the socket failed: ${error.message}`));
    fs.chmodSync(paths.socketPath, 0o600);
    socketIno = inodeOf(paths.socketPath);
    writeMeta();
  }

  async function start() {
    getSocketPath();
    const unavailable = (cause, message) =>
      createBridgeError("DAEMON_UNAVAILABLE", message, { socket_path: paths.socketPath, cause, pid: null });
    stateOps.ensureSecureDir(paths.socketDir);
    if (isOtherDaemonAlive()) throw unavailable("previous_daemon_alive", "Another daemon is running.");
    writeMeta();
    let recovered;
    try {
      ({ recovered } = await lifecycle.recoverOrphansOnStartup());
      fs.rmSync(paths.socketPath, { force: true });
      await listen();
    } catch (error) {
      removeMeta();
      throw unavailable(error.code ?? error.message, `The daemon could not start: ${error.message}`);
    }
    for (const { session_id, emptyConversationId } of recovered) {
      if (emptyConversationId) trackWork(deleteLeftConversation(session_id, emptyConversationId));
    }
    pruneSessions();
    housekeepingTimer = setInterval(() => doHousekeeping().catch((error) => log(`housekeeping failed: ${error.message}`)), housekeepingIntervalMs);
    housekeepingTimer.unref();
    return { socketPath: paths.socketPath, pid: process.pid, bridge_version: bridgeVersion };
  }

  /** Delete a conversation that the start of an earlier daemon left without a prompt. */
  async function deleteLeftConversation(sessionId, conversationId) {
    await deleteConversation({ conversationId, launch: { env, agyBin: agyBin ?? env.AGY_BRIDGE_AGY_BIN ?? "agy" } });
    updateState(sessionId, (state) => ({ ...state, conversation_id: null }));
  }

  function pruneSessions() {
    prunedAt = Date.now();
    const keepIds = new Set([...sessions.values()].filter((runtime) => runtime.turn || activeClient(runtime)).map(({ id }) => id));
    for (const sessionId of stateOps.pruneStaleSessions({ env, keepIds }).removed) sessions.delete(sessionId);
  }

  async function doHousekeeping() {
    if (stopping) return;
    const isPathTaken = isOtherDaemonAlive();
    const isSocketOurs = inodeOf(paths.socketPath) === socketIno;
    // macOS removes files here that were not used for 3 days.
    const ownFiles = [isSocketOurs && paths.socketPath, !isPathTaken && paths.metaPath, !isPathTaken && paths.logPath];
    for (const file of ownFiles) if (file && fs.existsSync(file)) fs.utimesSync(file, new Date(), new Date());

    if (!isSocketOurs) {
      if (!isBusy()) {
        await stop({ reason: "socket_lost" });
        return;
      }
      if (!isPathTaken) await listenAgain();
    } else if (!isPathTaken && !fs.existsSync(paths.metaPath)) {
      writeMeta();
    }
    if (Date.now() - prunedAt >= PRUNE_INTERVAL_MS) pruneSessions();
  }

  /** Listen on the same path again. Closing the old listener removes the path, so it goes first. */
  async function listenAgain() {
    server.close();
    fs.rmSync(paths.socketPath, { force: true });
    await listen();
  }

  function stop({ reason = "manual" } = {}) {
    stopped ??= shutDown(reason);
    return stopped;
  }

  async function shutDown(reason) {
    stopping = true;
    clearInterval(housekeepingTimer);
    for (const call of unplacedRuns) call.interrupted.resolve();
    await Promise.all(
      [...sessions.values()].map((runtime) => (runtime.turn ? stopTurn(runtime) : activeClient(runtime) && lifecycle.hibernateSession(runtime.id)))
    );
    await lifecycle.stopAll(); // children that no session shows any more
    await settlesWithin(Promise.allSettled([...backgroundWork]), STOP_CLEAN_WAIT_MS);
    await settlesWithin(Promise.allSettled([...openAnswers]), STOP_ANSWER_WAIT_MS);
    for (const runtime of sessions.values()) clearTimeout(runtime.unattendedTimer);
    const socketForeign = server ? await closeSocket() : false;
    if (!server && paths) removeMeta(); // it was stopped before it listened
    onStopped({ reason, socketForeign });
    return { stopped: true, reason, socketForeign };
  }

  /** Resolves with whether another daemon owns the path: then its files stay, and so does our listener. */
  async function closeSocket() {
    const ino = inodeOf(paths.socketPath);
    const isForeign = ino !== null && ino !== socketIno;
    for (const socket of openSockets) socket.end();
    if (isForeign) server.unref();
    else await settlesWithin(new Promise((resolve) => server.close(resolve)), STOP_ANSWER_WAIT_MS);
    for (const socket of openSockets) socket.destroy();
    if (!isForeign) {
      if (inodeOf(paths.socketPath) === socketIno) fs.rmSync(paths.socketPath, { force: true });
      removeMeta();
    }
    return isForeign;
  }

  return { start, stop, getSocketPath, getStatus: describeDaemon, handleRpc };
}
