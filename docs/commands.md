# Commands and flags

[Back to the README](../README.md)

Every command also works from a terminal through the bridge: `node plugins/antigravity/scripts/antigravity-bridge.mjs <command> [--json]`.

## Commands

| Command | What it does |
|---|---|
| `/antigravity:check` | Checks Node, the platform, the agy version, sign-in, quota, models, and that the bridge can write its state. Warns when your global git config includes other files (see [Known limits](limits.md)). Spends no quota. |
| `/antigravity:review` | Read-only review of the working tree or a branch diff. Output follows the Grok plugin's review schema (verdict, findings, next steps). Flags: `--base <ref>`, `--scope auto\|working-tree\|branch`. |
| `/antigravity:critique` | Same targets as review; challenges the approach and design. Takes optional focus text. |
| `/antigravity:delegate` | Hands an investigation or a fix to agy. The run can edit files (`--write`) unless you pass `--read-only`; the command applies that rule itself, with no model deciding. `--resume [id]` continues an earlier conversation, `--fresh` starts a new one. `--allow-net <host>` lets sandboxed commands of a write run read that host. |
| `/antigravity:import` | Claude writes a short handoff brief (goal, decisions, files, open work; at most 32 KB). The bridge opens a read-only agy conversation with it and prints `cd <repo> && agy -r <id>`, so you can continue in agy. |
| `/antigravity:runs` | Active and recent runs for this repository (this Claude session's first). `--all` shows every run. |
| `/antigravity:show` | The stored result of a run: status, answer, denied actions, changed files, restore commands, warnings. |
| `/antigravity:stop` | Stops a run: SIGTERM to agy's process group, SIGKILL after 5 s, then stops any process agy left running. |
| `/antigravity:usage` | Quota left per group and the models your subscription offers. |
| `/antigravity:conversations` | agy conversations this plugin recorded for this repository, with agy's size and title, and how to resume each. |

## Flags shared by review, critique, delegate and import

- `--background`: start the run and return at once with its id.
- `--wait-seconds N`: how long a foreground command waits (default 540). When the wait ends the run keeps going; use `runs` and `show`.
- `--model <slug>` and `--effort low|medium|high|xhigh|max`: checked against `agy models`. An effort is accepted only if the model has a variant with that suffix (for example `gemini-4-neon-high`).
- `--add-dir <dir>`: give agy another git repository inside your home folder. It gets the same protection as the workspace.
- `--max-minutes N`: the wall-clock limit (default 30).
- `--allow-workspace-config` and `--accept-saved-allows`: override two safety refusals, described in [How it works](how-it-works.md). The skills never add them for you.

## Waiting, stopping and sessions

The first line of every run-starting command is the run id and the exact stop command (with `--json`, that line goes to stderr so stdout stays one JSON value). **Interrupting the wait (Esc, or Claude Code moving the command to the background) does not stop the run.** agy keeps running and spending quota until it finishes or you run `/antigravity:stop <run-id>`.

Runs belong to the Claude Code session that started them: when the session ends, its active runs are stopped. `/clear` and `/resume` do not count as an end: runs keep going. In headless `claude -p` the session ends as soon as the command returns, so a `--background` run started that way is stopped at once (before its prompt reaches agy, if it is quick). Use background runs from an interactive session, or call the bridge directly.

## Quota

Every run that sends a prompt spends your Google AI Pro quota. A tiny turn costs 10-25K tokens, about 0.4 points of the weekly Gemini limit on a Google AI Pro account (measured). `check`, `usage`, `runs`, `show`, `stop` and `conversations` spend nothing.

- Before each run the worker reads `agy usage --json` (cached for 5 minutes). If the quota group for the run's model is at zero, the run ends `failed` with the reset time and agy never starts.
- Runs set `useG1Credits: false`, so they never spend paid AI credits once quota runs out.

## Install from a local clone

For one session only:

```bash
claude --plugin-dir /path/to/claude-code-antigravity/plugins/antigravity
```
