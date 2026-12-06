// SPDX-License-Identifier: MIT
// Change detection for read-only runs and the pre-run snapshot for write runs.
// Design sections "Change detection" and "Pre-run snapshot, write profile";
// ledger E5 (untracked cap), E22 (stat fingerprint), E26 (breach labels),
// E30 (git internals rule, ref pruning), O9 (large ignored trees).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { emptyTreeId, ensureGitRepository, formatGitFailure, getHeadSha, git, gitChecked, splitNul } from "./git.mjs";

export const IGNORED_DIR_FILE_LIMIT = 10_000;
export const DEFAULT_MAX_UNTRACKED_BYTES = 100 * 1024 * 1024;
export const DEFAULT_KEEP_REFS = 20;
export const SNAPSHOT_REF_PREFIX = "refs/antigravity/";
export const IGNORED_FILES_NOTE = "Ignored files are not protected by the write snapshot.";

const HOOKS_WALK_LIMIT = 1_000;
const LARGEST_PATHS_SHOWN = 10;
const IDENTITY_FALLBACK = {
  GIT_AUTHOR_NAME: "antigravity-bridge",
  GIT_AUTHOR_EMAIL: "antigravity-bridge@localhost",
  GIT_COMMITTER_NAME: "antigravity-bridge",
  GIT_COMMITTER_EMAIL: "antigravity-bridge@localhost"
};

/** A run must not start: the message says why and what to do. */
export class GuardRefusal extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "GuardRefusal";
    this.code = "guard-refusal";
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Small helpers

/** size, mtime, ctime and inode from a bigint lstat (E22); no content reads. */
function statSignature(absolute) {
  try {
    const stat = fs.lstatSync(absolute, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR" ? "missing" : `error:${error.code}`;
  }
}

function hashFile(absolute) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
  } catch (error) {
    return error.code === "ENOENT" ? null : `error:${error.code}`;
  }
}

