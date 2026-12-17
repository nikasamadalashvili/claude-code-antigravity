# Architecture, Layout & Wire Contracts (v2 ACP Bridge)

> **Status:** Binding contract for the v2 code (OpenSpec `antigravity-v2-acp-bridge`, Task 0.2).  
> **Authority:** `research/antigravity-plugin-cc/2026-12-11-v2-review-probes-and-decisions.md` in `personal-specs` ("DECISIONS"), section 3. Where this file disagrees with it, DECISIONS wins.  
> **Builds on:** [`docs/conventions.md`](./conventions.md) and the 4 OpenSpec delta specs under `antigravity-v2-acp-bridge`.  
> **Hard rule:** Every file in Section 2 has **exactly one** owner. Do not change a file that another package owns; ask for the change.

**Terms.** *Daemon*: the one background process that owns all sessions. *Child*: one `agy acp` process. *Client*: the CLI or the MCP server when it calls the daemon. *Caller*: the outer agent or person. *Turn*: everything from one prompt until `agy` stops, including steered prompts. *Active turn*: a turn that is starting or has a prompt in flight. *Warm session*: a session with a live child and no active turn. *Wake*: start a new child for an existing session. *Poll*: `run` with a `session_id` and no `prompt`. *Busy daemon*: it has an active turn, a running background command, an open request, or a `run` that it has received and that has neither a turn nor an answer yet.

---

## 1. Canonical Repository Layout & Packaging

All runtime code, libraries, MCP server, and the canonical `SKILL.md` live inside `plugins/antigravity/` so Claude Code marketplace installs (`source: "./plugins/antigravity"`) are self-contained, with no import or symlink that leaves that folder.

```text
.
├── package.json                                  # "type":"module", "private":true, "engines":{"node":">=22"},
│                                                 # zero runtime dependencies, "bin":{"agy-bridge":"./plugins/antigravity/scripts/agy-bridge.mjs"}
├── .mcp.json                                     # MCP manifest of the root Codex manifest ("cwd": ".", relative args); not used by `codex plugin add`
├── .claude-plugin/
│   └── marketplace.json                          # Claude Code marketplace pointing to "./plugins/antigravity"
├── .cursor-plugin/
│   ├── plugin.json                               # What Grok Build reads when it installs from the repository itself (./plugins/antigravity/skills/, ./.cursor-plugin/mcp.json)
│   └── mcp.json                                  # Its MCP manifest (${CURSOR_PLUGIN_ROOT}/plugins/antigravity/scripts/mcp-server.mjs)
├── .codex-plugin/
│   └── plugin.json                               # Root Codex manifest (./plugins/antigravity/skills/, ./.mcp.json); not used by `codex plugin add`, which installs plugins/antigravity
├── gemini-extension.json                         # Gemini CLI extension manifest, untested (${extensionPath}/plugins/antigravity/scripts/mcp-server.mjs)
├── .agents/
│   └── skills/
│       └── antigravity -> ../../plugins/antigravity/skills/antigravity   # Relative inward symlink
├── skills/
│   └── antigravity -> ../plugins/antigravity/skills/antigravity          # Relative inward symlink (Gemini CLI extension)
├── scripts/
│   └── bump-version.mjs                          # Syncs all 7 versioned JSON manifests
├── docs/
│   ├── conventions.md                            # Binding coding & protocol conventions
│   ├── contracts.md                              # This file
│   ├── commands.md                               # 4-verb CLI + MCP + doctor reference
│   ├── how-it-works.md                           # ACP + daemon + hybrid control guide
│   ├── limits.md                                 # Known limits and what is not tested
│   ├── assets/                                   # Social preview assets
│   ├── demo/                                     # Demo assets
│   └── designs/antigravity-plugin.md             # Historical v0.1 design archive
├── plugins/
│   └── antigravity/                              # SELF-CONTAINED CLAUDE PLUGIN ROOT (${CLAUDE_PLUGIN_ROOT})
│       ├── .claude-plugin/
│       │   └── plugin.json                       # Only plugin.json inside .claude-plugin/; read at runtime for bridge_version
│       ├── .mcp.json                             # Claude Code MCP manifest (${CLAUDE_PLUGIN_ROOT}/scripts/mcp-server.mjs)
│       ├── .codex-plugin/
│       │   ├── plugin.json                       # Codex manifest that `codex plugin add` reads (./skills/, ./.codex-plugin/mcp.json)
│       │   └── mcp.json                          # MCP manifest for Codex ("cwd": ".", args ./scripts/mcp-server.mjs; Codex expands no variables)
│       ├── assets/
│       │   ├── icon.png
│       │   └── icon.svg
│       ├── skills/
│       │   └── antigravity/
│       │       └── SKILL.md                      # CANONICAL agentskills.io skill (the only real file)
│       └── scripts/                              # Zero hooks/ directory anywhere in repo
│           ├── agy-bridge.mjs                    # Executable (100755) CLI entrypoint (bin "agy-bridge")
│           ├── daemon-main.mjs                   # Executable (100755) detached daemon bootstrap
│           ├── mcp-server.mjs                    # Executable (100755) stateless stdio MCP server
│           └── lib/
│               ├── ndjson.mjs                    # NEW: split on \n only, write safe JSON lines
│               ├── errors.mjs                    # NEW: error codes, retryable/action table, (de)serialize
│               ├── results.mjs                   # NEW: fit a result into max_result_bytes
│               ├── process.mjs                   # ps/lstart, DescendantTracker, sweepRecorded, runCommand, runCommandAsync
│               ├── acp-permissions.mjs           # ACP v1 permission requests and replies
│               ├── acp-client.mjs                # ACP stdio JSON-RPC client
│               ├── preflight.mjs                 # Platform/Node/agy checks, quota reader, empty-conversation cleanup
│               ├── session-state.mjs             # Durable state, events, socket path, daemon lock/meta, pruning
│               ├── checkouts.mjs                 # NEW (replaces leases.mjs): checkout of a folder, who holds it
│               ├── permissions.mjs               # Modes, workflow gate, automatic allows, turn outcome
│               ├── elicitation.mjs               # elicitation/create normalizer & reverse translator
│               ├── capabilities.mjs              # Commands, models, modes, saved snapshot, usage telemetry
│               ├── daemon-client.mjs             # NEW: connect, start, versions, callDaemonRpc
│               ├── lifecycle.mjs                 # Child registry, sleep, wake, background commands, crash recovery
│               ├── daemon.mjs                    # Daemon server and the 4 verbs; re-exports the client functions
│               └── doctor.mjs                    # Read-only readiness checks & harness config snippets
└── tests/
    ├── helpers.mjs                               # Shared test helpers (temp dirs, temp git repos, isolated git env)
    ├── fake-acp.mjs                              # Executable (100755) fake `agy` (acp, --version, usage, conversations clean)
    ├── fake-acp.test.mjs
    ├── ndjson.test.mjs                           # NEW
    ├── errors.test.mjs                           # NEW
    ├── results.test.mjs                          # NEW
    ├── process.test.mjs                          # NEW (runCommandAsync)
    ├── acp-client.test.mjs
    ├── preflight.test.mjs
    ├── session-state.test.mjs
    ├── checkouts.test.mjs                        # NEW (replaces leases.test.mjs)
    ├── permissions.test.mjs
    ├── elicitation.test.mjs
    ├── capabilities.test.mjs
    ├── daemon-client.test.mjs                    # NEW
    ├── lifecycle.test.mjs
    ├── daemon.test.mjs
    ├── cli.test.mjs
    ├── mcp.test.mjs
    ├── manifests.test.mjs
    ├── doctor.test.mjs
    ├── bump-version.test.mjs
    └── live/
        └── live.test.mjs                         # Opt-in macOS live suite (skipped unless AGY_LIVE=1)
```

### 1.1 Packaging & Manifest Rules

1. **`package.json` `"bin"`:**
   ```json
   {
     "name": "antigravity-plugin-cc",
     "version": "0.2.0",
     "private": true,
     "type": "module",
     "description": "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission/question control. Not affiliated with Google.",
     "license": "MIT",
     "engines": { "node": ">=22" },
     "bin": {
       "agy-bridge": "./plugins/antigravity/scripts/agy-bridge.mjs"
     },
     "scripts": {
       "test": "node --test tests/*.test.mjs",
       "bump-version": "node scripts/bump-version.mjs",
       "check-version": "node scripts/bump-version.mjs --check"
     }
   }
   ```
   Zero `"dependencies"` (runtime built-ins only).
2. **Runtime `bridge_version` source:** `lib/session-state.mjs:readBridgeVersion()` reads `new URL("../../.claude-plugin/plugin.json", import.meta.url)` (`plugins/antigravity/.claude-plugin/plugin.json`). This file always exists inside `${CLAUDE_PLUGIN_ROOT}` after Claude Code marketplace installation and is kept synced with `package.json` by `scripts/bump-version.mjs`.
3. **Version alignment:** All versioned manifests (`.cursor-plugin/plugin.json`, `.codex-plugin/plugin.json`, `plugins/antigravity/.codex-plugin/plugin.json`, `gemini-extension.json`) have the same `"version"` as `package.json` (now `"0.2.0"`). `.mcp.json` files have no version. Omit `version` from `SKILL.md` `metadata` (`metadata: { author: nikasamadalashvili }`) so YAML never drifts from JSON manifests.
4. **Canonical Skill Sharing (Zero Drift):**
   - `plugins/antigravity/skills/antigravity/SKILL.md` is the **only** real `SKILL.md` file.
   - `.agents/skills/antigravity` -> `../../plugins/antigravity/skills/antigravity` (relative inward symlink).
   - `skills/antigravity` -> `../plugins/antigravity/skills/antigravity` (relative inward symlink for Gemini CLI).
   - Zero symlinks inside `plugins/antigravity/` may point outward.
5. **Exact Harness Manifest Payloads (Zero Hooks):**
   - `plugins/antigravity/.mcp.json` (Claude Code):
     ```json
     {
       "mcpServers": {
         "antigravity": {
           "command": "node",
           "args": ["${CLAUDE_PLUGIN_ROOT}/scripts/mcp-server.mjs"]
         }
       }
     }
     ```
   - `.mcp.json` (repo root, used by Codex only). Codex joins a relative `cwd` to the plugin folder and leaves `args` unchanged (read in `openai/codex` commit `69b1622a`, `codex-rs/codex-mcp/src/plugin_config.rs:325-333`), so `"cwd": "."` is what makes the relative path in `args` resolve from any project:
     ```json
     {
       "mcpServers": {
         "antigravity": {
           "command": "node",
           "args": ["./plugins/antigravity/scripts/mcp-server.mjs"],
           "cwd": "."
         }
       }
     }
     ```
   - `.cursor-plugin/mcp.json` (used by Grok Build only, which took the place of Cursor and reads its plugin format):
     ```json
     {
       "mcpServers": {
         "antigravity": {
           "command": "node",
           "args": ["${CURSOR_PLUGIN_ROOT}/plugins/antigravity/scripts/mcp-server.mjs"]
         }
       }
     }
     ```
   - Measured with Grok Build 2.0.21 on 2026-12-16: `grok plugin install <repository>` copies the repository, reads `.cursor-plugin/` and expands `${CURSOR_PLUGIN_ROOT}`. From the marketplace, and from the plugins that Claude Code has installed, it uses `plugins/antigravity` with the Claude `.mcp.json` and expands `${CLAUDE_PLUGIN_ROOT}`. A `.grok-plugin/` folder at the root works for the first route but breaks `grok plugin marketplace add`, so there is none.
   - `.cursor-plugin/plugin.json`:
     ```json
     {
       "name": "antigravity",
       "version": "0.2.0",
       "description": "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission and question control. Not affiliated with Google.",
       "author": { "name": "nikasamadalashvili" },
       "repository": "https://github.com/nikasamadalashvili/claude-code-antigravity",
       "license": "MIT",
       "skills": "./plugins/antigravity/skills/",
       "mcpServers": "./.cursor-plugin/mcp.json"
     }
     ```
   - `.codex-plugin/plugin.json` *(only `plugin.json` inside `.codex-plugin/`; every relative path begins with `./` and contains no `..`)*:
     ```json
     {
       "name": "antigravity",
       "version": "0.2.0",
       "description": "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission and question control. Not affiliated with Google.",
       "skills": "./plugins/antigravity/skills/",
       "mcpServers": "./.mcp.json"
     }
     ```
   - `plugins/antigravity/.codex-plugin/plugin.json` and `plugins/antigravity/.codex-plugin/mcp.json`. These are what Codex uses. Measured with Codex CLI 0.171 on 2026-12-14: `codex plugin marketplace add <repo>` reads `.claude-plugin/marketplace.json`, and `codex plugin add antigravity@antigravity-plugin-cc` copies `plugins/antigravity`. It reads the MCP file named by that folder's `.codex-plugin/plugin.json`, else its `.mcp.json`, expands no variables (so `${CLAUDE_PLUGIN_ROOT}` failed with "Cannot find module"), and joins a relative `cwd` to the copied folder:
     ```json
     {
       "name": "antigravity",
       "version": "0.2.0",
       "description": "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission and question control. Not affiliated with Google.",
       "skills": "./skills/",
       "mcpServers": "./.codex-plugin/mcp.json"
     }
     ```
     ```json
     { "mcpServers": { "antigravity": { "command": "node", "args": ["./scripts/mcp-server.mjs"], "cwd": "." } } }
     ```
   - `gemini-extension.json`:
     ```json
     {
       "name": "antigravity",
       "version": "0.2.0",
       "description": "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission and question control. Not affiliated with Google.",
       "mcpServers": {
         "antigravity": {
           "command": "node",
           "args": ["${extensionPath}/plugins/antigravity/scripts/mcp-server.mjs"],
           "cwd": "${extensionPath}"
         }
       }
     }
     ```

---
## 2. Ownership Map and Module Dependencies

### 2.1 Four Packages

The four packages can be written in parallel. Every file has one owner.

| Package | Production, manifest and doc files | Test files | OpenSpec tasks |
|---|---|---|---|
| **A. Daemon** | `lib/daemon.mjs`, `lib/lifecycle.mjs`, `scripts/daemon-main.mjs` | `tests/daemon.test.mjs`, `tests/lifecycle.test.mjs` | 2.2, 2.3 |
| **B. `agy` side** | `lib/ndjson.mjs`, `lib/process.mjs`, `lib/acp-permissions.mjs`, `lib/acp-client.mjs`, `lib/preflight.mjs` | `tests/fake-acp.mjs`, `tests/fake-acp.test.mjs`, `tests/ndjson.test.mjs`, `tests/process.test.mjs`, `tests/acp-client.test.mjs`, `tests/preflight.test.mjs` | 1.1, 1.2, 1.3 |
| **C. State and policy** | `lib/errors.mjs`, `lib/results.mjs`, `lib/session-state.mjs`, `lib/checkouts.mjs`, `lib/permissions.mjs`, `lib/elicitation.mjs`, `lib/capabilities.mjs`; **deletes** `lib/leases.mjs` and `tests/leases.test.mjs` | `tests/errors.test.mjs`, `tests/results.test.mjs`, `tests/session-state.test.mjs`, `tests/checkouts.test.mjs`, `tests/permissions.test.mjs`, `tests/elicitation.test.mjs`, `tests/capabilities.test.mjs` | 2.1, 3.1, 3.2, 3.3, 4.1 |
| **D. Doors** | `lib/daemon-client.mjs`, `lib/doctor.mjs`, `scripts/mcp-server.mjs`, `scripts/agy-bridge.mjs`, `SKILL.md` and its two symlinks, `plugins/antigravity/.claude-plugin/plugin.json`, `plugins/antigravity/.mcp.json`, `.claude-plugin/marketplace.json`, `.mcp.json`, `.cursor-plugin/plugin.json`, `.cursor-plugin/mcp.json`, `.codex-plugin/plugin.json`, `gemini-extension.json`, `package.json`, `scripts/bump-version.mjs`, `.github/workflows/ci.yml`, `README.md`, `docs/commands.md`, `docs/how-it-works.md`, `docs/limits.md` | `tests/daemon-client.test.mjs`, `tests/mcp.test.mjs`, `tests/cli.test.mjs`, `tests/doctor.test.mjs`, `tests/manifests.test.mjs`, `tests/bump-version.test.mjs`, `tests/helpers.mjs`, `tests/live/live.test.mjs` | 5.1 to 5.5 |

`lib/` means `plugins/antigravity/scripts/lib/`, `scripts/daemon-main.mjs`, `scripts/mcp-server.mjs` and `scripts/agy-bridge.mjs` are in `plugins/antigravity/scripts/`. `docs/conventions.md` and `docs/contracts.md` belong to the coordinator.

- **Write first:** B writes `ndjson.mjs` and `runCommandAsync`, C writes `errors.mjs` and the status constants in `session-state.mjs`, before anything else. Everyone imports them. Do not write stand-ins for them.
- **Who deletes what from `daemon.mjs`:** A removes the client code (`sendSingleRpcOnSocket`, `probeDaemonStatus`, `connectOrSpawnDaemon*`, `callDaemonRpc`) and re-exports it from `daemon-client.mjs`, which D writes.
- **Shared helpers:** `tests/helpers.mjs` keeps its exports (`TESTS_DIR`, `REPO_ROOT`, `PLUGIN_ROOT`, `AGY_BRIDGE`, `FAKE_ACP`, `isolatedGitEnv`, `makeTempDir`, `makeTempGitRepo`, `git`, `rmrf`). Other packages put further helpers in their own test files.

### 2.2 Module Dependencies

No circular imports. A module imports only from lower layers or from the modules named here:

