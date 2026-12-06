// SPDX-License-Identifier: Apache-2.0
// Adapted from xai-org/grok-build-plugin-cc (commit 8070d2f), plugins/grok-build/scripts/lib/git.mjs. Modified for antigravity-plugin-cc.

// Git helpers for the bridge: repository root, review target selection and
// the review context that goes into a read-only prompt.
//
// Review context follows design E15: whole per-file diffs are inlined in order
// until `maxInlineBytes` (256 KB); every file after that is listed with its
// `git diff --stat` line so agy reads it directly from the workspace (the
// read-only profile denies commands but allows reading files). Untracked files
// are reviewable and are inlined as new-file diffs within the same cap.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

export const DEFAULT_MAX_INLINE_BYTES = 256 * 1024;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8000;
const MAX_LOG_LINES = 200;

// GIT_OPTIONAL_LOCKS=0 keeps read commands from refreshing and rewriting the
// index, so a read-only fingerprint never writes inside the repository.
const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

// Diff options every review diff uses: explicit prefixes override
// diff.noprefix / diff.mnemonicPrefix so headers always read `a/<p> b/<p>`;
// no renames so every changed path is listed under its own name.
const REVIEW_DIFF_OPTIONS = [
  "--no-color",
  "--no-ext-diff",
  "--no-renames",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/"
];

/**
 * Run git with an argument array (never a shell). Repository-derived values
 * such as branch names stay literal.
 * @returns {{ status: number|null, signal: string|null, stdout: any, stderr: any, error: Error|null }}
 */
export function git(args, cwd, options = {}) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, ...GIT_ENV, ...(options.env ?? {}) },
    encoding: options.encoding === "buffer" ? undefined : options.encoding ?? "utf8",
    maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
    input: options.input,
    stdio: options.stdio,
    windowsHide: true,
    shell: false
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? (options.encoding === "buffer" ? Buffer.alloc(0) : ""),
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function formatGitFailure(args, result) {
  const stderr = String(result.stderr ?? "").trim();
  const reason = result.error ? result.error.message : `exit ${result.status ?? result.signal}`;
  return `git ${args.join(" ")} failed (${reason})${stderr ? `: ${stderr}` : ""}`;
}

/** Run git and return stdout; throw on any failure. */
export function gitChecked(args, cwd, options = {}) {
  const result = git(args, cwd, options);
  if (result.error || result.status !== 0) {
    throw new Error(formatGitFailure(args, result));
  }
  return result.stdout;
}

export function splitNul(text) {
  return String(text).split("\0").filter(Boolean);
}