function hashFileStreaming(absolute) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absolute, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** sha256 of a git command's stdout, streamed through a temp file so no size limit applies. */
function hashGitOutput(args, cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-guard-"));
  const file = path.join(dir, "out");
  try {
    const fd = fs.openSync(file, "w");
    let result;
    try {
      result = git(args, cwd, { stdio: ["ignore", fd, "pipe"] });
    } finally {
      fs.closeSync(fd);
    }
    if (result.error || result.status !== 0) {
      throw new Error(formatGitFailure(args, result));
    }
    return hashFileStreaming(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * List files under a directory without following symlinks; stop once more
 * than `limit` files were seen, so a huge tree is never listed in full.
 */
function walkFiles(absDir, limit = Infinity) {
  const files = [];
  const stack = [absDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(absolute);
      } else {
        files.push(absolute);
        if (files.length > limit) {
          return { files, overLimit: true };
        }
      }
    }
  }
  return { files, overLimit: false };
}

/** Resolve symlinks in the longest existing prefix, so /var/x and /private/var/x compare equal. */
function canonicalPath(input) {
  const resolved = path.resolve(input);
  const rest = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(candidate, dir) {
  return candidate === dir || candidate.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(text)) {
    return text;
  }
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

function gitPaths(top) {
  const keys = ["--git-dir", "--git-common-dir", "--git-path", "hooks", "--git-path", "config"];
  let result = git(["rev-parse", "--path-format=absolute", ...keys], top);
  if (result.status !== 0) {
    // git older than 2.31: relative output, resolved against the toplevel.
    result = git(["rev-parse", ...keys], top);
  }
  if (result.status !== 0) {
    throw new Error(formatGitFailure(["rev-parse", ...keys], result));
  }
  const [gitDir, commonDir, hooksDir, configPath] = result.stdout.split("\n").map((line) => path.resolve(top, line.trim()));
  return { gitDir, commonDir, hooksDir, configPath };
}

function symbolicHead(top) {
  const result = git(["symbolic-ref", "-q", "HEAD"], top);
  return result.status === 0 ? result.stdout.trim() || null : null;
}

/** Every ref and its object, except this plugin's own snapshot refs. */
function readRefs(top) {
  const out = gitChecked(["for-each-ref", "--format=%(refname)%00%(objectname)"], top);
  const refs = [];
  for (const line of out.split("\n")) {
    const [name, object] = line.split("\0");
    if (name && !name.startsWith(SNAPSHOT_REF_PREFIX)) {
      refs.push([name, object]);
    }
  }
  return refs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function readHooks(hooksDir) {
  const { files } = walkFiles(hooksDir, HOOKS_WALK_LIMIT);
  return files.sort().map((file) => [file, hashFile(file) ?? "missing"]);
}

function readHeadFile(gitDir) {
  try {
    return fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
  } catch {
    return "missing";
  }
}

function isAncestor(top, ancestor, descendant) {
  if (!ancestor) {
    return true;
  }
  if (!descendant) {
    return false;
  }
  return git(["merge-base", "--is-ancestor", ancestor, descendant], top).status === 0;
}

function diffMaps(beforeEntries, afterEntries) {
  const before = new Map(beforeEntries);
  const after = new Map(afterEntries);
  const added = [];
  const removed = [];
  const modified = [];
  for (const [key, value] of after) {
    if (!before.has(key)) {
      added.push(key);
    } else if (before.get(key) !== value) {
      modified.push(key);
    }
  }
  for (const key of before.keys()) {
    if (!after.has(key)) {
      removed.push(key);
    }
  }
  return { added, removed, modified };
}

// ---------------------------------------------------------------------------
// Read-only fingerprint

const FINGERPRINT_DIFF_ARGS = [
  "diff",
  "--binary",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/"
];

function fingerprintRoot(root, limit) {
  let top = null;
  try {
    top = ensureGitRepository(root);
    return fingerprintGitRoot(root, top, limit);
  } catch (error) {
    // Recorded, not thrown: compareFingerprints lists the root as not checked.
    return { root, top, error: error.message, head: null, diffHash: null, entries: [], internals: [], notChecked: [] };
  }
}

function fingerprintGitRoot(root, top, limit) {
  const head = getHeadSha(top);
  const base = head ?? emptyTreeId(top);
  const diffHash = hashGitOutput([...FINGERPRINT_DIFF_ARGS, base], top);
  const entries = [];
  const notChecked = [];

  // Tracked files that differ from HEAD: per-path stat, so a second edit to an
  // already-modified file is attributed to that path (R2-17).
  for (const rel of splitNul(gitChecked(["diff", "--name-only", "-z", "--no-renames", base], top))) {
    const absolute = path.join(top, rel);
    entries.push([absolute, `T:${statSignature(absolute)}`]);
  }

  const addListed = (rel) => {
    const absolute = path.join(top, rel);
    if (rel.endsWith("/")) {
      // A collapsed directory: count first, list one by one only under the limit (O9).
      const dir = absolute.replace(/[\\/]+$/, "");
      const walk = walkFiles(dir, limit);
      if (walk.overLimit) {
        notChecked.push(dir);
        return;
      }
      for (const file of walk.files) {
        entries.push([file, statSignature(file)]);
      }
      return;
    }
    entries.push([absolute, statSignature(absolute)]);
  };

  // Untracked, not ignored (nested repositories show up as `dir/`).
  for (const rel of splitNul(gitChecked(["ls-files", "--others", "--exclude-standard", "-z"], top))) {
    addListed(rel);
  }
  // Ignored: whole ignored directories are collapsed to `dir/` by --directory.
  for (const rel of splitNul(
    gitChecked(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], top)
  )) {
    addListed(rel);
  }

  const paths = gitPaths(top);
  const internals = [
    [paths.configPath, hashFile(paths.configPath) ?? "missing"],
    ...readHooks(paths.hooksDir),
    [path.join(paths.gitDir, "HEAD"), readHeadFile(paths.gitDir)],
    ...readRefs(top).map(([name, object]) => [path.join(paths.commonDir, name), object])
  ];

  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { root, top, error: null, head, diffHash, entries, internals, notChecked: notChecked.sort() };
}

/**
 * Fingerprint each root before or after a read-only run (design "Change detection").
 * JSON-serializable: bigint stats are stored as strings.
 * @param {string[]} roots
 * @param {{ ignoredDirFileLimit?: number }} options
 */
export function fingerprint(roots, options = {}) {
  const limit = options.ignoredDirFileLimit ?? IGNORED_DIR_FILE_LIMIT;
  return {
    version: 1,
    takenAt: new Date().toISOString(),
    ignoredDirFileLimit: limit,
    roots: roots.map((root) => fingerprintRoot(root, limit))
  };
}

/**
 * Compare two fingerprints and label the differences (E26).
 * @param {ReturnType<typeof fingerprint>} before
 * @param {ReturnType<typeof fingerprint>} after
 * @param {{ model?: { steps?: object[], init?: { cwd?: string } | null } | null, roots?: string[] }} options
 * @returns {{ changed: string[], breach: boolean, breachReasons: string[], outsideWrites: string[],
 *   unknownCause: string[], notChecked: string[] }}
 */
export function compareFingerprints(before, after, options = {}) {
  const changed = new Set();
  const notChecked = new Set();
  const afterByRoot = new Map(after.roots.map((entry) => [entry.root, entry]));

  for (const pre of before.roots) {
    const post = afterByRoot.get(pre.root);
    if (!post || pre.error || post.error) {
      notChecked.add(pre.top ?? pre.root);
      continue;
    }
    const skipped = [...new Set([...pre.notChecked, ...post.notChecked])];
    for (const dir of skipped) {
      notChecked.add(dir);
    }
    const counted = (entry) => !skipped.some((dir) => isInside(entry[0], dir));
    const fileDiff = diffMaps(pre.entries.filter(counted), post.entries.filter(counted));
    const fileChanges = [...fileDiff.added, ...fileDiff.removed, ...fileDiff.modified];
    for (const file of fileChanges) {
      changed.add(file);
    }
    const internalDiff = diffMaps(pre.internals, post.internals);
    for (const item of [...internalDiff.added, ...internalDiff.removed, ...internalDiff.modified]) {
      changed.add(item);
    }
    if (pre.diffHash !== post.diffHash) {
      const trackedPaths = new Set(
        [...pre.entries, ...post.entries].filter(([, sig]) => sig.startsWith("T:")).map(([file]) => file)
      );
      if (!fileChanges.some((file) => trackedPaths.has(file))) {
        // Tracked content differs but no single path explains it.
        changed.add(pre.top);
      }
    }
  }
  for (const post of after.roots) {
    if (!before.roots.some((pre) => pre.root === post.root)) {
      notChecked.add(post.top ?? post.root);
    }
  }

  const model = options.model ?? null;
  const steps = Array.isArray(model?.steps) ? model.steps : [];
  const baseDir = model?.init?.cwd ?? options.roots?.[0] ?? before.roots[0]?.root ?? process.cwd();
  const rootDirs = [
    ...new Set(
      [...(options.roots ?? []), ...before.roots.map((entry) => entry.root), ...before.roots.map((entry) => entry.top)]
        .filter(Boolean)
        .map((dir) => canonicalPath(dir))
    )
  ];
  const insideRoots = (candidate) => rootDirs.some((dir) => isInside(candidate, dir));

  const breachReasons = [];
  const outsideWrites = new Set();
  const targets = [];
  for (const step of steps) {
    if (step.kind !== "write" && step.kind !== "command") {
      continue;
    }
    const target = step.path ? canonicalPath(path.resolve(baseDir, step.path)) : null;
    if (target) {
      targets.push({ step, target });
    }
    if (step.outcome !== "done") {
      continue;
    }
    if (step.kind === "command") {
      breachReasons.push(`command step ${step.index} succeeded: ${step.command ?? step.tool}`);
    } else if (!target) {
      breachReasons.push(`write step ${step.index} (${step.tool}) succeeded with no target path`);
    } else if (insideRoots(target)) {
      breachReasons.push(`write step ${step.index} (${step.tool}) succeeded on ${target}`);
    } else {
      outsideWrites.add(target);
    }
  }

  const unknownCause = [];
  const changedList = [...changed].sort();
  for (const file of changedList) {
    const canonical = canonicalPath(file);
    const hit = targets.find(({ target }) => isInside(canonical, target));
    if (hit) {
      breachReasons.push(`${file} changed and was targeted by ${hit.step.kind} step ${hit.step.index} (${hit.step.tool})`);
    } else {
      unknownCause.push(file);
    }
  }

  return {
    changed: changedList,
    breach: breachReasons.length > 0,
    breachReasons,
    outsideWrites: [...outsideWrites].sort(),
    unknownCause,
    notChecked: [...notChecked].sort()
  };
}

// ---------------------------------------------------------------------------
// Write-run snapshot (E5, E30)

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function validateRunId(runId, cwd) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId) || runId.includes("..") || /(\.lock|\.)$/.test(runId)) {
    throw new Error(`Invalid run id for a snapshot ref: ${JSON.stringify(runId)}`);
  }
  if (git(["check-ref-format", `${SNAPSHOT_REF_PREFIX}${runId}`], cwd).status !== 0) {
    throw new Error(`Invalid run id for a snapshot ref: ${JSON.stringify(runId)}`);
  }
}

