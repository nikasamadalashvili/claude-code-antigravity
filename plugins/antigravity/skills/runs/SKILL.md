---
description: Show active and recent Antigravity (agy) runs for this repository
argument-hint: '[--all]'
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/runs.md. Modified for antigravity-plugin-cc. -->

Raw slash-command arguments:
`$ARGUMENTS`

Run one Bash call, adding `--all` only if the raw arguments include it:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" runs [--all]
```

Output rules:
- Present the full command output to the user exactly as returned. Print it as-is with nothing before or after it: no preface such as "here is the output", no closing summary, no code fence. Do not summarize, condense, or reorder it.
- Keep every run id, kind, status, reason, duration, and follow-up command such as `/antigravity:show <run-id>` and `/antigravity:stop <run-id>`.
- Do not restate a status in other words: `partial`, `blocked`, `failed`, `timed-out` and `cancelled` mean exactly what the bridge says.
