# antigravity: Antigravity CLI for Claude Code

An unofficial Claude Code plugin that lets Claude hand review, critique and coding work to Google's Antigravity CLI (`agy`), on your own signed-in Antigravity subscription. It is modelled on xAI's [grok-build-plugin-cc](https://github.com/xai-org/grok-build-plugin-cc).

This project is not affiliated with, endorsed by, or supported by Google.

What it adds over calling `agy -p` yourself:

- **Honest results.** agy reports `SUCCESS` and exits 0 even when it was blocked from acting. Every run here ends as `completed`, `partial`, `blocked`, `failed`, `timed-out` or `cancelled`, with the reasons and the denied actions listed.
- **Read-only that is enforced.** Review, critique and import run with deny rules for writes, commands, URLs and MCP. The bridge checks the permission setup agy actually applied before it sends the prompt, and compares the workspace before and after the run.
- **Runs that survive and can be stopped.** Every run executes in a detached worker with a 30-minute limit. Stop and timeout end agy and anything it started.

## Requirements

- macOS or Linux. Windows is not supported in v1: stop and timeout rely on POSIX process groups.
- Node.js 22 or newer.
- The Antigravity CLI, version 1.5.24 or newer (tested with 1.5.25), signed in. Run `agy` once in a terminal to sign in.
- A git repository to work in.

Live runs were verified on macOS. Linux is covered in CI with a fake `agy` only.

## Install

From GitHub:

```
/plugin marketplace add nikasamadalashvili/antigravity-plugin-cc
/plugin install antigravity@antigravity-plugin-cc
```

From a local clone, for one session only:

```bash
claude --plugin-dir /path/to/antigravity-plugin-cc/plugins/antigravity
```

Then run `/antigravity:check`.

## Quota

Every run that sends a prompt spends your Google AI Pro quota. A tiny turn costs 10-25K tokens, about 0.4 points of the weekly Gemini limit on a Google AI Pro account (measured). `check`, `usage`, `runs`, `show`, `stop` and `conversations` spend nothing.

- Before each run the worker reads `agy usage --json` (cached for 5 minutes). If the quota group for the run's model is at zero, the run ends `failed` with the reset time and agy never starts.
- Runs set `useG1Credits: false`, so they never spend paid AI credits once quota runs out.

## Commands

| Command | What it does |
|---|---|
| `/antigravity:check` | Checks Node, the platform, the agy version, sign-in, quota, models, and that the bridge can write its state. Warns when your global git config includes other files (see "Known limits"). Spends no quota. |
| `/antigravity:review` | Read-only review of the working tree or a branch diff. Output follows the Grok plugin's review schema (verdict, findings, next steps). Flags: `--base <ref>`, `--scope auto\|working-tree\|branch`. |
| `/antigravity:critique` | Same targets as review; challenges the approach and design. Takes optional focus text. |
| `/antigravity:delegate` | Hands an investigation or a fix to agy through the `agy-delegate` subagent. The subagent adds `--write` unless you ask for read-only work. `--resume [id]` continues an earlier conversation, `--fresh` starts a new one. `--allow-net <host>` lets sandboxed commands of a write run read that host. |
| `/antigravity:import` | Claude writes a short handoff brief (goal, decisions, files, open work; at most 32 KB). The bridge opens a read-only agy conversation with it and prints `cd <repo> && agy -r <id>`, so you can continue in agy. |
| `/antigravity:runs` | Active and recent runs for this repository (this Claude session's first). `--all` shows every run. |
| `/antigravity:show` | The stored result of a run: status, answer, denied actions, changed files, restore commands, warnings. |
| `/antigravity:stop` | Stops a run: SIGTERM to agy's process group, SIGKILL after 5 s, then stops any process agy left running. |
| `/antigravity:usage` | Quota left per group and the models your subscription offers. |
| `/antigravity:conversations` | agy conversations this plugin recorded for this repository, with agy's size and title, and how to resume each. |

Flags shared by review, critique, delegate and import:

- `--background`: start the run and return at once with its id.
- `--wait-seconds N`: how long a foreground command waits (default 540). When the wait ends the run keeps going; use `runs` and `show`.
- `--model <slug>` and `--effort low|medium|high|xhigh|max`: checked against `agy models`. An effort is accepted only if the model has a variant with that suffix (for example `gemini-4-neon-high`).
- `--add-dir <dir>`: give agy another git repository inside your home folder. It gets the same protection as the workspace.
- `--max-minutes N`: the wall-clock limit (default 30).
- `--allow-workspace-config` and `--accept-saved-allows`: override two safety refusals, described below. The skills never add them for you.

The first line of every run-starting command is the run id and the exact stop command (with `--json`, that line goes to stderr so stdout stays one JSON value). **Interrupting the wait (Esc, or Claude Code moving the command to the background) does not stop the run.** agy keeps running and spending quota until it finishes or you run `/antigravity:stop <run-id>`.

Runs belong to the Claude Code session that started them: when the session ends, its active runs are stopped. In headless `claude -p` the session ends as soon as the command returns, so a `--background` run started that way is stopped at once (before its prompt reaches agy, if it is quick). Use background runs from an interactive session, or call the bridge directly.

## How runs work

- The bridge is a plain Node CLI: `node plugins/antigravity/scripts/antigravity-bridge.mjs <command> [--json]`. It has no dependencies and works from any harness.
- agy runs through its print transport: `agy --input-format stream-json --output-format stream-json`, one process per turn, with the prompt on stdin (never in argv).
- **Read-only profile** (review, critique, import, delegate without `--write`): default mode pinned with `"agentMode": ""`, `--sandbox`, `--disable-slash-commands`, `toolPermission: request-review`, and deny rules `write_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`.
- **Write profile** (delegate `--write`): `--mode accept-edits --sandbox`, `toolPermission: proceed-in-sandbox`. Edits inside the workspace and sandboxed commands run; commands outside the sandbox are denied. Writes to `<repo>/.git` are denied, and so are destructive commands (`git push`, `git reset`, `git checkout`, `git switch`, `git restore`, `git stash`, `git clean`, `rm -r`, `rm -rf`, `rm -fr`, `find … -delete`). Command rules match word by word, so variants such as `git -C . reset` can slip through; the snapshot below is the real protection.
- **Your saved agy settings.** `--settings` replaces each permission list it names. So the bridge passes its own `allow` list (your saved allow rules do not apply to its runs), never passes `ask` (your saved ask rules stay, and can only make a run stricter), and passes a `deny` list that holds its rules plus every deny rule saved in `~/.gemini/antigravity-cli/settings.json`. The file is read, never changed.
- **Start-up check.** agy prints its `init` event before it reads stdin. The worker then reads the effective-settings line from agy's log and compares the allow and deny lists, the tool permission and the agent mode with what it asked for. On any difference the prompt is never sent and the run fails. If agy stops logging that line (a newer agy), the run goes ahead with a "could not be verified" warning.
- **Project permission grants.** agy can store per-project grants. If agy's log reports any for the run's project, the run refuses to start; `--accept-saved-allows` runs anyway with a warning.
- **Workspace agy config.** If the workspace or an `--add-dir` root contains `.agents/hooks.json` or `.agents/mcp_config.json`, the run refuses, because agy would run those hooks and MCP servers and `--settings` cannot turn them off. `--allow-workspace-config` runs anyway with a warning.
- **Change detection, read-only runs.** Before and after, the bridge records a hash of `git diff HEAD`, size, mtime, ctime and inode of every untracked and ignored file, and hashes of `.git/config`, `.git/hooks`, HEAD and the refs. A change caused by a write step or a command of agy's is shown as a **read-only breach**. Other changes are listed as "tree changed during run, cause unknown" (usually you or Claude editing at the same time). Ignored directories with more than 10,000 files (`node_modules` and similar) are skipped and listed as "not checked".
- **Snapshot, write runs.** Before a write run the bridge stores `git stash create` under `refs/antigravity/<run-id>`, a tarball of untracked files (refused above 100 MB, naming the largest files), and the state of `.git/config`, `.git/hooks`, HEAD and the refs. `show` prints the restore commands. **Ignored files are not protected.** After the run, any change to git internals other than HEAD moving forward gives a "git internals changed" warning. The newest 20 `refs/antigravity/*` refs per repository are kept.
- **Statuses.** The worker's own stop decides first (`cancelled`, `timed-out`). Then a failed agy turn is `failed`; an empty answer with a denial is `blocked`; any other denial is `partial`, except that review, critique and import list denials of the read-only policy under "blocked by read-only policy" without changing the status; anything else is `completed`. Unknown agy event types are counted and reported as a warning.
- **Leftover processes.** agy runs each command in its own process group, so killing agy's group misses them. The worker records agy's process tree while it runs and, after agy exits for any reason, stops every recorded process still alive. The result says how many it stopped.
- **One run per agy process, many runs per repo.** There is no lock: concurrent write runs in one checkout can mix edits and undo each other. Use separate worktrees for parallel write work.

## State

Run records, logs and agy's per-run log live in `$XDG_STATE_HOME/antigravity-bridge` (default `~/.local/state/antigravity-bridge`), per repository. Override with `--state-dir` or `ANTIGRAVITY_BRIDGE_STATE`. Uninstalling the plugin leaves this folder; delete it by hand if you want the history gone:

```bash
rm -rf ~/.local/state/antigravity-bridge
```

## Running outside Claude Code's sandbox

Claude Code's Bash sandbox is off by default. If you turned it on, the bridge cannot write its state folder or agy's settings folder, and agy cannot start its own sandbox inside it. The bridge then refuses with "seems to run inside a sandbox".

Let the bridge run outside the sandbox with `sandbox.excludedCommands` in your Claude Code settings. Entries use the same syntax as a `Bash(...)` permission rule and match the command as Claude runs it, for example:

```json
{ "sandbox": { "excludedCommands": ["node *antigravity-bridge.mjs *"] } }
```

Without that, Claude may retry the command with `dangerouslyDisableSandbox`, which asks you first in the default permission mode. Source: <https://code.claude.com/docs/en/sandboxing>.

## Known limits

- **Sandboxed git and global git includes.** agy's sandbox cannot read files outside the workspace, including files your global git config includes (for example `includeIf … path = ~/.config/git/work.inc`). git commands inside a write run then fail with "unable to access … Operation not permitted". `check` warns about this. The bridge does not change your git config.
- **Tools the read-only rules cannot cover.** agy's permission actions are `read_file`, `write_file`, `read_url`, `execute_url`, `command`, `unsandboxed` and `mcp`. Tools such as `search_web`, `generate_image`, `schedule`, `send_message` and `manage_inbox` have no permission action, so no deny rule reaches them. Whether `read_url(*)` gates `search_web` is not documented.
- **Your own agy hooks and MCP servers.** User-installed global and plugin-level agy hooks and MCP servers still run during read-only runs; only workspace ones are refused.
- **The sandbox can be missing.** On machines without agy's terminal sandbox, `proceed-in-sandbox` behaves like `request-review`. A write run then stops before the prompt with a message pointing to <https://antigravity.google/docs/sandbox>.
- **An aborted run still leaves an empty agy conversation.** agy creates the conversation before the bridge decides not to send the prompt.

## Differences from the Grok plugin

| Area | grok-build-plugin-cc | This plugin |
|---|---|---|
| Commands | check, review, critique, delegate, import, runs, show, stop | The same eight, plus `usage` (quota and models) and `conversations` (this repo's agy conversations) |
| Command format | `commands/*.md` | Skills (`skills/<name>/SKILL.md` with `disable-model-invocation: true`), the current format |
| Delegate subagent | Proactive: Claude may use it on its own | Manual only: used only when you ask for Antigravity, agy or Gemini, or run `/antigravity:delegate`, because it sends code to Google and spends your quota |
| Bridge delegate command | `run` with `--resume-last` / `--session-id` | `delegate` with `--resume-last` or `--resume <run-or-conversation-id>`; only conversations recorded for this repository |
| `import` | Converts the Claude session transcript into a resumable Grok session (`grok import`) | agy cannot import a Claude transcript (no such command or doc). Claude writes a brief instead; the bridge opens a read-only agy conversation with it |
| Permissions | `--permission-mode`, `--sandbox`, `--always-approve` passed to grok | Two fixed profiles built from generated `--settings`; `--dangerously-skip-permissions` is never passed |
| Result status | Trusts the CLI's result | Classifies `completed`, `partial`, `blocked`, `failed`, `timed-out`, `cancelled` from agy's events, denials and the worker's own stop record |
| Read-only checks | Plan mode | Deny rules, a start-up check of the settings agy applied, and before/after change detection |
| Write runs | No snapshot | Snapshot ref, untracked tarball, git-internals check, restore commands |
| Effort | `low`, `medium`, `high` | `low` to `max`, checked against `agy models` |
| Extra flags | `--cwd`, `--agent` | `--add-dir`, `--allow-net`, `--max-minutes`, `--wait-seconds`; agy has no `--cwd`, so runs start in the repository root |
| Process model | Foreground runs in process; background in a detached worker | Every run in a detached worker; the foreground command only waits for it |
| Time limit | None | 30 minutes per run (`--max-minutes`); agy's own `--print-timeout` is not used because it leaves commands running |
| Quota | Not checked | Checked before each run; `usage` command; paid credits off |
| State | `CLAUDE_PLUGIN_DATA` or a temp folder | `~/.local/state/antigravity-bridge`, which also works from other harnesses and survives uninstall |
| Hooks | SessionStart exports the session id, transcript path and plugin data folder; SessionEnd stops and deletes this session's jobs | SessionStart exports only the session id; SessionEnd asks this session's runs to stop and keeps their records |
| Platforms | macOS, Linux, Windows | macOS and Linux only |
| Node | 18.18 or newer | 22 or newer |

## Development

```bash
npm test
```

runs `node --test 'tests/*.test.mjs'`. The tests use a fake agy (`tests/fake-agy.mjs`) that replays transcripts recorded from agy 1.5.25 (`tests/fixtures/print/`), with paths and identity scrubbed. They never call the real agy.

Live tests spend real quota (three tiny turns) and run only when asked. They are never run in CI:

```bash
AGY_LIVE=1 node --test 'tests/live/*.test.mjs'
```

Versions in the three manifests are kept in sync with `npm run bump-version -- <version>`; `npm run check-version` fails when they disagree.

## Licence

Original code is MIT (`LICENSE`). Files adapted from xAI's grok-build-plugin-cc keep their Apache-2.0 notice and a "modified" note; the Apache licence is in `LICENSE-APACHE`, and `NOTICE` lists every adapted file.