/** Untracked (not ignored) paths with their sizes; collapsed nested repositories are walked. */
function listUntracked(top, byteBudget) {
  const items = [];
  let total = 0;
  for (const rel of splitNul(gitChecked(["ls-files", "--others", "--exclude-standard", "-z"], top))) {
    const absolute = path.join(top, rel);
    let bytes = 0;
    if (rel.endsWith("/")) {
      const { files } = walkFiles(absolute.replace(/[\\/]+$/, ""));
      for (const file of files) {
        try {
          bytes += fs.lstatSync(file).size;
        } catch {
          // vanished: nothing to back up
        }
        if (total + bytes > byteBudget) {
          break;
        }
      }
    } else {
      try {
        bytes = fs.lstatSync(absolute).size;
      } catch {
        continue;
      }
    }
    total += bytes;
    items.push({ rel: rel.replace(/[\\/]+$/, ""), absolute: absolute.replace(/[\\/]+$/, ""), bytes, dir: rel.endsWith("/") });
  }
  return { items, total };
}

function untrackedSignatures(top) {
  const entries = [];
  for (const rel of splitNul(gitChecked(["ls-files", "--others", "--exclude-standard", "-z"], top))) {
    const absolute = path.join(top, rel);
    if (rel.endsWith("/")) {
      for (const file of walkFiles(absolute.replace(/[\\/]+$/, "")).files) {
        entries.push([file, statSignature(file)]);
      }
    } else {
      entries.push([absolute, statSignature(absolute)]);
    }
  }
  return entries;
}

