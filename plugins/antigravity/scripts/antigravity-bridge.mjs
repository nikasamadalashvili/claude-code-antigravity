#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// antigravity-bridge: a harness-neutral CLI that drives Google's Antigravity
// CLI (agy) through its print transport. Every command takes --json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs } from "./lib/args.mjs";
import { AGY_FLOOR, AGY_TESTED, parseModels, versionVerdict } from "./lib/agy.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { nodeSupported, platformSupported, readSavedPermissions, validateAddDirs } from "./lib/policy.mjs";
import { runCommand } from "./lib/process.mjs";
import {
  renderBackgroundStarted,
  renderCheck,
  renderRunResult,
  renderRunsTable,
  renderStartLine,
  renderStillRunning,
  shellQuote
} from "./lib/render.mjs";
import {
  agyBin,
  agyEnv,
  AGY_SETTINGS_DIR,
  AGY_SETTINGS_FILE,
  DEFAULT_MAX_MINUTES,
  launchRun,
  listRunsReconciled,
  readUsage,
  reconcileLost,
  requestStop,
  runWorker,
  sandboxSelfTest,
  SESSION_ENV,
  stopSessionRuns,
  waitForRun
} from "./lib/runs.mjs";
import { generateRunId, readRun, resolveStateRoot, setStateDirOverride, TERMINAL_STATUSES } from "./lib/state.mjs";

const BRIDGE_PATH = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(BRIDGE_PATH), "..");
const REVIEW_SCHEMA = path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json");
const PROMPTS_DIR = path.join(PLUGIN_ROOT, "prompts");
const DEFAULT_WAIT_SECONDS = 540;
const MAX_REVIEW_INLINE_BYTES = 256 * 1024;
const MAX_IMPORT_BYTES = 32 * 1024;

class UsageError extends Error {}

const RUN_FLAGS = {
  valueOptions: ["wait-seconds", "model", "effort", "max-minutes", "state-dir", "base", "scope"],
  booleanOptions: ["json", "background", "allow-workspace-config", "accept-saved-allows", "wait"],
  multiOptions: ["add-dir", "allow-net"]
};

function usageText() {
  return `Usage: antigravity-bridge <command> [flags]   (every command takes --json)

  check                               Node, platform, agy version, sign-in, quota, writable state
  review   [--base <ref>] [--scope auto|working-tree|branch] [run flags]
  critique [--base <ref>] [--scope auto|working-tree|branch] [run flags] [focus text]
  delegate [--write | --read-only] [--resume-last | --resume <run-or-conversation-id>] [--allow-net <host>]... [run flags] <task>
  import   [run flags]                (handoff brief on stdin, at most 32 KB)
  runs     [--all]                    runs for this repository
  show     [run-id]                   stored result (latest run when omitted)
  stop     [run-id]                   stop a run (latest active run when omitted)
  usage                               quota left and available models
  conversations                       agy conversations this plugin recorded for this repository

Run flags: [--background] [--wait-seconds N (default ${DEFAULT_WAIT_SECONDS})] [--model M] [--effort low|medium|high|xhigh|max]
           [--add-dir DIR]... [--max-minutes N (default ${DEFAULT_MAX_MINUTES})] [--allow-workspace-config] [--accept-saved-allows]
Global:    [--state-dir DIR] (or ANTIGRAVITY_BRIDGE_STATE)
`;
}

/** parseArgs plus repeatable options. */
function parse(argv, config = {}) {
  const multi = new Set(config.multiOptions ?? []);
  const collected = Object.fromEntries([...multi].map((k) => [k, []]));
  const rest = [];
  // argv arrives as separate shell words and is never re-split, so free text
  // can never turn into a flag; everything after "--" is positional text.
  const end = argv.indexOf("--");
  const tokens = end >= 0 ? argv.slice(0, end) : argv;
  const tail = end >= 0 ? argv.slice(end) : [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const key = token.startsWith("--") ? token.slice(2).split("=", 1)[0] : null;
    if (key && multi.has(key)) {
      const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
      const value = inline ?? tokens[i + 1];
      if (value === undefined) throw new UsageError(`missing value for --${key}`);
      collected[key].push(value);
      if (inline === undefined) i += 1;
      continue;
    }
    rest.push(token);
  }
  let parsed;
  try {
    parsed = parseArgs([...rest, ...tail], { ...config, unknownMode: "error" });
  } catch (error) {
    throw new UsageError(`${error.message}. Put free text after "--" if it starts with "-".`);
  }
  return { options: { ...parsed.options, ...collected }, positionals: parsed.positionals };
}

