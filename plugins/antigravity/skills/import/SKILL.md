---
description: Hand off the current Claude Code work to a resumable Antigravity (agy) conversation through a short written brief
argument-hint: '[--background] [--wait-seconds <n>] [notes to include in the brief]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

Write a handoff brief from this conversation and send it to the plugin bridge. The bridge opens a read-only agy conversation with the brief, asks agy only to acknowledge it, and prints the command that continues the conversation in agy: `cd <root> && agy -r <id>`.

Raw slash-command arguments:
`$ARGUMENTS`

Write the brief:
- Plain Markdown with these sections, in this order:
  - `## Goal`: what the user is trying to achieve and what done looks like.
  - `## Decisions`: what was decided so far, each with its one-line reason.
  - `## Files`: the paths that matter, relative to the repository root, each with one line on its role or what changed. Name files; do not paste their contents, because agy can read them.
  - `## Open work`: next steps, known problems, and how to verify the work.
- If the arguments carry notes (anything that is not `--background` or `--wait-seconds <n>`), include them in the right section.
- Use only facts from this conversation and the repository. Mark anything you are unsure of as a guess.
- Never include secrets, passwords, tokens, API keys, or personal data. The brief is sent to Google.
- Keep it under 32 KB (32,768 bytes of UTF-8). Aim for a few kilobytes. The bridge refuses a longer brief; if it does, shorten the brief and run the command once more.

Send it with one Bash call. The brief goes on stdin through a quoted heredoc, so no shell quoting can change it:

```typescript
Bash({
  command: `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" import <forwarded flags> <<'ANTIGRAVITY_BRIEF_EOF'
<the brief>
ANTIGRAVITY_BRIEF_EOF`,
  description: "Antigravity import",
  timeout: 600000
})
```

- Forward only `--background` and `--wait-seconds <n>` from the arguments, each flag and value as its own shell word. Without `--background` the run is in the foreground.
- If the brief contains a line that is exactly `ANTIGRAVITY_BRIEF_EOF`, pick another delimiter that does not occur in it.
- Always pass `timeout: 600000`. The bridge waits up to 540 seconds by default, and the Bash tool's default limit is 120 seconds.

Output rules:
- Present the command output to the user exactly as returned. Do not paraphrase, summarize, or add commentary.
- Preserve the agy conversation id and the `cd <root> && agy -r <id>` command.
- The first output line is the run id and the exact stop command. Interrupting the wait does not stop the run; agy keeps running until it finishes or is stopped with `/antigravity:stop <run-id>`.
- Do not show the brief again after sending it unless the user asks.
- If the bridge reports that agy is missing, not signed in, or out of quota, point the user to `/antigravity:check`.