```text
Layer 0 (node:* only)
  lib/ndjson.mjs   lib/errors.mjs   lib/results.mjs   lib/process.mjs

Layer 1
  lib/acp-permissions.mjs   -> errors
  lib/permissions.mjs       -> errors
  lib/elicitation.mjs       -> errors
  lib/session-state.mjs     -> errors, ndjson, process
  lib/acp-client.mjs        -> errors, ndjson, acp-permissions

Layer 2
  lib/checkouts.mjs         -> errors, process, session-state
  lib/capabilities.mjs      -> errors, session-state
  lib/preflight.mjs         -> errors, process, session-state
  lib/daemon-client.mjs     -> errors, ndjson, process, session-state, acp-client (buildAgyChildEnv), preflight (compareVersions)

Layer 3
  lib/lifecycle.mjs         -> errors, process, session-state, acp-client, capabilities
  lib/daemon.mjs            -> everything above; re-exports from daemon-client
  scripts/daemon-main.mjs   -> daemon

Layer 4
  lib/doctor.mjs            -> preflight, session-state, daemon-client
  scripts/mcp-server.mjs    -> errors, ndjson, session-state, daemon-client
  scripts/agy-bridge.mjs    -> errors, session-state, daemon-client, doctor, mcp-server
```

`daemon-client.mjs` never imports `daemon.mjs`. Importing the client functions from `lib/daemon.mjs` still works; new code imports them from `lib/daemon-client.mjs`.

---

## 3. Daemon Socket RPC Contract

### 3.1 Transport and Envelope

- **Socket path:** `<DARWIN_USER_TEMP_DIR>/agy-bridge-<uid>/daemon.sock` (dir `0700`, socket `0600`, UTF-8 byte length `< 104`).
- **Wire format:** UTF-8 JSON, one message per line, split on `\n` only (`lib/ndjson.mjs`).
- **Socket protocol version:** `1` (`socket_protocol`).
- **Request:**
  ```json
  {
    "id": "req-1a2b3c",
    "method": "run",
    "params": {},
    "client": {
      "state_root": "/Users/example/.local/state/antigravity-bridge",
      "version": "0.2.0",
      "env": { "PATH": "/opt/homebrew/bin:/usr/bin:/bin", "HOME": "/Users/example" }
    }
  }
  ```
  - `method`: `run`, `reply`, `cancel`, `status`, and the internal `_ping` and `_shutdown`.
  - `client.state_root` and `client.version` are sent on every request. `client.env` is sent on `run` only: the caller's whole environment without `GEMINI_API_KEY` and `GOOGLE_API_KEY`.
  - The daemon keeps `client.env` in memory only. It is never written to a file, an event or `daemon.log`, and never put into an error or a result.
  - For `run`, `reply`, `cancel` and `status` the daemon compares `client.state_root` with its own (`canonicalPath` on both) and returns `STATE_DIR_MISMATCH` when they differ.
  - A request without `client` (a unit test that calls `handleRpc` directly) is treated as coming from a client with the daemon's own state folder, version and environment.
- **Progress frames** (only when `params.stream_progress === true` on `run` or `reply`):
  ```json
  { "id": "req-1a2b3c", "event": "progress", "data": { "progress": 1, "message": "Tool run_command started" } }
  ```
- **Answer (exactly one per request):**
  - Success: `{ "id": "req-1a2b3c", "ok": true, "result": { ... } }`
  - Error: `{ "id": "req-1a2b3c", "ok": false, "error": { "code", "message", "details", "retryable", "action" } }` (Section 3.7)
  - A line that is not valid JSON is answered with `id: null` and `INVALID_PARAMS`.
- **Connections:** the client opens one connection per call. A second request on the same connection is allowed, and one is needed: `cancel` with `call_id`. The daemon handles requests on one connection at the same time, not one after the other.
- **`call_id`:** the `id` of a `run` or `reply` on the same connection. The daemon remembers it until the connection closes, also after it has answered, so a cancel that crosses the answer still stops the turn.
- **Disconnect:** when `params.cancel_on_disconnect === true` on `run` or `reply` and the connection closes before the answer was written, the daemon does exactly what `cancel` with that `call_id` does, also when the call has no turn yet. Only the foreground CLI sets it. Otherwise a closed connection changes nothing. A request that was received completely is always carried out, also when its connection closes right after it.

### 3.2 Session Status

| Status | Meaning | Active turn | Child |
|---|---|---|---|
| `starting` | A turn was accepted and its prompt is not sent yet. Covers all three cases: a new session starts, a session wakes, or settings and quota are checked on a warm session | yes | being started, or warm |
| `running` | The prompt is in flight, no open request | yes | alive |
| `waiting_permission` | At least one open permission request (questions may be open too) | yes, or no for a request outside a turn | alive |
| `waiting_question` | Only questions are open | yes, or no for a request outside a turn | alive |
| `cancelling` | `session/cancel` is sent, the turn has not ended yet | yes | alive |
| `idle` | The turn ended normally | no | warm |
| `denied_turn_ended` | The turn ended with no agent text after the last denial | no | warm |
| `cancelled` | The turn was cancelled. `end_reason` says if a limit did it | no | warm, or none |
| `sleeping` | The child was closed to save resources. The next prompt wakes the session | no | none |
| `error` | The turn was cut off, the daemon died or was stopped during a start, or the start of a new session failed after the caller had already received `starting` | no | none |
| `closed` | Closed for good | no | none |

- **Active turn** means: status `starting`, or a prompt in flight. It is a property of the turn, not of the status alone. A request that arrives outside a turn shows `waiting_permission` or `waiting_question`, but the turn is not active and the session does not hold the checkout.
- **`end_reason`** is `null` unless a failure or a limit ended the turn: `child_exited`, `daemon_restarted`, `unattended`, `max_turn` or `prompt_error`.
- **Facts about the last turn change only when the next prompt is sent.** `end_reason`, `error`, `stop_reason`, `denied_actions` and `turn_start_cursor` keep their values while a new turn is `starting`, and are replaced in one step when `session/prompt` is written. A start that fails replaces only `error`. A cancelled start of a new or warm session sets `end_reason` to `null`. When the daemon dies or is stopped during a start, the status becomes `error` and `end_reason` `daemon_restarted`, with `prompt_sent: false`.
- **`closed` is final.** No code path may write another status over it.

What each verb does, by status:

| Status | `run` with `prompt` | `run` with `steer: true` | `run` without `prompt` (poll) | `reply` | `cancel` (Section 3.4) |
|---|---|---|---|---|---|
| `starting` | `INVALID_STATE` | `INVALID_STATE` | waits | `INVALID_STATE` | cancels the start |
| `running` | `INVALID_STATE` | steers | waits | `INVALID_STATE` | cancels the turn |
| `waiting_*` | `INVALID_STATE` | `STEER_WHILE_PENDING` | returns at once | answers | cancels the turn, or the requests outside a turn |
| `cancelling` | `INVALID_STATE` | `INVALID_STATE` | waits | `INVALID_STATE` | joins the cancel in progress |
| `idle`, `denied_turn_ended` | starts a turn | `INVALID_STATE` | returns at once | `INVALID_STATE` | changes nothing |
| `cancelled`, `sleeping`, `error` | starts a turn, waking the session if it has no child | `INVALID_STATE` | returns at once | `INVALID_STATE` | changes nothing |
| `closed` | `INVALID_STATE` | `INVALID_STATE` | returns at once | `INVALID_STATE` | changes nothing |

- `INVALID_STATE` for a `prompt` while requests are open, in a turn or outside one, names them in `details.pending_request_ids`. The caller answers them with `reply` or uses `cancel` first.
- A session that never received its first prompt (`turn_start_cursor: null` in `state.json`) cannot be continued: `run` with a `prompt` on it returns `INVALID_STATE` and says to start a new session. A poll reports its status and error.
- `reply` to a `request_id` that was already answered returns `REQUEST_ALREADY_ANSWERED`, whatever the status.
- `cancel` with `close: true` ends in `closed` from every status.

### 3.3 Write Lock (`leases[]`)

The write lock on a checkout is computed from the daemon's sessions. There is no lock file.

- **A session holds a checkout** while it has an active turn in `accept-edits` mode and its `cwd` or one of its `additional_directories` belongs to that checkout.
- **Checkout of a folder:** the result of `git rev-parse --show-toplevel`. Outside git, the folder itself. Two git worktrees are two checkouts.
- **The mode that counts** is the mode of the turn: the `mode` passed in the `run`, else the saved one.
- **Check:** before a turn in `accept-edits` starts, `findWriteHolders` is called for the session's checkouts, leaving out the session itself. If it returns a holder and `force` is not `true`, the call returns `WRITE_LEASE_CONFLICT`. The check and the change to `starting` happen in the same synchronous step, so two calls cannot both pass.
- **`force: true`** skips the check. Both sessions then hold the checkout, and a third one is refused until both turns end.
- `default` and `plan` sessions hold nothing. The bridge does not claim to protect against their writes.

### 3.4 The Verbs (`snake_case`)

#### `run`
Starts a session, starts a new turn on an existing session, steers a running turn, or polls.

**`params`:**
```ts
{
  session_id?: string;                 // Omit to start a new session
  cwd?: string;                        // Required for a new session; ignored on an existing one
  prompt?: string;                     // Required for a new session and for steer: true; omit to poll
  mode?: "accept-edits" | "default" | "plan"; // New session: default "accept-edits". Existing session: default the saved mode
  model?: string;                      // An id that agy offers (never hardcoded)
  thought_level?: string;              // Checked against what agy offers for that model
  additional_directories?: string[];   // New session only
  system_prompt_append?: string;       // New session only; sent only when non-empty
  embedded_context?: Array<{
    uri: string;                       // e.g. "file:///path/to/file" or "diff:///working-tree"
    text?: string;                     // Exactly one of text or blob
    blob?: string;                     // Base64 payload
    mime_type?: string;                // e.g. "text/plain", "text/x-diff"
  }>;
  steer?: boolean;                     // Default false; sends the prompt into the running turn
  allow_heavy_workflow?: boolean;      // Default false
  force?: boolean;                     // Default false; skips the write-lock check
  cursor?: number;                     // Events and running text with seq > cursor. Default: start of the current turn
  timeout_seconds?: number;            // Default 90, at most 110, 0 = do not wait
  max_turn_seconds?: number;           // Default 1800, > 0. Limit for this turn only
  idle_ttl_seconds?: number;           // >= 0. Saved for the session; default 600
  // Internal, not offered by the CLI help or the MCP tools:
  cancel_on_disconnect?: boolean;      // Default false
  stream_progress?: boolean;           // Default false
}
```

**Checks, in this order, before any `agy` process is started:**
1. Types and ranges -> `INVALID_PARAMS`. `cwd` and every `additional_directories` entry must be an existing folder (`INVALID_PARAMS`, `field`). `additional_directories` or `system_prompt_append` with a `session_id`, and `mode`, `model` or `thought_level` with `steer: true`, are `INVALID_PARAMS` too.
2. `mode` -> `MODE_UNSUPPORTED`.
3. Workflow gate, for new, follow-up and steered prompts -> `WORKFLOW_UNSUPPORTED`, `HEAVY_WORKFLOW_BLOCKED`.
4. The session exists and its status allows the call -> `SESSION_NOT_FOUND`, `INVALID_STATE`, `STEER_WHILE_PENDING`.
5. Write lock -> `WRITE_LEASE_CONFLICT`.

On an existing session all of them are synchronous: its checkouts are saved. For a new session the daemon looks up the checkouts between check 4 and check 5, which may take up to 3 s.

**Rules:**
- A new session gets its `session_id` (UUID, `crypto.randomUUID()`) when the call arrives, and is stored and listed as `starting` in the same step as check 5. Its start runs in the daemon, not in the call.
- A poll uses only `cursor` and `timeout_seconds`. Other options have no effect on a poll.
- A steer keeps the turn: same `turn_start_cursor`, same text, same `denied_actions`. `max_turn_seconds` on a steer replaces the limit of the running turn.
- `/plan` in the leading slash commands, or `mode: "plan"`, switches the automatic allow for plan files on. It stays on until the session closes.
- `timeout_seconds` on the socket is what is left after connecting (Section 5.5). The daemon validates it again and cuts values above 110 down to 110 with the warning `timeout_clamped`.

#### `reply`
Answers one or more open requests, then waits like `run`.

**`params`:**
```ts
{
  session_id: string;
  // Form A, several answers:
  answers?: Array<
    | { request_id: string; decision: "allow" | "deny" | "cancel"; scope?: "once" | "session" }   // permission
    | { request_id: string; action: "accept" | "decline" | "cancel";                              // question
        responses?: Record<string, {   // Keyed by question id; required for "accept"
          option_id?: string; option_ids?: string[];
          label?: string; labels?: string[];
          other_text?: string;         // Not together with an option or label
        }> }
  >;
  // Form B, one answer without the array: the same fields next to session_id
  request_id?: string; decision?: string; scope?: string; action?: string; responses?: object;
  cursor?: number;
  timeout_seconds?: number;            // Default 90, at most 110
  // Internal: cancel_on_disconnect, stream_progress
}
```

**Rules:**
1. All answers are checked before anything is sent to `agy`. An unknown `request_id` is `INVALID_PARAMS`. One that was already answered is `REQUEST_ALREADY_ANSWERED`. In both cases no answer of that call is used.
2. `decision: "allow"` with `scope: "session"` sends `allow_once` and saves `{ command, cwd }`. On a request without a command it is applied once, with the warning `scope_not_supported`.
3. `decision: "deny"` sends `reject_once` and adds the request to `denied_actions`. The daemon then waits up to 200 ms for the turn to end:
   - The turn ended: return its real status (`denied_turn_ended`, or `idle` when `agy` wrote text after the denial).
   - Other requests are still open: return now with `waiting_*`.
   - Neither: keep waiting like any other `reply`.
4. Without a denial: if requests are still open, return at once with `waiting_*`. Otherwise wait until the turn ends, a new request arrives, or the time is used up.
5. After the last answer to requests outside a turn, the earlier status returns and the call returns at once.
6. The daemon never sends a prompt by itself.

#### `TurnResponse` (result of `run` and `reply`)
```json
{
  "session_id": "0b6f0f0e-6a55-4c4e-9d6b-0f3c5f0c7b11",
  "conversation_id": "9863885f-8172-4d80-8cb6-e673cc74c30e",
  "status": "idle",
  "end_reason": null,
  "prompt_sent": true,
  "cwd": "/Users/example/repo",
  "title": "Fix parser bug",
  "config": { "model": "gemini-4-hydrogen", "thought_level": "low", "mode": "accept-edits" },
  "response_text": "Done.",
  "stop_reason": "end_turn",
  "pending_requests": [],
  "denied_actions": [],
  "cursor": 14,
  "events": [],
  "truncated": false,
  "events_path": "/Users/example/.local/state/antigravity-bridge/sessions/0b6f0f0e-6a55-4c4e-9d6b-0f3c5f0c7b11/events.ndjson",
  "background_commands": [{ "pid": 54399, "command": "npm run dev", "started_at": "2026-12-11T02:00:04.000Z" }],
  "stopped_commands": [],
  "usage": {
    "context_used": 10959,
    "context_size": 1048576,
    "turn": { "input_tokens": 12965, "output_tokens": 230, "cached_read_tokens": 8652, "cached_write_tokens": 0, "thought_tokens": 159, "total_tokens": 21847 }
  },
  "quota": {
    "fetched_at": "2026-12-11T02:00:00.000Z",
    "stale": false,
    "groups": [
      { "name": "Gemini Models", "buckets": [
        { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.6506, "reset_time": "2026-12-13T16:19:56Z" },
        { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.2309, "reset_time": "2026-12-11T07:00:00Z" } ] },
      { "name": "Claude and GPT models", "buckets": [
        { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.993, "reset_time": null },
        { "id": "3p-5h", "window": "5h", "remaining_fraction": 0.986, "reset_time": null } ] }
    ]
  },
  "available_commands": [{ "name": "plan", "description": "Plan carefully before executing a task." }],
  "user_skills_count": 35,
  "agy_version_untested": false,
  "warnings": [],
  "error": null
}
```
- **Always present:** every field above. `session_id` is never `null`. If a new-session `run` is cancelled before its session was stored, its result has the `session_id` it would have had, `status: "cancelled"` and `prompt_sent: false`; no such session exists. `conversation_id` is `null` until `session/new` has answered, and again after an unused conversation was deleted.
- **`status`:** the session's status. One exception: a `run` whose turn was cancelled returns `"cancelled"`, also when the session itself went back to `sleeping` (cancel during a wake).
- **`prompt_sent`:** did the last prompt given to this session reach `agy`? `false` from the moment a `run` with a `prompt` is accepted until `session/prompt` is written. So `false` means "not yet" with status `starting`, and "it was never sent" with any other status, for example after a failed wake or a cancelled start. It then stays `false` until a later prompt is sent. A steer never changes `prompt_sent`. With `false`, `response_text` is `""`, `stop_reason` is `null` and `denied_actions` is `[]`, because that prompt has no answer.
- **`response_text`:** no active turn -> the whole answer of the last turn, whatever `cursor` was sent. Active turn -> only the text with `seq > cursor`. Text from before and after a steer is one answer. After a daemon restart it is rebuilt from the `text` events after `turn_start_cursor`.
- **`events`:** entries `{ seq, ts, type, data }` with `seq > cursor`, without the types `text` and `thought`. Those are only in `events.ndjson`. While `prompt_sent` is `false`, `events` without a `cursor` is empty.
- **`cursor`:** the last `seq` of the session. Pass it to the next poll to get only what is new.
- **`truncated`:** `true` when something was cut to fit `max_result_bytes` (45,000 bytes, Section 5.1). `events_path` is the full log.
- **`pending_total`:** present only when `pending_requests` itself had to be cut. It is the number of open requests. The caller answers the ones it got and polls for the rest.
- **`background_commands`:** commands from earlier turns of this session that still run, also while a turn is active. Commands of the active turn are added when it ends.
- **`stopped_commands`:** background commands that sleep, close or crash recovery stopped. Listed in the first `run` or `reply` result after it, then cleared.
- **`denied_actions`:** `{ request_id, tool_call_id, tool_name, title, command, path }` for each denial of the current or last turn.
- **`agy_version_untested`:** `true` when the `agy` that the session last started is newer than `MEASURED_AGY_VERSION` (1.5.29), `false` while that is not known.
- **`error`:** `null`, or the error object of Section 3.7 for the turn or start that failed. It comes with status `error`. After a failed wake it comes with the earlier status (`sleeping`, `error` or `cancelled`) and `prompt_sent: false`. Every poll returns it until the next prompt is sent.
- **`quota`:** the last known values, `null` if never read.
- `available_commands` has only the built-in commands known to this bridge. Installed skills are counted in `user_skills_count`.

