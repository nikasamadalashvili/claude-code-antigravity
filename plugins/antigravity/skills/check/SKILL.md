---
description: Check whether Node, the Antigravity CLI (agy), its sign-in and its quota are ready for this plugin
argument-hint: ''
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

<!-- SPDX-License-Identifier: Apache-2.0. Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/commands/check.md. Modified for antigravity-plugin-cc. -->

Run one Bash call:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" check
```

Output rules:
- Present the command output to the user exactly as returned. Print it as-is with nothing before or after it: no preface such as "here is the output", no closing summary, no code fence. Do not paraphrase, summarize, or drop warnings.
- The check sends no prompt to agy, so it spends no Antigravity quota.

If the output says agy is not installed or not on PATH:
- Keep the install link the output gives. Do not invent another install path or command. Tell the user to install Google's Antigravity CLI and make sure `agy` is on PATH.
- Then tell them to rerun `/antigravity:check`.

If agy is installed:
- Do not ask about installation.
- If it is installed but not signed in, keep the bridge's sign-in guidance as written. Do not improvise another sign-in flow, and never ask for or handle passwords, tokens or API keys: the plugin uses the user's own Antigravity subscription only.

If the output says the Node version or the platform is not supported, keep that message as written; do not suggest workarounds.

Do not run `agy` yourself.
