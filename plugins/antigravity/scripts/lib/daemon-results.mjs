// SPDX-License-Identifier: MIT
//
// The pure parts of a daemon result: how requests, denials and sessions look to
// the caller, and the warnings (docs/contracts.md §3.4 to §3.6).

import { createBridgeError } from "./errors.mjs";

const QUOTA_GROUPS = ["Gemini Models", "Claude and GPT models"];
const CUT_OFF_REASONS = new Set(["child_exited", "daemon_restarted"]);

export const INTERRUPTED_TEXT =
  "The last turn of this session did not finish. Files may be partly changed. The bridge did not send the prompt again.";

/** Was the last turn of the session cut off after its prompt had been sent? */
export const wasInterrupted = (state) => CUT_OFF_REASONS.has(state.end_reason) && state.prompt_sent;

export function toPermissionItem(parsed, requestId) {
  const { raw_id, shape, options, ...item } = parsed;
  return { ...item, request_id: requestId, kind: "permission", options };
}

export function toQuestionItem(normalized, requestId) {
  const { raw_id, ...item } = normalized;
  return { ...item, request_id: requestId };
}

export const toDeniedAction = ({ request_id, tool_call_id, tool_name, title, command, path }) => ({
  request_id,
  tool_call_id,
  tool_name,
  title,
  command,
  path
});

/** Why the quota values in a result are incomplete, or null. */
function quotaWarning(quota, unreadable) {
  if (unreadable) return "quota_unknown: The quota could not be read for this prompt.";
  if (!quota) return "quota_unknown: The quota has not been read yet.";
  const missing = QUOTA_GROUPS.filter((name) => !quota.groups.some((group) => group.name === name));
  return missing.length > 0 ? `quota_unknown: agy reported no values for ${missing.map((name) => `"${name}"`).join(" and ")}.` : null;
}

/** The warnings that follow from the state of a session. `extra` are those of this call or turn. */
export function sessionWarnings({ state, quota, quotaUnreadable, extra }) {
  return [
    ...extra,
    wasInterrupted(state) && `last_turn_interrupted: ${INTERRUPTED_TEXT}`,
    !state.prompt_sent && state.status !== "starting" && "prompt_not_sent: The last prompt was not sent to agy.",
    state.steer_not_sent && `steer_not_sent: ${state.steer_not_sent}`,
    quotaWarning(quota, quotaUnreadable),
    state.usage.context_used === null && "usage_unknown: agy has not reported the context usage of this session yet."
  ].filter(Boolean);
}

/** One entry of `sessions` in a `status` result. */
export const toSessionSummary = (state, { status, pendingCount, leaseHeld }) => ({
  session_id: state.session_id,
  conversation_id: state.conversation_id,
  status,
  end_reason: state.end_reason,
  cwd: state.cwd,
  repo_root: state.repo_root,
  title: state.title,
  config: state.desired_config,
  pending_count: pendingCount,
  lease_held: leaseHeld,
  usage: state.usage,
  created_at: state.created_at,
  updated_at: state.updated_at,
  closed_at: state.closed_at
});

const START_NEW = "Start a new session: call `run` without `session_id`.";
const ANSWER_FIRST = "Answer the open requests with `reply`, or call `cancel`, then send the prompt again.";
const TURN_RUNS = "Poll until the turn ends, pass `steer: true`, or call `cancel` first.";
const REQUEST_GONE = "Send a new prompt with `run`: the request was cancelled.";

/** INVALID_STATE with the advice that fits the reason (docs/contracts.md §3.7). */
export function invalidState(view, reason, expected) {
  const { sessionId, status, pendingIds } = view;
  const [message, action] = {
    closed: [`Session ${sessionId} is closed.`, START_NEW],
    never_prompted: [`Session ${sessionId} never received its first prompt and cannot be continued.`, START_NEW],
    requests_open: [`Session ${sessionId} has open requests: ${pendingIds.join(", ")}.`, ANSWER_FIRST],
    turn_runs: [`Session ${sessionId} has an active turn (${status}).`, TURN_RUNS],
    no_turn: [`Session ${sessionId} has no running turn to steer (${status}).`],
    no_request: [`Session ${sessionId} has no open request (${status}).`],
    unattended: [`The request was cancelled after ${view.unattendedMinutes} minutes without contact.`, REQUEST_GONE]
  }[reason];
  const details = { session_id: sessionId, status, expected, ...(pendingIds.length > 0 ? { pending_request_ids: pendingIds } : {}) };
  return createBridgeError("INVALID_STATE", message, details, { action });
}
