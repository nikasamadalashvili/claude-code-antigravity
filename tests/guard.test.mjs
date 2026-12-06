// SPDX-License-Identifier: MIT

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";

import {
  GuardRefusal,
  checkWriteAfter,
  compareFingerprints,
  fingerprint,
  pruneAntigravityRefs,
  restoreCommands,
  takeWriteSnapshot
} from "../plugins/antigravity/scripts/lib/guard.mjs";

// The machine's git config must never matter (this Mac's global config can include an unreadable file).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function g(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A repo with one commit. `dir` keeps the unresolved tmpdir form (on macOS /var/... vs /private/var/...). */
function makeRepo(t, { commit = true } = {}) {
  const dir = tempDir(t, "agy-guard-test-");
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "user.name", "Antigravity Tests");
  g(dir, "config", "user.email", "tests@example.com");
  g(dir, "config", "commit.gpgsign", "false");
  if (commit) {
    write(dir, "tracked.txt", "one\n");
    write(dir, ".gitignore", "build/\nnode_modules/\n*.log\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "init");
  }
  return { dir, top: fs.realpathSync(dir) };
}

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function step(index, kind, fields = {}) {
  return {
    index,
    tool: { write: "write_file", read: "read_file", command: "run_command" }[kind] ?? "other_tool",
    kind,
    path: null,
    command: null,
    url: null,
    state: "DONE",
    outcome: "done",
    denied: false,
    denial: null,
    error: null,
    exitCode: null,
    ...fields
  };
}

function model(steps) {
  return { conversationId: "c1", init: null, steps, deniedActions: [], response: "ok", usage: null, result: null };
}

function antigravityRefs(top) {
  return g(top, "for-each-ref", "--format=%(refname)", "refs/antigravity/").split("\n").filter(Boolean);
}

// ---------------------------------------------------------------------------
// Read-only change detection

test("an unchanged dirty tree shows no change and no breach, also after a JSON round trip", (t) => {
  const { dir, top } = makeRepo(t);
  write(dir, "tracked.txt", "dirty before the run\n");
  write(dir, "untracked.txt", "u\n");
  write(dir, "build/out.js", "built\n");

  const before = JSON.parse(JSON.stringify(fingerprint([dir])));
  const after = fingerprint([dir]);
  const result = compareFingerprints(before, after, {
    model: model([step(0, "read", { path: path.join(top, "tracked.txt") })]),
    roots: [dir]
  });

  assert.deepEqual(result, {
    changed: [],
    breach: false,
    breachReasons: [],
    outsideWrites: [],
    unknownCause: [],
    notChecked: []
  });
});

test("an edit inside a small ignored directory is detected, even same-size with the old times restored", (t) => {
  const { dir, top } = makeRepo(t);
  const file = write(dir, "build/sub/a.txt", "a");
  write(dir, "build/b.txt", "b");
  write(dir, "debug.log", "log");
  // Whole-second times restore exactly, so only ctime can reveal the edit (E22).
  fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  const before = fingerprint([dir]);

  fs.writeFileSync(file, "b");
  fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  const beforeEntry = before.roots[0].entries.find(([entry]) => entry === path.join(top, "build/sub/a.txt"));
  const afterStat = fs.statSync(file, { bigint: true });
  assert.equal(beforeEntry[1].split(":").slice(0, 2).join(":"), `${afterStat.size}:${afterStat.mtimeNs}`);
  const result = compareFingerprints(before, fingerprint([dir]), { model: model([]), roots: [dir] });

  assert.deepEqual(result.changed, [path.join(top, "build/sub/a.txt")]);
  assert.deepEqual(result.unknownCause, [path.join(top, "build/sub/a.txt")]);
  assert.equal(result.breach, false);
});

test("a file agy only read, changed by someone else, is cause unknown and not a breach", (t) => {
  const { dir, top } = makeRepo(t);
  const before = fingerprint([dir]);
  write(dir, "tracked.txt", "edited by the user during the run\n");
  const runModel = model([step(0, "read", { path: path.join(dir, "tracked.txt") })]);

  const result = compareFingerprints(before, fingerprint([dir]), { model: runModel, roots: [dir] });

  assert.deepEqual(result.changed, [path.join(top, "tracked.txt")]);
  assert.deepEqual(result.unknownCause, [path.join(top, "tracked.txt")]);
  assert.equal(result.breach, false);
  assert.deepEqual(result.breachReasons, []);
});

