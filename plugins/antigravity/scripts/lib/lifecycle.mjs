// SPDX-License-Identifier: MIT
//
// The `agy acp` child of each session: registering it, its settings, the commands
// it leaves in the background, sleep and wake, closing it, and the recovery of
// children that a dead daemon left behind (docs/contracts.md §5.4).

import process from "node:process";

import { createAcpClient } from "./acp-client.mjs";
import { createBridgeError, serializeError } from "./errors.mjs";
import {
  DescendantTracker,
  descendantsOf,
  getOwnProcessGroup,
  listProcesses,
  processStartTime,
  signalGroup,
  signalProcess,
  sleep
} from "./process.mjs";
import {
  clearDescendants,
  listSessionStates,
  readDescendants,
  updateSessionState,
  writeDescendants
} from "./session-state.mjs";

export const DEFAULT_IDLE_TTL_SECONDS = 600;
/** How long a cancel waits for the turn, or for an open settings change or session/new, to end. */
export const CANCEL_SETTLE_MS = 5_000;
export const CLOSE_GRACE_MS = 3_000;
export const SESSION_CLOSE_TIMEOUT_MS = 2_000;

const TRACKER_INTERVAL_MS = 1_000;
/** Between SIGTERM and SIGKILL for processes that outlived their child. */
const STOP_GRACE_MS = 1_000;
const KILL_WAIT_MS = 500;
const STOP_POLL_MS = 50;
const MIN_IDLE_RETRY_MS = 1_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const CONVERSATION_NOT_FOUND = -32002;
const RESUME_FAILED = -32603;
const WARM_STATUSES = new Set(["idle", "denied_turn_ended", "cancelled"]);
const CUT_OFF_STATUSES = new Set(["running", "waiting_permission", "waiting_question", "cancelling"]);

const processKey = ({ pid, start }) => `${pid}@${start}`;

/** Is this a state that becomes `sleeping` without a child? A cancelled new session has nothing to wake. */
export const canWake = ({ status, conversation_id }) => WARM_STATUSES.has(status) && conversation_id !== null;

/** The rows of the process table that are the same processes (pid and start time) as `rows`. */
function findRunning(rows, table) {
  const wanted = new Set(rows.filter(({ pid, start }) => pid > 1 && start).map(processKey));
  return table.filter((row) => wanted.has(processKey(row)));
}

function toCommandInfo({ pid, command, start }) {
  const startedAt = new Date(`${start} UTC`); // ps prints the start time in UTC, see process.mjs
  return { pid, command, started_at: Number.isNaN(startedAt.getTime()) ? null : startedAt.toISOString() };
}

/** In its own process group, and first seen while a command tool call was running. */
const isBackgroundCommand = (record, childPid) => record.in_command === true && record.pgid !== childPid;

const findOption = (configOptions, id) => configOptions.find((option) => option?.id === id) ?? null;

function optionValues(option) {
  const entries = (option?.options ?? []).flatMap((entry) => entry?.options ?? [entry]);
  return entries.map((entry) => entry?.value).filter((value) => typeof value === "string");
}

/** The settings that `agy` reports, with those of `known` where it does not list an option. */
function readConfig(configOptions, known) {
  const current = (id) => findOption(configOptions, id)?.currentValue ?? null;
  const reportsModel = findOption(configOptions, "model") !== null;
  return {
    model: current("model") ?? known.model ?? null,
    // a model without a thought_level option has none
    thought_level: current("thought_level") ?? (reportsModel ? null : (known.thought_level ?? null)),
    mode: current("mode") ?? known.mode ?? null
  };
}

const NO_CONTROL = Object.freeze({ step() {}, check() {}, remainingMs: () => undefined });

/**
 * Bring the settings of a conversation to the wanted ones, in the order model,
 * thought_level, mode. `requested` has the values of this call, `saved` the ones to
 * restore, or null on a warm session, whose settings are in place. The only place
 * that changes settings.
 */
