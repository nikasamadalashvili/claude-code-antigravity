# Coding Standards & Protocol Conventions (v2 ACP Bridge)

> **Status:** Binding baseline for the v2 code (OpenSpec `antigravity-v2-acp-bridge`, Task 0.1).  
> **Applies to:** `docs/contracts.md` (Task 0.2), all modules, manifests and tests, and the Task 6.1 conformance audit.  
> **Authority:** `research/antigravity-plugin-cc/2026-12-11-v2-review-probes-and-decisions.md` in `personal-specs` ("DECISIONS"). Where this file disagrees with it, DECISIONS wins.  
> **Checked:** 2026-12-10 and 2026-12-11 against the official protocol pages, Apple man pages, and live probes of `agy` 1.5.28 and 1.5.29.
>
> **"Measured"** is used only for something seen in a live run, with the `agy` version and the number of runs. Everything else names its source or says that it is inferred. Where a measured statement gives no number of runs, the number was not written down: read it as one run.

---

## 0. Non-Negotiable Product Constraints

Every module, manifest, and test MUST obey these rules:

1. **Official unmodified `agy`, version 1.5.28 or newer:** Start only the official `agy` (`agy acp`, `agy usage --json`, `agy conversations clean --yes <id>`, `agy --version`) with `agy`'s own keyring sign-in (live probes of 1.5.28, `2026-12-10-gap-discovery.md`). An older version is refused. A newer version runs, and the response says `agy_version_untested: true`. This includes 1.5.29: six probe prompts ran on it, which does not cover it (DECISIONS 3.14).
2. **No credential extraction or raw model proxying:** Never read macOS Keychain items, never extract OAuth tokens, and never proxy raw model endpoints. Remove `GEMINI_API_KEY` and `GOOGLE_API_KEY` from every environment that a client sends to the daemon and from every environment given to `agy`.
3. **macOS (`darwin`) only in v2.0:** Fail fast with a clear diagnostic on other platforms.
4. **Node `>= 22` (tested on Node 22 & 24 LTS) with zero runtime npm dependencies:** No `dependencies` in `package.json`, no `node_modules` required at runtime.
5. **Adversarial safety policing parked:** Do **not** ship print mode, `--settings` generation, `agy.log` startup verification, read-only breach fingerprinting, workspace `.agents`/hook refusal, destructive command regexes, pre-run git tarballs, `SessionEnd` kill hooks, or `disable-model-invocation: true`.
6. **Default permissions without `auto` mode:** Omit `--sandbox` and `--dangerously-skip-permissions`; default to `accept-edits` mode. Do **not** select `auto` mode until `git status` is measured in `auto` on macOS. `default` mode is not read-only (Section 3.5, item 11), so never describe it as such.
7. **Zero unintended writes or quota spend:** The bridge never writes into `~/.gemini/antigravity-cli/`. CI tests MUST spend **0** `agy` quota (they run only against `tests/fake-acp.mjs`).
8. **Supported harnesses:** Claude Code, Codex and Grok Build, which took the place of Cursor. OpenCode, Gemini CLI and Hermes are listed as untested.

---

## 1. Node 22+/24 ESM Idioms, CLI Packaging & `${CLAUDE_PLUGIN_ROOT}` Self-Containment