#### `cancel`
Stops the turn. With `close: true` it also closes the session for good.

**`params`:**
```ts
{
  session_id?: string;                 // Exactly one of session_id and call_id
  call_id?: string;                    // Internal: id of a run or reply on the same connection
  close?: boolean;                     // Default false
}
```

| When | What happens | Status after |
|---|---|---|
| A new session is starting | The child is closed, the unused conversation is deleted, no prompt is sent. If `session/new` is open, see Section 5.4 | `cancelled`, `conversation_id: null` |
| A session is waking, or its child is still being closed for sleep | The child is closed, no prompt is sent | `sleeping`; the waiting `run` returns `cancelled` |
| Settings or quota are checked on a warm session | No prompt is sent, the child stays warm. An open `session/set_config_option` is waited for, at most 5 s | `cancelled` |
| A prompt is in flight | `session/cancel` is flushed first, then open requests are answered `cancelled`, then the daemon waits up to 5 s for the turn to end. If it does not end, the child is closed | `cancelled` |
| Requests are open outside a turn | They are answered `cancelled` | the earlier status |
| No active turn and no open request | Nothing | unchanged |
| Any of these with `close: true` | The same, then the child is closed through `session/close` | `closed` |

- The cancelled `run` or `reply` returns a normal result, not an error.
- With `call_id` the daemon marks the call as cancelled at once. A call that has no turn yet then creates none and returns. A call that has a turn gets the same treatment as `cancel` with its `session_id`, but only while that turn is the session's current turn. The turn of a poll, a reply or a steer is the one that was active when the call arrived, so cancelling a poll cancels the turn it waits on. A `run` with a `prompt` that was refused has no turn, so its cancel changes nothing.
- The answer to a `cancel` with `call_id` has the `session_id` of the call. `previous_status` is `null` and `status` is `cancelled` when no session was stored. If the call had already failed without a session, the answer is `SESSION_NOT_FOUND`. A `call_id` that is unknown on this connection, or that belongs to another verb, is `INVALID_PARAMS`.
- The answer does not wait for `agy conversations clean`, which runs on in the background, and never for a quota read.

**`result`:**
```json
{
  "session_id": "0b6f0f0e-6a55-4c4e-9d6b-0f3c5f0c7b11",
  "conversation_id": "9863885f-8172-4d80-8cb6-e673cc74c30e",
  "previous_status": "running",
  "status": "cancelled",
  "end_reason": null,
  "closed": false,
  "background_commands": [],
  "stopped_commands": [],
  "swept_pids": []
}
```
`stopped_commands`: background commands that ran before this call and that it stopped. `swept_pids`: recorded processes that the bridge itself had to stop after the child was gone.

#### `status`
Read-only. Spends no quota.

**`params`:**
```ts
{
  session_id?: string;                 // One session in detail; omit to list sessions
  cwd?: string;                        // List only sessions of this checkout
  include_closed?: boolean;            // Default false
  cursor?: number;                     // With session_id. Default: start of the current turn
  skills_query?: string;               // Search installed skills (substring, not case-sensitive)
  refresh_quota?: boolean;             // Default false; true waits for a new `agy usage --json` (at most 10 s)
}
```

**`result`:**
```json
{
  "daemon": {
    "pid": 12345,
    "bridge_version": "0.2.0",
    "socket_protocol": 1,
    "socket_path": "/var/folders/.../agy-bridge-501/daemon.sock",
    "state_root": "/Users/example/.local/state/antigravity-bridge",
    "started_at": "2026-12-11T02:00:00.000Z",
    "active_turns": 1,
    "busy": true,
    "daemon_upgrade_pending": false
  },
  "quota": null,
  "session": null,
  "sessions": [],
  "sessions_total": 0,
  "capabilities": { "source": "none", "fetched_at": null, "agy_version": null },
  "available_commands": null,
  "user_skills_count": null,
  "matching_skills": null,
  "models": null,
  "modes": null,
  "config_options": null,
  "tier": null,
  "leases": [],
  "warnings": ["capabilities_unknown: Models, modes and commands become known after the first session."]
}
```
- **With `session_id`:** `session` is a `TurnResponse` plus `created_at`, `updated_at`, `session_allows`, `additional_directories`, `active_plan`, `lease_held`, `max_turn_seconds` and `idle_ttl_seconds`, and `sessions` and `sessions_total` are `null`. It does not clear `stopped_commands` and does not count as contact.
- **Without `session_id`:** `sessions` has the 20 newest by `updated_at`, and `sessions_total` is how many matched. Each entry: `{ session_id, conversation_id, status, end_reason, cwd, repo_root, title, config, pending_count, lease_held, usage, created_at, updated_at, closed_at }`.
- **`config_options`, `models` and `modes` with a `session_id`:** the last values that `agy` reported for that session. Without one, or when this daemon has not started the session, the values of the daemon's own store.
- **`capabilities.source`:** `live` (reported by `agy` to this daemon), `cached` (from `cache/capabilities.json`) or `none`. With `none`, `models`, `modes`, `config_options`, `available_commands`, `user_skills_count` and `tier` are `null`, also when `skills_query` is set.
- **`matching_skills`:** `[{ name, description }]` when `skills_query` is a non-empty string and capabilities are known, else `null`.
- **`leases`:** `[{ checkout_root, session_id, acquired_at }]`, one entry per held checkout and session, computed. `acquired_at` is when the active turn started.
- A plain `status` never waits for a quota read.

#### `_ping` (internal)
Sent before every call. Never waits for anything.
```json
{
  "pid": 12345,
  "bridge_version": "0.2.0",
  "socket_protocol": 1,
  "state_root": "/Users/example/.local/state/antigravity-bridge",
  "active_turns": 1,
  "busy": true,
  "daemon_upgrade_pending": false
}
```
- `busy`: at least one active turn, running background command or open request, or a `run` that was received and has neither a turn nor an answer yet (a new session whose folders are being looked up). `_ping`, `_shutdown` and housekeeping use the same rule. A newer client restarts the daemon only when `busy` is `false`.
- `daemon_upgrade_pending`: `true` from the moment a newer client called this daemon (`client.version` is newer than its own, on any method) until it exits. The daemon never exits by itself for an upgrade; the next call of a newer client restarts it once `busy` is `false`.

#### `_shutdown` (internal)
- `params`: `{ reason: "upgrade" | "manual" }`. `result`: `{ shutting_down: boolean, active_turns: number, busy: boolean }`.
- Busy: `shutting_down: false`, nothing changes. Not busy: the daemon answers, then stops (Section 5.4).

A daemon that is stopping answers every method except `_ping` with `DAEMON_STOPPING`, and only for calls it has not started to carry out.

### 3.5 `pending_requests[]`

- **Grouping:** `PENDING_COALESCE_MS = 300`. After the first request that the caller must answer, the daemon waits up to 300 ms for more before it wakes waiting calls. Grouping only delays the waking of calls that are already waiting. A call that returns at once, the 200 ms after a denial, and a call whose time is up do not wait for it; a request that comes later is in the next result. Two subagent requests can arrive further apart (1.0 s in probe A5, `agy` 1.5.29, one run). The second one then appears in the next `reply` or poll.
- **`request_id`:** `agy`'s own id as a string for the session's first child, and `g<N>-<id>` for its Nth child (`child_generation`).
- **End of the turn:** requests that are still open when the turn ends are dropped from the list. A later answer gets `INVALID_STATE` when the session has no open request, and `INVALID_PARAMS` when it has others. When the last turn ended as `unattended`, `message` says that the request was cancelled after 15 minutes without contact, and `action` says to send a new prompt.
- **Outside a turn:** a request that arrives when no prompt is in flight sets `waiting_permission` or `waiting_question` and can be answered. The session does not sleep while it is open. If nobody answers for `unattended_ttl`, the daemon answers it as cancelled and the earlier status returns.
- **Permission item:**
  ```json
  {
    "request_id": "1",
    "kind": "permission",
    "tool_call_id": "call_1675...",
    "tool_name": "run_command",
    "tool_kind": "execute",
    "title": "npm test",
    "description": null,
    "command": "npm test",
    "cwd": null,
    "path": null,
    "raw_input": { "CommandLine": "npm test" },
    "locations": [],
    "diff_content": [],
    "options": [
      { "option_id": "allow", "name": "Allow", "kind": "allow_once" },
      { "option_id": "deny", "name": "Deny", "kind": "reject_once" }
    ],
    "raw_payload": null,
    "received_at": "2026-12-11T02:00:00.000Z"
  }
  ```
  `cwd` is the working directory when `agy` sends one. `raw_payload` is `null`, or the complete ACP `params` when the request has a shape the bridge does not know.
- **Question item (`elicitation/create`):**
  ```json
  {
    "request_id": "2",
    "kind": "question",
    "tool_call_id": "call_3241...",
    "message": "The agent has a question.",
    "questions": [
      {
        "id": "q1",
        "prompt": "What is 2+2?",
        "multi_select": false,
        "required": false,
        "allow_other": true,
        "other_field": "q1_other",
        "options": [
          { "option_id": "1", "label": "3" },
          { "option_id": "2", "label": "4" },
          { "option_id": "3", "label": "5" }
        ]
      }
    ],
    "received_at": "2026-12-11T02:00:00.000Z"
  }
  ```

### 3.6 Warnings

`warnings` is an array of strings. Each starts with a fixed code and a colon.

| Code | When |
|---|---|
| `timeout_clamped` | `timeout_seconds` was above 110 |
| `quota_unknown` | Quota could not be read for this prompt, or the result has no quota values yet, or one of the two groups is missing. The text says which |
| `usage_unknown` | `usage.context_used` is `null`: `agy` has not reported context usage for this session yet |
| `scope_not_supported` | `scope: "session"` on a request without a command |
| `last_turn_interrupted` | The session's last turn was cut off: `end_reason` is `child_exited` or `daemon_restarted` **and `prompt_sent` is `true`**. The text says that it did not finish, that files may be partly changed, and that the bridge did not send the prompt again. Added to polls that show that turn, and to the first `run` with a `prompt` after it. That `run` checks the condition when it arrives, before it sets `prompt_sent` to `false`. If it fails before its prompt is sent, the text is added to the `message` of its error instead |
| `steer_not_sent_yet` | The call's time ended while a steer still waited for the quota check. The steer is sent later if its turn is still active and no request is open |
| `steer_not_sent` | A steer was not delivered after its call had returned. The text gives the reason. In every poll until the next prompt is sent |
| `prompt_not_sent` | `prompt_sent` is `false` and the session is not `starting`. The text says that the last prompt was not sent |
| `capabilities_unknown` | `status` with `capabilities.source: "none"` |
| `system_prompt_append_unsupported` | `system_prompt_append` was given and `agy` does not offer it. The session runs without it |

### 3.7 Errors

Every error is `{ code, message, details, retryable, action }`.

- **`retryable: true`:** the same call, unchanged, is safe to send again and can succeed later. **`false`:** it fails again until someone does what `action` says.
- **`action`** is one sentence for the caller. The texts below are the strings in `ERROR_TABLE` (`lib/errors.mjs`).
- **`details.session_id`** is present whenever the session still exists after the error.
- **Size:** `message` and every string in `details` are cut to 2,000 characters, so that an MCP error stays under Claude Code's 11,000-character limit.

Words used in the last three columns. *As before*: this error changed nothing. *New: none*: for a new session, nothing is left. *Failed start*: see the rows below the table.

| Code | When | `retryable` | `action` | Required `details` | Session exists | Child running | Checkout held |
|---|---|---|---|---|---|---|---|
| `INVALID_PARAMS` | A field is missing, has a wrong type or range, or cannot apply to this call; a folder does not exist, or `git` failed in it; unknown `request_id`, `call_id` or method | false | Correct the field named in `details.field` and send the call again. | `field`, `reason` | as before; new: none | as before | as before |
| `MODE_UNSUPPORTED` | `mode` is `auto` or unknown | false | Use one of `details.allowed_modes`. | `mode`, `allowed_modes` | as before; new: none | as before | as before |
| `HEAVY_WORKFLOW_BLOCKED` | The leading slash commands contain `/boost`, `/swarm`, `/goal`, `/teamwork`, `/learn` or `/run-workflow` without the flag | false | Ask the user. If they agree, send the same call with `allow_heavy_workflow: true`. | `command`, `required_flag: "allow_heavy_workflow"` | as before; new: none | as before | as before |
| `WORKFLOW_UNSUPPORTED` | The leading slash commands contain `/schedule` | false | Use a scheduler outside `agy`: the timer of `/schedule` stops when the session sleeps. | `command` | as before; new: none | as before | as before |
| `WRITE_LEASE_CONFLICT` | Another session holds one of the checkouts and `force` is not `true` | true | Wait until the holder's turn ends or cancel it, use a git worktree that you created, or pass `force: true`. | `checkout_root`, `holder_session_id`, `holders` (as in `leases[]`) | as before; new: none | as before | by the holder |
| `SESSION_NOT_FOUND` | Unknown `session_id`, or a `call_id` whose call ended without a session | false | Call `status` to list the sessions, or start a new one with `run`. | `session_id` or `call_id` | no | no | no |
| `INVALID_STATE` | The verb does not fit the session's status (Section 3.2) | false | Call `status` with this `session_id` and use a verb that fits its status. *(Overridden in five cases, below)* | `session_id`, `status`, `expected`; `pending_request_ids` when requests are open | yes | as before | as before |
| `STEER_WHILE_PENDING` | A steer while a request is open, or `agy` refused the steer | false | Answer the open requests with `reply`, or call `cancel`, then steer again. | `session_id`, `status`, `pending_request_ids` (may be empty when `agy` refused); `rpc_code` when `agy` refused | yes, turn unchanged; or ended, when the older prompt had already ended | yes | as before; no when the turn ended |
| `REQUEST_ALREADY_ANSWERED` | A second answer to the same request | false | Do nothing: the first answer was used. Poll with `run` to see the result. | `session_id`, `request_id` | yes | as before | as before |
| `INVALID_CONFIG_OPTION` | `agy` does not offer the `model` or `thought_level`, or refused a setting | false | Choose one of `details.valid_values`, or leave the setting out. | `config_id`, `requested`, `valid_values`; `rpc_code` when `agy` refused | failed start | failed start | no |
| `QUOTA_EXHAUSTED` | A bucket of the model's quota group is empty | true | Wait until `details.reset_time`, or choose a model from the other quota group. | `group`, `bucket_id`, `window`, `remaining_fraction`, `reset_time` | failed start | failed start | no |
| `AGY_AUTH_REQUIRED` | `agy usage --json` says that nobody is signed in | false | Run `agy` in a terminal and sign in, then send the call again. | `stderr` | failed start | failed start | no |
| `PLATFORM_UNSUPPORTED` | Not macOS | false | Use macOS: this version supports nothing else. | `platform` | failed start | no | no |
| `NODE_UNSUPPORTED` | Node older than 22 | false | Install Node 22 or newer. | `version`, `min_major: 22` | failed start | no | no |
| `AGY_NOT_FOUND` | `agy` is not on the caller's `PATH`, or cannot be executed | false | Install `agy`, or start the harness with `agy` on its `PATH`, then run `agy-bridge doctor`. | `bin` | failed start | no | no |
| `AGY_VERSION_UNSUPPORTED` | `agy` older than 1.5.28, or its version cannot be read | false | Run `agy update`. | `version`, `min_version: "1.5.28"` | failed start | no | no |
| `AGY_INCOMPATIBLE` | After `initialize`: protocol version is not 1, or `resume` or `close` is missing | false | Update the bridge, or install an `agy` version that the bridge was tested with. | `protocol_version`, `missing`, `agy_version` | failed start | no | no |
| `STARTUP_TIMEOUT` | A start step did not finish in time (60 s in all; 5 s for the version check) | true | Try once more. If it fails again, run `agy-bridge doctor`. | `step`, `timeout_seconds` | failed start | no | no |
| `CONVERSATION_LOST` | `session/resume` says that the conversation does not exist | false | Start a new session: call `run` without `session_id`. | `session_id`, `conversation_id`, `rpc_code` | yes, earlier status | no | no |
| `ACP_ERROR` | Any other `agy` failure: a JSON-RPC error, an exit during a start, a failed prompt | false | Read `message`. If a turn was running, files may be partly changed: check them before you send a new prompt. | `rpc_code`, `exit_code` or `signal`, as known; else `cause` | failed start; for a turn: yes, `error` | no | no |
| `DAEMON_STOPPING` | The daemon is shutting down and refused the call before doing anything. The client retries once by itself | true | Send the call again. | `pid` | as before; new: none | as before | as before |
| `DAEMON_UNAVAILABLE` | The client could not start or reach the daemon, or got no answer in time | false | The call may have been accepted. Call `status` and look for the session before you send the prompt again. If `status` fails too, run `agy-bridge doctor` and stop the process in `details.pid`. | `socket_path`, `cause`, `pid` (or `null`) | unknown | unknown | unknown |
| `DAEMON_VERSION_MISMATCH` | Client and daemon have different `socket_protocol` and the daemon cannot be restarted | false for an older client; true for a newer client while the daemon is busy | Older client: Update this copy of the bridge to `details.daemon_version` or newer. Newer client: Wait until the running turns end, then send the call again. | `client_version`, `daemon_version`, `client_protocol`, `daemon_protocol`, `pid`, `active_turns` | as before; new: none | as before | as before |
| `STATE_DIR_MISMATCH` | The client's state folder differs from the daemon's | false | Use the same `ANTIGRAVITY_BRIDGE_STATE` or `XDG_STATE_HOME` in both places, or stop the daemon in `details.pid` when it is not busy. | `client_state_root`, `daemon_state_root`, `pid` | as before; new: none | as before | as before |
| `SOCKET_PATH_TOO_LONG` | Socket path of 104 bytes or more | false | Unset `AGY_BRIDGE_SOCKET_DIR` or set it to a shorter path. | `socket_path`, `byte_length`, `max_bytes: 103` | as before; new: none | no | no |
| `CANCELLED` | Client only, never sent by the daemon: the caller's signal ended the call | false | Nothing: the caller cancelled this call. | `cause: "aborted"`, `cancel_sent` | see `cancel` | see `cancel` | see `cancel` |