export async function applySettings(
  client,
  conversationId,
  { requested, saved = null, capabilities, control = NO_CONTROL, onApplied = () => {} }
) {
  const options = () => capabilities.getSnapshot().config_options ?? [];
  const validOptionValues = (id) => optionValues(findOption(options(), id));
  const refused = (id, value, rpcError = null) =>
    createBridgeError(
      "INVALID_CONFIG_OPTION",
      rpcError
        ? `agy refused ${id} "${value}": ${rpcError.message}`
        : `agy does not offer ${id} "${value}". Valid values: ${validOptionValues(id).join(", ") || "(none)"}.`,
      {
        config_id: id,
        requested: value,
        valid_values: validOptionValues(id),
        ...(rpcError ? { rpc_code: rpcError.details.rpc_code } : {})
      }
    );

  let config = readConfig(options(), saved ?? {});

  async function set(id, value) {
    if (findOption(options(), id)?.currentValue === value) return;
    control.check();
    let answer;
    try {
      answer = await client.setConfigOption(conversationId, id, value, { timeoutMs: control.remainingMs() });
    } catch (error) {
      throw error.details?.rpc_code === undefined ? error : refused(id, value, error);
    }
    capabilities.updateConfigOptions(answer?.configOptions);
    config = readConfig(options(), { ...config, [id]: value });
    // First save what agy now uses, then look at the token: a cancel must not hide it.
    onApplied(config);
    control.check();
  }

  const model = requested.model ?? saved?.model ?? null;
  const wanted =
    requested.model || requested.thought_level || saved?.model
      ? capabilities.validateModelAndEffort({ model, thought_level: requested.thought_level ?? null })
      : { model: null, thought_level: null };

  if (wanted.model) await set("model", wanted.model);

  if (wanted.thought_level) {
    if (!validOptionValues("thought_level").includes(wanted.thought_level)) throw refused("thought_level", wanted.thought_level);
    await set("thought_level", wanted.thought_level);
  } else if (saved?.thought_level && !requested.model && findOption(options(), "thought_level")) {
    if (!validOptionValues("thought_level").includes(saved.thought_level)) throw refused("thought_level", saved.thought_level);
    await set("thought_level", saved.thought_level);
  }

  const mode = requested.mode ?? saved?.mode ?? null;
  if (mode) {
    const modeOption = findOption(options(), "mode");
    if (modeOption && !optionValues(modeOption).includes(mode)) throw refused("mode", mode);
    await set("mode", mode);
  }

  return { config, configOptions: options() };
}

/**
 * Create the manager of all children of one daemon.
 * `onChildExit` is called when a child ended that the bridge did not close, after the
 * processes it left were stopped. `canSleep` can postpone the sleep of a session.
 */