function indexSignatures(top) {
  return splitNul(gitChecked(["ls-files", "-z"], top)).map((rel) => {
    const absolute = path.join(top, rel);
    return [absolute, statSignature(absolute)];
  });
}

function stashCreate(top, runId) {
  const args = ["stash", "create", `antigravity snapshot ${runId}`];
  let result = git(args, top);
  if (result.status !== 0 && /tell me who you are|auto-detect|empty ident|no email|no name/i.test(String(result.stderr))) {
    // No git identity configured: the stash commit still needs one.
    result = git(args, top, { env: IDENTITY_FALLBACK });
  }
  if (result.error || result.status !== 0) {
    throw new GuardRefusal(`Could not snapshot tracked changes in ${top}: ${formatGitFailure(args, result)}`, {
      reason: "stash-failed",
      root: top
    });
  }
  return result.stdout.trim() || null;
}

function snapshotRoot(plan, index, runId, runDir) {
  const { root, top, items } = plan;
  const paths = gitPaths(top);
  const head = getHeadSha(top);
  const branchRef = symbolicHead(top);

  let stashSha = null;
  let stashRef = null;
  if (head) {
    stashSha = stashCreate(top, runId);
    if (stashSha) {
      stashRef = `${SNAPSHOT_REF_PREFIX}${runId}`;
      gitChecked(["update-ref", "-m", `antigravity write snapshot ${runId}`, stashRef, stashSha], top);
    }
  }

  let untrackedTar = null;
  if (items.length > 0) {
    const listPath = path.join(runDir, `untracked-${index}.list`);
    untrackedTar = path.join(runDir, `untracked-${index}.tar.gz`);
    // `./` keeps a name that starts with `-` from reading as a tar option.
    fs.writeFileSync(listPath, items.map((item) => `./${item.rel}\0`).join(""));
    const tarArgs = ["-czf", untrackedTar, "-C", top, "--null", "-T", listPath];
    const result = spawnSync("tar", tarArgs, { encoding: "utf8", shell: false, windowsHide: true });
    fs.rmSync(listPath, { force: true });
    if (result.error || result.status !== 0) {
      throw new GuardRefusal(
        `Could not archive the untracked files of ${top}: ${result.error ? result.error.message : String(result.stderr).trim()}`,
        { reason: "tar-failed", root: top }
      );
    }
  }

  return {
    root,
    top,
    gitDir: paths.gitDir,
    commonDir: paths.commonDir,
    hooksDir: paths.hooksDir,
    configPath: paths.configPath,
    head,
    branchRef,
    stashSha,
    stashRef,
    untrackedTar,
    untrackedCount: items.length,
    untrackedBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    untracked: untrackedSignatures(top),
    // Without a commit there is no stash; compare index files by stat instead.
    indexFiles: head ? null : indexSignatures(top),
    configHash: hashFile(paths.configPath),
    hooks: readHooks(paths.hooksDir),
    headFile: readHeadFile(paths.gitDir),
    refs: readRefs(top)
  };
}

