---
description: Run a read-only Antigravity (agy) code review of the working tree or a branch diff
argument-hint: '[--wait|--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <model>] [--effort <level>] [--add-dir <dir>]... [--max-minutes <n>] [--wait-seconds <n>]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
  - Bash(git status *)
  - Bash(git diff *)
  - AskUserQuestion
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/review.md. Modified for antigravity-plugin-cc. -->

Run an Antigravity review through the plugin bridge. agy runs with the bridge's read-only profile: it may read files, but writes and commands are denied, and the bridge checks the workspace for changes afterwards.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return the bridge's output verbatim to the user.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run the review in the foreground.
- If the raw arguments include `--background`, do not ask. Run the review in the background.
- Otherwise, estimate the review size before asking:
  - For working-tree review, start with `git status --short --untracked-files=all`.
  - For working-tree review, also inspect both `git diff --shortstat --cached` and `git diff --shortstat`.
  - For base-branch review (`--base <ref>`), use `git diff --shortstat <ref>...HEAD`.
  - Treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size and `--scope branch` without `--base`, recommend background.
  - If the relevant scope is clearly empty, do not ask: run in the foreground. The bridge itself reports "nothing to review".
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Forward the user's arguments unchanged, in order, each flag and each value as its own shell word. Put a value in single quotes if it contains spaces or shell characters.
- `--wait` belongs to this command only. Drop it before calling the bridge: the bridge has no `--wait` flag.
- Bridge flags for review: `--background`, `--wait-seconds <n>`, `--base <ref>`, `--scope auto|working-tree|branch`, `--model <model>`, `--effort <level>`, `--add-dir <dir>` (repeatable), `--max-minutes <n>`, `--allow-workspace-config`, `--accept-saved-allows`.
- Leave `--model` and `--effort` unset unless the user explicitly asks for them. The bridge checks both against `agy models` and explains what is accepted.
- Never add `--allow-workspace-config` or `--accept-saved-allows` yourself. They relax the bridge's safety checks and are for the user to choose.
- Do not raise `--wait-seconds` above its default of 540 unless the user asks: the Bash call below is limited to 600 seconds.
- `/antigravity:review` takes no focus text. For a design challenge with focus text, the user should use `/antigravity:critique`.

What the user must know about a run (do not drop these from the output):
- The first output line is the run id and the exact stop command: `Run <run-id> started. Stop it with: node "<bridge>" stop <run-id>`.
- Interrupting the wait (Esc, or Claude Code moving the command to the background) does not stop the run. agy keeps running and using the user's quota until it finishes or is stopped with `/antigravity:stop <run-id>`.
- If the wait ends before the run does, the output says so; the run keeps going. `/antigravity:runs` shows progress and `/antigravity:show <run-id>` shows the result.

Foreground flow:
- Run:
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" review <forwarded arguments>`,
  description: "Antigravity review",
  timeout: 600000
})
```
- Always pass `timeout: 600000`. The bridge waits up to 540 seconds by default, and the Bash tool's default limit is 120 seconds.
- Return the command stdout verbatim, exactly as-is.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output. If the user later asks for fixes, ask which findings first.

Background flow:
- Ensure the forwarded arguments include `--background` (add it if the user chose background and did not already pass the flag).
- Run:
```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" review --background <forwarded arguments>`,
  description: "Antigravity review (background)",
  timeout: 600000
})
```
- The bridge starts a detached worker and returns at once, so the Bash call does not need `run_in_background`. Do not wait for the review or poll it in this turn.
- Return the command stdout verbatim, then tell the user: "Antigravity review started in the background. Check `/antigravity:runs` for progress and `/antigravity:show <run-id>` for the result. Stop it with `/antigravity:stop <run-id>`."

If the bridge reports that agy is missing, not signed in, out of quota, or that this platform or Node version is not supported, show that output as-is and point the user to `/antigravity:check`. Do not try another way to run agy.