function out(text) {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function emit(json, value, text) {
  out(json ? JSON.stringify(value, null, 2) : text);
}

function readStdin() {
  if (process.stdin.isTTY) return "";
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function loadPrompt(name, values) {
  // the licence comment at the top of each template is for the repo, not for agy
  const template = fs.readFileSync(path.join(PROMPTS_DIR, `${name}.md`), "utf8").replace(/^\s*<!--[\s\S]*?-->\s*/, "");
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => (key in values ? String(values[key]) : match));
}

function refuseUnsupported() {
  if (!platformSupported()) throw new UsageError(`platform ${process.platform} is not supported: v1 runs on macOS and Linux only`);
  if (!nodeSupported()) throw new UsageError(`Node ${process.versions.node} is too old; Node 22 or newer is required`);
}

function refuseInsideSandbox() {
  const failures = sandboxSelfTest();
  if (failures.length > 0) {
    throw new UsageError(
      `refused: cannot write ${failures.map((f) => `${f.dir} (${f.error})`).join(", ")}. ` +
        "The bridge seems to run inside a sandbox (for example Claude Code's Bash sandbox), which would stop agy and its worker. " +
        "See the README section \"Running outside Claude Code's sandbox\"."
    );
  }
}

function sessionId() {
  return process.env[SESSION_ENV] || null;
}

function runOptions(options, extra = {}) {
  const waitSeconds = options["wait-seconds"] !== undefined ? Number(options["wait-seconds"]) : DEFAULT_WAIT_SECONDS;
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) throw new UsageError("--wait-seconds must be a number of seconds");
  const maxMinutes = options["max-minutes"] !== undefined ? Number(options["max-minutes"]) : DEFAULT_MAX_MINUTES;
  if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) throw new UsageError("--max-minutes must be a positive number");
  return {
    waitSeconds,
    background: Boolean(options.background),
    model: options.model ?? null,
    effort: options.effort ?? null,
    maxMinutes,
    allowWorkspaceConfig: Boolean(options["allow-workspace-config"]),
    acceptSavedAllows: Boolean(options["accept-saved-allows"]),
    allowNet: options["allow-net"] ?? [],
    ...extra
  };
}

function resolveRoots(repoRoot, addDirsRaw) {
  const checked = validateAddDirs(addDirsRaw ?? [], repoRoot, os.homedir());
  if (checked.error) throw new UsageError(checked.error);
  return { addDirs: checked.dirs, roots: [repoRoot, ...checked.dirs] };
}

async function startRun({ kind, write, repoRoot, options, prompt, jsonSchema = null, meta = {}, json }) {
  refuseInsideSandbox();
  const { addDirs, roots } = resolveRoots(repoRoot, options.addDirsRaw);
  const runId = generateRunId(kind);
  const record = launchRun({
    repoRoot,
    kind,
    write,
    roots,
    options: { ...options, addDirs, runId },
    prompt,
    jsonSchema,
    bridgePath: BRIDGE_PATH,
    meta
  });
  const startLine = renderStartLine(BRIDGE_PATH, runId);
  if (options.background) {
    emit(json, { runId, status: "queued", stopCommand: `node "${BRIDGE_PATH}" stop ${runId}` }, `${startLine}\n${renderBackgroundStarted(record, { bridgePath: BRIDGE_PATH })}`);
    return 0;
  }
  // E18: the run id and stop command come first; in JSON mode on stderr, so stdout stays one JSON value
  if (json) process.stderr.write(`${startLine}\n`);
  else out(startLine);
  const { record: final, done } = await waitForRun(repoRoot, runId, { waitSeconds: options.waitSeconds });
  if (!done) {
    emit(json, { runId, status: final.status, phase: final.phase, done: false }, renderStillRunning(final, { bridgePath: BRIDGE_PATH, waited: options.waitSeconds }));
    return 0;
  }
  emit(json, final, renderRunResult(final, { bridgePath: BRIDGE_PATH }));
  return final.status === "failed" ? 1 : 0;
}

// ---------------------------------------------------------------- commands