**Failed start.** What is left when a turn fails before its prompt was sent:

| Session | The call that started it is still waiting | That call already returned `starting` |
|---|---|---|
| New | The call returns the error. No session, child, checkout or conversation is left | Session stays with status `error`, `conversation_id: null`, `error` and `prompt_sent: false`. Child, checkout and conversation are gone |
| Waking | The call returns the error. The child is closed, the session has its earlier status | The same, and every poll returns `error` and `prompt_sent: false` until the next prompt is sent |
| Warm | The call returns the error. The session has its earlier status and its warm child. If the child exited or a step timed out, the child is closed and the status is `sleeping` | The same, and every poll returns `error` and `prompt_sent: false` until the next prompt is sent |

- `QUOTA_EXHAUSTED` and `AGY_AUTH_REQUIRED` on a steer are not a failed start: the turn goes on unchanged.
- Polls that are waiting when a new session is deleted get the same error. Polls on an existing session get a normal result with `error` set.
- `INVALID_STATE` has its own `action` in five cases. No first prompt, or `closed`: "Start a new session: call `run` without `session_id`." A turn is running: "Poll until the turn ends, pass `steer: true`, or call `cancel` first." Requests are open: "Answer the open requests with `reply`, or call `cancel`, then send the prompt again." A `reply` after a turn that ended as `unattended`: "Send a new prompt with `run`: the request was cancelled."
- `DAEMON_UNAVAILABLE.cause`: `connect_failed`, `spawn_timeout`, `response_timeout`, `unexpected_eof`, `previous_daemon_alive`, or the Node error code.
- `ACP_TIMEOUT` exists only between `lib/acp-client.mjs` and the daemon. A caller never sees it: during a start it becomes `STARTUP_TIMEOUT`.
- An exception with a code that is not in this table is sent as `ACP_ERROR` with the original code or text in `details.cause`.

---

## 4. Files, Environment Variables and Limits

### 4.1 Environment Variables

| Env Var | Purpose | Precedence / Default |
|---|---|---|
| `ANTIGRAVITY_BRIDGE_STATE` | Override durable state root | 1st (beats `XDG_STATE_HOME`) |
| `XDG_STATE_HOME` | Standard XDG state home | 2nd (`<XDG_STATE_HOME>/antigravity-bridge`); default `~/.local/state/antigravity-bridge` |
| `AGY_BRIDGE_SOCKET_DIR` | Test/sandbox override for the ephemeral socket dir | Used as the socket dir itself, instead of `<DARWIN_USER_TEMP_DIR>/agy-bridge-<uid>`; still validated `< 104` B & `0700` |
| `AGY_BRIDGE_AGY_BIN` | Test override for the `agy` executable | Read from the environment of the `run` call first, then from the daemon's own. Default `"agy"`, looked up in the caller's `PATH` |
| `AGY_BRIDGE_VERSION_OVERRIDE` | Test override for the daemon's `bridge_version` | Unset outside tests |
| `AGY_LIVE` | Opt-in gate for `tests/live/*.test.mjs` | Must be `"1"`; unset in CI |
| `AGY_LIVE_LONG` | Also run the 15 and 20 minute waits of the live suite | Must be `"1"`; needs `AGY_LIVE=1` |

The state root and the socket dir are read once, when the daemon starts. The bridge never writes inside `~/.gemini/antigravity-cli/`.

### 4.2 Ephemeral IPC Directory (`<DARWIN_USER_TEMP_DIR>/agy-bridge-<uid>/`, mode `0700`)

- `daemon.sock` — mode `0600` Unix domain socket (`Buffer.byteLength(path, "utf8") < 104`).
- `daemon.lock` — mode `0600` `O_EXCL` lockfile (`{ "pid": number, "start": string, "bridge_version": string, "created_at": string }`).
- `daemon.json` — mode `0600` atomic metadata. Written as the first step of the start, before recovery (with `socket_ino: null`), and again after `listen`. Removed as the last step of a clean stop:
  ```json
  {
    "pid": 12345,
    "start": "Thu Dec 11 02:00:00 2026",
    "bridge_version": "0.2.0",
    "socket_protocol": 1,
    "socket_path": "/var/folders/.../agy-bridge-501/daemon.sock",
    "socket_ino": 98765432,
    "started_at": "2026-12-11T02:00:00.000Z"
  }
  ```
- `daemon.log` — mode `0600` daemon stderr log. Never contains requests or environments.

### 4.3 Durable State Directory (`$XDG_STATE_HOME/antigravity-bridge/`, mode `0700`)

1. **`sessions/<session_id>/state.json`** (mode `0600`, atomic temp+rename under `state.lock`):
   ```json
   {
     "schema_version": 2,
     "session_id": "0b6f0f0e-6a55-4c4e-9d6b-0f3c5f0c7b11",
     "conversation_id": "9863885f-8172-4d80-8cb6-e673cc74c30e",
     "repo_key": "my-repo-a1b2c3d4e5f60718",
     "repo_root": "/Users/example/my-repo",
     "checkout_roots": ["/Users/example/my-repo"],
     "cwd": "/Users/example/my-repo",
     "additional_directories": [],
     "title": null,
     "status": "idle",
     "end_reason": null,
     "prompt_sent": true,
     "last_error": null,
     "stop_reason": "end_turn",
     "denied_actions": [],
     "steer_not_sent": null,
     "stopped_commands": [],
     "desired_config": { "model": "gemini-4-neon", "thought_level": "high", "mode": "accept-edits" },
     "system_prompt_append_set": false,
     "session_allows": [{ "command": "npm test", "cwd": null }],
     "active_plan": false,
     "idle_ttl_seconds": null,
     "max_turn_seconds": 1800,
     "last_cursor": 14,
     "turn_start_cursor": 2,
     "child_generation": 1,
     "child_pid": 54321,
     "child_start": "Thu Dec 11 02:00:00 2026",
     "usage": { "context_used": 10959, "context_size": 1048576, "turn": null },
     "created_at": "2026-12-11T02:00:00.000Z",
     "updated_at": "2026-12-11T02:00:00.000Z",
     "closed_at": null
   }
   ```
   | Field | Rule | Old file without the field |
   |---|---|---|
   | `conversation_id` | The id of `agy`: for `session/*`, the `brain/` folder, `agy conversations clean`, and to open the conversation in Antigravity. `null` until `session/new` answers, saved at once. `null` again after the unused conversation was deleted | equal to `session_id` |
   | `title` | From `agy` when it sends one, else the start of the first prompt. At most 80 characters | as it is |
   | `checkout_roots` | Checkout of `cwd` first, then those of `additional_directories`, without doubles. Computed when the session is created | `[repo_root]` |
   | `prompt_sent` | Written `false` when a `run` with a `prompt` is accepted, in the same write as status `starting`. Written `true` when `session/prompt` is written to `agy` | `true` |
   | `last_error` | The full error object (Section 3.7). Returned as `error` in results. Written by a failed start, turn or crash; set to `null` in the write that sets `prompt_sent: true` | `null` |
   | `status` | A request outside a turn is not saved here: the saved status stays the earlier one (`idle`, `cancelled`, ...), and results show `waiting_*` while the request is open | as it is |
   | `end_reason`, `stop_reason`, `denied_actions` | Facts about the last turn. Replaced in the write that sets `prompt_sent: true`. A steer does not count as a new prompt here. A crash, a failed prompt or a limit sets `end_reason` | `null`, `null`, `[]` |
   | `steer_not_sent` | The reason why a steer was not delivered after its call had returned (warning `steer_not_sent`). Set to `null` in the write that sets `prompt_sent: true` | `null` |
   | `turn_start_cursor` | `last_cursor` at the moment the last prompt was sent. `null` until the first prompt is sent | `0` |
   | `stopped_commands` | Waiting to be reported. Emptied after a `run` or `reply` result has listed them | `[]` |
   | `session_allows` | `{ command, cwd }`. An old plain string is read as `{ command: <string>, cwd: null }` | `[]` |
   | `active_plan` | `true` from the first `/plan` turn; never set back | `false` |
   | `idle_ttl_seconds` | `null` when the caller never set it (600 applies, and background commands prevent sleep) | `null` |
   | `max_turn_seconds` | Limit of the current or last turn | `1800` |
   | `usage` | `context_used`, `context_size` and `turn` are `null` until `agy` reports them | as it is |
   | `child_generation` | Number of children this session has had. Raised and saved before a new child is used | `1` |
   | `child_pid`, `child_start` | Saved as soon as the child is started, before `initialize`, so that a later daemon can stop it. Set to `null` when the child is gone (sleep, close, exit, recovery) | `null` |

   - `desired_config` never has a value that `agy` did not accept (`applySettings`, Section 5.4).
   - `session_id` path validation: `/^[a-zA-Z0-9._-]{1,128}$/`, not `.` or `..`.
   - The caller's environment is never in this file.
2. **`sessions/<session_id>/events.ndjson`** (mode `0600`, append-only):
   ```json
   {"seq":1,"ts":"2026-12-11T02:00:01.000Z","type":"status","data":{"status":"running"}}
   ```
   - `type`: `status`, `text`, `thought`, `tool_call`, `tool_update`, `permission_requested`, `permission_resolved`, `question_requested`, `question_resolved`, `usage`, `commands`, `config`, `title`, `error`.
   - `permission_resolved` has `data: { request_id, decision, auto, reason }`. `auto` is `true` when the bridge answered by itself, and `reason` is then `session_allow` or `plan_brain_artifact`, else `null`.
   - `seq` starts at 1 and never restarts. The last one is kept in memory. Appending an event does not read the log. When a crash has cut the last line, the next event starts on a new line.
   - **Limit:** 20 MB (`MAX_EVENTS_BYTES`). When an append would pass it, the file is rewritten atomically with only the newest events, at most 10 MB of them. `seq` values stay as they were.
3. **`sessions/<session_id>/descendants.json`** (mode `0600`, atomic):
   ```json
   {
     "root_pid": 54321,
     "root_start": "Thu Dec 11 02:00:00 2026",
     "updated_at": "2026-12-11T02:00:05.000Z",
     "descendants": [
       { "pid": 54399, "ppid": 54321, "pgid": 54399, "start": "Thu Dec 11 02:00:04 2026", "command": "npm run dev", "in_command": true }
     ]
   }
   ```
   During a turn it lists every process seen under the child, and the background commands of earlier turns. When the turn ends it keeps only the background commands that still run, or is deleted when there are none. `in_command`: first seen while a command tool call was running.
4. **`cache/usage.json`** (mode `0600`, atomic): the last successful quota read.
   ```json
   {
     "fetched_at": "2026-12-11T02:00:00.000Z",
     "groups": [
       {
         "name": "Gemini Models",
         "models": ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen"],
         "buckets": [
           { "id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.6506, "reset_time": "2026-12-13T16:19:56Z" }
         ]
       }
     ]
   }
   ```
5. **`cache/capabilities.json`** (mode `0600`, atomic): what `agy` reported last, from any session. Saved after each successful start or wake, and when a turn ends.
   ```json
   {
     "schema_version": 1,
     "fetched_at": "2026-12-11T02:00:00.000Z",
     "agy_version": "1.5.28",
     "models": [{ "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)" }],
     "modes": [{ "id": "accept-edits", "name": "Accept Edits" }],
     "config_options": [],
     "core_commands": [{ "name": "plan", "description": "..." }],
     "user_skills": [{ "name": "my-skill", "description": "..." }],
     "tier": "g1-pro-tier"
   }
   ```

**Pruning.** Keep the 50 newest `closed` sessions per `repo_key`; checked when a session is closed. Delete the folder of `sleeping`, `error` and `cancelled` sessions without a child whose `updated_at` is older than 30 days; checked when the daemon starts and then once a day. The `agy` conversation stays.

**Not used any more:** `leases/`. The daemon neither reads nor writes it. The rules for stale lease files and the startup queue of each checkout are gone with it.

### 4.4 Limits

| Limit | Value | Where |
|---|---|---|
| Wait of `run` and `reply` | default 90 s, at most 110 s, from when the client received the call | `DEFAULT_WAIT_SECONDS`, `MAX_WAIT_SECONDS` in `daemon-client.mjs` |
| Client response limit | wait sent + 5 s for `run`/`reply`; 20 s for `cancel`/`status`; 1.5 s for `_ping` | `daemon-client.mjs` |
| `startup_timeout` | 60 s for one start, without the time spent on quota | `createDaemon` option, `STARTUP_TIMEOUT_SECONDS` |
| Looking up the checkouts of a new session | 3 s in all, all folders in parallel | `GIT_TIMEOUT_MS` in `checkouts.mjs` |
| Version check | 5 s | `preflight.mjs` |
| Quota read | 10 s | `preflight.mjs` |
| Quota data age | 5 minutes; 1 minute when a bucket of the model's group is below 5 percent; a failed read is remembered for 60 s | `preflight.mjs` |
| `unattended_ttl` | 900 s without contact | `createDaemon` option, `UNATTENDED_TTL` |
| `max_turn_seconds` | 1800 s of running, per `run` | `DEFAULT_MAX_TURN_SECONDS` |
| `idle_ttl_seconds` | 600 s | `DEFAULT_IDLE_TTL_SECONDS` in `lifecycle.mjs` |
| Wait for the turn to end after a denial, or for `agy` to refuse a steer | 200 ms | `SETTLE_MS` in `daemon.mjs` |
| Grouping of requests | 300 ms | `PENDING_COALESCE_MS` |
| Wait for the turn to end after `session/cancel`; for an open `session/set_config_option` or `session/new` when a start is cancelled | 5 s | `CANCEL_SETTLE_MS` in `lifecycle.mjs` |
| `session/close` before the child is closed | 2 s; not sent to a child that has not finished `initialize` and `session/new` or `session/resume` | `SESSION_CLOSE_TIMEOUT_MS` in `lifecycle.mjs` |
| `agy conversations clean` | 10 s; a daemon that stops waits at most 3 s for it | `preflight.mjs` |
| Crash recovery at the start of the daemon | 3 s in all | `lifecycle.mjs` |
| Result size (`max_result_bytes`) | 45,000 bytes | `MAX_RESULT_BYTES` in `results.mjs` |
| Sessions in `status` | 20 | `STATUS_SESSION_LIMIT` in `daemon.mjs` |
| `events.ndjson` | 20 MB | `MAX_EVENTS_BYTES` in `session-state.mjs` |
| Unused sessions | 30 days | `STALE_SESSION_DAYS` in `session-state.mjs` |

Except the 110 s and 45,000 bytes, which follow from Claude Code's documented limits, these are chosen defaults, not measurements.

---

## 5. Module Contracts

All modules are ESM (`.mjs`) with `node:` imports. Errors are made with `createBridgeError` from `lib/errors.mjs`; the private copies in each module are removed. Functions that take `{ env }` use it to find the state root and the socket folder: inside the daemon that is always the **daemon's** environment, never the caller's.

### 5.1 Shared Leaf Modules

#### `lib/ndjson.mjs` (B)
```ts
createLineSplitter(onLine: (line: string) => void): { push(chunk: Buffer | string): void; end(): void }
toJsonLine(value: unknown): string
```
- `push` decodes buffers with a `StringDecoder("utf8")`, so a character split over two chunks survives, and calls `onLine` for each text before a `\n`. Nothing else ends a line. Empty lines and a trailing `\r` are passed on; receivers call `.trim()` and skip empty lines.
- `end` passes on a non-empty rest as the last line. Later calls do nothing.
- `toJsonLine` returns `JSON.stringify(value)` with U+2028 and U+2029 written as `\u2028` and `\u2029`, plus one `\n`. It throws a `TypeError` when `value` has no JSON form.

