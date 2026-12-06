---
description: Delegate an investigation, an explicit fix request, or follow-up work to Antigravity (agy) through the agy-delegate subagent
argument-hint: '[--background|--wait] [--resume [<run-or-conversation-id>]|--fresh] [--model <model>] [--effort <level>] [--add-dir <dir>]... [--allow-net <host>]... [--max-minutes <n>] [what agy should investigate, fix or continue]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
  - AskUserQuestion
  - Agent
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/delegate.md. Modified for antigravity-plugin-cc. -->

Invoke the `antigravity:agy-delegate` subagent via the `Agent` tool (`subagent_type: "antigravity:agy-delegate"`), forwarding the user's request as the prompt.
`antigravity:agy-delegate` is a subagent, not a skill. Do not call `Skill(antigravity:agy-delegate)` (no such skill) or `Skill(antigravity:delegate)` (that re-enters this command and hangs the session). This command runs inline so the `Agent` tool stays in scope.
The final user-visible response must be the bridge's output verbatim.

Raw user request:
$ARGUMENTS

Before routing:
- If the user did not supply a request (no task text after the flags), ask what agy should investigate, fix, or continue, and stop until they answer.
- This command is the user's explicit request to use Antigravity. It sends the task, and whatever files agy reads, to Google, and it spends the user's Antigravity quota.

Execution mode:
- `--background` is a bridge flag: forward it. The bridge starts a detached worker, prints the run id, and returns at once.
- `--wait` belongs to this command only: drop it. Without `--background` the run is in the foreground; the bridge waits up to 540 seconds (`--wait-seconds`) and then returns, leaving the run going.
- If the `Agent` tool lets you choose, run the subagent in the foreground and wait for it. Either way, relay its output when it finishes.
- `--model` and `--effort` are runtime-selection flags. Forward them, but do not treat them as part of the task text. Leave both unset unless the user explicitly asks for them.

Resume or start fresh:
- If the request includes `--resume` (with or without an id), do not ask whether to continue. The user already chose.
- If the request includes `--fresh`, do not ask whether to continue. The user already chose.
- Otherwise, before starting agy, check for a resumable Antigravity delegate conversation in this repository (the bridge prefers one from this Claude session) by running:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" resume-candidate --json
```

- If that helper reports `available: true`, use `AskUserQuestion` exactly once to ask whether to continue the current Antigravity conversation or start a new one.
- The two choices must be:
  - `Continue current Antigravity conversation`
  - `Start a new Antigravity conversation`
- If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Antigravity conversation (Recommended)` first.
- Otherwise put `Start a new Antigravity conversation (Recommended)` first.
- If the user chooses continue, add `--resume` before routing to the subagent.
- If the user chooses a new conversation, add `--fresh` before routing to the subagent.
- If the helper reports `available: false`, fails, or prints something other than JSON, do not ask. Route without `--resume`; the bridge reports any setup problem itself.

Operating rules:
- The subagent is a thin forwarder only. It makes one `Bash` call to `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" delegate ...` and returns that command's stdout as-is.
- Forward the user's task text exactly as written. Do not expand, summarize, or rewrite it.
- Leave `--resume`, `--resume <id>` and `--fresh` in the forwarded request. The subagent turns them into bridge flags.
- The subagent adds `--write` unless the user asked for read-only work (for example "read-only", "don't change anything", or only diagnosis or research without edits). With `--write`, agy may edit files in this workspace and run sandboxed commands; the bridge checks and reports what changed.
- Return the bridge stdout verbatim to the user.
- Do not paraphrase, summarize, rewrite, or add commentary before or after it.
- Check the subagent's reply. The bridge's output always starts with a line of the form `Run <run-id> started. Stop it with: …`. If the reply does not start that way, or is shorter than a full result, it was paraphrased: take the run id from the reply and run, with `timeout: 600000`,
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" show <run-id>`
  and output that command's stdout verbatim instead. If the reply has no run id, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" runs` and show the newest delegate run's result the same way.
- Do not ask the subagent to inspect files, monitor progress, poll `/antigravity:runs`, fetch `/antigravity:show`, call `/antigravity:stop`, summarize output, or do follow-up work of its own.
- If the run failed, was blocked, or is partial, do not turn it into a Claude-side implementation attempt. Show the output and stop.
- If the output says agy is missing, not signed in, or out of quota, tell the user to run `/antigravity:check`.

What the user must know about a run (do not drop these from the output):
- The first output line is the run id and the exact stop command: `Run <run-id> started. Stop it with: node "<bridge>" stop <run-id>`.
- Interrupting the wait (Esc, or Claude Code moving the command to the background) does not stop the run. agy keeps running and using the user's quota until it finishes or is stopped with `/antigravity:stop <run-id>`.
- `/antigravity:runs` shows progress, `/antigravity:show <run-id>` shows the result, and `/antigravity:conversations` lists conversations to continue with `--resume <id>`.
