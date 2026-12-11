// SPDX-License-Identifier: MIT
// Unit tests for plugins/antigravity/scripts/lib/checkouts.mjs (Task 4.1).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { findWriteHolders, resolveCanonicalCheckout } from "../plugins/antigravity/scripts/lib/checkouts.mjs";
import { canonicalPath } from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { git, makeTempDir, makeTempGitRepo, rmrf } from "./helpers.mjs";

function session(session_id, overrides = {}) {
  return {
    session_id,
    turn_active: true,
    mode: "accept-edits",
    checkout_roots: ["/repo"],
    acquired_at: "2026-12-11T02:00:00.000Z",
    ...overrides
  };
}

const commandResult = (overrides) => ({
  command: "git",
  args: ["rev-parse", "--show-toplevel"],
  status: null,
  signal: null,
  stdout: "",
  stderr: "",
  error: null,
  ...overrides
});

const holderIds = (...args) => findWriteHolders(...args).map((holder) => holder.session_id);

test("resolveCanonicalCheckout finds the git root from subfolders and symlinks, and keeps worktrees apart", async (t) => {
  const repo = makeTempGitRepo();
  const other = makeTempDir("agy-wt-");
  t.after(() => {
    rmrf(other);
    rmrf(repo);
  });
  const subDir = path.join(repo, "nested", "dir");
  fs.mkdirSync(subDir, { recursive: true });
  const link = path.join(other, "link");
  fs.symlinkSync(subDir, link);
  const worktree = path.join(other, "wt-feature");
  git(repo, ["worktree", "add", "-q", worktree, "-b", "feat-wt"]);
  const worktreesBefore = git(repo, ["worktree", "list"]);
  const branchesBefore = git(repo, ["branch", "--list"]);

  const expected = { checkoutRoot: canonicalPath(repo), isGitRepo: true };
  assert.deepEqual(await resolveCanonicalCheckout(repo), expected);
  assert.deepEqual(await resolveCanonicalCheckout(subDir), expected);
  assert.deepEqual(await resolveCanonicalCheckout(link), expected);
  assert.deepEqual(await resolveCanonicalCheckout(worktree), {
    checkoutRoot: canonicalPath(worktree),
    isGitRepo: true
  });
  assert.equal(git(repo, ["worktree", "list"]), worktreesBefore);
  assert.equal(git(repo, ["branch", "--list"]), branchesBefore);
});

test("a GIT_DIR in the environment of the daemon does not change which checkout a folder belongs to", async (t) => {
  const repo = makeTempGitRepo();
  const subDir = path.join(repo, "sub");
  fs.mkdirSync(subDir);
  const before = process.env.GIT_DIR;
  t.after(() => {
    if (before === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = before;
    rmrf(repo);
  });
  process.env.GIT_DIR = path.join(repo, ".git");
  const expected = { checkoutRoot: canonicalPath(repo), isGitRepo: true };
  assert.deepEqual(await resolveCanonicalCheckout(repo), expected);
  assert.deepEqual(await resolveCanonicalCheckout(subDir), expected);
});

test("resolveCanonicalCheckout returns the folder itself outside git and without git", async (t) => {
  const dir = makeTempDir("agy-nongit-");
  t.after(() => rmrf(dir));
  const expected = { checkoutRoot: canonicalPath(dir), isGitRepo: false };
  assert.deepEqual(await resolveCanonicalCheckout(dir), expected);
  const withoutGit = [
    commandResult({ error: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }) }),
    // the git of macOS without the command line tools (seen with DEVELOPER_DIR=/nonexistent)
    commandResult({ status: 1, stderr: "xcrun: error: missing DEVELOPER_DIR path: /nonexistent\n" })
  ];
  for (const result of withoutGit) {
    assert.deepEqual(await resolveCanonicalCheckout(dir, { runCmd: () => result }), expected);
  }
});

test("a bare repository and a folder inside .git are their own checkout", async (t) => {
  const parent = makeTempDir("agy-bare-");
  const repo = makeTempGitRepo();
  t.after(() => {
    rmrf(parent);
    rmrf(repo);
  });
  const bare = path.join(parent, "project.git");
  git(parent, ["clone", "-q", "--bare", repo, bare]);
  const worktree = path.join(bare, "main-tree");
  git(bare, ["worktree", "add", "-q", worktree, "main"]);
  for (const dir of [bare, path.join(repo, ".git")]) {
    assert.deepEqual(await resolveCanonicalCheckout(dir), { checkoutRoot: canonicalPath(dir), isGitRepo: false });
  }
  assert.deepEqual(await resolveCanonicalCheckout(worktree), { checkoutRoot: canonicalPath(worktree), isGitRepo: true });
});

test("resolveCanonicalCheckout does not guess when git fails", async (t) => {
  const dir = makeTempDir("agy-gitfail-");
  t.after(() => rmrf(dir));
  const timeout = Object.assign(new Error("git did not finish within 3000 ms"), { code: "ETIMEDOUT" });
  const failures = [
    [commandResult({ status: 1, signal: "SIGKILL", error: timeout }), /did not finish within 3000 ms/],
    [commandResult({ status: 128, stderr: "fatal: detected dubious ownership in repository at '/repo'\n" }), /dubious ownership/],
    [commandResult({ error: Object.assign(new Error("spawn git EACCES"), { code: "EACCES" }) }), /EACCES/]
  ];
  for (const [result, text] of failures) {
    await assert.rejects(resolveCanonicalCheckout(dir, { runCmd: async () => result }), (err) => {
      assert.equal(err.code, "INVALID_PARAMS");
      assert.equal(err.details.field, "cwd");
      assert.match(err.details.reason, text);
      assert.match(err.message, text);
      return true;
    });
  }
});

