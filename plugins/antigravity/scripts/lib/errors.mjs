// SPDX-License-Identifier: MIT
//
// The error codes a caller can see, what each one asks the caller to do, and
// the form in which errors cross the daemon socket (docs/contracts.md §3.7).

const MAX_ERROR_TEXT_CHARS = 2_000;

const entry = (retryable, action) => Object.freeze({ retryable, action });

export const ERROR_TABLE = Object.freeze({
  INVALID_PARAMS: entry(false, "Correct the field named in `details.field` and send the call again."),
  MODE_UNSUPPORTED: entry(false, "Use one of `details.allowed_modes`."),
  HEAVY_WORKFLOW_BLOCKED: entry(
    false,
    "Ask the user. If they agree, send the same call with `allow_heavy_workflow: true`."
  ),
  WORKFLOW_UNSUPPORTED: entry(
    false,
    "Use a scheduler outside `agy`: the timer of `/schedule` stops when the session sleeps."
  ),
  WRITE_LEASE_CONFLICT: entry(
    true,
    "Wait until the holder's turn ends or cancel it, use a git worktree that you created, or pass `force: true`."
  ),
  SESSION_NOT_FOUND: entry(false, "Call `status` to list the sessions, or start a new one with `run`."),
  INVALID_STATE: entry(false, "Call `status` with this `session_id` and use a verb that fits its status."),
  STEER_WHILE_PENDING: entry(false, "Answer the open requests with `reply`, or call `cancel`, then steer again."),
  REQUEST_ALREADY_ANSWERED: entry(
    false,
    "Do nothing: the first answer was used. Poll with `run` to see the result."
  ),
  INVALID_CONFIG_OPTION: entry(false, "Choose one of `details.valid_values`, or leave the setting out."),
  QUOTA_EXHAUSTED: entry(
    true,
    "Wait until `details.reset_time`, or choose a model from the other quota group."
  ),
  AGY_AUTH_REQUIRED: entry(false, "Run `agy` in a terminal and sign in, then send the call again."),
  PLATFORM_UNSUPPORTED: entry(false, "Use macOS: this version supports nothing else."),
  NODE_UNSUPPORTED: entry(false, "Install Node 22 or newer."),
  AGY_NOT_FOUND: entry(
    false,
    "Install `agy`, or start the harness with `agy` on its `PATH`, then run `agy-bridge doctor`."
  ),
  AGY_VERSION_UNSUPPORTED: entry(false, "Run `agy update`."),
  AGY_INCOMPATIBLE: entry(
    false,
    "Update the bridge, or install an `agy` version that the bridge was tested with."
  ),
  STARTUP_TIMEOUT: entry(true, "Try once more. If it fails again, run `agy-bridge doctor`."),
  CONVERSATION_LOST: entry(false, "Start a new session: call `run` without `session_id`."),
  ACP_ERROR: entry(
    false,
    "Read `message`. If a turn was running, files may be partly changed: check them before you send a new prompt."
  ),
  DAEMON_STOPPING: entry(true, "Send the call again."),
  DAEMON_UNAVAILABLE: entry(
    false,
    "The call may have been accepted. Call `status` and look for the session before you send the prompt again. If `status` fails too, run `agy-bridge doctor` and stop the process in `details.pid`."
  ),
  DAEMON_VERSION_MISMATCH: entry(
    false,
    "Update this copy of the bridge to `details.daemon_version` or newer."
  ),
  STATE_DIR_MISMATCH: entry(
    false,
    "Use the same `ANTIGRAVITY_BRIDGE_STATE` or `XDG_STATE_HOME` in both places, or stop the daemon in `details.pid` when it is not busy."
  ),
  SOCKET_PATH_TOO_LONG: entry(false, "Unset `AGY_BRIDGE_SOCKET_DIR` or set it to a shorter path."),
  CANCELLED: entry(false, "Nothing: the caller cancelled this call.")
});

const isKnownCode = (code) => typeof code === "string" && Object.hasOwn(ERROR_TABLE, code);
const tableEntry = (code) => (isKnownCode(code) ? ERROR_TABLE[code] : ERROR_TABLE.ACP_ERROR);

/**
 * Make an Error with code, details, retryable and action. A code outside
 * ERROR_TABLE is allowed for errors that never leave the daemon.
 */
export function createBridgeError(code, message, details = {}, overrides = {}) {
  const error = new Error(message);
  const defaults = tableEntry(code);
  error.code = code;
  error.details = details;
  error.retryable = overrides.retryable ?? defaults.retryable;
  error.action = overrides.action ?? defaults.action;
  return error;
}

function cutText(text) {
  if (text.length <= MAX_ERROR_TEXT_CHARS) return text;
  const cut = text.slice(0, MAX_ERROR_TEXT_CHARS);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function cutStrings(value) {
  if (typeof value === "string") return cutText(value);
  if (Array.isArray(value)) return value.map(cutStrings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutStrings(item)]));
  }
  return value;
}

/** The error object of a socket answer. A code that callers do not know becomes ACP_ERROR. */
export function serializeError(err, { sessionId = null } = {}) {
  const known = isKnownCode(err?.code);
  const defaults = tableEntry(err?.code);
  const message = String(err?.message ?? err);
  const details = { ...(err?.details ?? {}) };
  if (!known) details.cause = String(err?.code ?? message);
  if (sessionId) details.session_id = sessionId;
  return {
    code: known ? err.code : "ACP_ERROR",
    message: cutText(message),
    details: cutStrings(details),
    retryable: err?.retryable ?? defaults.retryable,
    action: err?.action ?? defaults.action
  };
}

/** The client's counterpart of serializeError. */
export function deserializeError(wire) {
  return createBridgeError(wire?.code ?? "ACP_ERROR", wire?.message ?? "Unknown error", wire?.details ?? {}, {
    retryable: wire?.retryable,
    action: wire?.action
  });
}