#### `lib/errors.mjs` (C)
```ts
ERROR_TABLE: Readonly<Record<string, { retryable: boolean; action: string }>>   // every code of Section 3.7
createBridgeError(code: string, message: string, details = {}, overrides?: { retryable?: boolean; action?: string }): Error & { code; details; retryable; action }
serializeError(err: unknown, { sessionId = null } = {}): { code; message; details; retryable; action }
deserializeError(wire: object): Error & { code; details; retryable; action }
```
- `createBridgeError` fills `retryable` and `action` from `ERROR_TABLE`, unless `overrides` has them.
- `serializeError` adds `details.session_id` when `sessionId` is given, cuts long strings (Section 3.7), and turns an unknown code into `ACP_ERROR` with `details.cause`.
- `deserializeError` is used by the client. It keeps the `retryable` and `action` that the daemon sent.

#### `lib/results.mjs` (C)
```ts
MAX_RESULT_BYTES = 45_000
fitResult(result: object, maxBytes = MAX_RESULT_BYTES): object
```
Pure: it never changes its argument. The size is `Buffer.byteLength(JSON.stringify(result), "utf8")`. If it fits, it returns `result`. Otherwise it returns a copy with `truncated: true`, cut in this order and only as far as needed:
1. Drop `events` from the oldest on.
2. Shorten every string in `pending_requests`, `denied_actions`, `background_commands`, `stopped_commands` and `session_allows`, first to 2,000 characters, then to 200. Shorten each entry of `warnings` and every string in `error` to 2,000. `request_id`, `tool_call_id`, `option_id`, question `id` and `other_field` are never shortened. A shortened string ends with `… [<n> characters cut]`.
3. In each pending request replace `raw_payload`, `raw_input`, `diff_content` and `locations` by `null`, the largest first.
4. Drop entries from `session_allows`, then `background_commands`, then `stopped_commands`, the oldest first.
5. Keep only the end of `response_text`, without splitting a character.
6. If it is still too large, keep the first entries of `denied_actions`, then of `pending_requests`, that fit, and add `pending_total` (the number of all open requests). A `pending_total` that is already there stays: the client cuts a result again that the daemon has cut. The caller answers those and polls for the rest.

`pending_requests` is never empty while a request is open: a request that does not fit even alone is replaced by `{ request_id, kind, message, too_large: true }`, with `message` cut to 2,000 characters. The caller can decline, deny or cancel it.

For a `status` result the same steps work on `result.session`. If it is still too large, `matching_skills` loses entries from its end.

#### `lib/process.mjs` (B)
Everything that exists stays. New:
```ts
runCommandAsync(command: string, args: string[] = [], options: { cwd?; env?; input?; maxBuffer?; timeoutMs? } = {}):
  Promise<{ command; args; status: number | null; signal: string | null; stdout: string; stderr: string; error: Error | null }>
```
- Same options and result as `runCommand`. Never rejects. `shell: false`.
- A non-zero exit gives its `status` and `error: null`. A command that cannot start gives `error.code` `ENOENT` or `EACCES`.
- After `timeoutMs` the command is killed with `SIGKILL` and the result has `error.code === "ETIMEDOUT"`. Set that code yourself: `execFile` reports a timeout only as `killed: true` with `code: null`, while `spawnSync` reports `ETIMEDOUT` (checked on Node 24.12.0).

#### `lib/checkouts.mjs` (C, replaces `lib/leases.mjs`)
```ts
resolveCanonicalCheckout(cwd: string, { runCmd = runCommandAsync } = {}): Promise<{ checkoutRoot: string; isGitRepo: boolean }>
findWriteHolders(
  sessions: Iterable<{ session_id: string; turn_active: boolean; mode: string; checkout_roots: string[]; acquired_at: string }>,
  roots: string[] | null,
  exceptSessionId: string | null = null
): Array<{ checkout_root: string; session_id: string; acquired_at: string }>
```
- `resolveCanonicalCheckout` runs `git rev-parse --show-toplevel` in `cwd` (`shell: false`, `GIT_TIMEOUT_MS = 3_000`), with the daemon's environment without its `GIT_*` variables, plus `GIT_OPTIONAL_LOCKS=0` and `GIT_TERMINAL_PROMPT=0`. A `GIT_DIR` of whoever started the daemon would otherwise change the checkout of every folder. Inside git it returns `{ canonicalPath(stdout), true }`. When `git` says that the folder is not in a repository or has no work tree (a bare repository, a folder inside `.git`), or `git` is not installed, it returns `{ canonicalPath(cwd), false }`. On a timeout or any other failure it throws `INVALID_PARAMS` with `field: "cwd"` and the text of `git`. It never creates worktrees or branches. The daemon starts all lookups of a new session at once, so they take at most 3 s together.
- `findWriteHolders` is pure and synchronous. A session holds a root when `turn_active && mode === "accept-edits"` and the root is in its `checkout_roots`. It returns one entry per held root and session. `roots: null` means every root, which gives `status.leases`.

### 5.2 The `agy` Side (B)

#### `tests/fake-acp.mjs`
An executable (`100755`) that replaces `agy` through `AGY_BRIDGE_AGY_BIN`. It reads and writes with `lib/ndjson.mjs`.

- **Commands:** `--version` (`agy ${FAKE_ACP_VERSION || "1.5.28"}`), `usage --json` (`FAKE_ACP_USAGE_JSON`, `FAKE_ACP_USAGE_FILE`, `FAKE_ACP_QUOTA_ZERO`, `FAKE_ACP_3P_QUOTA_ZERO`), `conversations clean --yes <id>` (appends the id to `FAKE_ACP_CLEANED_LOG`; exit 1 when the store file does not have it), and `acp`.
- **`acp`** plays protocol version 1: `initialize`, `session/new`, `session/resume` (resets `model`, `thought_level`, `mode`; `-32603` for an unknown id; records `additionalDirectories`), `session/load` (`-32002` for an unknown id), `session/list`, `session/close`, `session/set_config_option`, `session/prompt`, `session/cancel`, and every row of `docs/conventions.md` Section 3.5. `FAKE_ACP_RECORD_FILE`, `FAKE_ACP_ORDER_LOG` and `FAKE_ACP_STORE_FILE` work as today. The record file gets one JSON line per started process, with `argv`, `cwd`, `env_keys` (names only) and `PATH`.
- **Models:** the list contains `gemini-pro-orchestrator` together with `gemini-pro-orchestrator-neon` and `gemini-pro-orchestrator-argon`, so that one listed id is the beginning of another.
- **Removed:** everything for protocol version 2 permission requests (`FAKE_ACP_PERM_VERSION`, `[perm-v2]`).

**Fault injection** is one JSON object, from `FAKE_ACP_FAULTS` or, read again before every request, from the file named by `FAKE_ACP_FAULTS_FILE` (the file wins). `<method>` is an ACP method, `"--version"`, `"usage"` or `"conversations clean"`:

```json
{
  "delay_ms": { "initialize": 3000, "session/new": 500, "usage": 4000 },
  "hang": ["session/resume"],
  "error": {
    "session/prompt": { "code": -32000, "message": "overloaded", "skip": 1, "times": 1, "after_ms": 300 },
    "session/set_config_option": { "code": -32602, "message": "refused", "config_id": "mode" },
    "usage": { "exit_code": 1, "stderr": "Post https://oauth2.googleapis.com/token: dial tcp: no such host" }
  },
  "initialize": { "protocolVersion": 2, "omit": ["resume", "close"] },
  "remove_models": ["gemini-4-neon"],
  "ignore_eof": true,
  "ignore_sigterm": true,
  "ignore_cancel": true,
  "raw_separators": true
}
```
- `delay_ms`: wait before answering that method. `hang`: never answer it. `error`: let `skip` requests pass, then answer `times` requests with the error (default: all). With `after_ms` the request first behaves normally, so a prompt streams its text, and is answered with the error after that time.
- `ignore_eof`, `ignore_sigterm`, `ignore_cancel`: do not react. `raw_separators`: write U+2028 and U+2029 unescaped.

**Prompt triggers** (text in the prompt). The existing ones stay: `[perm]`, `[perm:<command>]`, `[concurrent-perms]`, `[elicit]`, `[plan-write]`, `[slow:<ms>]`, `[spawn-child]`, `[recall]`, `[crash]`, `[crash-kill]`. New or changed:

| Trigger | What the fake does |
|---|---|
| `[chunks:<n>]`, `[chunks:<n>:<size>]` | Streams `n` `agent_message_chunk` updates of `size` characters (default 100), then ends the turn |
| `[late-perm:<ms>]` | Ends the turn, then sends a permission request `ms` later |
| `[say:<text>]` | Writes the text first, then plays the rest of the prompt |
| `[subagent-perms]`, `[subagent-perms:<gap ms>]`, `[subagent-perms:<gap ms>:<command>\|<command>]` | Two requests, the second `gap` later (default 50), for `echo SUB_1` and `echo SUB_2` or the given commands. A deny does **not** end the turn: the other request stays open, and the final text reports both outcomes (measured on 1.5.29, one run) |
| `[concurrent-perms]` | Two requests at once. Changed: the first deny ends the turn empty within 10 ms although the other request is open. Not seen on real `agy`; the bridge must survive it |
| `[sequential-perms]` | Two commands from one step. The second request is sent only after the first was answered. Denying the last one ends the turn empty (measured on 1.5.29, one run) |
| `[perm-unknown]` | A `session/request_permission` without `toolCall` |
| `[perm-cwd:<dir>]` | Adds `Cwd: <dir>` to the arguments of the request in the same prompt |
| `[write:<path>]` | Writes the file. Asks first only in `default` mode and only when the file already exists |
| `[bg-child:<ms>]` | Runs a command tool call for `ms` (default 100) that starts `sleep 600` in its own process group, then ends the turn and leaves it running. `session/cancel` and `session/close` stop it |
| `[ls]` | The answer contains U+2028 and U+2029 |

#### `lib/acp-permissions.mjs`
The only module that reads fields of `session/request_permission`.
```ts
parsePermissionRequest(msg): {
  raw_id: string | number; request_id: string; shape: "v1" | "unknown";
  tool_call_id; tool_name; tool_kind; title; description; command; cwd; path: string | null;
  raw_input: object; locations: object[]; diff_content: object[];
  options: Array<{ option_id: string; name: string; kind: string }>;
  raw_payload: object | null; received_at: string
}
resolvePermissionOptionId(options, decision: "allow" | "deny"): string | null
buildPermissionResponse(parsed, { decision: "allow" | "deny" | "cancel" }): { jsonrpc: "2.0"; id; result: { outcome } }
buildPermissionCancelledResponse(rawId): { jsonrpc: "2.0"; id; result: { outcome: { outcome: "cancelled" } } }
```
- `raw_id` keeps its JSON type. `request_id` is `String(raw_id)`; the daemon adds the `g<N>-` prefix.
- `command` comes from `CommandLine`, `cwd` from `Cwd` (then `cwd`), `path` from `Path` or `TargetFile`, then `locations[0].path`, then `diff_content[0].path`; each from `toolCall.rawInput`, then `toolCall.args`.
- Never throws. Without `params.toolCall` the result has `shape: "unknown"`, `raw_payload: params`, the `options` if there are any, and `null` elsewhere.
- `resolvePermissionOptionId` matches `allow_once`, then `allow_always`, or `reject_once`, then `reject_always`. Other kinds match nothing. `buildPermissionResponse` throws `INVALID_PARAMS` when nothing matches.

#### `lib/acp-client.mjs`
```ts
STRIPPED_ENV_KEYS: readonly ["GEMINI_API_KEY", "GOOGLE_API_KEY"]
DEFAULT_REQUEST_TIMEOUT_MS = 60_000
buildAgyChildEnv(baseEnv = process.env): object            // copy without STRIPPED_ENV_KEYS
createAcpClient({ agyBin?, cwd, env?, clientInfo?, spawnFn?, extraArgs? }): AcpClient

AcpClient (an EventEmitter)
  pid; agentCapabilities; agentInfo; alive
  initialize({ timeoutMs } = {}): Promise<object>
  sessionNew({ cwd, additionalDirectories, systemPromptAppend }, { timeoutMs } = {}): Promise<object>
  sessionResume({ sessionId, cwd, additionalDirectories }, { timeoutMs } = {}): Promise<object>
  sessionLoad({ sessionId, cwd }, { timeoutMs } = {}): Promise<object>       // only to learn if a conversation exists
  sessionList({ cwd, cursor } = {}, { timeoutMs } = {}): Promise<object>
  sessionClose(sessionId, { timeoutMs } = {}): Promise<object>
  setConfigOption(sessionId, configId, value, { timeoutMs } = {}): Promise<object>
  prompt(sessionId, { text, embeddedContext }, { timeoutMs } = {}): Promise<{ rpcId, promise }>
  cancel(sessionId): Promise<void>                         // notification; resolves when it is flushed
  sendResponse(rawId, result); sendError(rawId, error)     // rawId keeps its JSON type
  close({ graceMs = 3000 } = {}): Promise<{ code, signal, killed }>
events: "update" { sessionId, update }, "permission_request" { rawMessage, parsed }, "elicitation_request" { rawMessage },
        "stderr" line, "exit" { code, signal }
```
- **Order:** an `update` or a request that follows the answer to `session/prompt` in the same chunk is emitted after that answer has reached its reader. So a request that comes right after the end of a turn is a request outside the turn.
- `sessionId` here is always the bridge's `conversation_id`.
- **Time limits:** each request rejects after `timeoutMs` with code `ACP_TIMEOUT` and `details: { method, timeout_ms }`. Without `timeoutMs`, `DEFAULT_REQUEST_TIMEOUT_MS` applies, except for `prompt`, which then has no limit. A late answer is ignored. The client does not close itself.
- **`initialize`** sends `protocolVersion: 1` and the capabilities in `docs/conventions.md` Section 3.1, and rejects with `AGY_INCOMPATIBLE` (`details: { protocol_version, missing, agy_version }`) if the answer has another version, or if `agentCapabilities.sessionCapabilities.resume` or `.close` is absent, `null` or `false`.
- **`additionalDirectories`** is sent by `sessionNew` and `sessionResume` when the list is not empty.
- **`systemPromptAppend`** is sent only when non-empty and advertised.
- A JSON-RPC error rejects with `ACP_ERROR` and `details: { rpc_code, rpc_data? }`. An exit rejects all open requests with `ACP_ERROR` and `details: { exit_code, signal }`.
- `prompt` writes the line before it returns its promise. That promise also has `rpcId` and `promise` as properties, for a caller that needs them in the same step. It turns `embeddedContext` items into `{ type: "resource", resource: { uri, mimeType?, text | blob } }` blocks before the `text` block.
- Starts `agyBin` with `["acp", ...extraArgs]`, `detached: true`, `shell: false`, and never with `--sandbox`, `--settings` or `--dangerously-skip-permissions`. All streams use `createLineSplitter` and `toJsonLine`.

#### `lib/preflight.mjs`
Every function that starts a command is async. `runCmd` may be sync or async; its result is always awaited.
```ts
MIN_NODE_MAJOR = 22
MIN_AGY_VERSION = "1.5.28"
MEASURED_AGY_VERSION = "1.5.29"                 // a newer agy runs with agy_version_untested: true
VERSION_TIMEOUT_MS = 5_000; USAGE_TIMEOUT_MS = 10_000
USAGE_CACHE_TTL_MS = 300_000; USAGE_LOW_TTL_MS = 60_000; USAGE_LOW_FRACTION = 0.05; USAGE_FAILURE_TTL_MS = 60_000

checkPlatform(platform?): { ok, platform, code?, error?, details? }
checkNodeVersion(nodeVersion?): { ok, version, major, code?, error?, details? }
parseVersion(text): [number, number, number] | null
compareVersions(a, b): -1 | 0 | 1 | NaN
checkAgyVersion({ agyBin?, env?, runCmd?, timeoutMs = VERSION_TIMEOUT_MS } = {}):
  Promise<{ ok, bin, version: string | null, untested: boolean, code?, error?, details? }>
runPreflight({ agyBin?, env?, runCmd?, platform?, nodeVersion? } = {}):
  Promise<{ ok, platform, node, agy, code?, error?, details? }>              // platform, Node, agy version. No quota
parseUsageJson(raw): { groups }
readUsage({ agyBin?, env?, runCmd?, now?, timeoutMs = USAGE_TIMEOUT_MS } = {}):
  Promise<{ ok, usage: { fetched_at, stale: false, groups } | null, code?, error?, details? }>   // one live read, no cache, no file
isSignInError(text): boolean
findQuotaGroupForModel(usage, model, availableModels = []): group | null     // null when model is null
checkQuotaFloor(usage, model, availableModels = []): { ok, group, code?, error?, details? }
createQuotaReader({ stateRoot, runCmd?, now? } = {}): QuotaReader
cleanEmptyConversation(conversationId, { agyBin?, env?, runCmd? } = {}): Promise<{ ok, conversation_id, error? }>

QuotaReader
  peek(): { fetched_at, stale, groups } | null
  get({ agyBin?, env?, model = null, availableModels = [], refresh = false } = {}):
    Promise<{ usage: { fetched_at, stale, groups } | null, known: boolean, error: { code, message, details } | null }>
```
- `checkAgyVersion`: no answer within `timeoutMs` gives code `STARTUP_TIMEOUT` with `details: { step: "version_check", timeout_seconds: 5 }`.
- **`peek`** returns the last known values at once, from memory or `cache/usage.json`, and never starts a command. `stale` is `true` when they are older than 5 minutes.
- **`get`** returns at once when the data is fresh enough for `model`'s group: at most 5 minutes old, or 1 minute when a bucket of that group is below 5 percent. Otherwise, and with `refresh: true`, it reads. There is one read at a time; parallel calls share it.
  - Success: saves `cache/usage.json` and returns `known: true`.
  - Nobody signed in: `error` is `AGY_AUTH_REQUIRED`. Not remembered, so the next call sees a new sign-in.
  - Any other failure, also a timeout: `known: false`, `error: null`, and `usage` is the last known values with `stale: true`, or `null`. Remembered for 60 seconds, also for `refresh`.
