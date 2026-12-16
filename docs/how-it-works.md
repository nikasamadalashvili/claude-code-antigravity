# How it works

[Back to the README](../README.md)

`agy` offers the Agent Client Protocol (ACP): another program can start `agy acp`, send prompts and answer its requests. The bridge is such a program. A daemon runs `agy` and keeps the sessions. The command line tool and the MCP server are thin: they pass a call to the daemon and return its answer.

```mermaid
flowchart TD
    H["Claude Code, Codex, Grok Build, a terminal"]
    CLI["agy-bridge (command line)"]
    MCP["agy-bridge mcp (MCP server)"]
    DAEMON["Daemon<br/>one for each macOS user"]
    ACP1["agy acp<br/>session 1"]
    ACP2["agy acp<br/>session 2"]
    STATE["State folder<br/>sessions, quota, models"]

    H --> CLI
    H --> MCP
    CLI -->|Unix socket| DAEMON
    MCP -->|Unix socket| DAEMON
    DAEMON --> ACP1
    DAEMON --> ACP2
    DAEMON --> STATE
```

**Words used here.** A *session* is one conversation with `agy`. A *turn* is everything from one prompt until `agy` stops. A *child* is the `agy acp` process of one session. A *caller* is the agent, script or person that uses the bridge.

## The daemon

- The first call starts it. There is one for each macOS user, and it goes on when the harness or the MCP server ends.
- It listens on a Unix socket in the temp folder that macOS gives each user (`getconf DARWIN_USER_TEMP_DIR`), not in `TMPDIR`, because harnesses set different `TMPDIR` values. Only your user can open it.
- It starts `agy` with the environment of the `run` call, without `GEMINI_API_KEY` and `GOOGLE_API_KEY`. It keeps that environment in memory and writes it to no file.
- Its state folder is fixed when it starts. A caller with another state folder gets `STATE_DIR_MISMATCH`.
- A newer version of the bridge restarts it, but not while it is busy: a turn is active, a background command runs, or a request is open. Until then `daemon_upgrade_pending` is `true`. An older version never restarts it.

## Sessions and turns

Each session has two ids. `session_id` is made by the bridge and exists at once. `conversation_id` is `agy`'s own id and is `null` until `agy` has created the conversation.

A new session goes through these steps. They run in the daemon, so a caller that stops waiting does not stop them.

1. Check the parameters, the mode, the slash commands and the write lock. A refusal starts no `agy`.
2. Check the `agy` version, start `agy acp`, create the conversation and set model, level and mode. After 60 seconds this fails with `STARTUP_TIMEOUT`.
3. Check quota for the model that the session uses.
4. Send the prompt.

If a new session fails before step 4, its child is closed and the empty conversation is deleted.

**Waiting.** `run` and `reply` return after at most 110 seconds (default 90). Claude Code moves an MCP call to the background after two minutes, according to its documentation. A longer turn returns `running`, and the caller polls. When the turn ends, the result has the whole answer.

**Steering.** `run` with `steer: true` sends a prompt into the running turn. The command that is running is not stopped, and the text from before and after belongs to one answer.

**Cancelling.** `cancel` works in every state. If the prompt was not sent yet, it is never sent. Otherwise the daemon tells `agy` to cancel, and closes the child if the turn does not end within 5 seconds.

**Limits.** The daemon cancels a turn

- after 15 minutes without contact, with `end_reason: "unattended"`. Contact is a `run` or `reply` on the session, also a poll. `status` does not count.
- after 30 minutes of running, with `end_reason: "max_turn"`. `max_turn_seconds` changes this. Time spent waiting for an answer does not count.

## Requests

When `agy` asks for permission or asks a question, the waiting call returns with `waiting_permission` or `waiting_question` and the list `pending_requests`. The caller answers with `reply`.

The daemon answers only two kinds of request by itself:

- a command that is identical to one that the caller allowed with `scope: "session"`
- a `.md` file directly in the session's own folder `~/.gemini/antigravity-cli/brain/<conversation_id>/`, from the first `/plan` turn until the session closes

