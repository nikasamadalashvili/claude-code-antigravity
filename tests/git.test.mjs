// SPDX-License-Identifier: Apache-2.0
// Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), tests/git.test.mjs. Modified for antigravity-plugin-cc.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  collectReviewContext,
  ensureGitRepository,
  resolveReviewTarget
} from "../plugins/antigravity/scripts/lib/git.mjs";

// The machine's git config must never matter (this Mac's global config can include an unreadable file).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function g(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

function makeRepo(t, { commit = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-git-test-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  g(dir, "init", "-q", "-b", "main");
  g(dir, "config", "user.name", "Antigravity Tests");
  g(dir, "config", "user.email", "tests@example.com");
  g(dir, "config", "commit.gpgsign", "false");
  if (commit) {
    fs.writeFileSync(path.join(dir, "app.js"), "console.log('v1');\n");
    g(dir, "add", "app.js");
    g(dir, "commit", "-q", "-m", "init");
  }
  return dir;
}

function write(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function commitAll(dir, message) {
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", message);
}

test("ensureGitRepository returns the toplevel from a subdirectory and refuses outside a repository", (t) => {
  const dir = makeRepo(t);
  fs.mkdirSync(path.join(dir, "sub"));
  assert.equal(ensureGitRepository(path.join(dir, "sub")), dir);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "agy-git-plain-"));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.throws(() => ensureGitRepository(plain), /must run inside a Git repository/);
  assert.throws(() => ensureGitRepository(path.join(plain, "missing")), /Directory not found/);
});

test("resolveReviewTarget prefers the working tree when the repo is dirty", (t) => {
  const dir = makeRepo(t);
  write(dir, "app.js", "console.log('v2');\n");
  const target = resolveReviewTarget(dir, {});
  assert.equal(target.mode, "working-tree");
  assert.equal(target.explicit, false);
});

