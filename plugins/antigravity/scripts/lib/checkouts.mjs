// SPDX-License-Identifier: MIT
//
// Which checkout a folder belongs to, and which sessions hold a checkout for
// writing. The lock is computed from the daemon's sessions and is never a file
// (docs/contracts.md §3.3).

import fs from "node:fs";
import process from "node:process";

import { createBridgeError } from "./errors.mjs";
import { formatCommandFailure, runCommandAsync } from "./process.mjs";
import { canonicalPath } from "./session-state.mjs";

const GIT_TIMEOUT_MS = 3_000;
// The second text is for a bare repository and for a folder inside `.git`.
const NO_WORK_TREE_RE = /not a git repository|must be run in a work tree/;

function invalidFolder(message, reason) {
  return createBridgeError("INVALID_PARAMS", message, { field: "cwd", reason });
}

/** No git at all, or the git of macOS without the command line tools. */
const isGitMissing = ({ error, stderr }) => error?.code === "ENOENT" || /^(xcrun: error|xcode-select):/.test(stderr);

// GIT_DIR, GIT_WORK_TREE and the like come from whoever started the daemon, and git would use them for every folder.
function gitEnv() {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"));
  return { ...Object.fromEntries(inherited), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
}

/**
 * The checkout of `cwd`: the top folder of its git working tree, or outside one
 * the folder itself. Each git worktree is its own checkout. Any other answer of
 * git is an error, because a guess would let two writers into one checkout.
 */
export async function resolveCanonicalCheckout(cwd, { runCmd = runCommandAsync } = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw invalidFolder("cwd must be a non-empty string", "Must be a non-empty string");
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw invalidFolder(`Not an existing folder: ${cwd}`, "Must be an existing folder");
  }
  const folder = canonicalPath(cwd);
  const result = await runCmd("git", ["rev-parse", "--show-toplevel"], {
    cwd: folder,
    timeoutMs: GIT_TIMEOUT_MS,
    env: gitEnv()
  });
  if (result.status === 0) return { checkoutRoot: canonicalPath(result.stdout.trim()), isGitRepo: true };
  if (isGitMissing(result) || NO_WORK_TREE_RE.test(result.stderr)) {
    return { checkoutRoot: folder, isGitRepo: false };
  }
  const reason = formatCommandFailure(result);
  throw invalidFolder(`Cannot find the checkout of ${folder}: ${reason}`, reason);
}

/**
 * Every session that holds one of `roots` (all checkouts when `roots` is null),
 * as one entry per checkout and session. A session holds its checkouts while it
 * has an active turn in accept-edits mode.
 */
export function findWriteHolders(sessions, roots, exceptSessionId = null) {
  const holders = [];
  for (const { session_id, turn_active, mode, checkout_roots, acquired_at } of sessions) {
    if (!turn_active || mode !== "accept-edits" || session_id === exceptSessionId) continue;
    for (const checkout_root of checkout_roots) {
      if (roots === null || roots.includes(checkout_root)) holders.push({ checkout_root, session_id, acquired_at });
    }
  }
  return holders;
}
