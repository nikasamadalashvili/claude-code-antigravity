# Known limits

[Back to the README](../README.md)

## What has not been tried

- **More than one run with the real `agy`.** The bridge ran once with `agy` 1.5.29, on one Mac with one account (2026-12-11). The tests use a fake `agy`. The facts about `agy` below come from that run and from probes that drove `agy acp` directly.
- **Long waits with the real `agy`:** a request that stays open for 20 minutes, and the limit of 15 minutes without contact.
- **The plugin files in a real Claude Code, Codex or Cursor.** A test starts the MCP server the way each file describes. For Codex that follows its source code, for Cursor the plugin documentation.
- **OpenCode, Gemini CLI and Hermes.** They are untested.
- **The tool time limits of Codex and Cursor.** The wait of at most 110 seconds was chosen for Claude Code.

## What was measured on which `agy` version

`agy` updates itself, so a fact from one version may not hold on the next. Most rows are one run.

| Behaviour of `agy` | Version |
|---|---|
| Denying the only open request ends the turn with no text | 1.5.28 and 1.5.29 |
| Denying one of two requests from two subagents does not end the turn | 1.5.29 |
| Two commands from one step are asked one after the other | 1.5.29 |
| `default` mode writes new files without asking: in the workspace, outside it, and from a subagent. It also changes an existing file without asking | 1.5.29 |
| `default` mode asks before it edits an existing file | 1.5.28 |
| `/plan` writes its plan file and ends the turn. In `default` mode it asked first, in `accept-edits` it did not | 1.5.28 (`default`), 1.5.29 (`accept-edits`) |
| A steer does not stop the running command | 1.5.28 |
| A steer while a request is open is refused | 1.5.28 |
| A request waits at least 65 seconds for its answer | 1.5.28 |
| Cancelling stops a running `sleep 60` | 1.5.28 |
| Continuing a conversation keeps its memory and resets model, level and mode | 1.5.28 |
| A declined question lets the turn go on | 1.5.28 |

Not measured: denying a file write, what `agy` does after a plan is approved, whether `agy` runs the second command in `/plan /goal x`, and whether the bridge finds every background command.

The bridge accepts `agy` 1.5.28 and newer. The measured version is 1.5.28, so 1.5.29 also gets `agy_version_untested: true`.

## Not a safety barrier

- **`default` mode is not read-only.** It wrote new files without asking (see above), and `plan` mode was not checked. After a review, compare `git status` and `git diff` with their state before it.
- **The write lock covers only `accept-edits` turns of this bridge.** It does not stop `default` and `plan` sessions, `agy` in a terminal, or any other program.
- **The caller decides.** The bridge passes requests on. It does not judge whether a command is dangerous, and it runs `agy` without its sandbox.
- **A prompt that is cut off is not undone.** Files may be partly changed.

## Not supported

- **Linux and Windows.** The bridge needs macOS and returns `PLATFORM_UNSUPPORTED` elsewhere.
- **The mode `auto`.** It is refused with `MODE_UNSUPPORTED`, because `git status` was not measured in it.
- **`/schedule`.** Its timer stops when the session sleeps, so it is refused.
- **Copying (forking) a session, and a live event stream.** Poll with `cursor` instead.
- **MCP Elicitation, Sampling, Tasks and Apps, MCP over HTTP, and A2A.**
- **JSON-RPC batches** (several messages in one array), also for MCP `2025-03-26`, which asks servers to accept them.

## Sandboxes

- **Codex.** Shell commands in its sandbox may not be able to open Unix sockets ([openai/codex#25416](https://github.com/openai/codex/issues/25416)). This was not measured here. Use the MCP server.
- **Claude Code.** Use the MCP server of the plugin. If you run `agy-bridge` in the Bash tool with Claude Code's sandbox on, the sandbox can block the socket or the state folder. You can exclude the command in your settings (see <https://code.claude.com/docs/en/sandboxing>):

```json
{ "sandbox": { "excludedCommands": ["agy-bridge *", "node *agy-bridge.mjs *"] } }
```

## Other limits

- **Waiting for a person.** A turn and its open requests are cancelled after 15 minutes in which nobody polls or replies. The harness must keep polling while you think.
- **Quota is checked before a prompt, not during a turn.** A long turn can use up the rest. `agy` may then spend paid AI credits if its setting `useG1Credits` is on. It is off by default according to `agy`'s documentation, and the bridge does not read it.
- **Codex passes only a short list of variables to an MCP server**, for example `PATH` and `HOME` (read in its source, `main`, 2026-12-11, `codex-rs/rmcp-client/src/utils.rs`; not measured with a real Codex). So `agy` in a session that Codex starts or wakes has no `SSH_AUTH_SOCK`, and `git push` over SSH finds no agent. If your shell sets `XDG_STATE_HOME` or `ANTIGRAVITY_BRIDGE_STATE`, Codex uses another state folder than the other harnesses, and one of them gets `STATE_DIR_MISMATCH`. The `env_vars` line in the [Codex setup](../README.md#codex) passes these three on. `codex mcp add` and the plugin's `.mcp.json` do not set it.
- **`system_prompt_append`** may change how `agy` counts usage ([antigravity-cli#2037](https://github.com/google-antigravity/antigravity-cli/issues/2037)). The question is open there. The bridge sends it only when the caller passes it. If `agy` does not offer it, the session runs without it and the result has the warning `system_prompt_append_unsupported`.
- **An empty conversation can stay in `agy`** when a start is cancelled or times out while `agy` is creating the conversation.
- **The path of the socket** must be shorter than 104 bytes. A longer `AGY_BRIDGE_SOCKET_DIR` gives `SOCKET_PATH_TOO_LONG`.