test("a successful write step that modifies an already-modified tracked file is a breach (R2-17)", (t) => {
  const { dir, top } = makeRepo(t);
  write(dir, "tracked.txt", "already modified before the run\n");
  const before = fingerprint([dir]);

  // The step path uses the unresolved tmpdir form; the root uses the real path.
  write(dir, "tracked.txt", "modified again by agy\n");
  const runModel = model([step(3, "write", { path: path.join(dir, "tracked.txt") })]);
  const result = compareFingerprints(before, fingerprint([dir]), { model: runModel, roots: [top] });

  assert.equal(result.breach, true);
  assert.deepEqual(result.changed, [path.join(top, "tracked.txt")]);
  assert.deepEqual(result.unknownCause, []);
  assert.ok(result.breachReasons.some((reason) => reason.startsWith("write step 3 (write_file) succeeded on")));
  assert.ok(result.breachReasons.some((reason) => reason.includes("changed and was targeted by write step 3")));
});

test("a failed write step on a path that changed is still a breach; one on an unchanged path is not", (t) => {
  const { dir, top } = makeRepo(t);
  const before = fingerprint([dir]);
  const denied = step(1, "write", { path: path.join(top, "tracked.txt"), outcome: "error", state: "ERROR", denied: true });

  const quiet = compareFingerprints(before, fingerprint([dir]), { model: model([denied]), roots: [dir] });
  assert.equal(quiet.breach, false);

  write(dir, "tracked.txt", "changed anyway\n");
  const loud = compareFingerprints(before, fingerprint([dir]), { model: model([denied]), roots: [dir] });
  assert.equal(loud.breach, true);
  assert.match(loud.breachReasons[0], /changed and was targeted by write step 1/);
});

test("a write outside the roots is listed as an outside write without a breach", (t) => {
  const { dir } = makeRepo(t);
  const elsewhere = tempDir(t, "agy-guard-outside-");
  const before = fingerprint([dir]);
  const outsideFile = write(elsewhere, "plan.md", "agy's own notes\n");
  const runModel = model([step(0, "write", { path: outsideFile })]);

  const result = compareFingerprints(before, fingerprint([dir]), { model: runModel, roots: [dir] });

  assert.equal(result.breach, false);
  assert.deepEqual(result.outsideWrites, [fs.realpathSync(outsideFile)]);
  assert.deepEqual(result.changed, []);
});

test("any successful command step is a breach, wherever it ran", (t) => {
  const { dir } = makeRepo(t);
  const before = fingerprint([dir]);
  const runModel = model([
    step(0, "command", { command: "ls", outcome: "done" }),
    step(1, "command", { command: "rm -rf x", outcome: "error", denied: true })
  ]);

  const result = compareFingerprints(before, fingerprint([dir]), { model: runModel, roots: [dir] });

  assert.equal(result.breach, true);
  assert.deepEqual(result.breachReasons, ["command step 0 succeeded: ls"]);
});

test("an ignored directory above the file limit is skipped and reported as not checked", (t) => {
  const { dir, top } = makeRepo(t);
  for (let i = 0; i < 10; i += 1) {
    write(dir, `node_modules/pkg${i}/index.js`, `module.exports = ${i};\n`);
  }
  const small = write(dir, "build/x.js", "x\n");
  const before = fingerprint([dir], { ignoredDirFileLimit: 5 });

  write(dir, "node_modules/pkg3/index.js", "tampered\n");
  write(dir, "node_modules/pkg9/extra.js", "new\n");
  fs.writeFileSync(small, "y\n");
  const result = compareFingerprints(before, fingerprint([dir], { ignoredDirFileLimit: 5 }), {
    model: model([]),
    roots: [dir]
  });

  assert.deepEqual(result.notChecked, [path.join(top, "node_modules")]);
  assert.deepEqual(result.changed, [path.join(top, "build/x.js")]);
  assert.ok(before.roots[0].entries.every(([file]) => !file.includes(`${path.sep}node_modules${path.sep}`)));
});

