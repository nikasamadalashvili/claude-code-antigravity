# Known limits

[Back to the README](../README.md)

- **Platforms.** macOS and Linux only. Windows is not supported in v1: stop and timeout rely on POSIX process groups. Live runs were verified on macOS; Linux is covered in CI with a fake `agy` only.
- **Sandboxed git and global git includes.** agy's sandbox cannot read files outside the workspace, including files your global git config includes (for example `includeIf … path = ~/.config/git/work.inc`). git commands inside a write run then fail with "unable to access … Operation not permitted". `check` warns about this. The bridge does not change your git config.
- **Tools the read-only rules cannot cover.** agy's permission actions are `read_file`, `write_file`, `read_url`, `execute_url`, `command`, `unsandboxed` and `mcp`. Tools such as `search_web`, `generate_image`, `schedule`, `send_message` and `manage_inbox` have no permission action, so no deny rule reaches them. Whether `read_url(*)` gates `search_web` is not documented.
- **Your own agy hooks and MCP servers.** User-installed global and plugin-level agy hooks and MCP servers still run during read-only runs; only workspace ones are refused.
- **The sandbox can be missing.** On machines without agy's terminal sandbox, `proceed-in-sandbox` behaves like `request-review`. A write run then stops before the prompt with a message pointing to <https://antigravity.google/docs/sandbox>.
- **An aborted run still leaves an empty agy conversation.** agy creates the conversation before the bridge decides not to send the prompt.

## Running outside Claude Code's sandbox

Claude Code's Bash sandbox is off by default. If you turned it on, the bridge cannot write its state folder or agy's settings folder, and agy cannot start its own sandbox inside it. The bridge then refuses with "seems to run inside a sandbox".

Let the bridge run outside the sandbox with `sandbox.excludedCommands` in your Claude Code settings. Entries use the same syntax as a `Bash(...)` permission rule and match the command as Claude runs it, for example:

```json
{ "sandbox": { "excludedCommands": ["node *antigravity-bridge.mjs *"] } }
```

Without that, Claude may retry the command with `dangerouslyDisableSandbox`, which asks you first in the default permission mode. Source: <https://code.claude.com/docs/en/sandboxing>.