async function cmdReviewLike(kind, argv) {
  const { options, positionals } = parse(argv, RUN_FLAGS);
  refuseUnsupported();
  const repoRoot = ensureGitRepository(process.cwd());
  const target = resolveReviewTarget(repoRoot, { base: options.base, scope: options.scope ?? "auto" });
  const context = collectReviewContext(repoRoot, target, { maxInlineBytes: MAX_REVIEW_INLINE_BYTES });
  if (context.empty) {
    emit(options.json, { status: "nothing-to-review", target: target.label ?? null }, "Nothing to review: the selected target has no changes. No run was started and no quota was spent.");
    return 0;
  }
  const notInlined = context.notInlined ?? [];
  const truncatedNote = notInlined.length > 0 ? `Diff truncated: ${notInlined.length} file(s) not inlined; agy was asked to read them directly.` : null;
  const values = {
    target: target.label ?? context.summary ?? "",
    target_label: target.label ?? "",
    summary: context.summary ?? "",
    diff: context.diffText ?? "",
    not_inlined: notInlined.length ? notInlined.map((f) => `- ${f.path}${f.stat ? ` (${f.stat})` : ""}`).join("\n") : "(none)",
    focus: positionals.join(" ").trim() || "(none given)",
    repo_root: repoRoot
  };
  const prompt = loadPrompt(kind, values);
  const opts = runOptions(options, { addDirsRaw: options["add-dir"] });
  if (opts.allowNet.length) throw new UsageError("--allow-net applies to write delegates only");
  return startRun({
    kind,
    write: false,
    repoRoot,
    options: opts,
    prompt,
    jsonSchema: kind === "review" ? REVIEW_SCHEMA : null,
    meta: { target: values.target, truncatedNote },
    json: options.json
  });
}

function findResumeTarget(repoRoot, ref) {
  const runs = listRunsReconciled(repoRoot).filter((r) => r.conversationId);
  if (ref === true || ref === undefined) {
    const sid = sessionId();
    const delegates = runs.filter((r) => r.kind === "delegate");
    return (sid && delegates.find((r) => r.sessionId === sid)) || delegates[0] || null;
  }
  return runs.find((r) => r.id === ref || r.conversationId === ref) ?? null;
}

async function cmdDelegate(argv) {
  const { options, positionals } = parse(argv, {
    ...RUN_FLAGS,
    valueOptions: [...RUN_FLAGS.valueOptions, "resume"],
    booleanOptions: [...RUN_FLAGS.booleanOptions, "write", "read-only", "resume-last", "fresh"]
  });
  if (options.write && options["read-only"]) throw new UsageError("--write and --read-only cannot be used together");
  refuseUnsupported();
  const repoRoot = ensureGitRepository(process.cwd());
  let task = positionals.join(" ").trim();
  if (!task) task = readStdin().trim();
  if (!task) throw new UsageError("delegate needs a task: pass it as text or on stdin");
  let resumeConversationId = null;
  if (options["resume-last"] || options.resume) {
    const target = findResumeTarget(repoRoot, options.resume ?? true);
    if (!target) {
      throw new UsageError(
        options.resume
          ? `no run or conversation ${options.resume} recorded for this repository; see the conversations command`
          : "no earlier delegate conversation recorded for this repository; start a fresh one"
      );
    }
    resumeConversationId = target.conversationId;
  }
  const write = Boolean(options.write);
  const opts = runOptions(options, { addDirsRaw: options["add-dir"], resumeConversationId });
  if (!write && opts.allowNet.length) throw new UsageError("--allow-net applies to write delegates only (--write)");
  return startRun({
    kind: "delegate",
    write,
    repoRoot,
    options: opts,
    prompt: task,
    meta: { task: task.slice(0, 200), resumedFrom: resumeConversationId },
    json: options.json
  });
}

async function cmdImport(argv) {
  const { options } = parse(argv, RUN_FLAGS);
  refuseUnsupported();
  const repoRoot = ensureGitRepository(process.cwd());
  const brief = readStdin();
  if (!brief.trim()) throw new UsageError("import needs a handoff brief on stdin");
  const size = Buffer.byteLength(brief, "utf8");
  if (size > MAX_IMPORT_BYTES) {
    throw new UsageError(`the brief is ${size} bytes; the limit is ${MAX_IMPORT_BYTES} bytes (32 KB). Shorten it and try again.`);
  }
  const prompt = loadPrompt("import", { brief, repo_root: repoRoot });
  const opts = runOptions(options, { addDirsRaw: options["add-dir"] });
  return startRun({ kind: "import", write: false, repoRoot, options: opts, prompt, meta: { briefBytes: size }, json: options.json });
}