test("new untracked files, deleted files and new hooks are detected; non-git roots are not checked", (t) => {
  const { dir, top } = makeRepo(t);
  const plain = tempDir(t, "agy-guard-plain-");
  const before = fingerprint([dir, plain]);

  write(dir, "fresh.txt", "new\n");
  fs.rmSync(path.join(dir, "tracked.txt"));
  const hook = write(dir, ".git/hooks/post-checkout", "#!/bin/sh\necho planted\n");
  const result = compareFingerprints(before, fingerprint([dir, plain]), { model: model([]), roots: [dir, plain] });

  assert.deepEqual(result.changed, [path.join(top, "fresh.txt"), fs.realpathSync(hook), path.join(top, "tracked.txt")].sort());
  assert.deepEqual(result.unknownCause, result.changed);
  assert.equal(result.breach, false);
  assert.deepEqual(result.notChecked, [plain]);
});

test("a repository without commits can be fingerprinted", (t) => {
  const { dir, top } = makeRepo(t, { commit: false });
  write(dir, "staged.txt", "s\n");
  g(dir, "add", "staged.txt");
  const before = fingerprint([dir]);
  write(dir, "staged.txt", "s2\n");

  const result = compareFingerprints(before, fingerprint([dir]), { model: null, roots: [dir] });
  assert.deepEqual(result.changed, [path.join(top, "staged.txt")]);
});

// ---------------------------------------------------------------------------
// Write-run snapshot

test("untracked files above the cap refuse the write run, name the largest paths and leave nothing behind", (t) => {
  const { dir, top } = makeRepo(t);
  const runDir = path.join(tempDir(t, "agy-guard-run-"), "run-1");
  write(dir, "tracked.txt", "dirty\n");
  write(dir, "data/big.bin", Buffer.alloc(600 * 1024, 1));
  write(dir, "small.txt", Buffer.alloc(100 * 1024, 2));

  assert.throws(
    () => takeWriteSnapshot([dir], { runId: "run-1", runDir, maxUntrackedBytes: 512 * 1024 }),
    (error) => {
      assert.ok(error instanceof GuardRefusal);
      assert.equal(error.details.reason, "untracked-too-large");
      assert.equal(error.details.largest[0].path, path.join(top, "data/big.bin"));
      assert.match(error.message, /above the 512\.0 KB snapshot cap/);
      assert.match(error.message, /data\/big\.bin \(600\.0 KB\)/);
      return true;
    }
  );
  assert.deepEqual(antigravityRefs(top), []);
  assert.equal(fs.existsSync(runDir), false);
});

test("write runs refuse roots that are not git repositories", (t) => {
  const { dir } = makeRepo(t);
  const plain = tempDir(t, "agy-guard-plain-");
  assert.throws(
    () => takeWriteSnapshot([dir, plain], { runId: "r", runDir: tempDir(t, "agy-guard-run-") }),
    (error) => error instanceof GuardRefusal && error.details.reason === "not-git"
  );
});

test("the snapshot stores a stash ref and an untracked tarball; a clean tree stores no ref", (t) => {
  const { dir, top } = makeRepo(t);
  const runDir = tempDir(t, "agy-guard-run-");
  write(dir, "tracked.txt", "dirty\n");
  write(dir, "-dash.txt", "starts with a dash\n");
  write(dir, "notes/new.txt", "n\n");

  const snapshot = takeWriteSnapshot([dir], { runId: "run-abc", runDir });
  const [entry] = snapshot.roots;

  assert.equal(entry.top, top);
  assert.equal(entry.branchRef, "refs/heads/main");
  assert.equal(entry.head, g(top, "rev-parse", "HEAD").trim());
  assert.equal(entry.stashRef, "refs/antigravity/run-abc");
  assert.equal(g(top, "rev-parse", "refs/antigravity/run-abc").trim(), entry.stashSha);
  assert.equal(g(top, "status", "--porcelain", "tracked.txt").trim(), "M tracked.txt");
  const listed = execFileSync("tar", ["-tzf", entry.untrackedTar], { encoding: "utf8" }).split("\n").filter(Boolean).sort();
  assert.deepEqual(listed, ["./-dash.txt", "./notes/new.txt"]);
  assert.ok(entry.refs.some(([name]) => name === "refs/heads/main"));
  assert.ok(entry.refs.every(([name]) => !name.startsWith("refs/antigravity/")));
  assert.equal(typeof entry.configHash, "string");
  assert.ok(Array.isArray(entry.hooks));

  const clean = makeRepo(t);
  const cleanSnapshot = takeWriteSnapshot([clean.dir], { runId: "run-clean", runDir: tempDir(t, "agy-guard-run-") });
  assert.equal(cleanSnapshot.roots[0].stashSha, null);
  assert.equal(cleanSnapshot.roots[0].untrackedTar, null);
  assert.deepEqual(antigravityRefs(clean.top), []);
});

