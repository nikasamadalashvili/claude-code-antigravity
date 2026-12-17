# Commands

[Back to the README](../README.md)

The MCP tools and the command line have the same four verbs: `run`, `reply`, `cancel` and `status`. The command line also has `doctor` and `mcp`. Both talk to one daemon, which the first call starts.

On the command line, options are flags (`--thought-level`). In MCP they are fields (`thought_level`).

| Command | Spends quota | What it does |
|---|---|---|
| `agy-bridge run` | With a prompt: yes. Without: no | Start a session, send the next prompt, steer a running turn, or poll |
| `agy-bridge reply` | The turn goes on | Answer permission requests and questions |
| `agy-bridge cancel` | No | Stop the turn. With `--close` also end the session |
| `agy-bridge status` | No | Show the daemon, sessions, models, quota and write locks |
| `agy-bridge doctor` | No | Check the setup and print setup texts |
| `agy-bridge mcp` | No | Run the MCP server on stdin and stdout |
| `agy-bridge --version`, `agy-bridge --help` | No | |

Add `--json` to get the full result as JSON.

| Exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | Error. With `--json`, stdout has `{ "ok": false, "error": { ... } }`. Without, stderr has the message and what to do |
| `2` | Wrong arguments |

## `run`

```text
agy-bridge run [--session <id>] [--cwd <dir>] [--mode accept-edits|default|plan]
  [--model <m>] [--thought-level <l>] [--add-dir <dir>]... [--system-prompt-append <text>]
  [--context <uri=path-or-text>]... [--steer] [--allow-heavy-workflow] [--force]
  [--cursor <n>] [--timeout <sec>] [--max-turn <sec>] [--idle-ttl <sec>]
  [--background] [--prompt-stdin] [--json] [prompt...]
```

What a call does depends on what you pass:

| You pass | What happens |
|---|---|
| `prompt`, no `session_id` | Starts a session |
| `session_id` and `prompt` | Starts the next turn. Wakes the session if it sleeps |
| `session_id`, `prompt` and `steer: true` | Sends the prompt into the running turn. The running command is not stopped |
| `session_id` only | Polls: waits for the turn |

| Flag | MCP field | Rule |
|---|---|---|
| `--session` | `session_id` | Leave out to start a session |
| `--cwd` | `cwd` | Needed for a new session in MCP. On the command line the default is the current folder |
| `--mode` | `mode` | `accept-edits` (default), `default` or `plan`. An existing session keeps its mode until you pass another one. `auto` is refused |
| `--model` | `model` | An id from `status`. Without it, `agy` uses its default |
| `--thought-level` | `thought_level` | A level that `agy` offers for that model. A new `model` without a level drops the saved level |
| `--add-dir` | `additional_directories` | New sessions only |
| `--system-prompt-append` | `system_prompt_append` | New sessions only |
| `--context` | `embedded_context` | Files or text to attach. In MCP: a list of `{ uri, text, mime_type }`, or `blob` (Base64) instead of `text` |
| `--steer` | `steer` | Only while the status is `running`. Not together with `mode`, `model` or `thought_level` |
| `--allow-heavy-workflow` | `allow_heavy_workflow` | Needed for `/boost`, `/swarm`, `/goal`, `/teamwork`, `/learn` and `/run-workflow` |
| `--force` | `force` | Write although another session holds the checkout |
| `--cursor` | `cursor` | Return only what is newer. Without it, a poll starts at the current turn |
| `--timeout` | `timeout_seconds` | How long to wait. Default 90, at most 110. `0` returns at once |
| `--max-turn` | `max_turn_seconds` | Limit of this turn. Default 1800. Time spent waiting for an answer does not count |
| `--idle-ttl` | `idle_ttl_seconds` | Time without a turn before the session sleeps. Default 600. Saved for the session |
| `--background` | | The same as `--timeout 0`, and Ctrl+C does not cancel the turn |
| `--prompt-stdin` | | Read the prompt from stdin. Without `--session` this happens by itself when stdin is not a terminal |

The time counts from when the command line tool or the MCP server receives the call. Starting the daemon and `agy` is part of it.

```bash
# Start a session in the current folder
agy-bridge run --json "Summarize the architecture of this repo"

# Attach a diff
git diff > /tmp/patch.diff
agy-bridge run --mode default --context diff:///working-tree=/tmp/patch.diff --json "Review this diff. Do not edit files."

# Start in the background, then poll
agy-bridge run --background --json "Run the tests and fix the failures"
agy-bridge run --session <session_id> --json

# Steer
agy-bridge run --session <session_id> --steer --json "Only look at tests/cli.test.mjs"
```

Ctrl+C in a foreground `run` or `reply` cancels the turn that it started or waits for.

### Slash commands

Only the slash commands at the start of the prompt are checked, all of them: `/plan /goal x` needs the flag too.