export function ensureGitRepository(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Directory not found: ${cwd}`);
  }
  const result = git(["rev-parse", "--show-toplevel"], cwd);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export const getRepoRoot = ensureGitRepository;

/** Full sha of HEAD, or null on an unborn branch. */
export function getHeadSha(cwd) {
  const result = git(["rev-parse", "-q", "--verify", "HEAD^{commit}"], cwd);
  return result.status === 0 ? result.stdout.trim() || null : null;
}

export function hasHead(cwd) {
  return getHeadSha(cwd) !== null;
}

export function getCurrentBranch(cwd) {
  return gitChecked(["branch", "--show-current"], cwd).trim() || "HEAD";
}

/** The empty tree id for this repository's hash format (SHA-1 or SHA-256). */
export function emptyTreeId(cwd) {
  return gitChecked(["hash-object", "-t", "tree", "--stdin"], cwd, { input: "" }).trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(["symbolic-ref", "refs/remotes/origin/HEAD"], cwd);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      return remoteHead.replace("refs/remotes/origin/", "");
    }
  }

  for (const candidate of ["main", "master", "trunk"]) {
    if (git(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], cwd).status === 0) {
      return candidate;
    }
    if (git(["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`], cwd).status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getWorkingTreeState(cwd) {
  const staged = splitNul(gitChecked(["diff", "--cached", "--name-only", "-z", "--no-renames"], cwd));
  const unstaged = splitNul(gitChecked(["diff", "--name-only", "-z", "--no-renames"], cwd));
  const untracked = splitNul(gitChecked(["ls-files", "--others", "--exclude-standard", "-z"], cwd));
  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

const SUPPORTED_SCOPES = new Set(["auto", "working-tree", "branch"]);

/**
 * Pick what a review or critique looks at.
 * @param {string} cwd
 * @param {{ base?: string|null, scope?: 'auto'|'working-tree'|'branch' }} options
 * @returns {{ mode: 'working-tree'|'branch', label: string, baseRef?: string, explicit: boolean }}
 */
export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;

  if (!SUPPORTED_SCOPES.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (baseRef) {
    return { mode: "branch", label: `branch diff against ${baseRef}`, baseRef, explicit: true };
  }

  if (requestedScope === "working-tree") {
    return { mode: "working-tree", label: "working tree diff", explicit: true };
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return { mode: "branch", label: `branch diff against ${detectedBase}`, baseRef: detectedBase, explicit: true };
  }

  const state = getWorkingTreeState(cwd);
  // A repository without commits has no branch to compare: review its working tree.
  if (state.isDirty || !hasHead(cwd)) {
    return { mode: "working-tree", label: "working tree diff", explicit: false };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return { mode: "branch", label: `branch diff against ${detectedBase}`, baseRef: detectedBase, explicit: false };
}

// ---------------------------------------------------------------------------
// Review context (E15)

/** Quote a path the way git does in diff headers when it holds special characters. */
export function quoteGitPath(prefixed) {
  if (!/["\\\x00-\x1f\x7f]/.test(prefixed)) {
    return prefixed;
  }
  const escapes = { '"': '\\"', "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\b": "\\b", "\f": "\\f", "\v": "\\v", "\x07": "\\a" };
  let out = '"';
  for (const ch of prefixed) {
    if (escapes[ch]) {
      out += escapes[ch];
    } else if (/[\x00-\x1f\x7f]/.test(ch)) {
      out += `\\${ch.charCodeAt(0).toString(8).padStart(3, "0")}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

function diffHeaderFor(relPath) {
  return `diff --git ${quoteGitPath(`a/${relPath}`)} ${quoteGitPath(`b/${relPath}`)}`;
}

/**
 * Split raw `git diff` output into per-file groups. A path whose type changed
 * produces two consecutive `diff --git` sections with the same header line;
 * they form one group. `truncated` marks output cut short by maxBuffer: the
 * last section may then be incomplete.
 */
function splitDiffGroups(buffer, truncated) {
  const marker = Buffer.from("\ndiff --git ");
  const starts = [];
  if (buffer.subarray(0, 11).toString("latin1") === "diff --git ") {
    starts.push(0);
  }
  let index = buffer.indexOf(marker, 0);
  while (index !== -1) {
    starts.push(index + 1);
    index = buffer.indexOf(marker, index + 1);
  }

  const groups = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : buffer.length;
    const bytes = buffer.subarray(start, end);
    const newline = bytes.indexOf(0x0a);
    const header = bytes.subarray(0, newline === -1 ? bytes.length : newline).toString("utf8");
    const complete = i + 1 < starts.length || !truncated;
    const last = groups[groups.length - 1];
    if (last && last.header === header) {
      last.parts.push(bytes);
      last.complete = last.complete && complete;
    } else {
      groups.push({ header, parts: [bytes], complete });
    }
  }
  return groups.map((group) => {
    const bytes = Buffer.concat(group.parts);
    return { header: group.header, bytes, complete: group.complete };
  });
}

function readStatLines(root, diffRange, names) {
  const statArgs = ["-c", "core.quotepath=false", "diff", ...REVIEW_DIFF_OPTIONS, "--stat=4096,3800", "--stat-graph-width=20", ...diffRange];
  const result = git(statArgs, root);
  const lines = result.status === 0 ? result.stdout.split("\n").filter((line) => line.trim()) : [];
  const map = new Map();
  if (lines.length === names.length + 1) {
    names.forEach((name, i) => map.set(name, lines[i].trim()));
    return map;
  }
  // Fallback: exact per-path counts from numstat.
  const numstat = git(["diff", ...REVIEW_DIFF_OPTIONS, "--numstat", "-z", ...diffRange], root);
  if (numstat.status === 0) {
    for (const record of splitNul(numstat.stdout)) {
      const match = /^(\S+)\t(\S+)\t([\s\S]*)$/.exec(record);
      if (match) {
        const [, added, deleted, name] = match;
        map.set(name, added === "-" ? `${name} | Bin` : `${name} | +${added} -${deleted}`);
      }
    }
  }
  return map;
}

function trackedDiffChunks(root, diffRange, names, maxInlineBytes) {
  // Read at most a little over the cap: nothing past it can be inlined.
  const result = git(["-c", "core.quotepath=false", "diff", ...REVIEW_DIFF_OPTIONS, ...diffRange], root, {
    encoding: "buffer",
    maxBuffer: maxInlineBytes + 1
  });
  const truncated = Boolean(result.error && /** @type {any} */ (result.error).code === "ENOBUFS");
  if (result.error && !truncated) {
    throw result.error;
  }
  if (!truncated && result.status !== 0) {
    throw new Error(formatGitFailure(["diff", ...diffRange], result));
  }
  const groups = splitDiffGroups(result.stdout, truncated);

  // Group k belongs to names[k] (same diff queue, same order). Check it.
  const chunks = [];
  for (let k = 0; k < groups.length && k < names.length; k += 1) {
    if (groups[k].header !== diffHeaderFor(names[k])) {
      return perFileDiffChunks(root, diffRange, names, maxInlineBytes);
    }
    chunks.push({ path: names[k], bytes: groups[k].bytes, complete: groups[k].complete });
  }
  if (!truncated && groups.length !== names.length) {
    return perFileDiffChunks(root, diffRange, names, maxInlineBytes);
  }
  return chunks;
}

// Slow path, used only if the combined output cannot be split safely.
function perFileDiffChunks(root, diffRange, names, maxInlineBytes) {
  const chunks = [];
  let used = 0;
  for (const name of names) {
    const result = git(
      ["-c", "core.quotepath=false", "--literal-pathspecs", "diff", ...REVIEW_DIFF_OPTIONS, ...diffRange, "--", name],
      root,
      { encoding: "buffer", maxBuffer: maxInlineBytes - used + 1 }
    );
    const complete = !result.error && result.status === 0;
    chunks.push({ path: name, bytes: result.stdout, complete });
    if (!complete) {
      break;
    }
    used += result.stdout.length;
    if (used > maxInlineBytes) {
      break;
    }
  }
  return chunks;
}

function isProbablyText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, BINARY_SNIFF_BYTES));
  return !sample.includes(0);
}

function readHead(absolute, length) {
  const fd = fs.openSync(absolute, "r");
  try {
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Describe one untracked path as a new-file diff when it is small enough.
 * @returns {{ chunk: Buffer|null, stat: string, inlinable: boolean }}
 */
function untrackedEntry(root, relPath, remainingBytes) {
  const header = diffHeaderFor(relPath.replace(/\/$/, ""));
  if (relPath.endsWith("/")) {
    return { chunk: null, stat: `${relPath} | untracked directory (nested repository)`, inlinable: false };
  }
  const absolute = path.join(root, relPath);
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return { chunk: null, stat: `${relPath} | untracked, unreadable`, inlinable: false };
  }
  if (stat.isSymbolicLink()) {
    let target = "";
    try {
      target = fs.readlinkSync(absolute);
    } catch {
      return { chunk: null, stat: `${relPath} | untracked symlink, unreadable`, inlinable: false };
    }
    const text = `${header}\nnew file mode 120000\n--- /dev/null\n+++ ${quoteGitPath(`b/${relPath}`)}\n@@ -0,0 +1 @@\n+${target}\n\\ No newline at end of file\n`;
    return { chunk: Buffer.from(text, "utf8"), stat: `${relPath} | untracked symlink`, inlinable: true };
  }
  if (!stat.isFile()) {
    return { chunk: null, stat: `${relPath} | untracked, not a regular file`, inlinable: false };
  }
  const mode = stat.mode & 0o111 ? "100755" : "100644";
  const binaryChunk = () => {
    const text = `${header}\nnew file mode ${mode}\nBinary files /dev/null and ${quoteGitPath(`b/${relPath}`)} differ\n`;
    return { chunk: Buffer.from(text, "utf8"), stat: `${relPath} | untracked binary, ${stat.size} bytes`, inlinable: true };
  };
  let content;
  try {
    if (stat.size > remainingBytes) {
      // Too big for what is left of the cap: read only enough to tell binary from text.
      const head = readHead(absolute, BINARY_SNIFF_BYTES);
      if (!isProbablyText(head)) {
        return binaryChunk();
      }
      return { chunk: null, stat: `${relPath} | untracked, ${stat.size} bytes`, inlinable: true };
    }
    content = fs.readFileSync(absolute);
  } catch {
    return { chunk: null, stat: `${relPath} | untracked, unreadable`, inlinable: false };
  }
  if (!isProbablyText(content)) {
    return binaryChunk();
  }
  if (content.length === 0) {
    return { chunk: Buffer.from(`${header}\nnew file mode ${mode}\n`, "utf8"), stat: `${relPath} | untracked, empty`, inlinable: true };
  }
  const body = content.toString("utf8");
  const endsWithNewline = body.endsWith("\n");
  const lines = (endsWithNewline ? body.slice(0, -1) : body).split("\n");
  const range = lines.length === 1 ? "+1" : `+1,${lines.length}`;
  const text = [
    header,
    `new file mode ${mode}`,
    "--- /dev/null",
    `+++ ${quoteGitPath(`b/${relPath}`)}`,
    `@@ -0,0 ${range} @@`,
    ...lines.map((line) => `+${line}`),
    ...(endsWithNewline ? [] : ["\\ No newline at end of file"])
  ].join("\n");
  return {
    chunk: Buffer.from(`${text}\n`, "utf8"),
    stat: `${relPath} | ${lines.length} + (untracked)`,
    inlinable: true
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Collect the review context for a target from resolveReviewTarget.
 * @param {string} root any directory inside the repository
 * @param {{ mode: 'working-tree'|'branch', baseRef?: string, label?: string }} target
 * @param {{ maxInlineBytes?: number }} options
 * @returns {{ repoRoot: string, mode: string, target: object, branch: string,
 *   diffText: string, inlinedFiles: string[], notInlined: { path: string, stat: string }[],
 *   changedFiles: string[], empty: boolean, truncated: boolean, diffBytes: number,
 *   maxInlineBytes: number, commitLog: string, mergeBase: string|null,
 *   notInlinedText: string, summary: string }}
 */
export function collectReviewContext(root, target, options = {}) {
  const repoRoot = ensureGitRepository(root);
  const parsedCap = Number(options.maxInlineBytes);
  const maxInlineBytes = Number.isFinite(parsedCap) && parsedCap >= 0 ? Math.floor(parsedCap) : DEFAULT_MAX_INLINE_BYTES;
  const branch = getCurrentBranch(repoRoot);

  let diffRange;
  let untracked = [];
  let mergeBase = null;
  let commitLog = "";
  let description;

  if (target.mode === "working-tree") {
    const head = getHeadSha(repoRoot);
    diffRange = [head ?? emptyTreeId(repoRoot)];
    untracked = splitNul(gitChecked(["ls-files", "--others", "--exclude-standard", "-z"], repoRoot)).sort();
    description = "the working tree";
  } else if (target.mode === "branch") {
    if (!target.baseRef) {
      throw new Error("A branch review target needs a base ref.");
    }
    mergeBase = gitChecked(["merge-base", "HEAD", target.baseRef], repoRoot).trim();
    diffRange = [mergeBase, "HEAD"];
    commitLog = gitChecked(
      ["log", "--oneline", "--no-decorate", "--no-color", `-n${MAX_LOG_LINES}`, `${mergeBase}..HEAD`],
      repoRoot
    ).trim();
    description = `branch ${branch} against ${target.baseRef}`;
  } else {
    throw new Error(`Unsupported review target mode "${target.mode}".`);
  }

  const trackedNames = splitNul(gitChecked(["diff", ...REVIEW_DIFF_OPTIONS, "--name-only", "-z", ...diffRange], repoRoot));
  const changedFiles = [...trackedNames, ...untracked];

  if (changedFiles.length === 0) {
    return {
      repoRoot,
      mode: target.mode,
      target,
      branch,
      diffText: "",
      inlinedFiles: [],
      notInlined: [],
      changedFiles,
      empty: true,
      truncated: false,
      diffBytes: 0,
      maxInlineBytes,
      commitLog,
      mergeBase,
      notInlinedText: "",
      summary: `nothing to review: ${description} has no changes.`
    };
  }

  const inlinedFiles = [];
  const notInlined = [];
  const parts = [];
  let used = 0;
  let capReached = false;

  if (trackedNames.length > 0) {
    const chunks = trackedDiffChunks(repoRoot, diffRange, trackedNames, maxInlineBytes);
    for (const chunk of chunks) {
      if (capReached || !chunk.complete || used + chunk.bytes.length > maxInlineBytes) {
        capReached = true;
        break;
      }
      parts.push(chunk.bytes);
      used += chunk.bytes.length;
      inlinedFiles.push(chunk.path);
    }
    if (inlinedFiles.length < trackedNames.length) {
      capReached = true;
      const stats = readStatLines(repoRoot, diffRange, trackedNames);
      for (const name of trackedNames.slice(inlinedFiles.length)) {
        notInlined.push({ path: name, stat: stats.get(name) ?? `${name} | changed` });
      }
    }
  }

  for (const relPath of untracked) {
    const entry = untrackedEntry(repoRoot, relPath, capReached ? -1 : maxInlineBytes - used);
    if (!entry.inlinable) {
      notInlined.push({ path: relPath, stat: entry.stat });
      continue;
    }
    if (capReached || !entry.chunk || used + entry.chunk.length > maxInlineBytes) {
      capReached = true;
      notInlined.push({ path: relPath, stat: entry.stat });
      continue;
    }
    parts.push(entry.chunk);
    used += entry.chunk.length;
    inlinedFiles.push(relPath);
  }

  const diffText = Buffer.concat(parts).toString("utf8");
  const truncated = notInlined.length > 0;
  const fileWord = (n) => (n === 1 ? "file" : "files");
  const notInlinedText = truncated
    ? [
        `diff truncated: ${notInlined.length} ${fileWord(notInlined.length)} not inlined (cap ${formatBytes(maxInlineBytes)}).`,
        "Read these files directly from the workspace; their diff is not included above:",
        ...notInlined.map((entry) => entry.stat)
      ].join("\n")
    : "";
  const counts =
    target.mode === "working-tree"
      ? ` (${trackedNames.length} tracked, ${untracked.length} untracked)`
      : "";
  const summary = [
    `Reviewing ${description}: ${changedFiles.length} changed ${fileWord(changedFiles.length)}${counts};`,
    `${inlinedFiles.length} inlined (${formatBytes(used)}).`,
    truncated ? `diff truncated: ${notInlined.length} ${fileWord(notInlined.length)} not inlined.` : ""
  ]
    .filter(Boolean)
    .join(" ");

  return {
    repoRoot,
    mode: target.mode,
    target,
    branch,
    diffText,
    inlinedFiles,
    notInlined,
    changedFiles,
    empty: false,
    truncated,
    diffBytes: used,
    maxInlineBytes,
    commitLog,
    mergeBase,
    notInlinedText,
    summary
  };
}