function cmdRuns(argv) {
  const { options } = parse(argv, { booleanOptions: ["json", "all"], valueOptions: ["state-dir"] });
  const repoRoot = ensureGitRepository(process.cwd());
  let records = listRunsReconciled(repoRoot);
  const sid = sessionId();
  if (!options.all && sid) {
    const mine = records.filter((r) => r.sessionId === sid);
    if (mine.length > 0) records = mine;
  }
  if (!options.all) records = records.slice(0, 20);
  emit(options.json, records.map(summary), renderRunsTable(records));
  return 0;
}

function summary(r) {
  return { id: r.id, kind: r.kind, write: r.write, status: r.status, phase: r.phase, createdAt: r.createdAt, finishedAt: r.finishedAt ?? null, conversationId: r.conversationId ?? null };
}

function pickRun(repoRoot, ref, { active = false } = {}) {
  const records = listRunsReconciled(repoRoot);
  if (ref) {
    const exact = records.find((r) => r.id === ref);
    if (exact) return exact;
    const matches = ref.length >= 6 ? records.filter((r) => r.id.endsWith(ref)) : [];
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new UsageError(`run id ${ref} is ambiguous: ${matches.map((r) => r.id).join(", ")}`);
    throw new UsageError(`no run ${ref} in this repository`);
  }
  const sid = sessionId();
  const pool = active ? records.filter((r) => !TERMINAL_STATUSES.has(r.status)) : records;
  if (sid) {
    // never act on another Claude session's run without an explicit id
    const mine = pool.find((r) => r.sessionId === sid);
    if (mine) return mine;
    if (active) throw new UsageError("no active run in this Claude session; pass a run id (see the runs command)");
  }
  const choice = pool[0];
  if (!choice) throw new UsageError(active ? "no active run to stop" : "no runs recorded for this repository");
  return choice;
}

function cmdShow(argv) {
  const { options, positionals } = parse(argv, { booleanOptions: ["json"], valueOptions: ["state-dir"] });
  const repoRoot = ensureGitRepository(process.cwd());
  const record = reconcileLost(repoRoot, pickRun(repoRoot, positionals[0]));
  if (!TERMINAL_STATUSES.has(record.status)) {
    emit(options.json, record, `Run ${record.id} is ${record.status} (${record.phase ?? ""}).\nStop it with: node "${BRIDGE_PATH}" stop ${record.id}`);
    return 0;
  }
  emit(options.json, record, renderRunResult(record, { bridgePath: BRIDGE_PATH }));
  return 0;
}

async function cmdStop(argv) {
  const { options, positionals } = parse(argv, { booleanOptions: ["json"], valueOptions: ["state-dir"] });
  const repoRoot = ensureGitRepository(process.cwd());
  const target = pickRun(repoRoot, positionals[0], { active: !positionals[0] });
  const { record, alreadyDone, pending } = await requestStop(repoRoot, target.id, { reason: "stop" });
  const text = alreadyDone
    ? `Run ${record.id} had already finished: ${record.status}.`
    : pending
      ? `Stop requested for run ${record.id}; it has not confirmed yet. Check with: node "${BRIDGE_PATH}" show ${record.id}`
      : record.status !== "cancelled"
        ? `Run ${record.id} finished before the stop took effect: ${record.status}.`
        : `Run ${record.id} stopped: ${record.status}.${record.result?.notes?.length ? `\n${record.result.notes.map((n) => `- ${n}`).join("\n")}` : ""}`;
  emit(options.json, { id: record.id, status: record.status, alreadyDone: Boolean(alreadyDone), pending: Boolean(pending) }, text);
  return 0;
}

function cmdUsage(argv) {
  const { options } = parse(argv, { booleanOptions: ["json"], valueOptions: ["state-dir"] });
  const quota = readUsage({ force: true });
  const listed = runCommand(agyBin(), ["models"], { timeoutMs: 30000, env: agyEnv() });
  const models = listed.status === 0 ? parseModels(listed.stdout) : [];
  if (options.json) {
    emit(true, { quota: quota.usage, error: quota.error, models }, "");
    return quota.error ? 1 : 0;
  }
  const lines = ["# Antigravity quota (no quota spent to check)", ""];
  if (quota.error) lines.push(`Could not read quota: ${quota.error}`);
  for (const group of quota.usage?.groups ?? []) {
    for (const bucket of group.buckets) {
      lines.push(`- ${group.name}, ${bucket.window}: ${(bucket.remainingFraction * 100).toFixed(1)}% left${bucket.resetTime && !bucket.resetTime.startsWith("1970") ? `, resets ${bucket.resetTime}` : ""}`);
    }
  }
  lines.push("", "Models (pass the slug to --model):", ...models.map((m) => `- ${m.slug}  (${m.name})`));
  out(lines.join("\n"));
  return quota.error ? 1 : 0;
}

