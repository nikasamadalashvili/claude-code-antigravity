<img src="plugins/antigravity/assets/icon.png" alt="" width="88" align="right">

# antigravity ACP bridge

**An unofficial bridge that lets Claude Code, Codex and Grok Build give work to Google's official Antigravity CLI (`agy`), on your own Antigravity subscription.**

[![CI](https://github.com/nikasamadalashvili/claude-code-antigravity/actions/workflows/ci.yml/badge.svg)](https://github.com/nikasamadalashvili/claude-code-antigravity/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/nikasamadalashvili/claude-code-antigravity)](https://github.com/nikasamadalashvili/claude-code-antigravity/releases)
[![Licence: MIT + Apache-2.0](https://img.shields.io/badge/licence-MIT%20%2B%20Apache--2.0-blue)](#credits-and-licence)

> [!NOTE]
> This project is not affiliated with, endorsed by, or supported by Google or Anthropic.

- **Your own `agy` and your own sign-in.** The bridge starts the unmodified official `agy`. It does not read Keychain items or tokens, and it removes `GEMINI_API_KEY` and `GOOGLE_API_KEY` from the environment that `agy` gets.
- **One background process for all harnesses.** A daemon keeps the sessions. The command line tool `agy-bridge` and an MCP server both talk to it, so a session started in one harness can be continued in another.
- **Requests come back to the caller.** When `agy` asks for permission or asks a question, the calling agent answers it, or asks you.

## What is tested

- `npm test` runs the bridge against a fake `agy`.
- The behaviour of `agy` itself was measured by driving it directly, without this bridge, on versions 1.5.28 and 1.5.29. [Known limits](docs/limits.md) says which fact comes from which version.
- The bridge ran with the real `agy` 1.5.29 on one Mac (2026-12-11): git, file edits, requests and questions, `/plan`, denying, cancelling, sleep and wake, crashes, steering and the write lock. All 20 checks passed, two of them after a fix. The two long waits (a request that stays open for 20 minutes, and the limit of 15 minutes without contact) passed with 1.5.30 (2026-12-14).
- The plugin was tried by hand with the real `agy` in Claude Code 2.1.346, Codex CLI 0.171 and Grok Build 2.0.21 (2026-12-11 to 2026-12-16): loading it from another project, a permission request, stopping a call, and a turn longer than 90 seconds. Stopping a call from Claude Code was checked with the fake `agy`.

| Harness | State |
|---|---|
| Claude Code, Codex, Grok Build | Supported |
| OpenCode, Gemini CLI, Hermes | Untested |

## Requirements

- macOS
- Node.js 22 or newer. There are no npm dependencies.
- The official [Antigravity CLI](https://antigravity.google/docs/install), version 1.5.28 or newer, signed in (run `agy` once in a terminal). A version newer than 1.5.29 is accepted, and the results of `run` and `reply` then have `agy_version_untested: true`.

## Install

### Claude Code

```text
/plugin marketplace add nikasamadalashvili/claude-code-antigravity
/plugin install antigravity@antigravity-plugin-cc
```

The plugin contains the MCP server and the `antigravity` skill. It has no hooks.

### The command line tool

The setups below, and the command line, need `agy-bridge` on your `PATH`:

```bash
git clone https://github.com/nikasamadalashvili/claude-code-antigravity.git
cd claude-code-antigravity
npm link
```

Without `npm link`, call `node <clone>/plugins/antigravity/scripts/agy-bridge.mjs`.

### Codex

Use the MCP server in Codex. Shell commands in its sandbox may not be able to open the daemon's Unix socket ([openai/codex#25416](https://github.com/openai/codex/issues/25416); not measured here).

```bash
codex mcp add antigravity -- agy-bridge mcp
```

Or add this to `~/.codex/config.toml`:

```toml
[mcp_servers.antigravity]
command = "agy-bridge"
args = ["mcp"]
env_vars = ["SSH_AUTH_SOCK", "XDG_STATE_HOME", "ANTIGRAVITY_BRIDGE_STATE"]
```

`env_vars` is there because Codex passes only a few variables to an MCP server, and `codex mcp add` does not set it ([what follows from that](docs/limits.md#other-limits)).

Or install it as a Codex plugin, which also brings the skill:

```bash
codex plugin marketplace add nikasamadalashvili/claude-code-antigravity
codex plugin add antigravity@antigravity-plugin-cc
```

### Grok Build

Grok Build also loads the plugins that Claude Code has installed, so with the plugin in Claude Code there is nothing to do. Without Claude Code:

```bash
grok plugin marketplace add nikasamadalashvili/claude-code-antigravity
grok plugin install antigravity --trust
```

In Grok Build, `Ctrl+C` stops a running call. `Esc` does not.

### Untested harnesses

`agy-bridge doctor` also prints a setup text for OpenCode, Gemini CLI and Hermes. Nobody has tried them.

## Check the setup

```bash
agy-bridge doctor
```

`doctor` checks macOS, Node, the `agy` version, quota, the socket path and the daemon, and prints the setup text for each harness. It starts no daemon, writes no file and spends no quota.

## The four verbs

The MCP tools and the command line have the same four verbs.

| Verb | What it does |
|---|---|
| `run` | Starts a session, sends the next prompt, steers a running turn, or polls |
| `reply` | Answers permission requests and questions |
| `cancel` | Stops the turn. With `close: true` it also ends the session for good |
| `status` | Lists sessions, models, quota and write locks. Spends no quota |

`run` and `reply` return after at most 110 seconds (default 90). A longer turn goes on, and the caller polls.

Good to know:

- **Permissions.** The default mode is `accept-edits`: `agy` edits files, and the caller gets its requests for commands. The mode `default` is not read-only: `agy` 1.5.29 wrote new files and changed an existing one in it without asking.
- **One writer per checkout.** While a turn in `accept-edits` is active, a second one in the same checkout is refused with `WRITE_LEASE_CONFLICT`. When the turn ends, the checkout is free.
- **Expensive workflows need a flag.** `/boost`, `/swarm`, `/goal`, `/teamwork`, `/learn` and `/run-workflow` are refused without `allow_heavy_workflow: true`. `/schedule` is always refused.
- **Time limits.** A turn is cancelled after 15 minutes in which nobody polls or replies, and after 30 minutes of running, unless `run` sets another limit.

> [!WARNING]
> Every prompt spends quota of your Antigravity subscription. Before each prompt the bridge reads `agy usage --json` and stops with `QUOTA_EXHAUSTED` when a limit of the model's group is used up. If quota cannot be read, the prompt is sent with the warning `quota_unknown`. After the plan quota ends, `agy` may spend paid AI credits if its setting `useG1Credits` is on. It is off by default according to `agy`'s documentation, and the bridge does not check it.

## Documentation

- [Commands](docs/commands.md): flags, results, statuses and errors
- [How it works](docs/how-it-works.md): daemon, sessions, requests, sleep and recovery
- [Known limits](docs/limits.md): what is not supported, and what was measured on which `agy` version
- [Conventions](docs/conventions.md) and [contracts](docs/contracts.md): for people who change the code

## Development

```bash
npm test
```

This never calls the real `agy`. The live suite does, and it spends quota. It uses your real git settings and the default daemon, so it refuses to start while that daemon has an active turn:

```bash
AGY_LIVE=1 node --test tests/live/live.test.mjs
```

Its waits of 15 and 20 minutes run only with `AGY_LIVE_LONG=1`.

`npm run bump-version -- <version>` sets the version in all 6 manifests. `npm run check-version` fails if they differ.

## Credits and licence

Modelled on xAI's [grok-build-plugin-cc](https://github.com/xai-org/grok-build-plugin-cc). Original code is MIT ([LICENSE](LICENSE)). Files adapted from grok-build-plugin-cc keep their Apache-2.0 notice and a "modified" note; see [LICENSE-APACHE](LICENSE-APACHE) and [NOTICE](NOTICE), which lists every adapted file.