- `cleanEmptyConversation` gives up after 10 s and then returns `ok: false`.
- The daemon checks `checkQuotaFloor` only when `known` is `true`. When it is `false`, it adds the warning `quota_unknown` and goes on.
- **`isSignInError`** is `true` only for text that says that nobody is signed in. Text about the network is `false`, also when it names an auth server such as `oauth2.googleapis.com`. The exact text `agy` prints when signed out is not measured.

### 5.3 State and Policy (C)

#### `lib/session-state.mjs`
Existing exports stay: `STATE_SCHEMA_VERSION`, `KEEP_CLOSED_SESSIONS`, `MAX_SUN_PATH_BYTES`, `STALE_LOCK_MS`, `ALLOWED_EVENT_TYPES`, `SESSION_ID_RE`, `readBridgeVersion`, `canonicalPath`, `resolveStateRoot`, `resolveDarwinUserTempDir`, `resolveSocketPaths`, `ensureSecureDir`, `repoKey`, `sessionDir`, `writeFileAtomic`, `writeJsonAtomic`, `readJson`, `breakStaleLock`, `withFileLock`, `withFileLockAsync`, `acquireDaemonLock`, `acquireDaemonLockAsync`, `readDaemonMeta`, `writeDaemonMeta`, `removeDaemonMetaIfOwner`, `createSessionState`, `readSessionState`, `updateSessionState`, `listSessionStates`, `appendSessionEvent`, `readSessionEvents`, `writeDescendants`, `readDescendants`, `clearDescendants`, `pruneClosedSessions`. New or changed:
```ts
SESSION_STATUSES, ACTIVE_TURN_STATUSES            // moved here from daemon.mjs, which re-exports them
END_REASONS: readonly ["child_exited", "daemon_restarted", "unattended", "max_turn", "prompt_error"]
MAX_EVENTS_BYTES = 20 * 1024 * 1024; STALE_SESSION_DAYS = 30
eventsPath(sessionId, { env }): string
pruneStaleSessions({ env, now = Date.now, keepIds = new Set() } = {}): { removed: string[] }
```
- `createSessionState` and `readSessionState` apply the field rules and the defaults for old files in Section 4.3.
- `appendSessionEvent(sessionId, { type, data }, { env })` returns `{ seq, ts, type, data }`. It reads the log once per session and process to find the last `seq` and the size, and then keeps both in memory.
- `pruneStaleSessions` removes folders of `sleeping`, `error` and `cancelled` sessions with no `child_pid` and an `updated_at` older than 30 days, except `keepIds`.

#### `lib/permissions.mjs`
```ts
DEFAULT_MODE = "accept-edits"; ALLOWED_MODES = ["accept-edits", "default", "plan"]; BLOCKED_MODES = ["auto"]
HEAVY_WORKFLOW_COMMANDS = ["boost", "swarm", "goal", "teamwork", "learn", "run-workflow"]
UNSUPPORTED_WORKFLOW_COMMANDS = ["schedule"]
validateMode(mode): string                                                   // throws MODE_UNSUPPORTED
extractLeadingSlashCommands(prompt): string[]
checkHeavyWorkflowGate(prompt, allowHeavyWorkflow = false): { commands: string[] }
formatRequestId(generation: number, acpRequestId: string): string            // "1" or "g2-1"
isPlanBrainArtifactWrite(parsed, conversationId, { homeDir = os.homedir(), brainRoots } = {}): boolean
evaluateLayer1Permission(parsed, { conversationId, activePlan = false, sessionAllows = [], homeDir, brainRoots } = {}):
  { action: "allow", reason: "session_allow" | "plan_brain_artifact" } | { action: "escalate" }
recordSessionAllow(sessionAllows, parsed): { allows: Array<{ command: string; cwd: string | null }>; recorded: boolean }
classifyTurnOutcome({ stopReason, deniedActions, textAfterLastDeny }): "idle" | "denied_turn_ended" | "cancelled"
```
- **`extractLeadingSlashCommands`** (replaces `extractLeadingSlashCommand`) returns every command of the leading run, in lower case, without `/` and without a trailing colon. It first removes leading whitespace and zero-width characters (U+200B, U+200C, U+200D, U+2060, U+FEFF), and does the same between commands. The run ends at the first word that is not a slash command. A path such as `/Users/x` is not a command.

  | Prompt | Result |
  |---|---|
  | `/plan /goal fix the build` | `["plan", "goal"]` |
  | `/Goal: x` | `["goal"]` |
  | `Explain what /goal does` | `[]` |
- **`checkHeavyWorkflowGate`** looks at every command of the run. `/schedule` throws `WORKFLOW_UNSUPPORTED`, with or without the flag. A heavy command throws `HEAVY_WORKFLOW_BLOCKED` unless the flag is `true`. `details.command` is the first one found, with its `/`.
- **Session allows** match when `command` is identical and `cwd` is identical, where a missing `cwd` is `null`. Old string entries count as `{ command, cwd: null }`. `recordSessionAllow` returns `recorded: false` and the list unchanged when the request has no command.
- **Plan files:** `tool_name === "write_file"`, and every path in the request resolves, after real paths and without `..` or a symlink that leads outside, to a `.md` file directly in `<homeDir>/.gemini/antigravity-cli/brain/<conversationId>/`. That is the only default root. `homeDir` is the `HOME` of the environment the child was started with.
- `shape: "unknown"` always escalates.
- `classifyTurnOutcome`: `cancelled` for stop reason `cancelled`; `denied_turn_ended` for `end_turn` with a denial and no text after the last one; else `idle`.

#### `lib/elicitation.mjs`
- `normalizeElicitationRequest(rawMessage)` returns the question item of Section 3.5 plus `raw_id`. It joins `<q>` and `<q>_other` into one question, reads single choice from `oneOf`, multiple choice from `type: "array"` with `items.anyOf` or `items.oneOf`, and treats a string without choices as free text (`options: []`, `allow_other: true`, `other_field: <q>`).
- `translateElicitationReply(normalized, { action, responses })` returns `{ jsonrpc: "2.0", id: raw_id, result }`. `decline` and `cancel` are passed on. For `accept`, each option or label becomes its exact wire `const`, also when that is a number or a boolean. For an optional question, empty `option_ids` or `labels` mean "not answered", and the question is left out. Text goes into `<q>_other` and `<q>` is left out, or the other way round. Both together, an unknown option, a label that fits two options, or a missing required answer is `INVALID_PARAMS`.

#### `lib/capabilities.mjs`
```ts
CORE_BUILTIN_COMMANDS                                                        // the built-in commands known to this version
createCapabilityStore(snapshot: object | null = null): CapabilityStore
loadCapabilitySnapshot(stateRoot): object | null                             // cache/capabilities.json
saveCapabilitySnapshot(stateRoot, snapshot): void                            // atomic
formatUsageTelemetry({ usageUpdate, turnUsage, quota }): { usage, quota }

CapabilityStore
  updateFromSessionResult({ models, modes, configOptions, _meta }, { agyVersion = null } = {}): void
  updateConfigOptions(configOptions); updateAvailableCommands(availableCommands)   // replace the whole list
  getCoreCommands(); getUserSkillsCount(); searchUserSkills(query)
  validateModelAndEffort({ model, thought_level }): { model: string | null; thought_level: string | null }
  getInfo(): { source: "live" | "cached" | "none"; fetched_at: string | null; agy_version: string | null }
  getSnapshot({ skillsQuery } = {}): { available_commands, user_skills_count, matching_skills, models, modes, config_options, tier }
  exportSnapshot(): object                                                   // the JSON of cache/capabilities.json
```
- A store made from a snapshot has `source: "cached"`, an empty one `"none"`. Any `update*` call with data from `agy` makes it `"live"` and sets `fetched_at`.
- With `source: "none"`, every field of `getSnapshot` is `null`.
- **Model ids:** an id that `configOptions[id="model"]` lists is used as it is. It is never split, and it never counts as "family plus effort" of a shorter listed id, neither when a request is checked nor when the efforts of a model are collected. Only an id that is missing there but present in `availableModels` (such as `gemini-4-neon-high`) is split into the longest listed family and the rest.
- `validateModelAndEffort` throws `INVALID_CONFIG_OPTION` with `{ config_id, requested, valid_values }`.
- The daemon keeps one store per session and one for the daemon, which starts from `loadCapabilitySnapshot`.

### 5.4 Daemon (A)

#### `lib/lifecycle.mjs`
```ts
DEFAULT_IDLE_TTL_SECONDS = 600; CANCEL_SETTLE_MS = 5_000; CLOSE_GRACE_MS = 3_000; SESSION_CLOSE_TIMEOUT_MS = 2_000
createLifecycleManager({ env?, createClient?, stateStore?, processOps?, trackerIntervalMs?, closeGraceMs?, orphanGraceMs?, defaultIdleTtlSeconds?,
  onChildExit?(sessionId, { code, signal, stoppedCommands }),               // only when the bridge did not close the child itself
  onHibernate?(sessionId, { stoppedCommands }),
  canSleep?(sessionId): boolean }): LifecycleManager

LifecycleManager
  registerActiveChild(sessionId, { client, idleTtlSeconds }): Promise<{ generation, childPid, childStart }>
  setConversationId(sessionId, conversationId): void                         // the child is ready: session/new or session/resume has answered
  markTurnStarted(sessionId): void
  setCommandRunning(sessionId, running: boolean): void
  markTurnEnded(sessionId, { idleTtlSeconds } = {}): void
  listBackgroundCommands(sessionId): Array<{ pid, command, started_at }>
  pauseIdleTimer(sessionId): void
  resumeIdleTimer(sessionId, { idleTtlSeconds } = {}): void
  awaitHibernation(sessionId): Promise<boolean>                              // was a child on its way out?
  hibernateSession(sessionId): Promise<{ status, stoppedCommands }>
  wakeSession(sessionId, { conversationId, cwd, additionalDirectories, requested, saved, capabilities, agyBin, env, clientInfo, idleTtlSeconds, control }):
    Promise<{ client, resumeResult, config, configOptions, earlyUpdates }>
  closeSessionChild(sessionId, { sendSessionClose = true, graceMs } = {}): Promise<{ stoppedCommands, sweptPids }>
  recoverOrphansOnStartup(): Promise<{ recovered: Array<{ session_id, previous_status, status, stoppedCommands, emptyConversationId: string | null }> }>
  stopAll(): Promise<void>
  getActiveChild(sessionId); hasActiveChild(sessionId)

applySettings(client, conversationId, { requested, saved = null, capabilities, control, onApplied }):
  Promise<{ config: { model, thought_level, mode }, configOptions }>
```
- **`registerActiveChild`** first closes the child it replaces, if there is one, then raises `child_generation` and saves `child_generation`, `child_pid` and `child_start`. It is called right after `createClient`, before `initialize`. It does not start the idle timer.
- **`control`** is the start of one turn: `{ step(name), check(), remainingMs() }`. `step` records the name of the current step. `step` and `check` throw `TURN_CANCELLED` (internal) when the turn's token is invalid. `remainingMs` is what is left of `startup_timeout` and is passed as `timeoutMs` to every ACP request.
- **`wakeSession`:** `createClient` with the caller's `env`, register, `initialize`, `session/resume` with `additionalDirectories`, `applySettings`. `rpc_code` `-32002` from `session/resume` becomes `CONVERSATION_LOST`. `agy` 1.5.29 answers `-32603` there, also for a failed read, so the bridge then asks `session/load` (when `agy` offers it), and only its `-32002` becomes `CONVERSATION_LOST`; otherwise the first error stands. On any failure it throws and leaves the child to the daemon, which closes it as after any other failed start, with the start clock stopped.
- **`applySettings`** is the only place that changes settings, for new, waking and warm sessions, in the order `model`, `thought_level`, `mode`:
  - `requested` has the values of this `run`, `null` where none was passed. `saved` has the saved ones for a wake, `{ mode: "accept-edits" }` for a new session, `null` for a warm one. A requested value replaces the saved one before anything is sent.
  - When the caller passes a `model` without a `thought_level`, the saved `thought_level` is dropped and `agy`'s default for that model applies.
  - A requested pair is checked with `capabilities.validateModelAndEffort` first, so a bad level does not switch the model.
  - A saved `thought_level` is skipped when the model has no such option. Any other value that `agy` does not offer or refuses is `INVALID_CONFIG_OPTION` with `config_id`, and no prompt is sent.
  - Saving: on a warm session, when `setConfigOption` has answered, `onApplied(config)` is called **first** and `control.check()` after it. This is the only exception to "check the token after every `await`". The daemon saves `desired_config` in `onApplied`, so neither a cancel nor a later failure can hide a setting that `agy` already uses. A new or waking session saves the returned `config` once, when every value was accepted, so a failed wake leaves the saved settings as they were.
- **Background commands:** during a turn the `DescendantTracker` records processes under the child. The daemon calls `setCommandRunning(true)` when the first tool call of kind `execute` is in progress, and `false` when none is; `false` polls the process table once more before it takes effect. A background command is a recorded process that was first seen while the flag was `true`, is in another process group than the child, and is alive when the turn ends. `markTurnStarted` keeps the records of earlier turns, with their `in_command`. `listBackgroundCommands` returns the background commands of turns that have ended, also while a new turn is active, and checks them with the process table each time there are any. This rule is a heuristic and is not measured.
- **Reading the process table** blocks the daemon on purpose: 48 ms (median of 30 reads, 965 processes, Node 24.12.0), once a second for each running turn. That is far below every limit in Section 4.4 for the few sessions that run at once. An asynchronous read would let a command start or end between its tool status and the sample, so a background command could be missed.
- **Idle timer:** `markTurnEnded` starts it, with the value passed in that call, so a new `idle_ttl_seconds` applies to the warm child after the turn. When it fires, the session sleeps, unless `canSleep` returns `false` (a request is open), or a background command runs and the caller never set `idle_ttl_seconds`. Then it starts again with the same time. When a start on a warm session fails or is cancelled and the child stays, the daemon calls `resumeIdleTimer`: the full time runs again. It does not touch the recorded background commands.
- **`hibernateSession`:** `session/close`, then close the child, then stop recorded processes that are left. It clears `child_pid` and `child_start` and saves `sleeping`, except for a cancelled session that has no conversation: there is nothing to wake, so it stays `cancelled`. It does not write `sleeping` while the session has a turn (saved status `starting`).
- **`closeSessionChild` and `hibernateSession`** send `session/close` with `SESSION_CLOSE_TIMEOUT_MS`, and not at all to a child that has not finished `initialize` and `session/new` or `session/resume` (`setConversationId` was not called yet). A second close of the same child joins the first. After a forced cancel (the 5 s ran out) `sendSessionClose` is `false`. Children are closed in parallel when the daemon stops.
- **`stoppedCommands`** are the background commands that ran before the call and are gone after it.
- **`recoverOrphansOnStartup`** runs before the daemon listens. It handles all sessions in parallel, with 1 s between SIGTERM and SIGKILL, and takes at most 3 s in all. A new daemon cannot connect to the pipes of an old child. So when a session has a `child_pid`, idle or not, it stops that child when pid and start time match and it is alive, and the processes in `descendants.json`. It never signals a process whose state is `unknown`. Then, for every session, with or without a child:

  | Status in `state.json` | New status |
  |---|---|
  | `starting` (with or without a child) | `error`, `end_reason: "daemon_restarted"`, `last_error`, `prompt_sent` stays `false`. If `turn_start_cursor` is `null` and `conversation_id` is set, the conversation is deleted |
  | `running`, `waiting_*`, `cancelling` (with or without a child) | `error`, `end_reason: "daemon_restarted"`, `last_error` with code `ACP_ERROR` |
  | `idle`, `denied_turn_ended`, `cancelled` with a child and a conversation | `sleeping`; stopped background commands go into `stopped_commands` |
  | Anything else | unchanged |

  `last_error` has code `ACP_ERROR` in both cases; for `starting` its `message` says that the prompt was not sent. The conversation to delete is returned as `emptyConversationId`. The daemon deletes it after it has started to listen, with its own environment, and sets `conversation_id: null`.

#### `lib/daemon.mjs`
```ts
createDaemon({
  env?, agyBin?, bridgeVersion?,
  startup_timeout = 60, unattended_ttl = 900, maxTurnSeconds = 1800, idleTtlSeconds = 600,          // seconds
  coalesceMs = 300, settleMs = 200, cancelSettleMs?, closeGraceMs?, trackerIntervalMs?, housekeepingIntervalMs = 60_000,
  brainRoots?, onStopped?,
  deps?: { createClient?, preflight?, checkouts?, state?, processOps?, lifecycle? }
}): { start(), stop({ reason }), getSocketPath(), getStatus(), handleRpc(request, connCtx?) }

export { callDaemonRpc, connectOrSpawnDaemon, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from "./daemon-client.mjs"
export { SESSION_STATUSES, ACTIVE_TURN_STATUSES } from "./session-state.mjs"
export const PENDING_COALESCE_MS = 300, SETTLE_MS = 200, STATUS_SESSION_LIMIT = 20,
  STARTUP_TIMEOUT_SECONDS = 60, UNATTENDED_TTL = 900, DEFAULT_MAX_TURN_SECONDS = 1800
```
- **Injection points:** each entry of `deps.preflight` (`runPreflight`, `createQuotaReader`, `checkQuotaFloor`, `cleanEmptyConversation`), `deps.checkouts` (`resolveCanonicalCheckout`, `findWriteHolders`) and `deps.state` replaces the function of that name. A replacement may be sync or async: the daemon always awaits `runPreflight`, `quotaReader.get`, `cleanEmptyConversation` and `resolveCanonicalCheckout`. `checkQuotaFloor` and `findWriteHolders` are sync. `deps.createClient(options)` gets the same options as `createAcpClient`.
- `handleRpc` takes the envelope of Section 3.1 and works without a socket. `getStatus()` returns the `daemon` object of `status`.
- **`agyBin`** for a start: the option, else `AGY_BRIDGE_AGY_BIN` from the caller's `env`, else from the daemon's, else `"agy"`.

