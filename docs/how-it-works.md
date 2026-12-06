# How it works

[Back to the README](../README.md)

```mermaid
flowchart TD
    A["/antigravity:review or :delegate"] --> B["bridge starts a detached worker<br/>prints the run id and stop command"]
    B --> C["worker checks agy version, quota,<br/>workspace config; takes a snapshot"]
    C --> D["agy starts with generated --settings<br/>and sends init before reading stdin"]
    D --> E{"permissions agy applied<br/>match the profile?"}
    E -- no --> F["run fails<br/>the prompt is never sent"]
    E -- yes --> G["prompt goes to agy on stdin"]
    G --> H["agy events become a run model"]
    H --> I["change check, leftover processes stopped,<br/>status: completed, partial, blocked, failed, timed-out or cancelled"]
```

- The bridge is a plain Node CLI: `node plugins/antigravity/scripts/antigravity-bridge.mjs <command> [--json]`. It has no dependencies and works from any harness.
- agy runs through its print transport: `agy --input-format stream-json --output-format stream-json`, one process per turn, with the prompt on stdin (never in argv).
- **Read-only profile** (review, critique, import, delegate without `--write`): default mode pinned with `"agentMode": ""`, `--sandbox`, `--disable-slash-commands`, `toolPermission: request-review`, and deny rules `write_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`.
- **Write profile** (delegate `--write`): `--mode accept-edits --sandbox`, `toolPermission: proceed-in-sandbox`. Edits inside the workspace and sandboxed commands run; commands outside the sandbox are denied. Writes to `<repo>/.git` are denied, and so are destructive commands (`git push`, `git reset`, `git checkout`, `git switch`, `git restore`, `git stash`, `git clean`, `rm -r`, `rm -rf`, `rm -fr`, `find … -delete`). Command rules match word by word, so variants such as `git -C . reset` can slip through; the snapshot below is the real protection.
- **Your saved agy settings.** `--settings` replaces each permission list it names. So the bridge passes its own `allow` list (your saved allow rules do not apply to its runs), never passes `ask` (your saved ask rules stay, and can only make a run stricter), and passes a `deny` list that holds its rules plus every deny rule saved in `~/.gemini/antigravity-cli/settings.json`. The file is read, never changed.
- **Start-up check.** agy prints its `init` event before it reads stdin. The worker then reads the effective-settings line from agy's log and compares the allow and deny lists, the tool permission and the agent mode with what it asked for. On any difference the prompt is never sent and the run fails. If agy stops logging that line (a newer agy), the run goes ahead with a "could not be verified" warning.
- **Project permission grants.** agy can store per-project grants. If agy's log reports any for the run's project, the run refuses to start; `--accept-saved-allows` runs anyway with a warning.
- **Workspace agy config.** agy runs hooks, MCP servers and plugins from a repository's customization folders, and `--settings` cannot turn them off. So a run refuses to start when the workspace, an `--add-dir` root or a parent folder up to your home folder has any of these, and names them: `hooks.json`, `mcp_config.json`, `plugins.json`, `agents.json` or any folder under `plugins/`, inside `.agents/`, `.agent/`, `_agents/` or `_agent/`; a custom agent that declares hooks, MCP servers, plugins or agents; or a personal customization folder named in `.gemini/config.json`. A link pointing out of the checked folder, or a file it cannot read, also refuses. `--allow-workspace-config` runs anyway with a warning.
- **Change detection, read-only runs.** Before and after, the bridge records a hash of `git diff HEAD`, size, mtime, ctime and inode of every untracked and ignored file, and hashes of `.git/config`, `.git/hooks`, HEAD and the refs. A change caused by a write step or a command of agy's is shown as a **read-only breach**. Other changes are listed as "tree changed during run, cause unknown" (usually you or Claude editing at the same time). Ignored directories with more than 10,000 files (`node_modules` and similar) are skipped and listed as "not checked".
- **Snapshot, write runs.** Before a write run the bridge stores `git stash create` under `refs/antigravity/<run-id>`, a tarball of untracked files (refused above 100 MB, naming the largest files), and the state of `.git/config`, `.git/hooks`, HEAD and the refs. `show` prints the restore commands. **Ignored files are not protected.** After the run, any change to git internals other than HEAD moving forward gives a "git internals changed" warning. The newest 20 `refs/antigravity/*` refs per repository are kept.
- **Statuses.** The worker's own stop decides first (`cancelled`, `timed-out`). Then a failed agy turn is `failed`, and so is a read-only run that changed files (a read-only breach; the bridge exits 1); an empty answer with a denial is `blocked`; any other denial is `partial`, except that review, critique and import list denials of the read-only policy under "blocked by read-only policy" without changing the status; anything else is `completed`. Unknown agy event types are counted and reported as a warning.
- **Leftover processes.** agy runs each command in its own process group, so killing agy's group misses them. The worker records agy's process tree while it runs and, after agy exits for any reason, stops every recorded process still alive. The result says how many it stopped. The worker also saves that list to the run folder, so if the worker itself dies, `runs`, `show`, `stop` and session end still stop what agy left behind.
- **Subscription only.** agy is started without `GEMINI_API_KEY` or `GOOGLE_API_KEY` in its environment, so plugin runs never bill a Gemini API key. If your saved agy settings select the API-key provider, runs fail at startup instead.
- **One run per agy process, many runs per repo.** There is no lock: concurrent write runs in one checkout can mix edits and undo each other. Use separate worktrees for parallel write work.

## State

Run records, logs and agy's per-run log live in `$XDG_STATE_HOME/antigravity-bridge` (default `~/.local/state/antigravity-bridge`), per repository. Override with `--state-dir` or `ANTIGRAVITY_BRIDGE_STATE`. Each new run deletes finished runs beyond the newest 50 in that repository, including their logs, prompts (which hold your diffs) and write-run tarballs; active runs are never deleted. Uninstalling the plugin leaves this folder; delete it by hand if you want the history gone:

```bash
rm -rf ~/.local/state/antigravity-bridge
```
