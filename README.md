<img src="plugins/antigravity/assets/icon.png" alt="" width="88" align="right">

# antigravity for Claude Code

**An unofficial Claude Code plugin that hands code review and coding tasks to Google's Antigravity CLI (`agy`, Gemini models), on your own Antigravity subscription.**

[![CI](https://github.com/nikasamadalashvili/claude-code-antigravity/actions/workflows/ci.yml/badge.svg)](https://github.com/nikasamadalashvili/claude-code-antigravity/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/nikasamadalashvili/claude-code-antigravity)](https://github.com/nikasamadalashvili/claude-code-antigravity/releases)
[![Licence: MIT + Apache-2.0](https://img.shields.io/badge/licence-MIT%20%2B%20Apache--2.0-blue)](#credits-and-licence)

> [!NOTE]
> This project is not affiliated with, endorsed by, or supported by Google or Anthropic.

- **A second opinion from another model family.** Gemini reviews Claude's work on quota you already pay for. No API key.
- **Honest results.** agy says `SUCCESS` even when it was blocked from acting. Every run here ends `completed`, `partial`, `blocked`, `failed`, `timed-out` or `cancelled`, and says why.
- **Read-only that is enforced.** Reviews run with deny rules, a check of the permissions agy actually applied, and a before-and-after check of your files.

<img src="docs/demo/demo.gif" alt="Terminal demo: a review of a three-line diff finds an unguarded division by zero in calc.py, with a verdict, a finding and next steps" width="760">

<sub>The bridge behind <code>/antigravity:review</code>, run in a terminal. The agy output is a replay of a real agy 1.5.25 review, so recording it spent no quota. Re-record with <code>vhs docs/demo/demo.tape</code>.</sub>

## Install

You need macOS or Linux, Node 22 or newer, and the [Antigravity CLI](https://antigravity.google/docs/install) 1.5.24 or newer, signed in (run `agy` once in a terminal).

In Claude Code:

```
/plugin marketplace add nikasamadalashvili/claude-code-antigravity
/plugin install antigravity@antigravity-plugin-cc
/antigravity:check
```

`check` should say READY. It spends no quota.

## Quick start

| Type in Claude Code | What happens |
|---|---|
| `/antigravity:review` | Gemini reviews your uncommitted changes. |
| `/antigravity:critique the caching layer` | Gemini challenges the design, focused on what you name. |
| `/antigravity:delegate fix the failing test in calc.py` | agy works on the task in your repository and reports what it changed. |
| `/antigravity:delegate --background write tests for utils/` | The same, without waiting; you get a run id at once. |
| `/antigravity:runs` | Lists runs; then `/antigravity:show <id>` or `/antigravity:stop <id>`. |

## Commands

| Command | What it does |
|---|---|
| `/antigravity:check` | Checks that Node, agy, sign-in, quota and the plugin's state folder are ready. |
| `/antigravity:review` | Read-only review of your changes or a branch diff: verdict, findings, next steps. |
| `/antigravity:critique` | Read-only challenge of the approach and design. Takes focus text. |
| `/antigravity:delegate` | Hands a task to agy. It may edit files unless you pass `--read-only`. |
| `/antigravity:import` | Hands your current work to agy as a short brief you can continue in agy. |
| `/antigravity:runs` | Active and recent runs in this repository. |
| `/antigravity:show` | The full result of a run, including changed files and how to undo them. |
| `/antigravity:stop` | Stops a run and anything agy started. |
| `/antigravity:usage` | Quota left and the models you can use. |
| `/antigravity:conversations` | agy conversations started here, and how to resume them. |

Flags such as `--background`, `--model`, `--effort`, `--add-dir` and `--allow-net` are in [docs/commands.md](docs/commands.md).

> [!WARNING]
> Every run that sends a prompt spends your Google AI Pro quota. A small turn costs 10-25K tokens, about 0.4% of the weekly Gemini limit. Pressing Esc while Claude waits does **not** stop a run: use `/antigravity:stop <run-id>`.

## How it works

```mermaid
flowchart LR
    A["slash command"] --> B["detached worker"]
    B --> C["agy starts with<br/>generated settings"]
    C --> D{"applied permissions<br/>match?"}
    D -- no --> E["fails, prompt<br/>never sent"]
    D -- yes --> F["prompt sent"]
    F --> G["status, changed files,<br/>leftover processes stopped"]
```

The plugin runs agy in print mode, one process per turn, with the prompt on stdin. Review, critique and import use a read-only profile; `delegate` uses a write profile that allows edits in your repository and sandboxed commands, and takes a git snapshot first so you can undo; with `--read-only` it uses the read-only profile. A read-only run that changes files fails. Details: [docs/how-it-works.md](docs/how-it-works.md).

## Documentation

- [How it works](docs/how-it-works.md): permission profiles, the start-up check, change detection, statuses and the state folder.
- [Commands and flags](docs/commands.md): every flag, waiting and stopping, quota.
- [Known limits](docs/limits.md): platforms, sandboxed git, tools the rules cannot cover, running inside Claude Code's sandbox.
- [Differences from the Grok plugin](docs/grok-differences.md): what changed from xAI's grok-build-plugin-cc and why.

## Development

```bash
npm test
```

The tests use a fake agy that replays recorded agy 1.5.25 transcripts; they never call the real agy. Live tests spend real quota and run only when asked, never in CI:

```bash
AGY_LIVE=1 node --test 'tests/live/*.test.mjs'
```

`npm run bump-version -- <version>` keeps the three manifests in sync; `npm run check-version` fails when they disagree.

## Credits and licence

Modelled on xAI's [grok-build-plugin-cc](https://github.com/xai-org/grok-build-plugin-cc). Original code is MIT ([LICENSE](LICENSE)). Files adapted from grok-build-plugin-cc keep their Apache-2.0 notice and a "modified" note; see [LICENSE-APACHE](LICENSE-APACHE) and [NOTICE](NOTICE), which lists every adapted file.