**The turn object.** A session has at most one, in `runtime.turn`:
```ts
{
  kind: null | "new" | "wake" | "warm",   // null until the task has waited for an earlier start and a sleep in progress
  mode: string,                 // the mode this turn runs in; counts for the write lock
  started_at: string,           // becomes leases[].acquired_at
  cancelled: null | "cancel" | "unattended" | "max_turn" | "startup_timeout" | "stopping",   // the token: null means valid
  returned: boolean,            // a result for this turn was already sent
  step: string | null,          // "version_check" | "initialize" | "session/new" | "session/resume" | "settings"
  prompt_ids: number[],         // ACP ids of its session/prompt requests, oldest first
  max_turn_seconds: number
}
```
`turn_active` is `runtime.turn !== null`. It is set to `null` when the turn ends, or when its start failed or was cancelled. Each `run` and `reply` in progress keeps a reference to the turn it started or found, for `call_id`, and a steer for its own checks.

**Start of the daemon:**
1. If `daemon.json` names another live daemon, exit and touch nothing. Otherwise write `daemon.json`.
2. `recoverOrphansOnStartup`.
3. Remove a left-over `daemon.sock`, listen, set mode `0600`, write `daemon.json` again.
4. Load the capability snapshot, delete empty conversations that recovery found, `pruneStaleSessions`.

If a step before `listen` fails, remove `daemon.json` again and exit with code 1.

**Starting a turn:**
1. The `run` call does this:
   - **Existing session:** without any `await` before it, one synchronous step checks status and write lock, creates the turn object, saves `status: "starting"` with `prompt_sent: false`, and stops the idle timer.
   - **New session:** the call first resolves all folders in parallel (at most 3 s in all). Then one synchronous step refuses the call if it was cancelled meanwhile (by `call_id` or by a disconnect: it returns `cancelled`, nothing is created) or if the daemon is stopping (`DAEMON_STOPPING`), checks the write lock, creates the session and the turn, and saves `starting`. The call waits for this step even when its time is used up, so it always returns with a stored session or an error.
   - A `run` that has been received and has neither a turn nor an answer yet counts as busy for `_ping`, `_shutdown` and housekeeping.
2. `startTurn(runtime)` runs as a task of the daemon. The call only waits for it, up to its time. The first things the task waits for are the `startTurn` task of the previous turn and a sleep in progress (`awaitHibernation`); only then is `kind` decided. If there was a sleep, the earlier status is now `sleeping`.
3. *New and wake:* step `version_check` (`runPreflight`). If the model is already known (passed or saved), check quota now, so that nothing is created for an empty bucket.
4. *New:* create and register the child, `initialize`, `session/new` (save `conversation_id` at once), step `settings`. *Wake:* `wakeSession`. *Warm:* step `settings` with the requested values only.
5. Check quota for the model that the session now really uses. With fresh data this takes no time.
6. `control.check()`, then, in one synchronous step without an `await` in between: save the last-turn fields with `prompt_sent: true`, status `running`, `markTurnStarted`, and write `session/prompt`.

- The token is checked after **every** `await` and in step 6. The one exception is in `applySettings`.
- `startup_timeout` is a timer in the daemon, not only the sum of request limits. It starts with step 3 and stands still while the daemon waits for quota, which has its own 10-second limit. When it fires, it sets the token to `startup_timeout`, closes the child, and the start fails with `STARTUP_TIMEOUT` and the current `step`. Once a start has failed, the timer is stopped before the cleanup: the cleanup has its own limits, and only a cancel or a stop may take the turn over meanwhile.
- A failed start follows the table in Section 3.7. For a new session the child is closed first, then the conversation is deleted, and only then do waiting calls get the error. A caller whose time ends before that gets `starting`. `cleanEmptyConversation` gets the `env` and `agyBin` of the `run` that created the conversation.
- When a start on a warm session fails or is cancelled and the child stays, the daemon calls `resumeIdleTimer`.

**Cancel** sets the token and acts as in Section 3.4. A second `cancel` joins the first. `close: true` waits for a cancel in progress and then closes. `unattended` and `max_turn` use the same path and set `end_reason`.

Whoever sets the token ends the turn: it saves the status, clears `runtime.turn` and wakes the waiting calls. With a prompt in flight that happens when the prompt has ended or the child is gone, and the turn stays active (`cancelling`) until then. A start task that finds its token invalid only closes a child that it has just started and deletes its conversation. It writes nothing else to the session, because the next turn may already be there.

During a start:
- *`kind` is still `null`:* cancel waits for the sleep in progress. The daemon then saves `sleeping`.
- *New or waking, no child yet* (version check, quota): the status changes at once.
- *New or waking, with a child:* cancel closes the child, which also ends the ACP request that is open. The status changes when the child is gone.
- *New, and `session/new` is open:* the status changes at once and the call returns `cancelled`, and the child gets up to 5 s to answer so that the conversation can be deleted. After that, or after a `STARTUP_TIMEOUT` in this step, the child is closed and an empty conversation may stay, because only that answer has its id; the daemon writes this to `daemon.log`.
- *Warm:* cancel waits until an open `session/set_config_option` is answered, at most 5 s, so that the saved settings are the real ones. Without an answer the child is closed; the status is still `cancelled`. Until then the status stays `starting`. A new turn starts only when the `startTurn` task of the previous one has ended.

**End of a prompt** (`session/prompt` answered for the newest id of the turn, or the child exited):

If the turn's token is invalid, the token decides, whatever ended the prompt (a result, an error, or the exit of the child): status `cancelled`, `end_reason` `unattended` or `max_turn` when a limit set the token, else `null`. A child that is still alive after an error is closed first. The two error rules below apply only while the token is valid. (`stopping` is the exception: see **Stop**.)
- *Result:* `classifyTurnOutcome`. Open requests are dropped, `markTurnEnded`, waiting calls wake.
- *Error, child alive:* close the child first, then status `error`, `end_reason: "prompt_error"`, `last_error`. The checkout is held until the child is gone.
- *Child exited while the prompt was in flight:* status `error`, `end_reason: "child_exited"`, `last_error`.
- *Child exited during a start:* the start fails with `ACP_ERROR` (Section 3.7), also when no ACP request is open at that moment.
- *Child exited without an active turn:* status `sleeping` (a cancelled session without a conversation stays `cancelled`), open requests are dropped. A prompt that arrives between the exit and its report (up to 250 ms) wakes the session.

**Steer:**
- Quota is checked as before any other prompt. The steer keeps a reference to the turn object it was accepted for. After that wait, and in the same synchronous step that writes the prompt, the daemon checks that this object is still the session's turn, that its token is valid, and that no request is open. Otherwise nothing is sent. If the call's time ends during the check, it returns the current status with the warning `steer_not_sent_yet`, and the same checks apply later.
- A steer that is not sent while its call still waits: `QUOTA_EXHAUSTED` or `AGY_AUTH_REQUIRED`; `STEER_WHILE_PENDING` when a request is open; a normal result with `cancelled` when the turn was cancelled; `INVALID_STATE` when the turn has ended.
- The new prompt is sent and its id is added to `prompt_ids`. The turn ends with the newest prompt that `agy` accepted. The result of an older one is kept and not reported.
- If `agy` answers a steer with an error while another prompt of the turn is still open, its id is removed and nothing else changes: same turn, same requests, same text. The caller gets `STEER_WHILE_PENDING` with `rpc_code`. This holds for each of several steers.
- If the older prompt has already ended, the error is a refusal only when it arrives within `SETTLE_MS` after the new prompt was written and no `session/update` arrived in between. Then the kept result ends the turn, and the caller gets `STEER_WHILE_PENDING` with the turn's final status and an empty `pending_request_ids`. In every other case the steer was accepted and has failed: "Error, child alive" above applies (`error`, `end_reason: "prompt_error"`).
- The steering call waits at least 200 ms (`SETTLE_MS`) for such a refusal, also with `timeout_seconds: 0`.
- Whenever a steer is not delivered after its call has returned (refused by `agy`, empty quota, an open request, or the turn ended), the daemon writes an `error` event with the reason, and every poll has the warning `steer_not_sent` until the next prompt is sent.

**Requests:**
- `request_id` is `formatRequestId(child_generation, parsed.request_id)`. The ids already answered for the current child are remembered, for `REQUEST_ALREADY_ANSWERED`.
- A request outside a turn does not change `state.json`: the saved status stays, and `waiting_*` is what results show while such a request is open. So the earlier status needs no separate field, and a crash leaves the right one.

**Timers:**
- *Contact* is a `run` (start, poll, steer) or `reply` on the session. While such a call waits, the `unattended_ttl` timer stands still. The timer runs only while there is an active turn or an open request. It starts from zero at the latest of: the last contact, the start of the turn, and the arrival of the first open request outside a turn. `status` and `cancel` are not contact. When it fires with an active turn, the turn is cancelled with `end_reason: "unattended"`. When it fires with requests open outside a turn, they are answered as cancelled and the earlier status returns.
- *`max_turn_seconds`* counts only while a prompt is in flight and no request is open.

**Results:** every result is built, gets its warnings, and then goes through `fitResult`. `stopped_commands` are cleared after a `run` or `reply` result listed them.

**Quota:** one `createQuotaReader` per daemon. A start uses the `env` of its `run`. `status` with `refresh_quota` uses the environment of the last `run` this daemon saw, or its own if there was none.

**Capabilities:** updates from `agy` go to the session's store and the daemon's store. The daemon's store is saved after each successful start and when a turn ends.

**Housekeeping** (every 60 s):
1. Each round first updates the access and modification time of its own `daemon.sock`, `daemon.json` and `daemon.log`, so that macOS does not see them as unused, and writes `daemon.json` again when it is missing. It never overwrites a `daemon.json` that names another live daemon.
2. If the socket file is gone or has another inode: exit when not busy. When busy, close the old listener first (closing removes the path), listen on the same path again, set mode `0600` and write `daemon.json` again. Open connections stay. If the socket has another inode and `daemon.json` names another live daemon, this daemon does not take the path back; it finishes its turns and exits when it is no longer busy.
3. Once a day: `pruneStaleSessions` with the ids of sessions that have a child as `keepIds`.

**Stop** (`_shutdown`, or `SIGINT`/`SIGTERM`):
1. From now on every method except `_ping` gets `DAEMON_STOPPING`, and so does a new-session `run` that has no turn yet.
2. Active turns (only possible after a signal) get the token `stopping` and end as `error` with `end_reason: "daemon_restarted"`, as in the recovery table; `prompt_sent` stays as it is. Their waiting calls get that as a normal result, never `DAEMON_STOPPING`, because their prompt may already have run. Their children are closed, and an unused conversation of a new session is deleted.
3. At the same time, warm sessions go to `sleeping`. `agy conversations clean` is waited for at most 3 s.
4. Close the listener and the connections, remove `daemon.sock` (inode checked) and, last, `daemon.json`. Exit `0`. If the path belongs to another daemon, do not close the listener and leave both files: closing a Node server removes the path even when another server has bound it since. Exit the process directly.

#### `scripts/daemon-main.mjs`
Starts `createDaemon`, ignores `SIGHUP`, stops on `SIGINT` and `SIGTERM`. Passes `AGY_BRIDGE_VERSION_OVERRIDE` as `bridgeVersion` when set. When the daemon has stopped, the process exits with `0` at once, also while an `agy` command still runs. A failed start exits with `1`.

### 5.5 Client and Doors (D)

#### `lib/daemon-client.mjs`
```ts
SOCKET_PROTOCOL = 1
DEFAULT_WAIT_SECONDS = 90; MAX_WAIT_SECONDS = 110
PING_TIMEOUT_MS = 1_500; CALL_TIMEOUT_MS = 20_000; WAIT_GRACE_MS = 5_000; CANCEL_ON_ABORT_MS = 5_000
DETACH = "detach"

pingDaemon({ env = process.env, timeoutMs = PING_TIMEOUT_MS } = {}):
  Promise<{ running: boolean; responsive: boolean; pid: number | null; info: PingResult | null }>
connectOrSpawnDaemon({ env = process.env, daemonEntry?, bridgeVersion?, agyBin?, timeoutMs = 5_000 } = {}):
  Promise<{ socketPath; spawned: boolean; upgraded: boolean; daemon: PingResult }>
callDaemonRpc(method, params = {}, {
  env = process.env, signal?, cancelOnAbort = false, onProgress?, autoStart = true, receivedAt = Date.now(),
  daemonEntry?, bridgeVersion?, agyBin?, timeoutMs = 5_000
} = {}): Promise<object>
```
- `PingResult` is the result of `_ping` (Section 3.4).
- **`pingDaemon`** never starts anything and creates no file. No socket or a refused connection: `running: false`. Connected but no answer in time: `running: true, responsive: false`, with the pid from `daemon.json`.

**`connectOrSpawnDaemon`**, shared by parallel calls in one process (one promise per socket path, version and state root):
1. `_ping`. A silent daemon: `DAEMON_UNAVAILABLE` with `cause: "response_timeout"` and its pid.
2. If it answers, go through this table from the top:

   | Situation | Action |
   |---|---|
   | It answers `_ping` with an error (only development builds) | `DAEMON_VERSION_MISMATCH` with the pid from `daemon.json` and `daemon_protocol: 0` |
   | `state_root` differs (`canonicalPath` on both) | `STATE_DIR_MISMATCH` |
   | Client is newer, `busy` is `false` | `_shutdown`, wait up to 10 s for the process to exit, go to 3 |
   | Same `socket_protocol` | Use this daemon |
   | Different `socket_protocol` | `DAEMON_VERSION_MISMATCH`; `retryable: true` only for a newer client |

   "Newer" is `compareVersions(client, daemon) === 1`. If `_shutdown` answers `shutting_down: false`, the daemon has become busy: go through the table again as if `busy` were `true`.
3. Take `daemon.lock`, waiting without blocking the event loop, and `_ping` again. If a daemon answers, release the lock and go to 2. The lock is also released on every error.
4. If `daemon.json` names a live process (pid and start time), it is leaving or still starting: for up to 10 s, check if it has exited and `_ping` it. If it answers, release the lock and go to 2. Still alive and silent: `DAEMON_UNAVAILABLE` with `cause: "previous_daemon_alive"`.
5. Remove a left-over `daemon.sock`, start `daemon-main.mjs` (`detached: true`, `unref()`, stderr to `daemon.log`), `_ping` every 25 to 100 ms for up to `timeoutMs`, release the lock. No answer: `cause: "spawn_timeout"`.

**`callDaemonRpc`:**
1. `connectOrSpawnDaemon`, or with `autoStart: false` only `pingDaemon`, and `DAEMON_UNAVAILABLE` if none runs.
2. Open a new connection and send the request with `client: { state_root, version }`, and for `run` also `client.env = buildAgyChildEnv(env)`.
3. Resolve with `result`, or reject with `deserializeError(error)`.

- **Time budget** for `run` and `reply`. `receivedAt` is when the CLI or MCP server received the call:
  ```text
  requested = timeout_seconds, default 90, at most 110 (above: warning timeout_clamped in the result)
  sent      = max(0, requested - (now - receivedAt) / 1000)      -> params.timeout_seconds
  limit     = sent * 1000 + WAIT_GRACE_MS                         -> for the answer
  ```
  A call is therefore over at most 115 s after `receivedAt`, also when the daemon hangs. An invalid `timeout_seconds` is sent unchanged, and the daemon refuses it.
- **Other limits:** `CALL_TIMEOUT_MS` for `cancel` and `status`, `PING_TIMEOUT_MS` for `_ping`. After a limit: `DAEMON_UNAVAILABLE` with `cause: "response_timeout"` and the daemon's pid.
- **One retry:** on `DAEMON_STOPPING`, or when the new connection is refused before the request was written, wait up to 10 s for that daemon to exit, connect again and send the call once more with a new `id`. The budget is computed again with the formula above from the **same** `receivedAt`, so the 115 s still hold. An attempt that was answered with `DAEMON_STOPPING` counts as not written: if `signal` is aborted before the second request is written, the call rejects with `CANCELLED` and the second request is never sent. A second failure is returned. A connection that closes after the request was written is **not** retried (`cause: "unexpected_eof"`): the prompt may have been accepted.
- **`signal`** (an `AbortSignal`). Aborted before the request was written: reject with `CANCELLED`, nothing is sent. Aborted later:
  - `cancelOnAbort: false`: close the connection, reject with `CANCELLED`. The foreground CLI uses this together with `cancel_on_disconnect`.
  - `cancelOnAbort: true`: write `{ method: "cancel", params: { call_id: <id of the call> } }` on the same connection at once, in the abort handler. Wait for its answer, at most 5 s. Then close and reject with `CANCELLED` and `details.cancel_sent: true`.
  - `signal.reason === DETACH`: close the connection and cancel nothing, whatever `cancelOnAbort` says. If a cancel was already written, it stays valid: the daemon carries it out.