function parseConversationList(text) {
  const rows = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^([0-9a-f-]{36})\s+(\S+ \S+)\s+(\S+ \S+)\s+(\S+)\s+(.*)$/.exec(line.trim());
    if (match) rows.set(match[1], { size: match[2], modified: match[3], status: match[4], title: match[5] });
  }
  return rows;
}

function cmdConversations(argv) {
  const { options } = parse(argv, { booleanOptions: ["json"], valueOptions: ["state-dir"] });
  const repoRoot = ensureGitRepository(process.cwd());
  const seen = new Map();
  for (const r of listRunsReconciled(repoRoot)) {
    if (r.conversationId && !seen.has(r.conversationId)) seen.set(r.conversationId, r);
  }
  const listed = runCommand(agyBin(), ["conversations", "list"], { timeoutMs: 30000, env: agyEnv() });
  const agyRows = listed.status === 0 ? parseConversationList(listed.stdout) : new Map();
  const items = [...seen.entries()].map(([id, r]) => ({ conversationId: id, lastRun: r.id, kind: r.kind, write: r.write, status: r.status, at: r.createdAt, agy: agyRows.get(id) ?? null }));
  if (options.json) {
    emit(true, items, "");
    return 0;
  }
  if (items.length === 0) {
    out("No agy conversations recorded by this plugin for this repository.");
    return 0;
  }
  const lines = ["| Conversation | Last run | Kind | Run status | agy size | agy title |", "|---|---|---|---|---|---|"];
  for (const i of items) {
    lines.push(`| ${i.conversationId} | ${i.lastRun} | ${i.kind}${i.write ? " (write)" : ""} | ${i.status} | ${i.agy?.size ?? "not in agy's list"} | ${i.agy?.title ?? ""} |`);
  }
  lines.push(
    "",
    `Resume one through the plugin: /antigravity:delegate --resume <conversation-id> <instruction>`,
    `Or in agy directly: cd ${shellQuote(repoRoot)} && agy -r <conversation-id>`
  );
  out(lines.join("\n"));
  return 0;
}

function cmdResumeCandidate(argv) {
  const { options } = parse(argv, { booleanOptions: ["json"], valueOptions: ["state-dir"] });
  let repoRoot;
  try {
    repoRoot = ensureGitRepository(process.cwd());
  } catch {
    emit(true, { available: false }, "");
    return 0;
  }
  const target = findResumeTarget(repoRoot, true);
  const value = target ? { available: true, runId: target.id, conversationId: target.conversationId, at: target.createdAt } : { available: false };
  emit(true, value, "");
  void options;
  return 0;
}

function globalGitIncludes() {
  const result = runCommand("git", ["config", "--global", "--get-regexp", "^include"], { timeoutMs: 10000 });
  if (result.status !== 0) return [];
  return result.stdout.split("\n").filter(Boolean);
}