test("resolveReviewTarget falls back to a branch diff when the repo is clean", (t) => {
  const dir = makeRepo(t);
  g(dir, "checkout", "-q", "-b", "feature/test");
  write(dir, "app.js", "console.log('v2');\n");
  commitAll(dir, "change app");

  const target = resolveReviewTarget(dir, {});
  const context = collectReviewContext(dir, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
  assert.match(target.label, /main/);
  assert.equal(context.empty, false);
  assert.deepEqual(context.inlinedFiles, ["app.js"]);
  assert.match(context.diffText, /^diff --git a\/app\.js b\/app\.js/);
  assert.match(context.diffText, /\+console\.log\('v2'\);/);
  assert.match(context.commitLog, /change app/);
});

test("resolveReviewTarget honors explicit base and scope, and rejects unknown scopes", (t) => {
  const dir = makeRepo(t);
  g(dir, "checkout", "-q", "-b", "feature/test");
  write(dir, "app.js", "console.log('v2');\n");
  commitAll(dir, "change");

  const explicitBase = resolveReviewTarget(dir, { base: "main" });
  assert.equal(explicitBase.mode, "branch");
  assert.equal(explicitBase.baseRef, "main");
  assert.equal(explicitBase.explicit, true);

  const workingTree = resolveReviewTarget(dir, { scope: "working-tree" });
  assert.equal(workingTree.mode, "working-tree");
  assert.equal(workingTree.explicit, true);

  const branch = resolveReviewTarget(dir, { scope: "branch" });
  assert.equal(branch.mode, "branch");
  assert.equal(branch.baseRef, "main");

  assert.throws(() => resolveReviewTarget(dir, { scope: "everything" }), /Unsupported review scope/);
});

test("default branch names with special characters are passed to git literally", (t) => {
  const dir = makeRepo(t);
  const branchName = "main&branch-helper&x";
  write(dir, "branch-helper.cmd", "@echo branch-helper>branch-helper-output\r\n");
  commitAll(dir, "helper");
  g(dir, "branch", "-m", branchName);
  g(dir, "update-ref", `refs/remotes/origin/${branchName}`, branchName);
  g(dir, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`);
  g(dir, "checkout", "-q", "-b", "feature/test");
  write(dir, "app.js", "console.log('feature');\n");
  commitAll(dir, "feature");

  const target = resolveReviewTarget(dir, {});
  const context = collectReviewContext(dir, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.deepEqual(context.inlinedFiles, ["app.js"]);
  assert.equal(fs.existsSync(path.join(dir, "branch-helper-output")), false);
});

test("working-tree context inlines tracked changes and small untracked text files as new-file diffs", (t) => {
  const dir = makeRepo(t);
  write(dir, "app.js", "console.log('v2');\n");
  write(dir, "notes/new.txt", "hello\nworld");

  const context = collectReviewContext(dir, resolveReviewTarget(dir, {}));

  assert.equal(context.empty, false);
  assert.equal(context.truncated, false);
  assert.deepEqual(context.inlinedFiles, ["app.js", "notes/new.txt"]);
  assert.deepEqual(context.notInlined, []);
  assert.equal(context.notInlinedText, "");
  assert.match(context.diffText, /diff --git a\/notes\/new\.txt b\/notes\/new\.txt\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/notes\/new\.txt\n@@ -0,0 \+1,2 @@\n\+hello\n\+world\n\\ No newline at end of file\n/);
  assert.match(context.summary, /2 changed files \(1 tracked, 1 untracked\); 2 inlined/);
  assert.doesNotMatch(context.summary, /truncated/);
});

test("the cap inlines whole per-file diffs in order, then lists the rest with their stat lines", (t) => {
  const dir = makeRepo(t);
  const body = (tag) => Array.from({ length: 40 }, (_, i) => `line ${i} ${tag}`).join("\n") + "\n";
  for (const name of ["a.txt", "b.txt", "c.txt"]) {
    write(dir, name, body("old"));
  }
  commitAll(dir, "three files");
  for (const name of ["a.txt", "b.txt", "c.txt"]) {
    write(dir, name, body("new"));
  }
  write(dir, "d-untracked.txt", "small\n");

  const full = collectReviewContext(dir, { mode: "working-tree" });
  const perFile = Buffer.byteLength(full.diffText.split(/(?=^diff --git )/m)[0]);
  const cap = perFile * 2 + 10;

  const context = collectReviewContext(dir, { mode: "working-tree" }, { maxInlineBytes: cap });

  assert.deepEqual(context.inlinedFiles, ["a.txt", "b.txt"]);
  assert.ok(Buffer.byteLength(context.diffText) <= cap);
  assert.deepEqual(
    context.notInlined.map((entry) => entry.path),
    ["c.txt", "d-untracked.txt"]
  );
  assert.match(context.notInlined[0].stat, /^c\.txt \| 80 \+{1,}-{1,}$/);
  assert.match(context.notInlined[1].stat, /^d-untracked\.txt \| untracked, 6 bytes$/);
  assert.equal(context.truncated, true);
  assert.match(context.summary, /diff truncated: 2 files not inlined/);
  assert.match(context.notInlinedText, /Read these files directly from the workspace/);
  assert.match(context.notInlinedText, /c\.txt \| 80/);
  assert.doesNotMatch(context.diffText, /c\.txt/);
});

test("a first file bigger than the cap stops inlining even if later files are small", (t) => {
  const dir = makeRepo(t);
  write(dir, "a-big.txt", "x".repeat(4000) + "\n");
  write(dir, "b-small.txt", "y\n");
  write(dir, "c-small.txt", "v\n");
  commitAll(dir, "files");
  write(dir, "a-big.txt", "z".repeat(4000) + "\n");
  write(dir, "b-small.txt", "w\n");
  write(dir, "c-small.txt", "u\n");
  write(dir, "d-untracked.txt", "t\n");

  const context = collectReviewContext(dir, { mode: "working-tree" }, { maxInlineBytes: 1000 });

  assert.deepEqual(context.inlinedFiles, []);
  assert.deepEqual(
    context.notInlined.map((entry) => entry.path),
    ["a-big.txt", "b-small.txt", "c-small.txt", "d-untracked.txt"]
  );
  assert.equal(context.diffText, "");
});

test("an untracked file whose content fits but whose diff does not is listed, and stops inlining", (t) => {
  const dir = makeRepo(t);
  write(dir, "a-fits-raw.txt", "a\n".repeat(45)); // 90 bytes raw, about 230 as a diff
  write(dir, "b-tiny.txt", "b\n");

  const context = collectReviewContext(dir, { mode: "working-tree" }, { maxInlineBytes: 120 });

  assert.deepEqual(context.inlinedFiles, []);
  assert.deepEqual(context.notInlined.map((entry) => entry.path), ["a-fits-raw.txt", "b-tiny.txt"]);
  assert.match(context.notInlined[0].stat, /^a-fits-raw\.txt \| 45 \+ \(untracked\)$/);
});

test("an empty target is reported as nothing to review", (t) => {
  const dir = makeRepo(t);

  const auto = collectReviewContext(dir, resolveReviewTarget(dir, {}));
  assert.equal(auto.mode, "branch");
  assert.equal(auto.empty, true);
  assert.match(auto.summary, /^nothing to review/);

  const workingTree = collectReviewContext(dir, resolveReviewTarget(dir, { scope: "working-tree" }));
  assert.equal(workingTree.empty, true);
  assert.equal(workingTree.diffText, "");
  assert.match(workingTree.summary, /^nothing to review: the working tree has no changes/);
});

test("untracked binary files get a short binary entry; large untracked text past the cap is listed", (t) => {
  const dir = makeRepo(t);
  write(dir, "image.bin", Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0x00, 0xff]));
  write(dir, "zz-large.txt", "q".repeat(5000));

  const context = collectReviewContext(dir, { mode: "working-tree" }, { maxInlineBytes: 2000 });

  assert.deepEqual(context.inlinedFiles, ["image.bin"]);
  assert.match(context.diffText, /Binary files \/dev\/null and b\/image\.bin differ/);
  assert.deepEqual(context.notInlined, [{ path: "zz-large.txt", stat: "zz-large.txt | untracked, 5000 bytes" }]);
});

test("branch reviews leave untracked files out", (t) => {
  const dir = makeRepo(t);
  g(dir, "checkout", "-q", "-b", "feature/x");
  write(dir, "feature.js", "export const x = 1;\n");
  commitAll(dir, "feature");
  write(dir, "scratch.txt", "not part of the branch\n");

  const context = collectReviewContext(dir, { mode: "branch", baseRef: "main" });
  assert.deepEqual(context.changedFiles, ["feature.js"]);
  assert.doesNotMatch(context.diffText, /scratch/);
});

test("a type change (file to symlink) counts as one file and later files still map correctly", (t) => {
  const dir = makeRepo(t);
  write(dir, "a-link", "plain file\n");
  write(dir, "b.txt", "one\n");
  commitAll(dir, "files");
  fs.rmSync(path.join(dir, "a-link"));
  fs.symlinkSync("b.txt", path.join(dir, "a-link"));
  write(dir, "b.txt", "two\n");

  const context = collectReviewContext(dir, { mode: "working-tree" });
  assert.deepEqual(context.inlinedFiles, ["a-link", "b.txt"]);
  assert.equal((context.diffText.match(/^diff --git a\/a-link b\/a-link$/gm) ?? []).length, 2);
  assert.match(context.diffText, /^diff --git a\/b\.txt b\/b\.txt$/m);
});

test("paths with quotes and spaces are inlined", (t) => {
  const dir = makeRepo(t);
  write(dir, 'we "ird" name.txt', "before\n");
  commitAll(dir, "odd name");
  write(dir, 'we "ird" name.txt', "after\n");
  write(dir, "new space.txt", "x\n");

  const context = collectReviewContext(dir, { mode: "working-tree" });
  assert.deepEqual(context.inlinedFiles, ['we "ird" name.txt', "new space.txt"]);
  assert.match(context.diffText, /^diff --git "a\/we \\"ird\\" name\.txt" "b\/we \\"ird\\" name\.txt"$/m);
  assert.match(context.diffText, /\+after/);
});

test("a repository without commits reviews its staged and untracked files", (t) => {
  const dir = makeRepo(t, { commit: false });
  write(dir, "staged.txt", "staged\n");
  g(dir, "add", "staged.txt");
  write(dir, "loose.txt", "loose\n");

  const target = resolveReviewTarget(dir, {});
  assert.equal(target.mode, "working-tree");
  const context = collectReviewContext(dir, target);
  assert.deepEqual(context.inlinedFiles, ["staged.txt", "loose.txt"]);
  assert.match(context.diffText, /\+staged/);

  const emptyRepo = makeRepo(t, { commit: false });
  const empty = collectReviewContext(emptyRepo, resolveReviewTarget(emptyRepo, {}));
  assert.equal(empty.empty, true);
});
