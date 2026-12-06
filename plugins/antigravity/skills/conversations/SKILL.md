---
description: List the Antigravity (agy) conversations this plugin recorded for this repository
argument-hint: ''
disable-model-invocation: true
allowed-tools:
  - Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" *)
---

Run one Bash call:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-bridge.mjs" conversations
```

Present the command output to the user exactly as returned. Print it as-is with nothing before or after it: no preface such as "here is the output", no closing summary, no code fence. Do not summarize or condense it, and keep every conversation id.

To continue one of these conversations, the user runs `/antigravity:delegate --resume <conversation-id> <what to do next>`, or opens it directly in agy with the `cd <root> && agy -r <id>` command when the output shows one.
