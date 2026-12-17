---
name: antigravity
description: "Delegate coding, code review, critique, research, or handoff turns to the local Google Antigravity CLI (agy), and answer its permission requests and questions. Use when the user asks for Antigravity or agy, when a second model's opinion helps, or when a self-contained task can run on its own."
license: MIT
compatibility: "macOS, Node >= 22, official agy >= 1.5.28"
metadata:
  author: nikasamadalashvili
---

# Antigravity bridge

Delegate work to the user's local Antigravity CLI (`agy`). One background process, the daemon, keeps the sessions. They go on when your own process ends, and every harness on this Mac sees the same ones.

**How to call it.** Use the MCP tools `run`, `reply`, `cancel` and `status` if you have them. In Codex use only these, because its sandbox may block the CLI. Otherwise use the CLI: `agy-bridge <run|reply|cancel|status> --json`, with the flags that `agy-bridge <verb> --help` lists. If `agy-bridge` is not on `PATH`, call `node <skill folder>/../../scripts/agy-bridge.mjs` instead. `<skill folder>` is the real path of the folder with this file, not a symlink to it. `agy-bridge doctor` checks the setup.

## Routing: when to call `agy`

Call it when:
- the user asks for it, or wants a review, a critique or a second opinion from another model
- a self-contained task can run while you do something else
- the user wants an Antigravity workflow or skill (`status` with `skills_query` searches the installed skills)

Do the work yourself when:
- it is a small edit, a file read or a search
- the quota group that you need is almost empty (`quota` in `status`); every prompt spends the user's quota
- another session is writing in the same checkout

## The loop

1. **Look.** `status` spends no quota. It lists sessions, `leases`, `quota`, `models`, `modes` and `config_options`. `models` is `null` before the first session on this Mac: leave `model` and `thought_level` out, and `agy` uses its defaults. Never guess a model id. Take it from `status`.
2. **Start.** `run` with `cwd` and `prompt`. Keep the `session_id`: every later call needs it. Attach files or diffs with `embedded_context`. The mode is `accept-edits` unless you pass `default` or `plan`. `status` also lists `agy`'s `auto` mode, but the bridge refuses it with `MODE_UNSUPPORTED`: it has not been tested with this bridge yet.
3. **Act on `status`.** `run` and `reply` return after at most 110 seconds (default 90), whether the turn has ended or not.

| `status` | Meaning | Next step |
|---|---|---|
| `starting` | The turn is accepted, its prompt is not sent yet | Poll |
| `running` | `agy` is working | Poll, or send `run` with `prompt` and `steer: true`, or `cancel` |
| `waiting_permission`, `waiting_question` | `agy` waits for the answers to `pending_requests` | `reply`, or `cancel`. A new prompt or a steer is refused |
| `idle` | The turn ended, and `response_text` is the whole answer. With any `stop_reason` other than `end_turn` it may be cut or refused | Use it. Continue with `run`, `session_id` and a new `prompt` |
| `denied_turn_ended` | The turn ended with no text after your denial | See "After a denial" |
| `cancelling` | The turn is being cancelled | Poll |
| `cancelled` | You or a time limit cancelled the turn (`end_reason`) | Send a new prompt if there is more to do |
| `sleeping` | `agy` was closed to save resources. The conversation is kept | Send a new prompt: it wakes the session |
| `error` | The turn was cut off, or the start failed | Read `error` and `end_reason` |
| `closed` | Closed for good | Start a new session |

**Poll** means: `run` with `session_id` and no `prompt`. Pass the last `cursor` to get only what is new.

**When the user interrupts a call.** If the user stops your `run` or `reply` call while it waits (Esc in Claude Code), the bridge cancels the turn and its status becomes `cancelled`. Stopping a `status` call cancels nothing. An interrupted call returns no result, so a new session's `session_id` is lost: call `status` and find the session by `cwd`, `title` and `created_at`.

**Poll at least every few minutes.** A turn and its open requests are cancelled after 15 minutes without a call (`run` or `reply`; `status` does not count). The status is then `cancelled`, `end_reason` is `unattended`, and a late `reply` is refused. Send a new prompt with the same `session_id` and say what was decided. You cannot poll while you wait for the user's answer, so when you show the user a request, tell them the deadline: 15 minutes after the request arrived. If they answer later, send a new prompt with their decision.