Everything else goes to the caller. A request in a form that the bridge does not know is shown with its raw content and is never allowed automatically.

After a denial the daemon waits up to 200 ms and then reports what `agy` really did. The turn may have ended with no text (`denied_turn_ended`), or `agy` may go on. The daemon never sends a prompt by itself.

A request can also arrive after the turn has ended. It is shown and can be answered, and then the earlier status returns. Without an answer it is cancelled after 15 minutes.

## One writer per checkout

While a turn in `accept-edits` mode is active, its session holds the checkouts of its folder and its additional directories. A second `accept-edits` turn in one of them is refused with `WRITE_LEASE_CONFLICT`. When the turn ends, the checkout is free.

- A checkout is what `git rev-parse --show-toplevel` returns. Two git worktrees are two checkouts. Outside git it is the folder itself.
- `force: true` skips the check. Both sessions then hold the checkout.
- `default` and `plan` sessions hold nothing. They can still write files.
- The lock is computed from the daemon's sessions. There is no lock file.
- The bridge never creates worktrees or branches.

## Sleep and wake

After 10 minutes without a turn the daemon closes the child, and the session is `sleeping`. The daemon stays. The next prompt starts a new child, continues the conversation, and sets the saved additional directories, model, level and mode again before it sends the prompt. `agy` resets model, level and mode when it continues a conversation (measured on 1.5.28).

- If a setting no longer exists, no prompt is sent and the error names the setting. Pass another value in the same `run`.
- If `agy` no longer has the conversation, the call returns `CONVERSATION_LOST`. The bridge does not start a new one instead.
- A session does not sleep while a request is open. It also stays awake while a background command runs, such as a dev server, unless the caller set `idle_ttl_seconds`. Background commands are found with a rule of thumb: a process in its own process group that appeared while `agy` ran a command and is still there after the turn.

## When something stops

- **`agy` stops during a turn:** only that session becomes `error`, with `end_reason: "child_exited"`.
- **The daemon stops during a turn:** the next daemon first stops the old `agy` and the processes recorded for it. The session is `error` with `end_reason: "daemon_restarted"`. A session that was idle becomes `sleeping`.
- In both cases the next result says that the turn did not finish and that files may be partly changed, or that the prompt was not sent. The bridge never sends the prompt again.

## Quota, models and skills

- Before every prompt the daemon checks `agy usage --json`, with data that is at most 5 minutes old, or 1 minute when less than 5 percent is left. An empty limit stops the prompt with `QUOTA_EXHAUSTED`. If quota cannot be read, the prompt is sent with the warning `quota_unknown`.
- Models, modes, levels and slash commands come from `agy`. The last known list is saved, so `status` can show it before a session runs. Before the first session `models` is `null`.
- Results list only the built-in slash commands that the bridge knows. `status` with `skills_query` searches the skills you installed in Antigravity.
- The bridge never sends `/compact` by itself.

## Files

```text
~/.local/state/antigravity-bridge/
├── sessions/<session_id>/
│   ├── state.json          # status, settings, ids
│   ├── events.ndjson       # full log with the text of the answers, at most 20 MB
│   └── descendants.json    # processes of the turn, and background commands
└── cache/
    ├── usage.json          # last quota values
    └── capabilities.json   # last known models, modes, commands and skills
```

`XDG_STATE_HOME` or `ANTIGRAVITY_BRIDGE_STATE` moves this folder. Only your user can read it. The bridge itself writes nothing in `~/.gemini/antigravity-cli/`.

- The 50 newest closed sessions of each repository are kept.
- Sessions that are `sleeping`, `cancelled` or `error` and were not used for 30 days are deleted here. The conversation in `agy` stays.
- Uninstalling the plugin does not delete this folder.

The socket, the daemon's lock file, its `daemon.json` and its `daemon.log` are in the macOS temp folder. macOS may delete files there that were not used for 3 days. The daemon marks its own as used every minute, and starts to listen again if the socket is removed while it is busy.