function cmdCheck(argv) {
  const { options } = parse(argv, { booleanOptions: ["json"], valueOptions: ["state-dir"] });
  const items = [];
  const warnings = [];
  const next = [];
  const platformOk = platformSupported();
  items.push({ name: "platform", ok: platformOk, required: true, detail: platformOk ? process.platform : `${process.platform} is not supported (macOS and Linux only)` });
  const nodeOk = nodeSupported();
  items.push({ name: "node", ok: nodeOk, required: true, detail: nodeOk ? `v${process.versions.node}` : `v${process.versions.node} is older than 22` });

  const version = runCommand(agyBin(), ["--version"], { timeoutMs: 30000, env: agyEnv() });
  let agyOk = false;
  if (version.error) {
    items.push({ name: "agy", ok: false, required: true, detail: `not found (${agyBin()}); install the Antigravity CLI` });
    next.push("Install agy: https://antigravity.google/docs/cli");
  } else {
    const verdict = versionVerdict(version.stdout || version.stderr);
    agyOk = verdict.ok;
    items.push({ name: "agy", ok: verdict.ok, required: true, detail: verdict.ok ? `${verdict.version} (floor ${AGY_FLOOR}, tested ${AGY_TESTED})` : verdict.error });
    if (verdict.warning) warnings.push(verdict.warning);
  }

  if (agyOk) {
    const quota = readUsage({ force: true });
    if (quota.error) {
      const signedOut = /sign in|not logged in/i.test(quota.error);
      items.push({ name: "sign-in", ok: false, required: true, detail: signedOut ? "not signed in" : `agy usage failed: ${quota.error.split("\n")[0]}` });
      next.push(signedOut ? "Sign in: run `agy` once in a terminal and complete the Google sign-in" : "Check the network, then run check again");
    } else {
      items.push({ name: "sign-in", ok: true, required: true, detail: "signed in; agy usage reached the network" });
      const parts = [];
      for (const group of quota.usage.groups) {
        for (const bucket of group.buckets) parts.push(`${group.name} ${bucket.window} ${(bucket.remainingFraction * 100).toFixed(1)}%`);
      }
      const empty = quota.usage.groups.some((g) => g.buckets.some((b) => b.remainingFraction <= 0));
      items.push({ name: "quota", ok: !empty, required: false, detail: parts.join(", ") || "no buckets reported" });
    }
    const listed = runCommand(agyBin(), ["models"], { timeoutMs: 30000, env: agyEnv() });
    const models = listed.status === 0 ? parseModels(listed.stdout) : [];
    items.push({ name: "models", ok: models.length > 0, required: false, detail: models.length ? `${models.length} available` : "agy models listed none" });
  }

  const failures = sandboxSelfTest();
  items.push({
    name: "writable state",
    ok: failures.length === 0,
    required: true,
    detail: failures.length === 0 ? `${resolveStateRoot()} and ${AGY_SETTINGS_DIR}` : `cannot write ${failures.map((f) => f.dir).join(", ")}: the bridge seems to run inside a sandbox`
  });
  if (failures.length) next.push("Run the bridge outside Claude Code's Bash sandbox (README: \"Running outside Claude Code's sandbox\")");

  const saved = readSavedPermissions(AGY_SETTINGS_FILE);
  items.push({
    name: "saved agy settings",
    ok: !saved.error,
    required: false,
    detail: saved.error ? saved.error : `${saved.deny.length} saved deny rule(s) are kept in every run; saved allow rules are ignored by the plugin's runs`
  });

  const includes = globalGitIncludes();
  if (includes.length > 0) {
    warnings.push(
      `your global git config includes other files (${[...new Set(includes.map((l) => l.split(" ").slice(1).join(" ")))].join(", ")}). agy's sandbox may not be able to read them, and then git commands inside write delegates fail ("unable to access … Operation not permitted").`
    );
  }
  warnings.push("sandbox availability is not checked here; a run whose agy reports request-review instead of proceed-in-sandbox stops before the prompt (https://antigravity.google/docs/sandbox)");

  const ready = items.every((i) => i.ok || !i.required);
  const report = { ready, items, warnings, next };
  emit(options.json, report, renderCheck(report));
  return ready ? 0 : 1;
}

// ------------------------------------------------------------------- main

async function main(argv) {
  const [command, ...rest] = argv;
  const optionsPart = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  const stateIndex = optionsPart.indexOf("--state-dir");
  const stateInline = optionsPart.find((token) => token.startsWith("--state-dir="));
  if (stateIndex >= 0) setStateDirOverride(rest[stateIndex + 1]);
  else if (stateInline) setStateDirOverride(stateInline.slice("--state-dir=".length));
  switch (command) {
    case "check":
      return cmdCheck(rest);
    case "review":
      return cmdReviewLike("review", rest);
    case "critique":
      return cmdReviewLike("critique", rest);
    case "delegate":
      return cmdDelegate(rest);
    case "import":
      return cmdImport(rest);
    case "runs":
      return cmdRuns(rest);
    case "show":
      return cmdShow(rest);
    case "stop":
      return cmdStop(rest);
    case "usage":
      return cmdUsage(rest);
    case "conversations":
      return cmdConversations(rest);
    case "resume-candidate":
      return cmdResumeCandidate(rest);
    case "_worker": {
      const { options, positionals } = parse(rest, { valueOptions: ["repo", "state-dir"] });
      await runWorker(options.repo, positionals[0]);
      return 0;
    }
    case "_session-end":
      stopSessionRuns(rest[0]);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(usageText());
      return 0;
    default:
      throw new UsageError(`unknown command: ${command}\n\n${usageText()}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (error) => {
    process.stderr.write(`${error instanceof UsageError ? error.message : error?.stack ?? error}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
);
