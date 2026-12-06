# TODOS

## Bridge

### Windows support

**What:** Run the plugin on win32: stop and timeout through `taskkill /T /F` instead of POSIX process groups, and handle agy's missing sandbox on older Windows builds.

**Why:** agy runs on Windows, so some users will want the plugin there; v1 refuses win32.

**Context:** v1 refuses win32 because stop and timeout kill a POSIX process group and Windows cannot be tested on the build machine (eng review E2, 2026-12-06). The reference plugin's win32 handling is in `grok.mjs` (`detached` is off on win32). agy's sandbox is missing on Windows 10 and earlier Windows 11 builds, where `proceed-in-sandbox` behaves like `request-review` (agy docs, settings page). Start with the stop path and a Windows CI runner.

**Effort:** L
**Priority:** P3
**Depends on:** v1 shipped; a Windows machine to test on

### MCP front end for other harnesses

**What:** A small stdio MCP server whose tools call the bridge CLI's `--json` commands, so Cursor, Codex and other harnesses can use the plugin as built-in tools.

**Why:** The goal from office hours is a bridge usable "in another claude, cursor, harness or anywhere"; v1 ships the CLI only.

**Context:** The eng review compared a CLI with an MCP server as the main shape (2026-12-06). An MCP server dies with its host session, so it still needs the CLI's detached worker and state directory; it should wrap the CLI, not replace it.

**Effort:** M
**Priority:** P3
**Depends on:** v1 shipped

## Completed