/**
 * Snapshot every root before a write run (design "Pre-run snapshot, write profile").
 * Throws GuardRefusal when a root is not a git repository or untracked files
 * exceed `maxUntrackedBytes` in total (E5); nothing is written in that case.
 * Also prunes `refs/antigravity/*` to the newest `keepRefs` per repository (E30).
 * @param {string[]} roots workspace root and every --add-dir root
 * @param {{ runId: string, runDir: string, maxUntrackedBytes?: number, keepRefs?: number }} options
 */
export function takeWriteSnapshot(roots, options = {}) {
  const { runId, runDir } = options;
  const maxUntrackedBytes = options.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  const keepRefs = options.keepRefs ?? DEFAULT_KEEP_REFS;
  if (!runDir) {
    throw new Error("takeWriteSnapshot needs a runDir.");
  }
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new GuardRefusal("--write needs a git workspace.", { reason: "no-roots" });
  }

  const tops = [];
  for (const root of roots) {
    let top;
    try {
      top = ensureGitRepository(root);
    } catch (error) {
      throw new GuardRefusal(
        `--write needs git repositories for the workspace and every --add-dir: ${root} is not inside one (${error.message})`,
        { reason: "not-git", root }
      );
    }
    if (!tops.some((entry) => entry.top === top)) {
      tops.push({ root, top });
    }
  }
  validateRunId(runId, tops[0].top);

  // Size everything first, so a refusal leaves no ref and no tarball behind.
  let total = 0;
  const plans = tops.map(({ root, top }) => {
    const { items, total: rootTotal } = listUntracked(top, maxUntrackedBytes - total);
    total += rootTotal;
    return { root, top, items };
  });
  if (total > maxUntrackedBytes) {
    const largest = plans
      .flatMap((plan) => plan.items.map((item) => ({ path: item.absolute, bytes: item.bytes })))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, LARGEST_PATHS_SHOWN);
    throw new GuardRefusal(
      [
        `--write refused: untracked files total at least ${formatBytes(total)}, above the ${formatBytes(maxUntrackedBytes)} snapshot cap.`,
        "Largest untracked paths:",
        ...largest.map((entry) => `  ${entry.path} (${formatBytes(entry.bytes)})`),
        "Commit them, add them to .gitignore, or move them out of the workspace, then retry."
      ].join("\n"),
      { reason: "untracked-too-large", totalBytes: total, maxBytes: maxUntrackedBytes, largest }
    );
  }

  fs.mkdirSync(runDir, { recursive: true });
  const snapshotRoots = plans.map((plan, index) => snapshotRoot(plan, index, runId, runDir));
  const pruned = [];
  for (const entry of snapshotRoots) {
    const protect = entry.stashRef ? [entry.stashRef] : [];
    for (const ref of pruneAntigravityRefs(entry.top, keepRefs, { protect })) {
      pruned.push({ top: entry.top, ref });
    }
  }

  return {
    version: 1,
    runId,
    runDir,
    takenAt: new Date().toISOString(),
    maxUntrackedBytes,
    untrackedBytes: total,
    roots: snapshotRoots,
    pruned
  };
}