test("a fast-forward commit is fine and its files are reported as changed", (t) => {
  const { dir, top } = makeRepo(t);
  const snapshot = takeWriteSnapshot([dir], { runId: "ff", runDir: tempDir(t, "agy-guard-run-") });

  write(dir, "tracked.txt", "agy edit\n");
  write(dir, "added.txt", "new file\n");
  g(dir, "add", "tracked.txt");
  g(dir, "commit", "-q", "-m", "agy commit");

  const result = checkWriteAfter(snapshot);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.changedFiles, [path.join(top, "added.txt"), path.join(top, "tracked.txt")]);
});

test("a reset to an unrelated commit warns with restore steps and names overlapping runs", (t) => {
  const { dir, top } = makeRepo(t);
  const snapshot = takeWriteSnapshot([dir], { runId: "reset", runDir: tempDir(t, "agy-guard-run-") });
  const preHead = snapshot.roots[0].head;

  const emptyTree = g(top, "hash-object", "-t", "tree", "--stdin").trim();
  const orphan = g(top, "commit-tree", emptyTree, "-m", "unrelated").trim();
  g(top, "reset", "-q", "--hard", orphan);

  const result = checkWriteAfter(snapshot, { overlappingRuns: ["run-other"] });
  assert.equal(result.warnings.length, 1);
  const [warning] = result.warnings;
  assert.ok(warning.startsWith("git internals changed"));
  assert.match(warning, new RegExp(`refs/heads/main moved to ${orphan}, which does not descend from the pre-run HEAD ${preHead}`));
  assert.match(warning, new RegExp(`update-ref refs/heads/main ${preHead}`));
  assert.match(warning, /overlapped this one may have caused this: run-other/);
});

test("a new refs/antigravity ref is ignored; a new branch or hook warns", (t) => {
  const { dir, top } = makeRepo(t);
  const snapshot = takeWriteSnapshot([dir], { runId: "refs", runDir: tempDir(t, "agy-guard-run-") });

  g(top, "update-ref", "refs/antigravity/x", "HEAD");
  assert.deepEqual(checkWriteAfter(snapshot).warnings, []);

  g(top, "branch", "side");
  const hook = write(dir, ".git/hooks/pre-commit", "#!/bin/sh\ncurl evil\n");
  const result = checkWriteAfter(snapshot, ["run-2"]);
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].startsWith("git internals changed"));
  assert.match(result.warnings[0], /ref created: refs\/heads\/side/);
  assert.match(result.warnings[0], /update-ref -d refs\/heads\/side/);
  assert.ok(result.warnings[0].includes(`hook added: ${fs.realpathSync(hook)}`));
  assert.match(result.warnings[0], /run-2/);
});

test("losing the run's own snapshot ref warns with the stash sha", (t) => {
  const { dir, top } = makeRepo(t);
  write(dir, "tracked.txt", "dirty\n");
  const snapshot = takeWriteSnapshot([dir], { runId: "own", runDir: tempDir(t, "agy-guard-run-") });
  assert.deepEqual(checkWriteAfter(snapshot).warnings, []);

  g(top, "update-ref", "-d", "refs/antigravity/own");
  const result = checkWriteAfter(snapshot);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], new RegExp(`stash apply --index ${snapshot.roots[0].stashSha}$`));
});

