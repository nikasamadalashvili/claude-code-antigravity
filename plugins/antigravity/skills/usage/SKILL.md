---
description: Show the Antigravity (agy) quota left and the models available on your subscription
argument-hint: ''
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

Run one Bash call:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" usage
```

Present the command output to the user exactly as returned. Print it as-is with nothing before or after it: no preface such as "here is the output", no closing summary, no code fence. Do not paraphrase, round, or convert the numbers, and keep every reset time as written.

Checking usage spends no quota. If the output says agy is missing or not signed in, point the user to `/antigravity:check`.