function trackedChanges(entry) {
  if (entry.stashSha || entry.head) {
    const base = entry.stashSha ?? entry.head;
    const result = git(["diff", "--name-only", "-z", "--no-renames", base], entry.top);
    if (result.error || result.status !== 0) {
      return { files: [], error: formatGitFailure(["diff", "--name-only", base], result) };
    }
    return { files: splitNul(result.stdout).map((rel) => path.join(entry.top, rel)), error: null };
  }
  const diff = diffMaps(entry.indexFiles ?? [], indexSignatures(entry.top));
  return { files: [...diff.added, ...diff.removed, ...diff.modified], error: null };
}

/**
 * After a write run: files changed since the snapshot, and the git internals
 * check (E30). HEAD and the pre-run branch may only move to descendants of the
 * pre-run HEAD; any other ref change, or any change to .git/config or hooks,
 * yields a warning starting "git internals changed". refs/antigravity/* are ignored.
 * @param {ReturnType<typeof takeWriteSnapshot>} snapshot
 * @param {{ overlappingRuns?: string[] } | string[]} options run ids of write runs on the same repo that overlapped this one
 * @returns {{ changedFiles: string[], warnings: string[] }}
 */
export function checkWriteAfter(snapshot, options = {}) {
  const overlappingRuns = Array.isArray(options) ? options : options.overlappingRuns ?? [];
  const changed = new Set();
  const warnings = [];

  for (const entry of snapshot.roots) {
    const q = shellQuote(entry.top);
    const tracked = trackedChanges(entry);
    if (tracked.error) {
      warnings.push(`Could not compare tracked files in ${entry.top} with the snapshot: ${tracked.error}`);
    }
    for (const file of tracked.files) {
      changed.add(file);
    }
    const untrackedDiff = diffMaps(entry.untracked, untrackedSignatures(entry.top));
    for (const file of [...untrackedDiff.added, ...untrackedDiff.removed, ...untrackedDiff.modified]) {
      changed.add(file);
    }

    // refs/antigravity/* are outside the internals rule, but losing this run's
    // own ref would break the restore commands: say how to restore without it.
    if (entry.stashRef) {
      const own = git(["rev-parse", "-q", "--verify", entry.stashRef], entry.top);
      if (own.status !== 0 || own.stdout.trim() !== entry.stashSha) {
        warnings.push(
          `The snapshot ref ${entry.stashRef} in ${entry.top} was deleted or moved during the run; restore tracked files with: git -C ${q} stash apply --index ${entry.stashSha}`
        );
      }
    }

    const issues = [];
    const steps = [];

    if (hashFile(entry.configPath) !== entry.configHash) {
      issues.push(`${entry.configPath} changed`);
      steps.push(`inspect it: git -C ${q} config --local --list --show-origin`);
    }
    const hookDiff = diffMaps(entry.hooks, readHooks(entry.hooksDir));
    for (const file of hookDiff.added) {
      issues.push(`hook added: ${file}`);
      steps.push(`rm -- ${shellQuote(file)}   # unless you added it yourself`);
    }
    for (const file of hookDiff.modified) {
      issues.push(`hook changed: ${file}`);
      steps.push(`inspect ${shellQuote(file)} before the next git command`);
    }
    for (const file of hookDiff.removed) {
      issues.push(`hook removed: ${file}`);
    }

    const branchRef = symbolicHead(entry.top);
    const head = getHeadSha(entry.top);
    if (branchRef !== entry.branchRef) {
      issues.push(
        `HEAD now ${branchRef ? `points at ${branchRef}` : `is detached at ${head}`} (was ${entry.branchRef ?? `detached at ${entry.head}`})`
      );
      steps.push(
        entry.branchRef
          ? `git -C ${q} symbolic-ref HEAD ${shellQuote(entry.branchRef)}`
          : `git -C ${q} update-ref --no-deref HEAD ${entry.head}`
      );
    } else if (!entry.branchRef && head !== entry.head && !isAncestor(entry.top, entry.head, head)) {
      issues.push(`HEAD moved to ${head}, which does not descend from the pre-run HEAD ${entry.head}`);
      steps.push(`git -C ${q} update-ref --no-deref HEAD ${entry.head}`);
    }

    const currentRefs = readRefs(entry.top);
    const refDiff = diffMaps(entry.refs, currentRefs);
    const beforeRefs = new Map(entry.refs);
    const afterRefs = new Map(currentRefs);
    for (const ref of [...refDiff.added, ...refDiff.modified]) {
      const now = afterRefs.get(ref);
      if (ref === entry.branchRef && isAncestor(entry.top, entry.head, now)) {
        continue; // the current branch moved forward: the run's own commits
      }
      if (refDiff.added.includes(ref)) {
        issues.push(`ref created: ${ref} at ${now}`);
        steps.push(`git -C ${q} update-ref -d ${shellQuote(ref)}`);
      } else if (ref === entry.branchRef) {
        issues.push(`${ref} moved to ${now}, which does not descend from the pre-run HEAD ${entry.head}`);
        steps.push(`git -C ${q} update-ref ${shellQuote(ref)} ${beforeRefs.get(ref)}`);
      } else {
        issues.push(`ref moved: ${ref} ${beforeRefs.get(ref)} -> ${now}`);
        steps.push(`git -C ${q} update-ref ${shellQuote(ref)} ${beforeRefs.get(ref)}`);
      }
    }
    for (const ref of refDiff.removed) {
      issues.push(`ref deleted: ${ref} (was ${beforeRefs.get(ref)})`);
      steps.push(`git -C ${q} update-ref ${shellQuote(ref)} ${beforeRefs.get(ref)}`);
    }

    if (issues.length > 0) {
      const lines = [
        `git internals changed in ${entry.top} during write run ${snapshot.runId}:`,
        ...issues.map((issue) => `- ${issue}`),
        "Restore steps:",
        ...steps.map((step) => `  ${step}`),
        `  then restore files with the snapshot restore commands (shown for run ${snapshot.runId}).`
      ];
      if (overlappingRuns.length > 0) {
        lines.push(
          `Write runs on this repository that overlapped this one may have caused this: ${overlappingRuns.join(", ")}.`
        );
      }
      warnings.push(lines.join("\n"));
    }
  }

  return { changedFiles: [...changed].sort(), warnings };
}