test("resolveCanonicalCheckout refuses a cwd that is not an existing folder, without running git", async (t) => {
  const dir = makeTempDir("agy-nofolder-");
  t.after(() => rmrf(dir));
  const file = path.join(dir, "file.txt");
  fs.writeFileSync(file, "");
  const runCmd = () => assert.fail("git must not run");
  for (const cwd of [path.join(dir, "missing"), file, "", "  ", null]) {
    await assert.rejects(resolveCanonicalCheckout(cwd, { runCmd }), (err) => {
      assert.equal(err.code, "INVALID_PARAMS", String(cwd));
      assert.equal(err.details.field, "cwd");
      assert.equal(typeof err.details.reason, "string");
      return true;
    });
  }
});

test("resolveCanonicalCheckout runs git without locks, prompts or translated messages, for at most 3 seconds", async () => {
  const calls = [];
  const result = await resolveCanonicalCheckout("/", {
    runCmd: async (command, args, options) => {
      calls.push({ command, args, options });
      return commandResult({ status: 0, stdout: "/\n" });
    }
  });
  assert.deepEqual(result, { checkoutRoot: "/", isGitRepo: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "git");
  assert.deepEqual(calls[0].args, ["rev-parse", "--show-toplevel"]);
  assert.equal(calls[0].options.cwd, "/");
  assert.equal(calls[0].options.timeoutMs, 3_000);
  assert.equal(calls[0].options.env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(calls[0].options.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(calls[0].options.env.LC_ALL, "C");
});

test("a session holds its checkouts only with an active turn in accept-edits mode", () => {
  const sessions = [
    session("writer"),
    session("idle", { turn_active: false }),
    session("default", { mode: "default" }),
    session("plan", { mode: "plan" }),
    session("elsewhere", { checkout_roots: ["/other"] })
  ];
  assert.deepEqual(findWriteHolders(sessions, ["/repo"]), [
    { checkout_root: "/repo", session_id: "writer", acquired_at: "2026-12-11T02:00:00.000Z" }
  ]);
  assert.deepEqual(findWriteHolders(sessions, ["/free"]), []);
  assert.deepEqual(findWriteHolders(sessions, []), []);
});

test("the session that asks is not its own holder", () => {
  assert.deepEqual(holderIds([session("a")], ["/repo"], "a"), []);
  assert.deepEqual(holderIds([session("a"), session("b")], ["/repo"], "a"), ["b"]);
});

test("after force both sessions hold the checkout and a third writer is refused until both turns end", () => {
  const a = session("a");
  const b = session("b"); // started with force while a was running
  const sessions = new Map([["a", a], ["b", b]]);
  assert.deepEqual(holderIds(sessions.values(), ["/repo"], "c"), ["a", "b"]);
  b.turn_active = false;
  assert.deepEqual(holderIds(sessions.values(), ["/repo"], "c"), ["a"]);
  b.turn_active = true;
  a.turn_active = false;
  assert.deepEqual(holderIds(sessions.values(), ["/repo"], "c"), ["b"]);
  b.turn_active = false;
  assert.deepEqual(holderIds(sessions.values(), ["/repo"], "c"), []);
});

test("an extra directory inside a held checkout is refused", async (t) => {
  const held = makeTempGitRepo();
  const other = makeTempGitRepo();
  t.after(() => {
    rmrf(held);
    rmrf(other);
  });
  const extra = path.join(held, "packages");
  fs.mkdirSync(extra);
  const rootOf = async (dir) => (await resolveCanonicalCheckout(dir)).checkoutRoot;
  const holder = session("a", { checkout_roots: [await rootOf(held)] });
  const roots = [await rootOf(other), await rootOf(extra)];
  assert.deepEqual(findWriteHolders([holder], roots, "b"), [
    { checkout_root: canonicalPath(held), session_id: "a", acquired_at: holder.acquired_at }
  ]);

  // and the other way round: the extra directory of a running writer is held too
  const writer = session("b", { checkout_roots: roots });
  assert.deepEqual(holderIds([writer], [await rootOf(held)], "a"), ["b"]);
});

test("without roots every held checkout is listed, one entry per checkout and session", () => {
  const sessions = [
    session("a", { checkout_roots: ["/repo", "/other"] }),
    session("b", { acquired_at: "2026-12-11T03:00:00.000Z" }),
    session("c", { turn_active: false })
  ];
  assert.deepEqual(findWriteHolders(sessions, null), [
    { checkout_root: "/repo", session_id: "a", acquired_at: "2026-12-11T02:00:00.000Z" },
    { checkout_root: "/other", session_id: "a", acquired_at: "2026-12-11T02:00:00.000Z" },
    { checkout_root: "/repo", session_id: "b", acquired_at: "2026-12-11T03:00:00.000Z" }
  ]);
});