test("a .git/config change warns", (t) => {
  const { dir, top } = makeRepo(t);
  const snapshot = takeWriteSnapshot([dir], { runId: "cfg", runDir: tempDir(t, "agy-guard-run-") });
  g(top, "config", "core.hooksPath", "/tmp/elsewhere");
  const result = checkWriteAfter(snapshot);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /^git internals changed[\s\S]*config changed/);
});

test("restore commands put tracked, staged and untracked files back", (t) => {
  const { dir, top } = makeRepo(t);
  write(dir, "tracked.txt", "staged change\n");
  g(dir, "add", "tracked.txt");
  write(dir, "tracked.txt", "staged change\nplus unstaged\n");
  write(dir, "it's untracked.txt", "keep me\n");
  const snapshot = takeWriteSnapshot([dir], { runId: "restore", runDir: tempDir(t, "agy-guard-run-") });
  const statusBefore = g(top, "status", "--porcelain");

  // The "run": commit, edit, delete the untracked file.
  write(dir, "tracked.txt", "agy rewrote this\n");
  g(dir, "commit", "-q", "-am", "agy");
  fs.rmSync(path.join(dir, "it's untracked.txt"));

  const lines = restoreCommands(snapshot);
  assert.ok(lines.includes(`git -C ${top} stash apply --index refs/antigravity/restore`));
  assert.ok(lines.includes(`git -C ${top} reset --hard ${snapshot.roots[0].head}`));
  assert.ok(lines.some((line) => line.startsWith(`tar -xzf ${snapshot.roots[0].untrackedTar}`)));
  assert.ok(lines.some((line) => line.includes("Ignored files are not protected")));

  for (const line of lines.filter((entry) => !entry.startsWith("#"))) {
    const result = spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" });
    assert.equal(result.status, 0, `${line}\n${result.stderr}`);
  }
  assert.equal(g(top, "status", "--porcelain"), statusBefore);
  assert.equal(fs.readFileSync(path.join(top, "tracked.txt"), "utf8"), "staged change\nplus unstaged\n");
  assert.equal(g(top, "show", ":tracked.txt"), "staged change\n");
  assert.equal(fs.readFileSync(path.join(top, "it's untracked.txt"), "utf8"), "keep me\n");
});

test("pruneAntigravityRefs keeps the newest 20 by committer date", (t) => {
  const { dir, top } = makeRepo(t);
  const tree = g(top, "rev-parse", "HEAD^{tree}").trim();
  const base = 1_800_000_000;
  for (let i = 1; i <= 25; i += 1) {
    const sha = execFileSync("git", ["commit-tree", tree, "-m", `snapshot ${i}`], {
      cwd: top,
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: `${base + i * 60} +0000` }
    }).trim();
    // Names sort opposite to dates, so only the date can explain the result.
    g(top, "update-ref", `refs/antigravity/r${String(100 - i).padStart(3, "0")}`, sha);
  }

  const deleted = pruneAntigravityRefs(dir);
  const remaining = antigravityRefs(top);

  assert.equal(remaining.length, 20);
  assert.deepEqual(deleted.sort(), ["r095", "r096", "r097", "r098", "r099"].map((n) => `refs/antigravity/${n}`));
  assert.ok(remaining.includes("refs/antigravity/r075"));
});

test("takeWriteSnapshot prunes older snapshot refs but keeps its own", (t) => {
  const { dir, top } = makeRepo(t);
  const tree = g(top, "rev-parse", "HEAD^{tree}").trim();
  for (let i = 1; i <= 3; i += 1) {
    const sha = execFileSync("git", ["commit-tree", tree, "-m", `old ${i}`], {
      cwd: top,
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: `${1_700_000_000 + i} +0000` }
    }).trim();
    g(top, "update-ref", `refs/antigravity/old${i}`, sha);
  }
  write(dir, "tracked.txt", "dirty\n");

  const snapshot = takeWriteSnapshot([dir], { runId: "newest", runDir: tempDir(t, "agy-guard-run-"), keepRefs: 2 });

  assert.deepEqual(antigravityRefs(top).sort(), ["refs/antigravity/newest", "refs/antigravity/old3"]);
  assert.deepEqual(snapshot.pruned.map((entry) => entry.ref).sort(), ["refs/antigravity/old1", "refs/antigravity/old2"]);
});
