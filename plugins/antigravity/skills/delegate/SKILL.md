---
description: Delegate an investigation, an explicit fix request, or follow-up work to Antigravity (agy)
argument-hint: '[--read-only] [--background|--wait] [--resume [<run-or-conversation-id>]|--fresh] [--model <model>] [--effort <level>] [--add-dir <dir>]... [--allow-net <host>]... [--max-minutes <n>] [what agy should investigate, fix or continue]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
  - AskUserQuestion
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/delegate.md, agents/grok-delegate.md and skills/grok-delegate-runtime/SKILL.md. Modified for antigravity-plugin-cc: no subagent; this command calls the bridge itself. -->

Hand the user's task to Antigravity through the plugin bridge, then show the bridge's output verbatim.

This command is the user's explicit request to use Antigravity. It sends the task, and whatever files agy reads, to Google, and it spends the user's Antigravity quota. There is deliberately no subagent for this: a subagent could be started by Claude without the user asking, and a command with `disable-model-invocation: true` cannot.

Raw user request:
$ARGUMENTS

Before running:
- If there is no task text after the flags, ask what agy should investigate, fix or continue, and stop until the user answers.
- If the request has `--resume` (with or without an id) or `--fresh`, do not ask about resuming: the user already chose.
- Otherwise check for a resumable Antigravity delegate conversation in this repository (the bridge prefers one from this Claude session):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" resume-candidate --json
```

- If it reports `available: true`, use `AskUserQuestion` exactly once, with the two choices `Continue current Antigravity conversation` and `Start a new Antigravity conversation`. Put `Continue current Antigravity conversation (Recommended)` first when the request is clearly a follow-up ("continue", "keep going", "resume", "apply the top fix", "dig deeper"); otherwise put `Start a new Antigravity conversation (Recommended)` first. Continue means `--resume-last`; new means neither resume flag.
- If it reports `available: false`, fails, or prints something other than JSON, do not ask; start fresh.

Building the bridge command (fixed rules, no judgement calls):
- Write mode: if the request contains `--read-only`, pass `--read-only`. Otherwise pass `--write`. With `--write`, agy may edit files in this workspace and run sandboxed commands; the bridge snapshots the repository first and reports what changed.
- `--resume <id>` (a run id from `/antigravity:runs` or a conversation id, a UUID, from `/antigravity:conversations`) becomes `--resume <id>`. `--resume` without an id becomes `--resume-last`. `--fresh` adds no resume flag.
- `--background` is a bridge flag: pass it. The bridge returns at once with the run id. `--wait` is not a bridge flag: drop it.
- Pass these through unchanged when the user gave them: `--wait-seconds <n>`, `--model <model>`, `--effort <level>`, `--add-dir <dir>` (repeatable), `--allow-net <host>` (repeatable), `--max-minutes <n>`, `--allow-workspace-config`, `--accept-saved-allows`.
- Never add `--allow-workspace-config`, `--accept-saved-allows`, `--allow-net`, `--add-dir`, `--model` or `--effort` yourself. They are for the user to choose.
- Put each flag and each value in its own shell word; single-quote a value that contains spaces or shell characters.
- The task text is the request minus these flags and their values. Do not expand, summarize, or rewrite it. It goes on stdin through a quoted heredoc, never as an argument, so no word in it can become a flag. If the task contains a line that is exactly `ANTIGRAVITY_TASK_EOF`, use another delimiter.

Run exactly one Bash call:

```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" delegate <bridge flags> <<'ANTIGRAVITY_TASK_EOF'
<task text, exactly as given>
ANTIGRAVITY_TASK_EOF`,
  description: "Antigravity delegate",
  timeout: 600000
})
```

- Always pass `timeout: 600000`. In the foreground the bridge waits up to 540 seconds, and the Bash tool's default limit is 120 seconds.

Output:
- Return the command's stdout verbatim, with nothing before or after it: no summary, no preface, no code fence.
- Do not inspect files, poll runs, fetch results or do follow-up work. If the run failed, was blocked, or is partial, show the output and stop; do not turn it into a Claude-side implementation attempt.
- If the output says agy is missing, not signed in, or out of quota, tell the user to run `/antigravity:check`.

What the user must know (it is in the output; do not drop it):
- The first output line is the run id and the exact stop command.
- Interrupting the wait (Esc, or Claude Code moving the command to the background) does not stop the run. agy keeps running and using quota until it finishes or is stopped with `/antigravity:stop <run-id>`.
- `/antigravity:runs` shows progress, `/antigravity:show <run-id>` shows the result, and `/antigravity:conversations` lists conversations to continue with `--resume <id>`.
