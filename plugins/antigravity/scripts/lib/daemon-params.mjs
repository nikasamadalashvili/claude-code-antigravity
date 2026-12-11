// SPDX-License-Identifier: MIT
//
// Checks the types and ranges of the parameters of the four daemon verbs and
// gives them the form the daemon works with (docs/contracts.md §3.4).

import fs from "node:fs";
import path from "node:path";

import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from "./daemon-client.mjs";
import { createBridgeError } from "./errors.mjs";
import { canonicalPath } from "./session-state.mjs";

export const invalidParams = (field, reason) => createBridgeError("INVALID_PARAMS", `Invalid ${field}: ${reason}.`, { field, reason });

const isGiven = (value) => value !== undefined && value !== null;

/** The value of `field`, or null when it is missing or null. */
function read(params, field, type) {
  const value = params[field];
  if (!isGiven(value)) return null;
  if (typeof value !== type) throw invalidParams(field, `must be a ${type}`);
  return value;
}

/** Like `read`; an empty string counts as missing. */
const readText = (params, field) => read(params, field, "string") || null;
const readFlag = (params, field) => read(params, field, "boolean") ?? false;

function readNumber(params, field, { aboveZero = false } = {}) {
  const value = read(params, field, "number");
  if (value === null) return null;
  if (!Number.isFinite(value) || value < 0 || (aboveZero && value === 0)) {
    throw invalidParams(field, aboveZero ? "must be a number above 0" : "must be a number of 0 or more");
  }
  return value;
}

function readWait(params) {
  const seconds = readNumber(params, "timeout_seconds") ?? DEFAULT_WAIT_SECONDS;
  if (seconds <= MAX_WAIT_SECONDS) return { waitSeconds: seconds, warnings: [] };
  const warning = `timeout_clamped: timeout_seconds was ${seconds}; the longest wait is ${MAX_WAIT_SECONDS}.`;
  return { waitSeconds: MAX_WAIT_SECONDS, warnings: [warning] };
}

/** An existing folder. A relative path has no meaning here: the daemon has its own working directory. */
function checkFolder(folder, field) {
  if (typeof folder !== "string" || !path.isAbsolute(folder)) throw invalidParams(field, "must be an absolute path");
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw invalidParams(field, `${folder} is not an existing folder`);
  return canonicalPath(folder);
}

function readFolders(params) {
  const folders = params.additional_directories;
  if (!isGiven(folders)) return [];
  if (!Array.isArray(folders)) throw invalidParams("additional_directories", "must be an array of folders");
  return folders.map((folder, i) => checkFolder(folder, `additional_directories[${i}]`));
}

function readEmbeddedContext(params) {
  const items = params.embedded_context;
  if (!isGiven(items)) return [];
  if (!Array.isArray(items)) throw invalidParams("embedded_context", "must be an array");
  items.forEach((item, i) => {
    const field = `embedded_context[${i}]`;
    if (typeof item?.uri !== "string" || item.uri === "") throw invalidParams(`${field}.uri`, "must be a non-empty string");
    const contents = [item.text, item.blob].filter((value) => value !== undefined);
    if (contents.length !== 1) throw invalidParams(field, "must have exactly one of text and blob");
    if (typeof contents[0] !== "string") throw invalidParams(field, "text or blob must be a string");
    if (item.mime_type !== undefined) read(item, "mime_type", "string");
  });
  return items;
}

const NEW_SESSION_OPTIONS = ["additional_directories", "system_prompt_append"];
const SETTINGS = ["mode", "model", "thought_level"];

/** Check 1 of `run`: types, ranges, folders, and options that cannot apply to this call. */
export function parseRunParams(params) {
  const sessionId = readText(params, "session_id");
  const options = {
    sessionId,
    prompt: readText(params, "prompt"),
    mode: read(params, "mode", "string"),
    model: readText(params, "model"),
    thoughtLevel: readText(params, "thought_level"),
    embeddedContext: readEmbeddedContext(params),
    steer: readFlag(params, "steer"),
    allowHeavyWorkflow: readFlag(params, "allow_heavy_workflow"),
    force: readFlag(params, "force"),
    cursor: readNumber(params, "cursor"),
    maxTurnSeconds: readNumber(params, "max_turn_seconds", { aboveZero: true }),
    idleTtlSeconds: readNumber(params, "idle_ttl_seconds"),
    ...readWait(params)
  };

  if (sessionId) {
    const unusable = NEW_SESSION_OPTIONS.find((field) => isGiven(params[field]));
    if (unusable) throw invalidParams(unusable, "applies only to a new session");
  }
  if (options.steer) {
    if (!sessionId) throw invalidParams("steer", "needs the session_id of a running turn");
    if (!options.prompt) throw invalidParams("prompt", "is required with steer: true");
    const unusable = SETTINGS.find((field) => isGiven(params[field]));
    if (unusable) throw invalidParams(unusable, "cannot change while a turn is running, so it cannot be used with steer: true");
  }
  if (sessionId) return options;

  if (!isGiven(params.cwd)) throw invalidParams("cwd", "is required for a new session");
  const cwd = checkFolder(params.cwd, "cwd");
  const additionalDirectories = readFolders(params);
  if (!options.prompt) throw invalidParams("prompt", "is required for a new session");
  return { ...options, cwd, additionalDirectories, systemPromptAppend: readText(params, "system_prompt_append") };
}

export function parseReplyParams(params) {
  const sessionId = readText(params, "session_id");
  if (!sessionId) throw invalidParams("session_id", "is required");
  const { answers, request_id, decision, scope, action, responses } = params;
  if (isGiven(answers) && (!Array.isArray(answers) || answers.length === 0)) {
    throw invalidParams("answers", "must be an array with at least one answer");
  }
  if (!isGiven(answers) && !isGiven(request_id)) throw invalidParams("answers", "either answers or request_id is required");
  const list = isGiven(answers) ? answers : [{ request_id, decision, scope, action, responses }];

  const ids = new Set();
  list.forEach((answer, i) => {
    const field = isGiven(answers) ? `answers[${i}].request_id` : "request_id";
    if (typeof answer?.request_id !== "string" || answer.request_id === "") throw invalidParams(field, "must be a non-empty string");
    if (ids.has(answer.request_id)) throw invalidParams(field, `${answer.request_id} is answered twice in this call`);
    ids.add(answer.request_id);
  });
  return { sessionId, answers: list, cursor: readNumber(params, "cursor"), ...readWait(params) };
}

export function parseCancelParams(params) {
  const sessionId = readText(params, "session_id");
  const callId = readText(params, "call_id");
  if (sessionId && callId) throw invalidParams("call_id", "cannot be used together with session_id");
  if (!sessionId && !callId) throw invalidParams("session_id", "is required");
  return { sessionId, callId, close: readFlag(params, "close") };
}

export function parseStatusParams(params) {
  const cwd = readText(params, "cwd");
  return {
    sessionId: readText(params, "session_id"),
    cwd: cwd && checkFolder(cwd, "cwd"),
    includeClosed: readFlag(params, "include_closed"),
    cursor: readNumber(params, "cursor"),
    skillsQuery: readText(params, "skills_query"),
    refreshQuota: readFlag(params, "refresh_quota")
  };
}