/**
 * Shell lines that put every root back to its pre-run state: HEAD, tracked
 * files (stash ref) and untracked files (tarball). Values are quoted for sh.
 * @param {ReturnType<typeof takeWriteSnapshot>} snapshot
 * @returns {string[]}
 */
export function restoreCommands(snapshot) {
  const lines = [];
  for (const entry of snapshot.roots) {
    const q = shellQuote(entry.top);
    lines.push(`# Restore ${entry.top} to its state before write run ${snapshot.runId}. This discards every change made since then.`);
    if (entry.head) {
      lines.push(
        entry.branchRef
          ? `git -C ${q} symbolic-ref HEAD ${shellQuote(entry.branchRef)}`
          : `git -C ${q} update-ref --no-deref HEAD ${entry.head}`
      );
      lines.push(`git -C ${q} reset --hard ${entry.head}`);
      if (entry.stashRef) {
        lines.push(`git -C ${q} stash apply --index ${shellQuote(entry.stashRef)}`);
      }
    } else {
      lines.push(`# ${entry.top} had no commit before the run, so git cannot restore its tracked files.`);
    }
    if (entry.untrackedTar) {
      lines.push(`tar -xzf ${shellQuote(entry.untrackedTar)} -C ${q}`);
    }
    lines.push(`# Untracked files created by the run stay; list them with: git -C ${q} clean -nd`);
  }
  lines.push(`# ${IGNORED_FILES_NOTE}`);
  return lines;
}

/**
 * Keep the newest `keep` refs under refs/antigravity/ by committer date; delete the rest.
 * @returns {string[]} the deleted refs
 */
export function pruneAntigravityRefs(root, keep = DEFAULT_KEEP_REFS, options = {}) {
  const top = ensureGitRepository(root);
  const keepCount = Math.max(0, Math.floor(Number(keep) || 0));
  const refs = gitChecked(
    ["for-each-ref", "--sort=-refname", "--sort=-committerdate", "--format=%(refname)", SNAPSHOT_REF_PREFIX],
    top
  )
    .split("\n")
    .filter(Boolean);
  const protect = new Set(options.protect ?? []);
  const kept = new Set(refs.slice(0, keepCount));
  const doomed = refs.filter((ref) => !kept.has(ref) && !protect.has(ref));
  if (doomed.length > 0) {
    gitChecked(["update-ref", "--stdin"], top, { input: doomed.map((ref) => `delete ${ref}\n`).join("") });
  }
  return doomed;
}
