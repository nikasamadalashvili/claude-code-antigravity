# Differences from the Grok plugin

[Back to the README](../README.md)

This plugin is modelled on xAI's [grok-build-plugin-cc](https://github.com/xai-org/grok-build-plugin-cc). Where agy differs from Grok, agy's documented behaviour wins.

| Area | grok-build-plugin-cc | This plugin |
|---|---|---|
| Commands | check, review, critique, delegate, import, runs, show, stop | The same eight, plus `usage` (quota and models) and `conversations` (this repo's agy conversations) |
| Command format | `commands/*.md` | Skills (`skills/<name>/SKILL.md` with `disable-model-invocation: true`), the current format |
| Delegate subagent | `grok-delegate`, which Claude may start on its own ("Proactively use") | None. `/antigravity:delegate` calls the bridge itself. Claude Code has no setting that stops Claude from starting a plugin subagent by itself, and this plugin sends code to Google and spends your quota, so it ships no subagent. Write mode is a fixed rule: `--write` unless you pass `--read-only` |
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