- `/plan` needs no flag. `agy` writes a plan file and ends the turn. To leave plan mode, send the next `run` with `mode: "accept-edits"`.
- `/boost`, `/swarm`, `/goal`, `/teamwork`, `/learn` and `/run-workflow` are refused with `HEAVY_WORKFLOW_BLOCKED` without the flag.
- `/schedule` is always refused with `WORKFLOW_UNSUPPORTED`. Its timer stops when the session sleeps.

## `reply`

```text
agy-bridge reply --session <id> [--request <id>] [--allow | --deny | --cancel] [--scope once|session]
  [--accept | --decline] [--answers-json <json>] [--cursor <n>] [--timeout <sec>] [--json]
```

Answers requests from `pending_requests`, then waits like `run`. Either name one request, or pass several in `answers` (on the command line: a JSON array in `--answers-json` or on stdin). If one answer of a call is not valid, none of them is used.

**Permission** (`kind: "permission"`): `decision` is `allow`, `deny` or `cancel`.

- `scope: "session"` allows the identical command for the rest of the session. If `agy` sends a working directory, it must be identical too. On a request without a command it counts once, with the warning `scope_not_supported`.
- After `deny`, look at `status` and `denied_actions`. The turn may have ended (`denied_turn_ended`), or `agy` may go on. The bridge never sends a prompt by itself.

**Question** (`kind: "question"`): `action` is `accept`, `decline` or `cancel`.

- `accept` needs `responses`, one entry for each question id. An entry has an option (`option_id`, `option_ids`, `label` or `labels`) or `other_text`, not both.
- After `decline` the turn goes on without an answer.

```bash
agy-bridge reply --session <session_id> --request 1 --allow --scope session --json
agy-bridge reply --session <session_id> --request 2 --deny --json
agy-bridge reply --session <session_id> --request 3 --accept \
  --answers-json '{"q1":{"option_id":"2"},"q2":{"labels":["Cat","Dog"]}}' --json
agy-bridge reply --session <session_id> \
  --answers-json '[{"request_id":"4","decision":"allow"},{"request_id":"5","decision":"deny"}]' --json
```

## `cancel`

```text
agy-bridge cancel --session <id> [--close] [--json]
```

Stops the turn, also while the session starts, wakes or changes its settings. Without an active turn it cancels open requests, or does nothing. With `--close` the session then ends as `closed`, and nothing can open it again.

The result has `previous_status`, `status`, `end_reason`, `closed`, `background_commands`, `stopped_commands` and `swept_pids` (processes that the bridge had to stop itself). The cancelled `run` returns a normal result with `status: "cancelled"`, not an error.

In MCP, a client that cancels a `run` or `reply` call (`notifications/cancelled`) also cancels the turn. Cancelling a `status` call cancels nothing.

## `status`

```text
agy-bridge status [--session <id>] [--cwd <dir>] [--include-closed] [--cursor <n>]
  [--skills-query <term>] [--refresh-quota] [--json]
```

Read-only. Without `--session` it lists the 20 newest sessions, and `sessions_total` says how many there are. With `--session` it returns one session in detail.

| Field | What it is |
|---|---|
| `daemon` | Its pid, version, state folder, number of active turns, and `daemon_upgrade_pending` |
| `sessions`, `session` | The list, or the one session |
| `models`, `modes`, `config_options`, `available_commands` | What `agy` reported last. `null` before the first session |
| `capabilities` | Where that comes from: `source` is `live`, `cached` (from an earlier session) or `none` |
| `matching_skills` | Installed Antigravity skills that match `--skills-query` |
| `leases` | Which session holds which checkout |
| `quota` | The last known values. `--refresh-quota` reads them again |

`status` does not keep a turn alive. Only `run` and `reply` do.

## `doctor`

```text
agy-bridge doctor [--json]
```

Checks macOS, Node, the `agy` version, quota, the socket path and the daemon. A daemon that does not answer is a failure, and its pid is shown. It also prints a setup text for each harness, with the supported and the untested ones apart, and a note about paid credits. It starts no daemon, writes no file and spends no quota. Exit code `0` means that every check passed.

## `mcp`

`agy-bridge mcp` is the MCP server. It has the tools `run`, `reply`, `cancel` and `status`, and supports MCP `2026-07-28` and the older versions with `initialize`. A result is JSON text in `content`. An error of the bridge is the same with `isError: true`.

When the MCP server ends, the turns go on, unless the client had cancelled them.

## Results

`run` and `reply` return the same fields. The important ones:

| Field | Meaning |
|---|---|
| `session_id` | The bridge's id of the session. Always present |
| `conversation_id` | `agy`'s own id. `null` until `agy` has created the conversation |
| `status`, `end_reason` | See below |
| `prompt_sent` | `false`: the last prompt did not reach `agy`. With `starting` it is not sent yet |
| `response_text` | After the turn: the whole answer. During it: the text after `cursor` |
| `pending_requests` | Open permission requests and questions |
| `denied_actions` | What was denied in this turn |
| `cursor` | Pass it to the next poll to get only what is new |
| `events` | Tool calls and other events after `cursor`, without the text of the answer |
| `truncated` | `true`: the result was cut to at most 45,000 bytes. The end of the answer is kept |
| `pending_total` | Only when not all open requests fit: how many there are |
| `events_path` | File with the full log of the session |
| `background_commands` | Commands of earlier turns that still run, such as a dev server |
| `stopped_commands` | Such commands that were stopped when the session slept or closed, or after a crash |
| `usage`, `quota` | Context usage and tokens of the turn, and the last known quota |
| `agy_version_untested` | `true`: this `agy` is newer than 1.5.29, the newest version that was measured |
| `warnings` | Texts that start with a code, such as `quota_unknown` |
| `error` | `null`, or why the turn or the start failed |

A request that is too large for a result has `too_large: true` and no options or questions. Deny, decline or cancel it.

### Statuses

| Status | Meaning |
|---|---|
| `starting` | The turn is accepted, its prompt is not sent yet |
| `running` | `agy` is working |
| `waiting_permission` | At least one permission request is open |
| `waiting_question` | Only questions are open |
| `cancelling` | The turn is being cancelled |
| `idle` | The turn ended normally. With any `stop_reason` other than `end_turn`, the answer may be cut or refused |
| `denied_turn_ended` | The turn ended with no text after the last denial |
| `cancelled` | The turn was cancelled, by a caller or by a limit |
| `sleeping` | `agy` was closed to save resources. The next prompt wakes the session |
| `error` | The turn was cut off, or the start failed |
| `closed` | Ended for good |

### `end_reason`

It is `null` unless a failure or a limit ended the turn.

| Value | Meaning |
|---|---|
| `unattended` | No `run` or `reply` for 15 minutes |
| `max_turn` | The turn ran longer than `max_turn_seconds` |
| `child_exited` | `agy` stopped during the turn |
| `daemon_restarted` | The daemon stopped during the turn |
| `prompt_error` | `agy` answered the prompt with an error |

After the last three, files may be partly changed if `prompt_sent` is `true`. The bridge never sends the prompt again.

## Errors

Every error has `code`, `message`, `details`, `retryable` and `action`. `action` says what to do. `retryable: true` means that the same call can succeed later.

| Code | When |
|---|---|
| `INVALID_PARAMS` | A field is missing or wrong, or a folder does not exist. `details.field` names it |
| `MODE_UNSUPPORTED` | The mode is `auto` or unknown |
| `HEAVY_WORKFLOW_BLOCKED`, `WORKFLOW_UNSUPPORTED` | See "Slash commands" |
| `WRITE_LEASE_CONFLICT` | Another session is writing in this checkout. `details.holder_session_id` names it |
| `SESSION_NOT_FOUND` | Unknown `session_id` |
| `INVALID_STATE` | The call does not fit the status of the session |
| `STEER_WHILE_PENDING` | A steer while a request is open, or `agy` refused the steer. The steer had no effect |
| `REQUEST_ALREADY_ANSWERED` | The first answer was used |
| `INVALID_CONFIG_OPTION` | `agy` does not offer this model or level. `details.valid_values` lists what it offers |
| `QUOTA_EXHAUSTED` | A limit of the model's group is used up. `details.reset_time` says until when |
| `AGY_AUTH_REQUIRED` | Nobody is signed in to `agy` |
| `AGY_NOT_FOUND`, `AGY_VERSION_UNSUPPORTED`, `AGY_INCOMPATIBLE` | `agy` is missing, older than 1.5.28, or does not offer what the bridge needs |
| `PLATFORM_UNSUPPORTED`, `NODE_UNSUPPORTED` | Not macOS, or Node older than 22 |
| `STARTUP_TIMEOUT` | The start took longer than 60 seconds, or the version check longer than 5. `details.step` names the step |
| `CONVERSATION_LOST` | `agy` no longer has the conversation of this session |
| `ACP_ERROR` | Any other failure of `agy` |
| `DAEMON_UNAVAILABLE` | The daemon did not start or did not answer. The call may have been accepted: look in `status` first |
| `DAEMON_STOPPING` | The daemon is shutting down. The client has already tried once more |
| `DAEMON_VERSION_MISMATCH` | Two versions of the bridge are installed that cannot talk to each other |
| `STATE_DIR_MISMATCH` | The running daemon uses another state folder |
| `SOCKET_PATH_TOO_LONG` | The socket path has more than 103 bytes |

## Environment variables

| Variable | Purpose |
|---|---|
| `ANTIGRAVITY_BRIDGE_STATE` | State folder. Wins over `XDG_STATE_HOME` |
| `XDG_STATE_HOME` | The state folder is `antigravity-bridge` in it. Default `~/.local/state` |
| `AGY_BRIDGE_SOCKET_DIR` | Folder of the socket, for tests and sandboxes |
| `AGY_BRIDGE_AGY_BIN` | Another `agy` program, for tests |
| `AGY_LIVE` | `1` runs the live tests |