| `end_reason` | Meaning | Next step |
|---|---|---|
| `unattended` | 15 minutes without a call | Send a new prompt |
| `max_turn` | The turn ran for 30 minutes, or for your `max_turn_seconds` | Send a new prompt, with a higher `max_turn_seconds` if needed |
| `child_exited` | `agy` stopped during the turn | Files may be partly changed: check them, then send a new prompt |
| `daemon_restarted` | The daemon stopped during the turn | The same |
| `prompt_error` | `agy` answered the prompt with an error | Read `error`, check the files, then send a new prompt |

Also look at:
- `prompt_sent: false`: with `starting` it means "not yet". With any other status your last prompt never reached `agy` and changed no files. Read `error`, fix the cause and send it again. If it was the first prompt of the session, start a new session.
- `truncated: true`: the result was cut to fit. `response_text` keeps the end of the answer, and the full log is in `events_path`. With `pending_total`, more requests are open than listed: answer the listed ones, then poll. A request with `too_large: true` has no options or questions: deny, decline or cancel it.
- `warnings`: read them.
- `agy_version_untested: true`: the user's `agy` is newer than the version this bridge was tested with. It runs as usual. If something behaves oddly, tell the user the `agy` version.
- Errors have `code`, `message`, `details`, `retryable` and `action`. Do what `action` says. After `DAEMON_UNAVAILABLE` the call may have been accepted: look in `status` before you send the prompt again.

## Writing in a checkout

A session holds its checkout only while a turn in `accept-edits` mode is active. When the turn ends the checkout is free, and you need not close the session. A second writer gets `WRITE_LEASE_CONFLICT`: wait until the holder's turn ends, or use a git worktree that the user made. Pass `force: true` only if the user agrees. `default` and `plan` sessions hold nothing, but they can still write.

`background_commands` lists commands that still run after the turn, such as a dev server. `cancel` with `close: true` stops them and ends the session for good.

## Who answers a request

The bridge answers only two kinds by itself: a command identical to one you allowed with `scope: "session"`, and `agy`'s own plan file after `/plan`. You get the rest.

- **You decide** routine, reversible steps that belong to the task. Permission: `decision: "allow"` or `"deny"`. Question: `action: "accept"` with `responses` (an option or `other_text`, not both), or `"decline"`, which lets `agy` go on without an answer.
- **Ask the user first** about pushing, publishing, deleting data, credentials, system settings, paths outside the task, anything that cannot be undone, and product or design choices that are open.
- **How to ask the user:** use your harness's own tool for asking the user a question if it has one, so the user gets its native card, else ask in the chat. Show the exact command, path or question, and the deadline.

Answer several requests in one `reply` with `answers`. Another request can appear in the next result.

## After a denial

A denial ends the turn only sometimes. Look at `status` and `denied_actions`:
- `denied_turn_ended`: send a new prompt that says what was denied and what to do instead.
- Any other status: `agy` went on without the denied action. Continue with the loop.

The bridge never sends a prompt by itself. Retry at most 2 times, then tell the user what is blocked.

## Slash commands

- `/plan <task>` writes a plan file and ends the turn. To leave plan mode and carry the plan out, send the next `run` with `mode: "accept-edits"`.
- `/boost`, `/swarm`, `/goal`, `/teamwork`, `/learn` and `/run-workflow` can use much more quota. They are refused with `HEAVY_WORKFLOW_BLOCKED` without `allow_heavy_workflow: true`. Pass it only after the user agreed.
- `/schedule` is always refused, because its timer stops when the session sleeps. Use a scheduler outside `agy`.

## Recipes

### `review` and `critique`

These are not read-only. `agy` 1.5.29 wrote new files and changed an existing one in `default` mode without asking.

1. Save the output of `git status` and `git diff`.
2. Call `run` with `cwd`, `mode: "default"`, the diff or document in `embedded_context`, and a prompt that says not to edit files.
   - Review: ask only for findings that matter (bugs, regressions, security, data loss, missing tests), each with file, line, confidence and fix, and for a verdict.
   - Critique: ask it to assume that the change is wrong and to try to break it (trust boundaries, data loss, races, retries, rollback, compatibility), each with its impact and a fix, and for a verdict.
3. Deny requests that would change files.
4. Compare `git status` and `git diff` before and after. Tell the user about every change that nobody asked for.

### `handoff`

1. Write a brief: goal, state of the repository, done, open, risks, key files, how to verify.
2. Call `run` with `cwd`, `mode: "default"`, the brief, and: "Answer in one line that you have read this. Do not edit files, run commands or start the open work."
3. Give the user both ids: `conversation_id` is the conversation in Antigravity, and `session_id` continues it through this bridge.
