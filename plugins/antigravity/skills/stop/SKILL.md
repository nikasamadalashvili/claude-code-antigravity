---
description: Stop an active Antigravity (agy) run in this repository
argument-hint: '[run-id]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/stop.md. Modified for antigravity-plugin-cc. -->

Raw slash-command arguments:
`$ARGUMENTS`

Run one Bash call, passing the run id only if the user gave one (as one shell word; single-quote it if it holds anything other than letters, digits, `-`, `_` and `.`):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" stop [run-id]
```

Present the command output to the user exactly as returned. Print it as-is with nothing before or after it: no preface such as "here is the output", no closing summary, no code fence. Do not paraphrase it, and do not claim a run stopped unless the output says so.