export function createLifecycleManager({
  env = process.env,
  createClient = createAcpClient,
  stateStore = {},
  processOps = {},
  trackerIntervalMs = TRACKER_INTERVAL_MS,
  closeGraceMs = CLOSE_GRACE_MS,
  orphanGraceMs = STOP_GRACE_MS,
  defaultIdleTtlSeconds = DEFAULT_IDLE_TTL_SECONDS,
  onChildExit = () => {},
  onHibernate = () => {},
  canSleep = () => true
} = {}) {
  const store = { updateSessionState, listSessionStates, writeDescendants, readDescendants, clearDescendants, ...stateStore };
  const ops = { DescendantTracker, descendantsOf, getOwnProcessGroup, listProcesses, processStartTime, signalGroup, signalProcess, ...processOps };

  // sessionId -> { client, childPid, childStart, conversationId, idleTtlSeconds, idleTimer,
  //                tracker, table, records, commandRunning, closing, hibernating }
  const children = new Map();

  /** Change state.json. A session whose folder is gone has nothing to change. */
  function saveState(sessionId, change) {
    try {
      return store.updateSessionState(sessionId, change, { env });
    } catch (error) {
      if (error?.code === "SESSION_NOT_FOUND") return null;
      throw error;
    }
  }

  // ---- Processes ----

  /** Stop the processes of `rows` that still run: SIGTERM, then SIGKILL. Returns those that ran. */
  async function stopProcesses(rows, graceMs) {
    if (rows.length === 0) return [];
    const ownGroup = ops.getOwnProcessGroup();
    const signalAll = (targets, signal) => {
      for (const pgid of new Set(targets.map((row) => row.pgid))) {
        if (pgid > 1 && pgid !== ownGroup && pgid !== process.pid) ops.signalGroup(pgid, signal);
      }
      for (const { pid } of targets) {
        if (pid !== process.pid) ops.signalProcess(pid, signal);
      }
    };
    const found = findRunning(rows, ops.listProcesses());
    let left = found;
    for (const [signal, waitMs] of [["SIGTERM", graceMs], ["SIGKILL", KILL_WAIT_MS]]) {
      if (left.length === 0) break;
      signalAll(left, signal);
      const deadline = Date.now() + waitMs;
      while (left.length > 0 && Date.now() < deadline) {
        await sleep(STOP_POLL_MS);
        left = findRunning(left, ops.listProcesses());
      }
    }
    return found;
  }

  function saveRecords(sessionId, entry) {
    const descendants = [...entry.records.values()].map(({ fromEndedTurn, ...row }) => row);
    try {
      if (descendants.length === 0) store.clearDescendants(sessionId, { env });
      else store.writeDescendants(sessionId, { root_pid: entry.childPid, root_start: entry.childStart, descendants }, { env });
    } catch {
      // only a later daemon needs the file; this one has the records in memory
    }
  }

  function startTracker(sessionId, entry) {
    if (!entry.childPid) return;
    entry.tracker = new ops.DescendantTracker(entry.childPid, {
      intervalMs: trackerIntervalMs,
      list: () => {
        entry.table = ops.listProcesses();
        return entry.table;
      },
      onGrow: (rows) => {
        for (const row of rows) {
          const key = processKey(row);
          if (!entry.records.has(key)) entry.records.set(key, { ...row, in_command: entry.commandRunning, fromEndedTurn: false });
        }
        saveRecords(sessionId, entry);
      }
    });
    entry.tracker.start();
  }

  /** Look at the process table once more, then stop looking. */
  function stopTracker(entry) {
    if (!entry.tracker) return;
    entry.tracker.poll();
    entry.tracker.stop();
    entry.tracker = null;
  }

  function runningBackground(entry) {
    const records = [...entry.records.values()].filter((record) => record.fromEndedTurn);
    if (records.length === 0) return [];
    const running = new Set(findRunning(records, ops.listProcesses()).map(processKey));
    return records.filter((record) => running.has(processKey(record))).map(toCommandInfo);
  }

  function listBackgroundCommands(sessionId) {
    const entry = openEntry(sessionId);
    return entry ? runningBackground(entry) : [];
  }

  // ---- One child ----

  /** The child of a session, unless it is being closed. */
  function openEntry(sessionId) {
    const entry = children.get(sessionId);
    return entry && !entry.closing ? entry : null;
  }

  /**
   * Make `client` the child of the session, right after it was started. Without an older
   * child to close first, this happens before the function returns.
   */
  async function registerActiveChild(sessionId, { client, idleTtlSeconds = null }) {
    const previous = children.get(sessionId);
    if (previous) {
      closeChild(sessionId, previous);
      await awaitHibernation(sessionId);
    }
    const childPid = client.pid ?? null;
    const entry = {
      client,
      childPid,
      childStart: childPid ? ops.processStartTime(childPid) : null,
      conversationId: null,
      idleTtlSeconds,
      idleTimer: null,
      tracker: null,
      table: [],
      records: new Map(),
      commandRunning: false,
      closing: null,
      hibernating: null
    };
    children.set(sessionId, entry);
    client.on("exit", (info) => {
      if (!entry.closing) entry.closing = cleanUpAfterExit(sessionId, entry, info);
    });
    const state = saveState(sessionId, (s) => ({
      ...s,
      child_generation: s.child_generation + 1,
      child_pid: entry.childPid,
      child_start: entry.childStart
    }));
    return { generation: state?.child_generation ?? 1, childPid: entry.childPid, childStart: entry.childStart };
  }

  /** The child is ready: `session/new` or `session/resume` has answered. */
  function setConversationId(sessionId, conversationId) {
    const entry = children.get(sessionId);
    if (entry) entry.conversationId = conversationId;
  }

  /** The child is gone: save that, and which background commands went with it. */
  function forgetChild(sessionId, entry, stoppedCommands) {
    entry.records.clear();
    children.delete(sessionId);
    saveState(sessionId, (s) => ({
      ...s,
      child_pid: null,
      child_start: null,
      stopped_commands: [...s.stopped_commands, ...stoppedCommands]
    }));
    saveRecords(sessionId, entry);
  }

  /** Close the child and stop what it leaves behind. A second call joins the first. */
  function closeChild(sessionId, entry, { sendSessionClose = true, graceMs = closeGraceMs } = {}) {
    const close = async () => {
      clearTimeout(entry.idleTimer);
      stopTracker(entry);
      const stoppedCommands = runningBackground(entry);
      if (sendSessionClose && entry.conversationId !== null && entry.client.alive) {
        await entry.client.sessionClose(entry.conversationId, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS }).catch(() => {});
      }
      await entry.client.close({ graceMs }).catch(() => {});
      const swept = await stopProcesses([...entry.records.values()], STOP_GRACE_MS);
      forgetChild(sessionId, entry, stoppedCommands);
      return { stoppedCommands, sweptPids: swept.map(({ pid }) => pid) };
    };
    entry.closing ??= close();
    return entry.closing;
  }

  async function cleanUpAfterExit(sessionId, entry, { code = null, signal = null } = {}) {
    clearTimeout(entry.idleTimer);
    entry.tracker?.stop();
    entry.tracker = null;
    const stoppedCommands = runningBackground(entry);
    const swept = await stopProcesses([...entry.records.values()], STOP_GRACE_MS);
    forgetChild(sessionId, entry, stoppedCommands);
    onChildExit(sessionId, { code, signal, stoppedCommands });
    return { stoppedCommands, sweptPids: swept.map(({ pid }) => pid) };
  }

  async function closeSessionChild(sessionId, options = {}) {
    const entry = children.get(sessionId);
    return entry ? closeChild(sessionId, entry, options) : { stoppedCommands: [], sweptPids: [] };
  }

  // ---- Turns ----

  function markTurnStarted(sessionId) {
    const entry = openEntry(sessionId);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    entry.tracker?.stop();
    entry.commandRunning = false;
    startTracker(sessionId, entry);
  }

  /** Does a command tool call run now? Processes first seen meanwhile may be background commands. */
  function setCommandRunning(sessionId, running) {
    const entry = openEntry(sessionId);
    if (!entry?.tracker || entry.commandRunning === running) return;
    if (!running) entry.tracker.poll();
    entry.commandRunning = running;
  }

  /** Keep only the background commands that still run, and start the idle timer. */
  function markTurnEnded(sessionId, { idleTtlSeconds } = {}) {
    const entry = openEntry(sessionId);
    if (!entry) return;
    if (entry.tracker) {
      stopTracker(entry);
      const running = new Set(findRunning([...entry.records.values()], entry.table).map(processKey));
      for (const [key, record] of entry.records) {
        if (running.has(key) && isBackgroundCommand(record, entry.childPid)) record.fromEndedTurn = true;
        else entry.records.delete(key);
      }
      saveRecords(sessionId, entry);
    }
    entry.commandRunning = false;
    resumeIdleTimer(sessionId, { idleTtlSeconds });
  }

  // ---- Sleep and wake ----

  function pauseIdleTimer(sessionId) {
    clearTimeout(children.get(sessionId)?.idleTimer);
  }

  /** Run the whole idle time again. */
  function resumeIdleTimer(sessionId, { idleTtlSeconds } = {}) {
    const entry = openEntry(sessionId);
    if (!entry) return;
    if (idleTtlSeconds !== undefined) entry.idleTtlSeconds = idleTtlSeconds;
    startIdleTimer(sessionId, entry, 0);
  }

  function startIdleTimer(sessionId, entry, minMs) {
    clearTimeout(entry.idleTimer);
    const idleMs = (entry.idleTtlSeconds ?? defaultIdleTtlSeconds) * 1000;
    if (!Number.isFinite(idleMs)) return;
    entry.idleTimer = setTimeout(() => {
      const hasToStay = entry.idleTtlSeconds === null && runningBackground(entry).length > 0;
      if (hasToStay || !canSleep(sessionId)) startIdleTimer(sessionId, entry, MIN_IDLE_RETRY_MS);
      else hibernateSession(sessionId);
    }, Math.min(Math.max(idleMs, minMs), MAX_TIMER_MS));
    entry.idleTimer.unref();
  }

  /** Wait until a child that is being closed is gone. Resolves with whether there was one. */
  async function awaitHibernation(sessionId) {
    const entry = children.get(sessionId);
    const leaving = entry?.hibernating ?? entry?.closing;
    if (!leaving) return false;
    await leaving;
    return true;
  }

  /** Close the child of a session and save `sleeping`, unless a turn has been accepted meanwhile. */
  async function hibernateSession(sessionId) {
    const entry = children.get(sessionId);
    const sleeps = async () => {
      const { stoppedCommands } = await closeSessionChild(sessionId);
      const state = saveState(sessionId, (s) => (canWake(s) ? { ...s, status: "sleeping" } : null));
      onHibernate(sessionId, { stoppedCommands });
      return { status: state?.status ?? "sleeping", stoppedCommands };
    };
    if (!entry) return sleeps();
    entry.hibernating ??= sleeps();
    return entry.hibernating;
  }

  /**
   * Start a child for an existing conversation and restore its settings. On any failure
   * the saved settings stay as they were, and the caller closes the child.
   */
  async function wakeSession(
    sessionId,
    { conversationId, cwd, additionalDirectories = [], requested = {}, saved = {}, capabilities, agyBin, env: childEnv = env, clientInfo, idleTtlSeconds = null, control = NO_CONTROL }
  ) {
    const client = createClient({ agyBin, cwd, env: childEnv, clientInfo });
    const earlyUpdates = [];
    const keepUpdate = (event) => earlyUpdates.push(event);
    client.on("update", keepUpdate);
    try {
      await registerActiveChild(sessionId, { client, idleTtlSeconds });
      control.step("initialize");
      await client.initialize({ timeoutMs: control.remainingMs() });
      control.step("session/resume");
      const resumeResult = await resume(client, sessionId, { conversationId, cwd, additionalDirectories }, control);
      setConversationId(sessionId, conversationId);
      control.check();
      capabilities.updateFromSessionResult(resumeResult, { agyVersion: client.agentInfo?.version });
      control.step("settings");
      const { config, configOptions } = await applySettings(client, conversationId, { requested, saved, capabilities, control });
      return { client, resumeResult, config, configOptions, earlyUpdates };
    } finally {
      client.off("update", keepUpdate);
    }
  }

  /**
   * Does `agy` say that the conversation does not exist? 1.5.29 answers a resume of a missing one with an
   * error that can also mean a failed read, and names the reason only for session/load. Anything else is "no".
   */
  async function isConversationMissing(client, { conversationId, cwd }, { rpc_code } = {}, control) {
    if (rpc_code === CONVERSATION_NOT_FOUND) return true;
    if (rpc_code !== RESUME_FAILED || client.agentCapabilities?.loadSession !== true) return false;
    const answer = client.sessionLoad({ sessionId: conversationId, cwd }, { timeoutMs: control.remainingMs() });
    return answer.then(() => false, (error) => error.details?.rpc_code === CONVERSATION_NOT_FOUND);
  }

  async function resume(client, sessionId, { conversationId, cwd, additionalDirectories }, control) {
    try {
      return await client.sessionResume({ sessionId: conversationId, cwd, additionalDirectories }, { timeoutMs: control.remainingMs() });
    } catch (error) {
      if (!(await isConversationMissing(client, { conversationId, cwd }, error.details, control))) throw error;
      throw createBridgeError("CONVERSATION_LOST", `agy does not know the conversation ${conversationId} any more.`, {
        session_id: sessionId,
        conversation_id: conversationId,
        rpc_code: CONVERSATION_NOT_FOUND
      });
    }
  }

  // ---- After a crash, and at the end ----

  /** What the crash of a daemon means for a session, or null when nothing changes. */
  function recoveredState(state) {
    const cause = { cause: "daemon_restarted" };
    if (state.status === "starting") {
      const action = state.turn_start_cursor === null ? "Start a new session: call `run` without `session_id`." : "Send the prompt again with `run`.";
      const error = createBridgeError("ACP_ERROR", "The daemon ended while the session was starting. The prompt was not sent.", cause, { action });
      return { status: "error", end_reason: "daemon_restarted", last_error: serializeError(error) };
    }
    if (CUT_OFF_STATUSES.has(state.status)) {
      const error = createBridgeError("ACP_ERROR", "The daemon ended while a turn was running. The turn did not finish, and files may be partly changed.", cause);
      return { status: "error", end_reason: "daemon_restarted", last_error: serializeError(error) };
    }
    return state.child_pid !== null && canWake(state) ? { status: "sleeping" } : null;
  }

  /**
   * Stop every child and recorded process of a daemon that died, all at once, and correct
   * the saved status. Nobody can talk to such a child any more: its pipes are gone.
   */
  async function recoverOrphansOnStartup() {
    const left = store
      .listSessionStates({ env, includeClosed: true })
      .map((state) => ({ state, records: store.readDescendants(state.session_id, { env }) }))
      .filter(({ state, records }) => state.child_pid !== null || records || recoveredState(state));
    if (left.length === 0) return { recovered: [] };

    const table = ops.listProcesses();
    for (const session of left) {
      const [child] = findRunning([{ pid: session.state.child_pid, start: session.state.child_start }], table);
      session.commands = (session.records?.descendants ?? []).filter((row) => isBackgroundCommand(row, session.records.root_pid));
      session.rows = [...(child ? [child, ...ops.descendantsOf(child.pid, table)] : []), ...(session.records?.descendants ?? [])];
    }
    const stopped = new Set((await stopProcesses(left.flatMap(({ rows }) => rows), orphanGraceMs)).map(processKey));

    const recovered = [];
    for (const { state, commands } of left) {
      const change = recoveredState(state);
      const stoppedCommands = commands.filter((row) => stopped.has(processKey(row))).map(toCommandInfo);
      saveState(state.session_id, (s) => ({
        ...s,
        ...change,
        child_pid: null,
        child_start: null,
        stopped_commands: [...s.stopped_commands, ...stoppedCommands]
      }));
      store.clearDescendants(state.session_id, { env });
      if (!change) continue;
      const neverPrompted = state.status === "starting" && state.turn_start_cursor === null;
      recovered.push({
        session_id: state.session_id,
        previous_status: state.status,
        status: change.status,
        stoppedCommands,
        emptyConversationId: neverPrompted ? state.conversation_id : null
      });
    }
    return { recovered };
  }

  /** Close all children at the same time. Sessions without a turn become `sleeping`. */
  async function stopAll() {
    await Promise.all([...children.keys()].map((sessionId) => hibernateSession(sessionId)));
  }

  return {
    registerActiveChild,
    setConversationId,
    markTurnStarted,
    setCommandRunning,
    markTurnEnded,
    listBackgroundCommands,
    pauseIdleTimer,
    resumeIdleTimer,
    awaitHibernation,
    hibernateSession,
    wakeSession,
    closeSessionChild,
    recoverOrphansOnStartup,
    stopAll,
    getActiveChild: openEntry,
    hasActiveChild: (sessionId) => openEntry(sessionId) !== null
  };
}