- `onProgress(data)` turns `stream_progress` on.
- `agyBin` is for tests: it sets `AGY_BRIDGE_AGY_BIN` in the daemon's environment and in `client.env`.

#### `scripts/mcp-server.mjs`
Exports `MCP_SUPPORTED_VERSIONS`, `MCP_TOOL_DEFINITIONS`, `createMcpServer(options)`, `runMcpStdio(options)`. Runs `runMcpStdio()` when executed directly. The wire contract is Section 6.

#### `lib/doctor.mjs`
```ts
runDoctor({ env?, agyBin?, runCmd?, ping = pingDaemon, platform?, nodeVersion?, uid?, execFileSyncFn? } = {}): Promise<Report>
formatDoctorText(report): string
SUPPORTED_HARNESSES = ["claude_code", "codex_cli", "grok_build"]; UNTESTED_HARNESSES = ["opencode", "gemini_cli", "hermes"]
```
```json
{
  "ok": true,
  "bridge_version": "0.2.0",
  "checks": {
    "platform": { "ok": true, "platform": "darwin" },
    "node": { "ok": true, "version": "22.x.x" },
    "agy": { "ok": true, "bin": "agy", "version": "1.5.29", "untested": true },
    "usage": { "ok": true, "groups": [] },
    "socket": { "ok": true, "socket_path": "...", "byte_length": 75, "max_bytes": 103 },
    "daemon": { "ok": true, "running": true, "responsive": true, "pid": 12345, "bridge_version": "0.2.0", "socket_protocol": 1, "state_root": "...", "active_turns": 0, "daemon_upgrade_pending": false }
  },
  "notes": { "codex": "...", "credits": "...", "agy_version": "..." },
  "snippets": { "claude_code": "...", "codex_cli": "...", "grok_build": "...", "opencode": "...", "gemini_cli": "...", "hermes": "..." }
}
```
- `ok` is `true` only when every check is. `checks.daemon.ok` is `true` when no daemon runs. It is `false`, with `code`, `error` and the pid, when the daemon does not answer within 1.5 s, or when its `state_root` or `socket_protocol` does not fit this client.
- `agy` is checked with the environment `doctor` was called with, which is also what `run` uses.
- `notes.codex`: use the MCP server in Codex, because sandboxed shell commands may not be able to open Unix sockets (`openai/codex#25416`, not measured). `notes.credits`: `agy` may spend paid AI credits after the plan quota ends when its setting `useG1Credits` is on; it is off by default according to `agy`'s documentation, and the bridge does not read it. `notes.agy_version`: set when `untested`, else `null`.
- The text output lists supported and untested harnesses apart.
- Read-only: starts no daemon, writes no file, spends no quota.

#### `scripts/agy-bridge.mjs`
- `agy-bridge run [--session <id>] [--cwd <dir>] [--mode accept-edits|default|plan] [--model <m>] [--thought-level <l>] [--add-dir <dir>]... [--system-prompt-append <text>] [--context <uri=path-or-text>]... [--steer] [--allow-heavy-workflow] [--force] [--cursor <n>] [--timeout <sec>] [--max-turn <sec>] [--idle-ttl <sec>] [--background] [--prompt-stdin] [--json] [prompt...]`
  - Without a positional prompt, the prompt is read from stdin when stdin is not a TTY and `--session` is omitted, or when `--prompt-stdin` is set. A positional prompt or `--prompt-stdin` without text is exit 2, also with `--session`: only a call without both polls.
  - `--context <uri>=file://...` that cannot be read is exit 2. Any other text after the `=` that is not a readable file is sent as text.
  - Foreground sets `cancel_on_disconnect: true`, so Ctrl-C cancels the turn that the command started or waits on. `--background` sets `timeout_seconds: 0` and `cancel_on_disconnect: false`. Only `run`, `reply`, `cancel` and `status` handle Ctrl-C themselves; it ends every other command as usual.
- `agy-bridge reply --session <id> [--request <id>] [--allow | --deny | --cancel] [--scope once|session] [--accept | --decline] [--answers-json <json>] [--cursor <n>] [--timeout <sec>] [--json]` (or the JSON on stdin)
- `agy-bridge cancel --session <id> [--close] [--json]`
- `agy-bridge status [--session <id>] [--cwd <dir>] [--include-closed] [--cursor <n>] [--skills-query <term>] [--refresh-quota] [--json]`
- `agy-bridge doctor [--json]`, `agy-bridge mcp` (runs `runMcpStdio()`), `agy-bridge --version`, `agy-bridge --help`, and `agy-bridge <verb> --help` for every verb
- `receivedAt` is the time at which `runCli` was entered.
- Exit codes: `0` success; `1` error (`{ ok: false, error }` on stdout with `--json`, else message and `action` on stderr); `2` wrong arguments. Text output shows `warnings`, `end_reason` and `error`.
- The help does not mention `call_id`, `cancel_on_disconnect` or `stream_progress`.
- Exports `runCli(argv, io)`.

---

## 6. MCP Wire Contract (`scripts/mcp-server.mjs`)

The payloads are in [`docs/conventions.md`](./conventions.md) Section 4.2. This section says what the server does.

1. **Both handshakes.** `MCP_SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]`. `server/discover` and `initialize` are answered in any order and any number of times. `tools/list` and `tools/call` work without either. `initialize` echoes a supported `protocolVersion`, else answers `"2025-11-25"`. `notifications/initialized` gets no answer.
2. **Unsupported version** in `params._meta["io.modelcontextprotocol/protocolVersion"]` of `server/discover`, `tools/list` or `tools/call`: JSON-RPC error `-32022`, message `"Unsupported protocol version"`, `data: { supported, requested }`. No error message names a protocol revision.
3. **`tools/list`:** `run`, `reply`, `cancel`, `status`, in this order, with `resultType`, `ttlMs: 3600000` and `cacheScope: "private"`. Each `inputSchema` has the `params` of Section 3.4 (with `max_turn_seconds`) and `additionalProperties: false`. The internal fields `call_id`, `cancel_on_disconnect` and `stream_progress` are not in it, and the server removes them from arguments. The description of `status` says that models are unknown before the first session.
4. **`tools/call`:**
   - Success: `{ resultType: "complete", content: [{ type: "text", text: JSON.stringify(result) }], isError: false }`.
   - Error of Section 3.7: the same with `text: JSON.stringify({ ok: false, error })` and `isError: true`.
   - There is no `structuredContent`.
   - Unknown tool or arguments that are not an object: JSON-RPC error `-32602`. Unknown method: `-32601` with the message `Method not found: <method>`.
   - The server passes `timeout_seconds` on as it is. `callDaemonRpc` does the arithmetic, with `receivedAt` set when the request line was read.
5. **Cancelling.**
   - `run` and `reply` are called with `cancelOnAbort: true` and `cancel_on_disconnect: false`. `cancel` and `status` are called with `cancelOnAbort: false`.
   - `notifications/cancelled` aborts the signal of that request, for every tool. Only for `run` and `reply` does this cancel anything in the daemon. It works with or without a known `session_id`.
   - No response is sent, neither for the notification nor for the cancelled request. An unknown or finished `requestId` is ignored.
6. **`ping`** (older clients only): `{ resultType: "complete" }`.
7. **`notifications/progress`:** only when the request had `params._meta.progressToken`, with rising `progress`.
8. **Closing** (end of `stdin`, `SIGINT`, `SIGTERM`, or a broken `stdout`): all the same way.
   - Calls that were not cancelled are aborted with `DETACH`: their turns go on.
   - Calls whose cancel is under way are waited for, at most 1 second. The cancel line is written when the notification is handled, so it reaches the daemon also when `SIGTERM` follows at once.
   - Then exit `0`. Never `_shutdown`, never another cancel.
9. **Stdout** carries only JSON-RPC lines made by `toJsonLine`. Everything else goes to `stderr`.
10. **Not implemented:** MCP Elicitation, Sampling, Tasks, Streamable HTTP, MCP Apps, A2A.

---

## 7. v0.1.1 Legacy Retirement & Tooling Map

### 7.1 Exact File Disposition

#### Deleted in Task 5.3 (Hook Removal)
- `plugins/antigravity/hooks/hooks.json` *(remove `plugins/antigravity/hooks/` directory)*
- `plugins/antigravity/scripts/session-lifecycle-hook.mjs`

#### Deleted in Task 5.5 (v0.1.1 Print-Mode Code, Legacy Skills, Prompts, Schemas, Tests & Fixtures)
- Legacy CLI & print-mode libs:
  - `plugins/antigravity/scripts/antigravity-bridge.mjs`
  - `plugins/antigravity/scripts/lib/agy.mjs`
  - `plugins/antigravity/scripts/lib/args.mjs`
  - `plugins/antigravity/scripts/lib/classify.mjs`
  - `plugins/antigravity/scripts/lib/git.mjs`
  - `plugins/antigravity/scripts/lib/guard.mjs`
  - `plugins/antigravity/scripts/lib/policy.mjs`
  - `plugins/antigravity/scripts/lib/render.mjs`
  - `plugins/antigravity/scripts/lib/runs.mjs`
  - `plugins/antigravity/scripts/lib/state.mjs`
- Legacy prompts & schema:
  - `plugins/antigravity/prompts/critique.md`
  - `plugins/antigravity/prompts/import.md`
  - `plugins/antigravity/prompts/review.md` *(remove `plugins/antigravity/prompts/`)*
  - `plugins/antigravity/schemas/review-output.schema.json` *(remove `plugins/antigravity/schemas/`)*
- Legacy 10 Grok-cloned skills *(remove all 10 directories under `plugins/antigravity/skills/`)*:
  - `plugins/antigravity/skills/check/SKILL.md`
  - `plugins/antigravity/skills/conversations/SKILL.md`
  - `plugins/antigravity/skills/critique/SKILL.md`
  - `plugins/antigravity/skills/delegate/SKILL.md`
  - `plugins/antigravity/skills/import/SKILL.md`
  - `plugins/antigravity/skills/review/SKILL.md`
  - `plugins/antigravity/skills/runs/SKILL.md`
  - `plugins/antigravity/skills/show/SKILL.md`
  - `plugins/antigravity/skills/stop/SKILL.md`
  - `plugins/antigravity/skills/usage/SKILL.md`
- *(Note: `plugins/antigravity/agents/agy-delegate.md` does not exist in v0.1.1; confirm `plugins/antigravity/agents/` remains absent.)*
- Legacy print-mode tests & fixtures:
  - `tests/agy.test.mjs`
  - `tests/classify.test.mjs`
  - `tests/commands.test.mjs`
  - `tests/fake-agy.mjs`
  - `tests/git.test.mjs`
  - `tests/guard.test.mjs`
  - `tests/policy.test.mjs`
  - `tests/render.test.mjs`
  - `tests/review-fixes.test.mjs`
  - `tests/runs.test.mjs`
  - `tests/state.test.mjs`
  - `tests/fixtures/` *(entire directory: `logs/*` [6 files] and `print/*` [34 files])*
- Superseded v0.1.1 docs:
  - `docs/grok-differences.md`
  - `TODOS.md`

#### Deleted with the Write Lock Change (Task 4.1, package C)
- `plugins/antigravity/scripts/lib/leases.mjs` *(replaced by `lib/checkouts.mjs`)*
- `tests/leases.test.mjs` *(replaced by `tests/checkouts.test.mjs`)*

#### Kept
- `plugins/antigravity/scripts/lib/process.mjs` *(gets `runCommandAsync`)*
- `plugins/antigravity/assets/icon.png`, `plugins/antigravity/assets/icon.svg`
- `docs/assets/social-preview.png`, `docs/assets/social-preview.svg`
- `docs/demo/demo.gif`, `docs/demo/demo.tape`, `docs/demo/setup.sh`
- `docs/designs/antigravity-plugin.md`
- `LICENSE`, `LICENSE-APACHE`, `NOTICE`, `.gitignore`

### 7.2 `scripts/bump-version.mjs` Targets (Task 5.5)

Versions are `x.y.z` only: the bridge compares the three numbers, so a prerelease part would be ignored. Extend `TARGETS` in `scripts/bump-version.mjs` (and cover all 6 in `tests/bump-version.test.mjs`):

| # | Manifest File | Synced Field(s) |
|---|---|---|
| 1 | `package.json` | `version` |
| 2 | `plugins/antigravity/.claude-plugin/plugin.json` | `version` |
| 3 | `.claude-plugin/marketplace.json` | `metadata.version`, `plugins[antigravity].version` |
| 4 | `.cursor-plugin/plugin.json` | `version` |
| 5 | `.codex-plugin/plugin.json` | `version` |
| 6 | `plugins/antigravity/.codex-plugin/plugin.json` | `version` |
| 7 | `gemini-extension.json` | `version` |

### 7.3 `.github/workflows/ci.yml` Updates (Task 5.5)

- **`test` job:** Update `strategy.matrix.os` from `[ubuntu-latest, macos-latest]` to **`[macos-latest]`** (Node matrix remains `[22, 24]`), running `npm test` (0 real `agy` invocations; all tests against `tests/fake-acp.mjs`).
- **`validate` job:** Remains on `ubuntu-latest` (Node 24) with pinned `@anthropic-ai/claude-code`:
  1. `claude plugin validate --strict .`
  2. `claude plugin validate --strict plugins/antigravity` *(rename step to `"Validate plugin skill and MCP manifest"`)*
  3. `node scripts/bump-version.mjs --check`

---

## 8. OpenSpec Coverage

Where each requirement of the four specs is implemented. Letters are the packages of Section 2.1.

| Spec | Requirements | Modules |
|---|---|---|
| `acp-session-controller` | Official ACP binary and API-key stripping; Session environment independent of who started the daemon | `acp-client` (B), `daemon-client` (D), `daemon` (A) |
| `acp-session-controller` | Supported platform, agy version and protocol | `preflight`, `acp-client` (B), `daemon` (A) |
| `acp-session-controller` | Two ids for every session; A session without a first prompt cannot be continued | `session-state` (C), `daemon` (A) |
| `acp-session-controller` | One on-demand daemon per macOS user; One daemon across bridge versions; Limits for a daemon that does not answer | `daemon-client` (D), `daemon` (A), `session-state` (C) |
| `acp-session-controller` | Messages are separated by newline only | `ndjson` (B), used by every reader and writer |
| `acp-session-controller` | Four verbs and one session status; One turn at a time in a session; Startup runs in the daemon; Refusals before anything starts; Startup has its own limit; Failed startup of a new session leaves nothing running | `daemon` (A) |
| `acp-session-controller` | One clock per call | `daemon-client`, `mcp-server`, `agy-bridge` (D), `daemon` (A) |
| `acp-session-controller` | Quota check before every prompt; Unreadable quota does not stop or slow a run | `preflight` (B), `daemon` (A) |
| `acp-session-controller` | Bounded unattended turns; Bounded turn length | `daemon` (A) |
| `acp-session-controller` | Pending requests pause the turn until answered; An answer can only reach its own request; Requests outside a running turn; Steering a running turn; A refused steer changes nothing | `daemon` (A), `permissions` (C) |
| `acp-session-controller` | Cancel stops the turn; Cancel before the prompt was sent; Close is final | `daemon`, `lifecycle` (A) |
| `acp-session-controller` | A failed child or prompt ends only its own session; Recovery after the daemon dies; A cut-off turn is reported and not repeated; Idle sessions sleep; Background commands are listed and prevent sleep; Waking a session with its settings; A wake that cannot restore the session stops; A failed wake is visible to later polls | `lifecycle`, `daemon` (A) |
| `acp-session-controller` | Errors say what to do next | `errors` (C) |
| `hybrid-escalation-and-routing` | Accept-edits by default and few automatic allows; Session-scoped allow for a command; Automatic allow for the plan file; Denials report the real outcome; No hidden action after a denial; Explicit flag for heavy slash workflows; Schedule is always refused | `permissions` (C), `daemon` (A) |
| `hybrid-escalation-and-routing` | One module reads permission requests | `acp-permissions` (B) |
| `hybrid-escalation-and-routing` | Questions from agy in one simple form | `elicitation` (C) |
| `hybrid-escalation-and-routing` | Models, modes and commands come from agy; Status shows the last known capabilities | `capabilities` (C), `daemon` (A) |
| `hybrid-escalation-and-routing` | Opt-in prompt options; Options that cannot take effect are refused | `acp-client` (B), `daemon` (A) |
| `hybrid-escalation-and-routing` | Routing playbook in the skill | `SKILL.md` (D) |
| `cross-harness-interface` | CLI and MCP server over one daemon; MCP protocol versions and result format; Cancelling an in-flight call; Ctrl+C in the CLI | `mcp-server`, `agy-bridge`, `daemon-client` (D), `daemon` (A) |
| `cross-harness-interface` | Supported harnesses; Portable skill and thin manifests; Codex and Grok Build each have their own MCP file | `SKILL.md` and manifests (D) |
| `cross-harness-interface` | Read-only doctor command; Doctor explains paid credits | `doctor` (D) |
| `observability-and-isolation` | Usage and quota in responses without automatic compaction | `capabilities` (C), `preflight` (B), `daemon` (A) |
| `observability-and-isolation` | Whole answer in the response; Bounded result size | `results` (C), `daemon` (A) |
| `observability-and-isolation` | Write lock only while a turn is active; Overlapping write turns are refused; No write protection in default and plan mode | `checkouts` (C), `daemon` (A) |
| `observability-and-isolation` | State in one folder outside Antigravity's folders; Old state is deleted | `session-state` (C), `daemon` (A) |
