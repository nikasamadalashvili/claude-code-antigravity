---
description: Show the stored result of an Antigravity (agy) run in this repository
argument-hint: '[run-id]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/show.md. Modified for antigravity-plugin-cc. -->

Raw slash-command arguments:
`$ARGUMENTS`

Run one Bash call, passing the run id only if the user gave one (as one shell word; single-quote it if it holds anything other than letters, digits, `-`, `_` and `.`):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" show [run-id]
```

Present the full command output to the user. Print it as-is with nothing before or after it: no preface such as "here is the output", no closing summary, no code fence. Do not summarize or condense it. Preserve all details, including:
- Run id and status, with every reason the bridge gives for that status
- The complete result: verdict, summary, findings, details, files changed, and next steps
- Denied actions, warnings, and anything the bridge says it did not check
- File paths and line numbers exactly as reported
- Any error messages or parse errors
- Follow-up commands such as `/antigravity:runs`, restore commands, and `cd <root> && agy -r <id>`

If the result contains review or critique findings, do not fix any of them in this turn. If the user later asks for fixes, ask which findings first.