*References:* [Node.js ESM (`nodejs.org/api/esm.html`)](https://nodejs.org/api/esm.html), [Node.js `child_process`](https://nodejs.org/api/child_process.html), [Node.js `test` runner](https://nodejs.org/api/test.html), [Node.js `net`](https://nodejs.org/api/net.html), [Node.js `process`](https://nodejs.org/api/process.html), [Claude Code Plugins Reference (`code.claude.com/docs/en/plugins-reference`)](https://code.claude.com/docs/en/plugins-reference).

### 1.1 Zero Runtime Dependencies

Node 22+ built-in modules are enough for every v2.0 subsystem. No third-party runtime package (including `@modelcontextprotocol/sdk`) is needed or permitted:

| Subsystem | Required Node Built-ins | Why |
|---|---|---|
| Message framing (ACP, MCP, daemon socket) | `node:string_decoder`, in `lib/ndjson.mjs` | Splits on `\n` only. `node:readline` MUST NOT be used for framing (see below). |
| Stdio MCP server (`2026-07-28` + legacy) | `node:process`, `node:net` | Full control over `server/discover` + `initialize` on one stream; zero `node_modules` in the plugin cache. |
| ACP stdio JSON-RPC client | `node:child_process`, `node:events` | Preserves raw JSON-RPC `id` types (`string` vs `number`) and handles `agy`'s quirks directly. |
| Daemon Unix socket server/client | `node:net`, `node:crypto` | Native `AF_UNIX` streams that report a closed peer at once (`cancel_on_disconnect`). |
| CLI argument parsing & formatting | `node:util` (`parseArgs`), `node:process` | Strict flag parsing without a dependency. |
| Atomic state, locks, `confstr`, process control | `node:fs`, `node:path`, `node:os`, `node:child_process`, `node:crypto` | `lib/session-state.mjs` and `lib/process.mjs`. |
| Unit & integration test suite | `node:test`, `node:assert/strict` | Native `node --test` execution on Node 22 & 24. |

**Why not `node:readline`:** it also ends a line at U+2028, U+2029 and a lone `\r`, while `JSON.stringify` writes U+2028 and U+2029 unescaped. Checked on Node 24.12.0 on 2026-12-11: one JSON line that contained both characters came out as 3 lines. ACP and MCP allow only `\n` as the separator (the stdio transport pages of both specifications, see the references of Sections 3 and 4).

- **Reading:** use `createLineSplitter` from `lib/ndjson.mjs` for every ACP, MCP and daemon-socket stream, and in the fake.
- **Writing:** use `toJsonLine` from `lib/ndjson.mjs`. It escapes U+2028 and U+2029 as `\u2028` and `\u2029`, so a peer that reads with `readline` still gets one line.

### 1.2 ESM, Imports & Path Handling

- Use `"type": "module"` in `package.json` and the **`.mjs`** extension for all scripts, libraries, and tests so files execute as ESM even when invoked standalone from a plugin cache directory lacking a parent `package.json`.
- Always import Node core modules using the **`node:`** scheme (`import fs from "node:fs";`, `import net from "node:net";`, `import process from "node:process";`). Bare specifiers like `"fs"` or `"path"` fail conformance audit.
- Use `import.meta.dirname` / `import.meta.filename` (available on all Node `>= 22`) or `fileURLToPath(import.meta.url)` — never CommonJS `require`, `__dirname`, or `__filename`.
- Canonicalize macOS filesystem paths with `fs.realpathSync.native(p)` (falling back to `path.resolve(p)` if non-existent) so `/var` vs `/private/var` and `/tmp` vs `/private/tmp` (symlinks on macOS) never break checkout, state-folder or `brain/<conversation_id>/*.md` comparison.

### 1.3 Safe Process Spawning (`execFile` / `spawn`)

- **Never** call `exec`, `execSync`, or pass `shell: true` with user/prompt/path input. Always use `execFile`, `execFileSync`, `spawn`, or `spawnSync` with an explicit argument array and `shell: false`.
- Pass prompts, diffs, and JSON payloads over pipes/stdin or JSON-RPC — never via shell interpolation or long argv strings.
- Always pass an explicit timeout and a bounded `maxBuffer` on short commands (`getconf`, `ps`, `git`, `agy --version`, `agy usage --json`, `agy conversations clean`).
- **The daemon never runs `agy` or `git` synchronously.** It uses `runCommandAsync` (`lib/process.mjs`), because a synchronous command stops every session, including a `cancel`. `getconf` and `ps` may stay synchronous.
- Start `agy` with the environment of the `run` call that creates or wakes the session, minus `GEMINI_API_KEY` and `GOOGLE_API_KEY`. Node looks the command up in the `PATH` of the `env` option. Keep that environment in memory only: never log it, never write it to disk.
- Spawn both the detached daemon and each `agy acp` child with `detached: true` (its own process group, so `process.kill(-pgid, signal)` stops the group). In the parent launching the detached daemon, pass `stdio: ["ignore", logFd, logFd]` (or `"ignore"`) and call `child.unref()`.

### 1.4 Atomic File Writes, Append Logs & Exclusive Locks

- **Atomic JSON/file writes:** Create a temp file in the **same directory** (`${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`) with mode `0o600`, write full UTF-8 content, then atomically `fs.renameSync(tmp, target)` (unlink `tmp` in `catch`). Create parent directories with mode `0o700`.
- **Append-only NDJSON (`events.ndjson`):** One compact JSON object per line, appended with mode `0o600`. Keep the last sequence number in memory; do not re-read the file for each event. The file is capped at 20 MB by dropping the oldest events.
- **Exclusive lockfiles:** Acquire with `fs.openSync(lockPath, "wx", 0o600)` (`O_CREAT | O_EXCL`). Write owner metadata `{ pid, start, bridge_version, created_at }`, made before the file is opened: a process that is killed in between must not leave a lock without an owner. Break stale locks (dead PID+`lstart` or elapsed `> STALE_LOCK_MS`) with `lib/session-state.mjs:breakStaleLock` (rename to a unique name, verify the inode, restore with `linkSync`). Code that runs inside an event loop waits for a lock with an async sleep, never `sleepSync`.
- **The checkout write lock is not a file.** It is computed from the daemon's sessions (`docs/contracts.md` Section 3.3).

### 1.5 Clean Signal, `EPIPE`, and EOF Handling

- Node.js ignores `SIGPIPE` by default so writes to closed pipes/sockets surface as `EPIPE` stream errors (`nodejs.org/api/process.html`). Attach explicit `"error"` handlers on `process.stdout`, `process.stderr`, `net.Socket`, and child pipes — treat `EPIPE`/`ECONNRESET` as a clean peer disconnect, never an uncaught crash.
- **Stdio MCP server:** On `SIGINT`, `SIGTERM`, or the end of `stdin`, first let cancels that are already on their way finish (at most 1 second), then close the daemon sockets and exit `0`. Its exit never ends the daemon or a session.
- **CLI:** A foreground `run` or `reply` sets `cancel_on_disconnect`, so Ctrl-C cancels its turn, also during startup. `--background` does not. Avoid calling `process.exit()` before final stdout JSON has flushed; prefer `process.exitCode`.
- **Detached daemon:** Ignore `SIGHUP` so terminal/host exit never kills it. On `SIGINT`/`SIGTERM`, refuse new calls with `DAEMON_STOPPING`, close the `agy` children, unlink `daemon.sock` only if it still matches this daemon's inode, remove `daemon.json`, and exit.

### 1.6 CLI `"bin"` Packaging & `${CLAUDE_PLUGIN_ROOT}` Self-Containment

- **`package.json` `"bin"`:** Keep `"type": "module"`, `"private": true`, `"engines": { "node": ">=22" }`, and declare `"bin": { "agy-bridge": "<path-to-cli-entry>" }` (exact path locked in `docs/contracts.md`). The CLI entry file MUST begin with `#!/usr/bin/env node` and carry executable mode (`chmod 0755`, git mode `100755`). `"private": true` prevents accidental npm registry publishing while still working with `npm link` and `npx .`.
- **`${CLAUDE_PLUGIN_ROOT}` self-containment (CRITICAL):** Per Claude Code's plugin caching model (`code.claude.com/docs/en/plugins`), marketplace install copies **only** the plugin `source` directory (`./plugins/antigravity`) into `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`. Symlinks pointing outside the plugin directory are rejected (`path escapes plugin directory`) or dropped, and relative `../` JS imports outside `plugins/antigravity/` break at runtime.
  - Therefore, **all runtime scripts, `lib/*.mjs`, MCP server code, `.mcp.json`, and the Claude-bundled skill MUST live inside `plugins/antigravity/`** with zero `../` imports or symlinks escaping `plugins/antigravity/`.
  - All command/arg paths inside `plugins/antigravity/.mcp.json` or `plugin.json` MUST use `${CLAUDE_PLUGIN_ROOT}/...` — never hardcoded absolute paths or cwd-relative paths.
  - Never write mutable runtime state inside `${CLAUDE_PLUGIN_ROOT}` (versioned cache dirs change on upgrade).

### 1.7 Testing (`node:test`)

- Author all unit and integration tests with `node:test` + `node:assert/strict` (`npm test` -> `node --test tests/*.test.mjs`).
- Isolate every test's state directory (`ANTIGRAVITY_BRIDGE_STATE`) and socket directory (`AGY_BRIDGE_SOCKET_DIR` / test override) under `fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-"))`, cleaning up processes and temp dirs in `after`/`afterEach`.
- All CI tests MUST run against `tests/fake-acp.mjs` with zero real `agy` invocations and pass on `macos-latest` under Node 22 and Node 24. Opt-in live macOS tests live under `tests/live/*.test.mjs` and require `AGY_LIVE=1`.
- A fake that answers at once hides timing bugs. Tests for startup, waking, cancel and time limits MUST use the fake's delays, hangs and errors (`docs/contracts.md` Section 5.2) and MUST overlap calls.

---

## 2. Darwin `confstr(_CS_DARWIN_USER_TEMP_DIR)` Unix Sockets & Singleton Daemon Locking

*References:* macOS `man 3 confstr`, macOS `<sys/un.h>` / `unix(4)`, [Node.js `net` IPC support](https://nodejs.org/api/net.html#ipc-support).

### 2.1 Resolving `_CS_DARWIN_USER_TEMP_DIR` in Node

Harnesses export different or deeply nested `TMPDIR` values. With Darwin's per-user temp directory every harness and terminal of one macOS user reaches the **same daemon socket**:

1. Call `/usr/bin/getconf` synchronously with no shell:
   ```js
   const raw = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
     encoding: "utf8",
     timeout: 2000,
     shell: false
   }).trim();
   ```
   *(Measured on one Mac with Apple Silicon, 2026-12-10: `/var/folders/1q/24yrtqjx3szdtcr8jjc4_mgh0000gn/T/` — 49 bytes.)*
2. Validate `raw`: non-empty, starts with `/`, exists as a directory owned by `process.getuid()`. Strip trailing `/`.
3. Support an explicit override env var (locked in `docs/contracts.md`) strictly for automated tests/sandboxes, applying the exact same validation and byte-length checks.

### 2.2 `< 104`-Byte Darwin `sun_path` Limit & File Permissions

- On macOS/BSD (`<sys/un.h>`), `struct sockaddr_un.sun_path` is fixed at **104 bytes including the trailing NUL (`\0`)**. The maximum valid UTF-8 path length is **103 bytes** (`Buffer.byteLength(sockPath, "utf8") < 104`).
- Canonical socket path:
  ```text
  <DARWIN_USER_TEMP_DIR>/agy-bridge-<uid>/daemon.sock
  ```
  *(Typical length: ~75 bytes — 28 bytes of headroom below the 103-byte ceiling.)*
- **Mandatory runtime guard:** Before `server.listen(sockPath)` or `net.connect(sockPath)`, assert `Buffer.byteLength(sockPath, "utf8") < 104`; throw a structured error rather than letting Darwin fail with a less clear one (which code it gives is not checked).
- **Permissions:**
  - Socket directory (`agy-bridge-<uid>`): `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })` followed by `fs.chmodSync(dir, 0o700)`. Verify via `fs.lstatSync(dir)` that it is a real directory (not a symlink), `uid === process.getuid()`, and `(mode & 0o077) === 0`.
  - Socket file (`daemon.sock`): Enforce mode `0o600` immediately upon `listening` (`fs.chmodSync(sockPath, 0o600)`). Keeping the parent directory `0o700` protects the brief window between `bind()` and `chmod()`.

### 2.3 3-Day Darwin Temp-Dir Cleanup (`man 3 confstr`)

macOS `man 3 confstr` specifies:
> *"By default, files in this location may be cleaned (removed) by the system if they are not accessed in 3 days."*

Binding rules:
- Place **only** ephemeral daemon IPC files (`daemon.sock`, `daemon.lock`, `daemon.json`, `daemon.log`) under `DARWIN_USER_TEMP_DIR`.
- Store **all** durable state (`sessions/<id>/{state.json,events.ndjson,descendants.json}` and `cache/{usage.json,capabilities.json}`) under `$XDG_STATE_HOME/antigravity-bridge` (default `~/.local/state/antigravity-bridge`, override `ANTIGRAVITY_BRIDGE_STATE`).
- Always `mkdirSync(sockDir, { recursive: true, mode: 0o700 })` before daemon start or reconnect.
- The daemon's housekeeping runs once a minute. It updates the access and modification time of `daemon.sock`, `daemon.json` and `daemon.log`, so that macOS does not see them as unused, and checks that `statSync(sockPath).ino` still matches the bound socket. If the file is gone and the daemon is not busy, it exits cleanly and the next call starts a new one. If it is busy (Section 2.5), it listens on the same path again and writes `daemon.json` again.

### 2.4 PID + UTC `lstart` Identity, Stale-Socket Recovery & Singleton Lock

- **Anti-PID-reuse identity:** Always record `{ pid, start }` where `start` is the process's `lstart` (`man 1 ps`) queried via `ps -p <pid> -o stat=,lstart=` with `{ LC_ALL: "C", LANG: "C", TZ: "UTC" }` (`lib/process.mjs:processState`). Treat `ESRCH`, zombie (`Z*`), or mismatched `lstart` as `"dead"`; treat `ps` failure as `"unknown"` (never `"dead"`), and never signal an `"unknown"` process.
- **Startup sequence** (in `lib/daemon-client.mjs`, details in `docs/contracts.md` Section 5.5):
  1. **Fast path:** connect and send `_ping`. If the daemon answers, apply Section 2.5 and use it. If it accepts the connection but does not answer within 1.5 seconds, return `DAEMON_UNAVAILABLE` with its pid. Never start a second daemon next to it.
  2. **Lock path (on `ENOENT`/`ECONNREFUSED`):** acquire `<sockDir>/daemon.lock` (`O_EXCL`, mode `0o600`, stale locks broken by `breakStaleLock`).
  3. **Check again under the lock:** another client may just have started the daemon.
  4. **Wait for a daemon that is leaving or still starting:** if `daemon.json` names a live process, wait until it exits or answers. Start nothing while it lives.
  5. **Stale socket:** only now remove a left-over `daemon.sock`.
  6. **Spawn and wait:** start the detached daemon, `_ping` with a short growing delay (25–100 ms, up to 5 s), then release `daemon.lock`.
- Parallel calls inside one process share one connect-or-start attempt.

### 2.5 Versions and Restart

- `_ping` returns the daemon's `bridge_version` and `socket_protocol` (now `1`). Raise `socket_protocol` only when an older client could no longer talk to a newer daemon.
- **Only a newer client asks the daemon to restart, and only when the daemon is not busy.** Busy means: an active turn, a running background command, an open request, or a `run` that was received and has neither a turn nor an answer yet. Until the restart, `daemon_upgrade_pending` is `true`. An older client never asks. Two installed versions that take turns therefore restart the daemon at most once.
- With equal `socket_protocol`, any client uses the running daemon, whatever its version. With a different one the client returns `DAEMON_VERSION_MISMATCH`, unless it is newer and the daemon is not busy, in which case it restarts the daemon.
- A stopping daemon refuses new calls with `DAEMON_STOPPING`. The client then reconnects and sends the call once more.
- The daemon's state folder is fixed when it starts. A client that resolves another one gets `STATE_DIR_MISMATCH` naming both, and never restarts the daemon for that reason.

---

## 3. ACP Framing and `agy` Behaviour

*References:* [Agent Client Protocol (`agentclientprotocol.com`)](https://agentclientprotocol.com), [ACP session setup](https://agentclientprotocol.com/protocol/session-setup), [ACP schema (`schema/v1/schema.json`)](https://github.com/agentclientprotocol/agent-client-protocol), `google-antigravity/antigravity-cli#2037`, and the live probes: 2026-12-10 and 2026-12-11 on `agy` 1.5.28 (`2026-12-10-track2-acp-transport.md`, `2026-12-11-acp-live-probes.md`) and 2026-12-11 on 1.5.29 (DECISIONS section 1).

### 3.1 JSON-RPC 2.0 NDJSON Stdio Framing Rules

- **Wire format:** UTF-8 JSON-RPC 2.0, one message per line, separated by `\n` only (Section 1.1), no JSON-RPC batch arrays. Request `id` MUST be a string or integer, never `null`.
- **Preserve exact `id` type (CRITICAL):** `agy` sends server->client requests (`session/request_permission`, `elicitation/create`) with JSON **string** IDs (`"id": "1"`, `"id": "2"`; measured on 1.5.28). Never coerce `msg.id` to `Number`; echo `msg.id` with its exact original type in the response.
- **Every request has a time limit.** A request that `agy` does not answer in time is rejected with `ACP_TIMEOUT`. Only `session/prompt` has none; the turn limits bound it.
- **Protocol version 1 only.** After `initialize`, refuse with `AGY_INCOMPATIBLE` if `protocolVersion` is not `1`, or `sessionCapabilities.resume` or `sessionCapabilities.close` is missing.
- **Unknown input:** Ignore unknown JSON fields and unknown `sessionUpdate` kinds; preserve `_meta` namespaces.
- **`sessionUpdate` kinds in the v1 schema:** `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `plan_update`, `plan_removed`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `usage_update`, `notice`, `compaction_update`, `compaction_summary_chunk`, `subagent_update`, `session_message`, `session_message_chunk`. The bridge acts on `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `available_commands_update`, `config_option_update` (singular; it carries the full `configOptions` list), `session_info_update` and `usage_update`, and ignores the rest.
- **Mandatory `initialize` request:**
  ```json
  {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": 1,
      "clientCapabilities": {
        "fs": { "readTextFile": false, "writeTextFile": false },
        "terminal": false,
        "elicitation": { "form": {} }
      },
      "clientInfo": { "name": "antigravity-bridge", "version": "<version>" }
    }
  }
  ```
  Read `agentCapabilities` from the answer (`sessionCapabilities.{resume,close,list,additionalDirectories}`, `promptCapabilities.embeddedContext`, `_meta.antigravity.systemPrompt.append`).

### 3.2 Core ACP Methods

`sessionId` on the ACP wire is always the bridge's `conversation_id`, never its `session_id`.

| Method | Kind | Wire `params` | Key Response / Rules |
|---|---|---|---|
| `session/new` | Request | `{ cwd, mcpServers: [], additionalDirectories?, _meta? }` | Returns `{ sessionId, models, modes, configOptions, _meta }`. Include `_meta.antigravity.systemPrompt.append` **only** when the caller passed `system_prompt_append` AND the capability is advertised: it may mark the session as a custom agent, and whether that changes metering is an unanswered question in `#2037`. `agy` stores the conversation before any prompt (measured on 1.5.28), so an aborted start deletes it with `agy conversations clean --yes <conversation_id>`. |
| `session/resume` | Request | `{ sessionId, cwd, mcpServers: [], additionalDirectories? }` | Reconnects without replaying history. Send the full `additionalDirectories` list again: per the ACP specification, a list that is left out means no extra directories. `agy` resets `model`, `thought_level` and `mode` (Section 3.5, item 6), so set them again before the prompt. A conversation that does not exist gives `-32603` "Failed to read session", which can also mean a failed read; only `session/load` then says `-32002` "Session not found" (Section 3.5, item 17). |
| `session/list` | Request | `{ cwd?, cursor? }` | Returns `{ sessions: [{ sessionId, cwd, title, updatedAt }], nextCursor? }`. Leaves out sessions without a turn (measured on 1.5.28, one run). |
| `session/close` | Request | `{ sessionId }` | Returns `{}`. The log shows `ForceStopCascadeTree(kill_background_tasks=true)` (1.5.28, one run, with no task running). That a running task stops is not measured. Give it 2 s at most. Close `agy`'s stdin afterwards and wait for its exit. |
| `session/set_config_option` | Request | `{ sessionId, configId: "model" \| "thought_level" \| "mode", value }` | Returns the complete updated `configOptions`. An invalid `thought_level` returns `-32602` (measured on 1.5.28, one run). Switching `model` changes the valid `thought_level` values (never hardcode models or efforts). |
| `session/prompt` | Request | `{ sessionId, prompt: ContentBlock[] }` | Blocks: `{ type: "text", text }` and (when `embeddedContext`) `{ type: "resource", resource: { uri, mimeType?, text } }` (or `blob`). Returns `{ stopReason, usage }`. |
| `session/cancel` | Notification | `{ sessionId }` *(no `id`)* | Stops the turn. **Flush `session/cancel` first**, before replying `cancelled` to pending permission or question requests. |

ACP does not say what an agent does when its stdin closes, and it is not measured for `agy`. Never assume that `agy` exits by itself: wait, then signal its process group.

### 3.3 Permission Requests (`lib/acp-permissions.mjs`)

All parsing of `session/request_permission` and all building of its replies MUST stay in `lib/acp-permissions.mjs`. It knows the shape of protocol version 1 only.

- **Request shape (measured on `agy` 1.5.28):**
  ```json
  {
    "jsonrpc": "2.0",
    "id": "1",
    "method": "session/request_permission",
    "params": {
      "sessionId": "<uuid>",
      "toolCall": {
        "sessionUpdate": "tool_call",
        "toolCallId": "call_...",
        "name": "run_command",
        "args": { "CommandLine": "echo ACP_OK" },
        "status": "pending",
        "kind": "execute",
        "title": "echo ACP_OK",
        "rawInput": { "CommandLine": "echo ACP_OK" }
      },
      "options": [
        { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
        { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
      ]
    }
  }
  ```
  *(For `write_file`, `toolCall` also includes `locations` and `content: [{ type: "diff", path, newText }]`.)*
- The arguments recorded on 1.5.29 were `CommandLine`, `WaitMsBeforeAsync` and `toolSummary`. No working directory was sent.
- **Response shape:**
  - Selected: `{ "outcome": { "outcome": "selected", "optionId": "<matched optionId>" } }`
  - Cancelled: `{ "outcome": { "outcome": "cancelled" } }`
- **Rules:**
  1. Parse `params.toolCall` into one normalized object (`docs/contracts.md` Section 5.2). A request with another shape is not rejected: show it to the caller with its raw payload, and never allow it automatically.
  2. Find the allow/deny `optionId` by `option.kind` (`allow_once` / `allow_always` vs `reject_once` / `reject_always`) — never hardcode `"allow"`/`"deny"`. An unknown kind is neither allow nor deny.
  3. Never return an `optionId` that was not offered. If none matches, escalate or cancel.

### 3.4 ACP `elicitation/create` Form Schema Rules

- **Request shape (measured on `agy 1.5.28`):**
  - `params`: `{ sessionId, toolCallId?, mode: "form", message, requestedSchema: { type: "object", properties: { ... }, required? } }`.
  - Single-select property: `{ type: "string", title: "<question>", oneOf: [{ const: "1", title: "<label>" }, ...] }` (1-indexed string `const` values distinct from display `title`s).
  - Multi-select property: `{ type: "array", title: "<question>", items: { anyOf: [{ const: "1", title: "<label>" }, ...] } }`.
  - Free-form "Other" sibling property: `<q>_other: { type: "string", title: "Other", description: "..." }`.
- **Response shapes:**
  - Accept: `{ "action": "accept", "content": { ... } }`
  - Decline: `{ "action": "decline" }` *(measured safe: does NOT abort the turn empty; `agy` continues gracefully to `end_turn`)*
  - Cancel: `{ "action": "cancel" }`
- **Mutual-exclusion rule (CRITICAL):** Passing both `q1` and `q1_other` transmits **both** answers to `agy` (`"You selected 3, 4"`). When answering with custom text (`other_text`), set ONLY `<q>_other` and **omit** `<q>`. When answering with predefined choice(s), map normalized selections back to exact wire `const` string(s) on `<q>` and **omit** `<q>_other`.

### 3.5 Measured `agy` Behaviour

Every row was seen in live runs on macOS. "Runs" is the number of recorded runs. One run is one sample, not a law: the bridge must also survive the other outcome. `tests/fake-acp.mjs` MUST be able to play every row.

| # | What `agy` does | Version, runs | What the bridge does |
|---|---|---|---|
| 1 | **Deny of the only open request ends the turn empty:** `end_turn` after 9 ms (1.5.28, an `echo`) and after 3 ms (1.5.29, the last of two commands from one step), with no agent text. | 1.5.28: 1. 1.5.29: 1 (A3) | After a deny, wait up to 200 ms for the turn to end, then report the real status. `denied_turn_ended` means: ended with no agent text after the last deny. **Never** send a follow-up prompt by itself. |
| 2 | **Deny of one of two subagent requests does not end the turn.** Both requests were open together, 1.0 s apart. The second stayed open for 8 s, was allowed and completed, and the final text reported both. | 1.5.29: 1 (A5) | Same rule. `denied_actions` lists the denial and the turn goes on. |
| 3 | **Requests from subagents** carry the parent's session id. | 1.5.29: 1 (A5) | Keep plural `pending_requests[]` keyed by `request_id`; accept answers one by one or in one `reply`. |
| 4 | **Two commands from one step** run one after the other. The second request arrives only after the first is answered. | 1.5.29: 1 (A3) | Nothing special: a new request may arrive right after a reply. |
| 5 | **Steer:** a second `session/prompt` during a command resolves prompt #1 in about 4 ms as `end_turn`. The command keeps running, and prompt #2 gets its result and several `agent_message_chunk` groups with different `messageId`s. | 1.5.28: 1 | The end of the replaced prompt does not end the turn. Text from before and after the steer belongs to the same turn. |
| 6 | **`session/resume` resets** `model` and `thought_level` (2 runs) and `mode` (1 run) to defaults. Memory is kept. | 1.5.28: 2 | Apply `model`, then `thought_level` if the model has one, then `mode`, before the prompt. |
| 7 | **Steer while a permission is unanswered** returns `-32603`, and the message says to answer or cancel first. | 1.5.28: 1 (P2.2) | Refuse the steer in the daemon when a request is open. If `agy` itself refuses one, the original turn continues unchanged and the caller gets `STEER_WHILE_PENDING`. |
| 8 | **A permission request waits** at least 65 s without a timeout. | 1.5.28: 1 (P1.2a) | Longer waits are not measured. The bridge's own limit is 15 minutes without contact. |
| 9 | **Only `allow_once` and `reject_once`** are offered. | 1.5.28: every recorded request | `scope: "session"` lives in the bridge (`state.json`). |
| 10 | **Cancel:** `session/cancel` stops the turn and its commands. No process of a `sleep 60` was left. Replying `cancelled` to the open request within 1 ms of it caused an internal race warning. | 1.5.28: 1 (P2.1) and 1 | Flush `session/cancel` before replying `cancelled`. |
| 11 | **File writes:** in `default` mode 1.5.28 asked before editing an existing file, while 1.5.29 wrote new files without asking, inside the workspace, outside it, and from a subagent, and changed an existing file without asking. In `accept-edits`, 1.5.28 did not ask. | 1.5.28: 1 and 1. 1.5.29: 3 (A1, A2, A4) and 1 (live run 5c) | Do not call `default` read-only. For an existing file the two versions differ. Denying a file write is **not measured**. |
| 12 | **`/plan`** writes `~/.gemini/antigravity-cli/brain/<conversation_id>/implementation_plan.md`, ends the turn and waits for approval. 1.5.28 in `default` mode asked first; 1.5.29 in `accept-edits` did not. | 1.5.28: 1 (P2.4). 1.5.29: 1 (B1) | Allow only `.md` files directly in that folder, from the first `/plan` turn until the session closes. After "proceed", 1.5.29 asked only for a command, not for the plan file (1 run, live run 4). |
| 13 | **`tool_call_update` with `in_progress`** appears briefly before `failed` after a deny or cancel. | 1.5.28: 2 | Do not read it as a command that started. |
| 14 | **`available_commands_update`** repeats up to 3 times after a settings change. With the real settings folder it listed 48 commands (13 built-in, the rest installed skills). | 1.5.28: 1 and 1 (P1.1a) | Replace the list each time. Return only the known built-ins by default, and skills only for `status(skills_query)`. |
| 15 | **Questions:** `decline` lets the turn continue. Sending both `q1` and `q1_other` gives `agy` both answers. | 1.5.28: 1 (P2.5) and 1 | Section 3.4. |
| 16 | **`session/new`** takes about 1.7–2.0 s and creates the conversation before any prompt. | 1.5.28: not counted | Startup is part of the caller's time. Delete the unused conversation when startup fails. |
| 17 | **A conversation that does not exist:** `session/resume` answers `-32603` "Failed to read session <id>; retry, or load it with session/load". `session/load` answers `-32002` "Session not found" after 3 to 5 s. | 1.5.29: 5 and 3 | After `-32603` on a resume, ask `session/load`. Only `-32002` is `CONVERSATION_LOST`. |
| 18 | **The child ends by itself when the daemon is killed**, together with its running command, within 3 s. | 1.5.29: 1 (live run 10a) | The next daemon still stops what is left. |
| 19 | **`agy conversations clean`** of a conversation also deletes its subagents. For one that does not exist it exits with 1 and "not found". | 1.5.29: 2 and 2 | Deletes by the main id only. |

Not measured at all: which processes count as background commands after a turn, whether `agy` runs the second command in `/plan /goal x`, and a request that arrives after the turn ended.

---

## 4. MCP `2026-07-28` + Legacy `initialize` Stdio Handshake

*References:* [MCP Specification `2026-07-28` (`modelcontextprotocol.io/specification/2026-07-28`)](https://modelcontextprotocol.io/specification/2026-07-28) and its [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md), [MCP `2025-11-25`](https://modelcontextprotocol.io/specification/2025-11-25), [Claude Code MCP docs (`code.claude.com/docs/en/mcp`)](https://code.claude.com/docs/en/mcp), `anthropics/claude-code#97391`, `anthropics/claude-code#96183`, `openai/codex#25416`.

### 4.1 Why Both Handshakes

MCP `2026-07-28` replaced `initialize` with `server/discover` and per-request `_meta`. Two open Claude Code issues (as of 2026-12-11) make it necessary to answer both:

- **`anthropics/claude-code#97391`:** Claude Code sends a `server/discover` probe before `initialize`. The trigger of the bug is the **text** of the error reply: a message that names `2026-07-28` makes Claude Code treat the server as a modern one, and `tools/list` then hangs. A plain `-32601` "Method not found" works. Rules: answer `server/discover` with a result, and never put a protocol revision in an error message.
- **`anthropics/claude-code#96183`:** Claude Code can send `initialize` *after* a successful `server/discover` on the same stream. A server that then rejects `initialize` with `-32022` breaks the start.

**Binding rule:** `scripts/mcp-server.mjs` MUST implement **both** `server/discover` and `initialize` (plus `notifications/initialized`) on the same connection — **never** refuse `initialize` after serving `server/discover`, and **never** require `initialize` before `tools/list` / `tools/call`.

### 4.2 Exact Verified Wire Payloads

#### 1. `server/discover` (`2026-07-28` `DiscoverResult` — extends `CacheableResult`)
Incoming request `params._meta` may carry `io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientInfo`, and `io.modelcontextprotocol/clientCapabilities`. Respond with:
```json
{
  "jsonrpc": "2.0",
  "id": "discover-1",
  "result": {
    "resultType": "complete",
    "supportedVersions": [
      "2026-07-28",
      "2025-11-25",
      "2025-06-18",
      "2025-03-26",
      "2024-11-05"
    ],
    "capabilities": {
      "tools": {}
    },
    "_meta": {
      "io.modelcontextprotocol/serverInfo": {
        "name": "antigravity-bridge",
        "version": "<package-version>"
      }
    },
    "instructions": "Bridge to local Antigravity CLI (agy) via 4 tools: run, reply, cancel, status. Every run/reply returns in <=110s.",
    "ttlMs": 3600000,
    "cacheScope": "private"
  }
}
```
*Field notes:*
- The version array key is **`supportedVersions`** (not `protocolVersions`).
- Server identity lives under **`_meta["io.modelcontextprotocol/serverInfo"]`**. The specification says SHOULD.
- **`resultType`** is required on every result. **`ttlMs`** (integer `>= 0`) and **`cacheScope`** (`"public" | "private"`) are required on `server/discover` and `tools/list` (`SEP-2549`), not on `tools/call`. Use `"private"`.
- **Unsupported version:** if `params._meta["io.modelcontextprotocol/protocolVersion"]` on `server/discover`, `tools/list` or `tools/call` is not in `supportedVersions`, answer with JSON-RPC error `-32022`, message `"Unsupported protocol version"` and `data: { supported: [...], requested }`. `initialize` never gets `-32022`; it negotiates.

#### 2. Legacy `initialize` (`InitializeResult`) & `notifications/initialized`
Accept legacy `initialize` whether sent first (Codex, Grok Build, Gemini CLI, OpenCode, Hermes, legacy Claude Code: inferred from the protocol versions they support, not checked) or after `server/discover` (`#96183`). Echo the client's `protocolVersion` if it is in `supportedVersions`, otherwise negotiate `"2025-11-25"`:
```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-11-25",
    "capabilities": {
      "tools": {}
    },
    "serverInfo": {
      "name": "antigravity-bridge",
      "version": "<package-version>"
    },
    "instructions": "Bridge to local Antigravity CLI (agy) via 4 tools: run, reply, cancel, status. Every run/reply returns in <=110s."
  }
}
```
Accept `notifications/initialized` as a silent no-op (notifications MUST NOT receive a JSON-RPC response).

#### 3. `tools/list` (`ListToolsResult` — extends `PaginatedResult` + `CacheableResult`)
```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "resultType": "complete",
    "ttlMs": 3600000,
    "cacheScope": "private",
    "tools": [
      {
        "name": "run",
        "description": "...",
        "inputSchema": {
          "type": "object",
          "properties": {},
          "additionalProperties": false
        }
      }
    ]
  }
}
```
- Return the **4 tools** (`run`, `reply`, `cancel`, `status`) in **deterministic order** (per `2026-07-28` `server/tools` caching/prompt-cache guidance).
- `inputSchema` conforms to JSON Schema 2020-12 (the `2026-07-28` default when `$schema` is omitted).

#### 4. `tools/call` (`CallToolResult`)
```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "resultType": "complete",
    "content": [
      { "type": "text", "text": "{\"status\":\"idle\",...}" }
    ],
    "isError": false
  }
}
```
- **Every** `tools/call` response MUST include `"resultType": "complete"` and the JSON payload once, as `text` in `content`. Do **not** send `structuredContent`: it doubles every result.
- Tool/daemon operational errors (exhausted quota, invalid `thought_level`, write conflict, workflow gate) MUST return `resultType: "complete"` with **`isError: true`** so the outer LLM can read and self-correct — reserve JSON-RPC errors (`-32601` unknown method, `-32602` invalid params/unknown tool) for protocol errors.
- **Time:** `run` and `reply` return in at most **110 s** (default `90 s`), counted from when the MCP server receives the call. Claude Code moves an MCP call to the background after two minutes, and `Esc` then no longer stops it (Claude Code MCP docs). Non-interactive `claude -p` does not move calls to the background unless `CLAUDE_AUTO_BACKGROUND_TASKS=1`. A call of 90 s returned normally in Codex CLI 0.171, and calls of 90 s and 110 s in Grok Build 2.0.21 (2026-12-14 and 2026-12-16).
- **Size (Claude Code MCP docs):** text over 50,000 characters is saved to a file and the model gets only the path, unless the tool's `tools/list` entry sets `_meta["anthropic/maxResultSizeChars"]`. The same happens above `MAX_MCP_OUTPUT_TOKENS` (default 25,000 tokens; a warning appears at 10,000). `isError: true` text over about 11,000 characters keeps only its first and last 5,000. So a result is at most **45,000 bytes**, and an error stays under 11,000 characters.

#### 5. `ping`, `notifications/cancelled`, and Optional `notifications/progress`
- **`ping`:** removed in `2026-07-28`, kept for older clients only. Answer `{ "resultType": "complete" }`; a result of the older versions may carry extra keys.
- **`notifications/cancelled`:** `{ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": <id>, "reason"?: "..." } }`. For a `run` or `reply` that has not returned, send the daemon `cancel` with the call's `call_id` on the same socket connection. No `session_id` is needed. For any other tool, only stop waiting; no session is cancelled. Send no response, neither for the notification nor for the cancelled request.
- **`notifications/progress` (optional):** Emit `{ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progressToken", "progress", "total"?, "message"? } }` **only** when the caller supplied `params._meta?.progressToken`, with strictly monotonic `progress`.

#### 6. Explicitly Excluded MCP Features
Do **not** implement MCP Elicitation (`resultType: "input_required"` / `elicitation/create` — routes straight to human host UI, bypassing the outer LLM), MCP Sampling (deprecated by `SEP-2577`), MCP Tasks (`io.modelcontextprotocol/tasks`, `SEP-2663`), Streamable HTTP, MCP Apps, or A2A.

### 4.3 Stdio Transport Hygiene & Lifecycle (`basic/transports`)

- **UTF-8 NDJSON:** One JSON-RPC message per line, separated by `\n` only (Section 1.1). Echo exact `id` type (`string` or `number`).
- **Strict stdout purity:** `process.stdout` MUST contain **ONLY** valid MCP JSON-RPC frames. Write all diagnostics, warnings, and errors exclusively to `process.stderr`. Never call `console.log()` in any module reachable from the MCP server.
- **Shutdown without ending sessions:** Claude Code stops stdio MCP servers when its session ends, with signals or by closing `stdin`, as the MCP specification describes the shutdown of a stdio server (not checked in Claude Code itself). (The timings we once wrote down, `SIGTERM` after 100 ms and `SIGKILL` after 400 ms, have no source and are not checked.) On the end of `stdin`, `SIGINT`, or `SIGTERM`, the MCP server finishes cancels that are already on their way, closes its sockets and exits `0`. It MUST **never** shut down the daemon or end a session that the client did not cancel.
- **Codex and Unix sockets (`openai/codex#25416`, open):** the issue reports that configured Unix-socket allowlists do not reach the macOS Seatbelt policy, so sandboxed shell commands may not be able to open the daemon socket. This is not measured here. Codex therefore uses the bridge through the stdio MCP server. That this server itself runs outside the sandbox must be confirmed in real Codex.

---

## 5. `agentskills.io` & Multi-Harness Manifest Layout and Naming Conventions

*References:* [Agent Skills Specification (`agentskills.io/specification`)](https://agentskills.io/specification), [Claude Code Plugins Reference (`code.claude.com/docs/en/plugins-reference`)](https://code.claude.com/docs/en/plugins-reference), [Cursor, now Grok Build, Plugins Reference (`cursor.com/docs/reference/plugins`, which redirects to `docs.grok.com/build/agents-window/reference/plugins`)](https://cursor.com/docs/reference/plugins), [OpenAI Codex Plugins Docs (`developers.openai.com/codex/plugins`)](https://developers.openai.com/codex/plugins) & [Agent Plugins 1.0 (`agent-plugins.org/schemas/1.0.0/plugin.schema.json`)](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json), [Gemini CLI Extensions Docs (`geminicli.com/docs/extensions`)](https://geminicli.com/docs/extensions).

### 5.1 `agentskills.io` `SKILL.md` Standard

- **Directory structure:** `<skill-name>/SKILL.md` (required) plus optional `scripts/`, `references/`, `assets/`.
- **Portable YAML frontmatter:**
  ```yaml
  ---
  name: antigravity
  description: "Delegate coding, review, critique, and research turns to local Google Antigravity CLI (agy) with hybrid permission and question control."
  license: MIT
  compatibility: "macOS, Node >= 22, official agy >= 1.5.28"
  metadata:
    author: nikasamadalashvili
  ---
  ```
- **Normative constraints (`agentskills.io`):**
  - `name`: required, `1..64` chars, `[a-z0-9-]`, no leading/trailing `-`, MUST match parent folder name (`antigravity`).
  - `description`: required, `1..1024` chars, non-empty, describes *what* it does and *when* to trigger (progressive disclosure; about 30 to 50 tokens at rest is an estimate). Quote any YAML scalar containing `: ` so strict parsers (`claude plugin validate --strict`) pass.
  - `compatibility`: optional, `<= 500` chars.
  - `metadata`: optional flat `string -> string` map.
- **Portability bans inside canonical `SKILL.md`:**
  - **No** `disable-model-invocation: true` (autonomous AND manual invocation must work).
  - **No** Claude-proprietary frontmatter (`allowed-tools`, `user-invocable`, `hooks`, `model`) or body tokens (`$ARGUMENTS`, `AskUserQuestion` — refer generically to the outer harness's native user-prompt UI).
  - **No** hardcoded `agy` model IDs (instruct the outer agent to inspect available models via `status`).

### 5.2 Multi-Harness Manifest Rules (All Thin, Declarative, Zero Hooks)

Every harness manifest is a **declarative wrapper only** — zero business logic, **zero `SessionEnd` or lifecycle-kill hooks**, and all versioned manifests registered in `scripts/bump-version.mjs`:

| Harness | Manifest Path(s) | Key Verified Schema Rules |
|---|---|---|
| **Claude Code** | `.claude-plugin/marketplace.json`<br>`plugins/antigravity/.claude-plugin/plugin.json`<br>`plugins/antigravity/.mcp.json` | Only `plugin.json` inside `.claude-plugin/`; `skills/`, `scripts/`, `.mcp.json` sit at `plugins/antigravity/` root. **Zero `hooks/` directory.** `.mcp.json` uses `"command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/..."]`. Must pass `claude plugin validate --strict .` and `claude plugin validate --strict plugins/antigravity` (warnings are fatal; no unknown keys; valid YAML frontmatter; no reserved Anthropic names). |
| **Grok Build** | `.cursor-plugin/plugin.json`<br>`.cursor-plugin/mcp.json` | Only `name` is required (lowercase kebab-case). We also set `version`, `description`, `author: { name }`, `repository`, `license`, `skills` and `mcpServers`. Do not set `displayName`: it is not a documented key. Paths are relative with no `..`. `mcpServers` points to `./.cursor-plugin/mcp.json`, whose `args` use `${CURSOR_PLUGIN_ROOT}/plugins/antigravity/scripts/mcp-server.mjs`. Zero hooks. Grok Build took the place of Cursor and reads this format when it installs from the repository itself. From the marketplace, or from the plugins that Claude Code has installed, it uses the Claude files (measured with 2.0.21, 2026-12-16). `Ctrl+C` stops a call, `Esc` does not. |
| **OpenAI Codex** | `.codex-plugin/plugin.json` *(compatibility format; a root `plugin.json` is the newer form)*<br>`.mcp.json` | Only `plugin.json` inside `.codex-plugin/`. `name`, `version`, `description`, `"skills": "./..."`, `"mcpServers": "./.mcp.json"`. Paths start with `./`. `.mcp.json` sets `"cwd": "."` next to its relative `args`: Codex joins a relative `cwd` to the plugin folder and does not change `args` (`openai/codex` commit `69b1622a`, `codex-rs/codex-mcp/src/plugin_config.rs:325-333`). Document the Codex MCP setup (`codex mcp add` / `~/.codex/config.toml`) in `doctor` and `README.md`. **`codex plugin add` does not use these root files** (measured with Codex CLI 0.171, 2026-12-14): it installs `plugins/antigravity` from `.claude-plugin/marketplace.json` and reads `plugins/antigravity/.codex-plugin/plugin.json`, whose `mcpServers` is `./.codex-plugin/mcp.json` with `"args": ["./scripts/mcp-server.mjs"]` and `"cwd": "."`. Codex expands no variables, so the Claude `.mcp.json` (`${CLAUDE_PLUGIN_ROOT}`) cannot start there. |
| **Gemini CLI** (untested) | `gemini-extension.json` | Root manifest with `name`, `version`, `description`, and `mcpServers` using `${extensionPath}` (`"args": ["${extensionPath}/..."]`, `"cwd": "${extensionPath}"`). Skills in `<extension-root>/skills/` are exposed. The extension docs say that Gemini CLI was replaced by Antigravity CLI on June 18th, 2026. |
| **OpenCode & Hermes** (untested) | *(No proprietary manifest needed)* | OpenCode reads `.agents/skills/` + MCP config natively; Hermes Agent reads `agentskills.io` `SKILL.md` (`~/.hermes/skills/`) + `~/.hermes/config.yaml` stdio MCP config. Read on their websites on 2026-12-10 (`2026-12-10-track1-cross-harness.md`), not run. |

### 5.3 Canonical `.agents/skills/` Sharing Without Drift

- **Native `.agents/skills/` readers:** Codex CLI, Cursor (now Grok Build) and OpenCode scan `.agents/skills/<name>/SKILL.md` natively (their documentation, read on 2026-12-10, `2026-12-10-track1-cross-harness.md`; not run) (and `npx skills` / `skills.sh` distributes from it).
- **Claude Code cache boundary:** Because Claude Code rejects symlinks escaping `plugins/antigravity/` (Section 1.6), `plugins/antigravity/skills/antigravity/SKILL.md` **MUST** be a real file inside `plugins/antigravity/`.
- **Single-source-of-truth rule (locked concretely in `docs/contracts.md`):** Keep `plugins/antigravity/skills/antigravity/SKILL.md` as the real canonical file (guaranteeing Claude plugin cache self-containment), and expose `.agents/skills/antigravity` (plus any top-level `skills/` needed by Gemini/Grok Build/Codex) either via inward relative symlinks into `plugins/antigravity/skills/antigravity` (where the harness permits) OR synced copies verified byte-identical by a unit test in `npm test` — never allow unverified manual copies to drift.

### 5.4 Naming & Casing Conventions

| Boundary | Casing | Examples |
|---|---|---|
| Outer RPC verbs, CLI JSON payloads, MCP tool names & params, disk state (`state.json`, `events.ndjson`) | **`snake_case`** | `run`, `reply`, `cancel`, `status`, `session_id`, `thought_level`, `pending_requests`, `allow_heavy_workflow`, `system_prompt_append`, `embedded_context`, `skills_query`, `denied_turn_ended`, `conversation_id`, `end_reason` |
| Wire ACP & MCP JSON-RPC payloads | **`camelCase`** *(spec-mandated)* | `sessionId`, `toolCallId`, `optionId`, `configOptions`, `resultType`, `supportedVersions`, `ttlMs`, `cacheScope`, `inputSchema`, `progressToken`, `requestId` |
| Files, directories, plugin/skill IDs, CLI flags | **`kebab-case`** | `agy-bridge`, `acp-permissions.mjs`, `session-state.mjs`, `--allow-heavy-workflow` |
| JavaScript identifiers | `camelCase` / `PascalCase` / `UPPER_SNAKE_CASE` | `resolveSocketPath`, `DescendantTracker`, `MAX_WAIT_SECONDS` |

---

## 6. Conformance Audit Checklist (Task 6.1 Gate)

The Task 6.1 auditor, who did not write the code, verifies every item below before final sign-off:

1. **Zero deps & Node 22/24 ESM:** `package.json` has zero runtime `dependencies`, `"type": "module"`, `"engines": { "node": ">=22" }`, executable `"bin"` with `#!/usr/bin/env node`; 100% of core imports use `node:`; no CJS globals.
2. **Framing:** No `node:readline` import in `plugins/antigravity/` or `tests/fake-acp.mjs`; every ACP, MCP and socket stream uses `createLineSplitter`; every line written uses `toJsonLine`; a prompt and an answer with U+2028 and U+2029 arrive unchanged.
3. **Self-contained plugin tree:** Zero imports or symlinks that leave `plugins/antigravity/`; `plugins/antigravity/.mcp.json` uses `${CLAUDE_PLUGIN_ROOT}`; zero `hooks/` directory or `SessionEnd` hooks anywhere.
4. **Safe process & file handling:** Zero `exec`/`execSync`/`shell: true`; the daemon runs `agy` and `git` only asynchronously; `GEMINI_API_KEY` & `GOOGLE_API_KEY` are removed from what clients send and from every `agy` start; the caller's environment is in no file and no log; `--sandbox` & `--dangerously-skip-permissions` omitted; `auto` mode never selected; atomic `tmp`+`rename` writes (`0600`), `O_EXCL` lockfiles with inode-checked stale recovery, PID+UTC-`lstart` liveness checks; no `leases/` folder.
5. **Darwin `confstr` socket hygiene:** Socket base resolved via `/usr/bin/getconf DARWIN_USER_TEMP_DIR` (not `TMPDIR`), `< 104`-byte assertion enforced, `0700` dir / `0600` socket verified, zero durable state in the temp dir; the daemon listens again if the socket file disappears while it is busy.
6. **Daemon versions:** `_ping` before every call; restart only for a newer client and only when the daemon is not busy; `DAEMON_VERSION_MISMATCH`, `STATE_DIR_MISMATCH` and `DAEMON_STOPPING` as written in Section 2.5; every client call has a response limit.
7. **ACP and `agy`:** Minimum version 1.5.28; version 1 only, checked after `initialize`; every ACP request except `session/prompt` has a time limit; string RPC IDs preserved; permission parsing only in `lib/acp-permissions.mjs`, with dynamic `option.kind` matching and unknown shapes passed on raw; questions support `oneOf`, `items.anyOf`, `<q>_other` mutual exclusion, and safe `decline`; after a deny the real status is reported, with zero hidden retry; a refused steer leaves the turn unchanged; `session/cancel` flushed before the `cancelled` reply; `session/resume` sends `additionalDirectories` and is followed by `model`, `thought_level`, `mode`; `_meta.antigravity.systemPrompt.append` strictly opt-in.
8. **MCP:** Both `server/discover` (with `resultType`, `supportedVersions`, `_meta["io.modelcontextprotocol/serverInfo"]`, `ttlMs`, `cacheScope`) and `initialize` succeed on the same connection; no error message names a protocol revision; `tools/list` returns the 4 tools in fixed order with `resultType`, `ttlMs`, `cacheScope`; `tools/call` returns `resultType: "complete"`, the JSON once in `content`, no `structuredContent`, and `isError: true` on tool errors; results are at most 45,000 bytes; `run` and `reply` return within 110 s of receipt; `notifications/cancelled` cancels a `run` or `reply` by `call_id` and cancels nothing for `status`; zero non-JSON-RPC writes on `stdout`; the end of `stdin` and signals exit cleanly without ending sessions.
9. **Claims:** Every "measured" in docs, code comments and the skill names an `agy` version and a run count, and matches Section 3.5.
10. **Manifests, skill & CI gates:** Portable `SKILL.md` has no `disable-model-invocation: true`, no Claude-only fields, no hardcoded model IDs; the Codex and Grok Build MCP files match DECISIONS 3.15; all versioned manifests synced in `scripts/bump-version.mjs`; `npm test` (0 real `agy` calls), `npm run check-version`, `claude plugin validate --strict .`, and `claude plugin validate --strict plugins/antigravity` all pass.
