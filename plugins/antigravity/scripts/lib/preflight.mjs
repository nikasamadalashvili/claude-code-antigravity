// SPDX-License-Identifier: MIT
//
// Checks before a prompt: platform, Node and agy version, the subscription quota
// (`agy usage --json`, which spends none), and the cleanup of conversations that
// never got a prompt. Every `agy` command runs without blocking the event loop
// and without the API keys. Nothing here writes to `~/.gemini/antigravity-cli/`.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { buildAgyChildEnv } from "./acp-client.mjs";
import { createBridgeError } from "./errors.mjs";
import { formatCommandFailure, runCommandAsync } from "./process.mjs";
import { readJson, writeJsonAtomic } from "./session-state.mjs";

export const MIN_NODE_MAJOR = 22;
export const MIN_AGY_VERSION = "1.5.28";
/** The newest agy whose behaviour was measured. A newer one runs and is reported as untested. */
export const MEASURED_AGY_VERSION = "1.5.28";
export const VERSION_TIMEOUT_MS = 5_000;
export const USAGE_TIMEOUT_MS = 10_000;
export const CLEAN_TIMEOUT_MS = 10_000;
export const USAGE_CACHE_TTL_MS = 300_000;
/** Data of a group with a bucket below USAGE_LOW_FRACTION is used only this long. */
export const USAGE_LOW_TTL_MS = 60_000;
export const USAGE_LOW_FRACTION = 0.05;
export const USAGE_FAILURE_TTL_MS = 60_000;

const CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const SIGNED_OUT_RE =
  /\bsign[- ]?in\b|\blog[- ]?in\b|\bnot (signed|logged) in\b|\b(signed|logged) out\b|\bnot authenticated\b|\bunauthenticated\b|\bauthentication required\b/i;
const NETWORK_RE =
  /dial tcp|no such host|\blookup\b|\btime(d[- ]?)?out\b|deadline exceeded|connection (refused|reset)|unreachable|\bnetwork\b|\bproxy\b|\btls\b|x509|certificate|\beof\b/i;

/** Run `agy <args>` without the API keys. Never rejects, whatever `runCmd` does. */
async function runAgy(args, { agyBin, env = process.env, cwd, runCmd = runCommandAsync, timeoutMs }) {
  const bin = agyBin || env.AGY_BRIDGE_AGY_BIN || process.env.AGY_BRIDGE_AGY_BIN || "agy";
  try {
    return { bin, result: await runCmd(bin, args, { cwd, env: buildAgyChildEnv(env), timeoutMs }) };
  } catch (error) {
    return { bin, result: { command: bin, args, status: null, signal: null, stdout: "", stderr: "", error } };
  }
}

function normalizeModelToken(str) {
  return String(str ?? "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(EFFORT_SUFFIX_RE, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Verify macOS (`darwin`) platform. */
export function checkPlatform(platform = process.platform) {
  if (platform === "darwin") {
    return { ok: true, platform };
  }
  return {
    ok: false,
    platform,
    code: "PLATFORM_UNSUPPORTED",
    details: { platform },
    error: `Unsupported platform "${platform}": Antigravity ACP bridge v2.0 supports macOS (darwin) only.`
  };
}

/** Verify Node.js major version >= 22. */
export function checkNodeVersion(nodeVersion = process.versions.node) {
  const versionStr = String(nodeVersion ?? "");
  const match = /^v?(\d+)/.exec(versionStr.trim());
  const major = match ? Number(match[1]) : NaN;
  if (Number.isInteger(major) && major >= MIN_NODE_MAJOR) {
    return { ok: true, version: versionStr, major };
  }
  return {
    ok: false,
    version: versionStr,
    major: Number.isNaN(major) ? null : major,
    code: "NODE_UNSUPPORTED",
    details: { version: versionStr, min_major: MIN_NODE_MAJOR },
    error: `Node.js ${versionStr || "(unknown)"} is unsupported; Node >= ${MIN_NODE_MAJOR} is required.`
  };
}

/** Parse "1.5.28" or "agy 1.5.28" into [1, 5, 28], or null if unparseable. */
export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Compare two semantic versions (string or [major, minor, patch] array). Returns -1, 0, 1, or NaN. */
export function compareVersions(a, b) {
  const left = Array.isArray(a) ? a : parseVersion(a);
  const right = Array.isArray(b) ? b : parseVersion(b);
  if (!left || !right || left.length < 3 || right.length < 3) return NaN;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** Verify that the official `agy` can be started and is new enough. `cwd` is where it will run. */
export async function checkAgyVersion({ agyBin, env, cwd, runCmd, timeoutMs = VERSION_TIMEOUT_MS } = {}) {
  const { bin, result } = await runAgy(["--version"], { agyBin, env, cwd, runCmd, timeoutMs });
  const fail = (code, error, details, version = null) => ({ ok: false, bin, version, untested: false, code, error, details });

  if (result.error?.code === "ETIMEDOUT") {
    const seconds = timeoutMs / 1000;
    return fail("STARTUP_TIMEOUT", `"${bin} --version" gave no answer within ${seconds} seconds.`, {
      step: "version_check",
      timeout_seconds: seconds
    });
  }
  if (result.error) {
    // A missing folder and a missing program give the same ENOENT.
    if (result.error.code === "ENOENT" && cwd && !fs.existsSync(cwd)) {
      return fail("INVALID_PARAMS", `The folder "${cwd}" does not exist.`, { field: "cwd", reason: "folder does not exist" });
    }
    return fail("AGY_NOT_FOUND", `Official agy binary "${bin}" was not found or is not executable.`, { bin });
  }

  const parsed = result.status === 0 ? (parseVersion(result.stdout) ?? parseVersion(result.stderr)) : null;
  if (!parsed) {
    return fail("AGY_VERSION_UNSUPPORTED", `The agy version cannot be read: ${formatCommandFailure(result)}`, {
      version: null,
      min_version: MIN_AGY_VERSION
    });
  }
  const version = parsed.join(".");
  if (compareVersions(parsed, MIN_AGY_VERSION) < 0) {
    return fail(
      "AGY_VERSION_UNSUPPORTED",
      `agy ${version} is older than minimum required ${MIN_AGY_VERSION}; run \`agy update\`.`,
      { version, min_version: MIN_AGY_VERSION },
      version
    );
  }
  return { ok: true, bin, version, untested: compareVersions(parsed, MEASURED_AGY_VERSION) > 0 };
}

/**
 * Parse `agy usage --json` output into normalized dual-bucket `snake_case` structure:
 * `{ groups: [{ name, models, buckets: [{ id, name, window, remaining_fraction, reset_time }] }] }`.
 */
export function parseUsageJson(raw) {
  let payload = raw;
  if (typeof raw === "string") {
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      throw createBridgeError("ACP_ERROR", `Failed to parse agy usage JSON: ${err.message}`, { cause: err.message });
    }
  }

  const data = payload?.command?.data ?? payload?.data ?? payload;
  if (!Array.isArray(data?.groups)) {
    throw createBridgeError("ACP_ERROR", "agy usage JSON is missing a groups array.", { cause: "missing groups array" });
  }

  return {
    groups: data.groups.map((group) => {
      let models = [];
      if (Array.isArray(group?.models)) {
        models = group.models.map((m) => String(m).trim()).filter(Boolean);
      } else {
        const described = /Models within this group:\s*(.+)$/i.exec(String(group?.description ?? ""));
        if (described) {
          models = described[1]
            .split(",")
            .map((m) => m.trim())
            .filter(Boolean);
        }
      }
      const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
      return {
        name: String(group?.name ?? ""),
        models,
        buckets: rawBuckets.map((bucket) => {
          const fraction = Number(bucket?.remaining_fraction ?? bucket?.remainingFraction ?? NaN);
          const reset = bucket?.reset_time ?? bucket?.resetTime ?? null;
          return {
            id: String(bucket?.id ?? ""),
            name: String(bucket?.name ?? ""),
            window: String(bucket?.window ?? ""),
            remaining_fraction: Number.isFinite(fraction) ? fraction : null,
            reset_time: typeof reset === "string" && reset.length > 0 ? reset : null
          };
        })
      };
    })
  };
}

/** Find the quota group of `model`; null when no model is given or no group fits. */
export function findQuotaGroupForModel(usage, model, availableModels = []) {
  const groups = usage?.groups;
  const requested = String(model ?? "").trim();
  if (!Array.isArray(groups) || requested === "") return null;

  const reqLower = requested.toLowerCase();
  const list = Array.isArray(availableModels) ? availableModels : [];
  const known = list.find((m) => {
    if (!m || typeof m !== "object") return false;
    const candidates = [m.modelId, m.value, m.slug, m.id, m.name].filter((v) => typeof v === "string");
    return candidates.some((c) => c === requested || c.toLowerCase() === reqLower);
  });

  const display = typeof known?.name === "string" && known.name ? known.name : requested;
  const displayLower = display.toLowerCase();
  const baseLower = display.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
  const normDisplay = normalizeModelToken(display);
  const normRequested = normalizeModelToken(requested);

  for (const group of groups) {
    const groupModels = Array.isArray(group.models) ? group.models : [];
    for (const gm of groupModels) {
      const gmLower = gm.toLowerCase();
      const gmNorm = normalizeModelToken(gm);
      if (
        gmLower === baseLower ||
        displayLower.startsWith(gmLower) ||
        (gmNorm.length > 0 && (gmNorm === normDisplay || gmNorm === normRequested))
      ) {
        return group;
      }
    }
  }

  const slug = String(known?.modelId ?? known?.value ?? known?.slug ?? requested).toLowerCase();
  if (/^(gemini|orchestrator)/.test(slug)) {
    return groups.find((g) => /gemini/i.test(g.name)) ?? null;
  }
  if (/^(claude|gpt|o[134]-|openai|anthropic)/.test(slug)) {
    return groups.find((g) => /claude|gpt|3p/i.test(g.name)) ?? null;
  }
  return null;
}

/**
 * True only for text that says that nobody is signed in. A network failure may
 * name an auth server (login.google.com) or fail in the middle of a sign-in; it
 * is not "signed out".
 */
export function isSignInError(text) {
  const withoutHosts = String(text ?? "")
    .replace(/\bhttps?:\/\/\S+/gi, "")
    .replace(/\b[\w-]+(\.[\w-]+)+\b/g, "");
  return SIGNED_OUT_RE.test(withoutHosts) && !NETWORK_RE.test(withoutHosts);
}

/** One live `agy usage --json`. Uses no cache and writes no file. */
export async function readUsage({ agyBin, env, runCmd, now = Date.now, timeoutMs = USAGE_TIMEOUT_MS } = {}) {
  const { bin, result } = await runAgy(["usage", "--json"], { agyBin, env, runCmd, timeoutMs });
  const fail = (code, error, details) => ({ ok: false, usage: null, code, error, details });

  if (result.error?.code === "ENOENT" || result.error?.code === "EACCES") {
    return fail("AGY_NOT_FOUND", `Official agy binary "${bin}" was not found or is not executable.`, { bin });
  }

  let failure = null;
  if (result.error || result.status !== 0) {
    failure = { message: formatCommandFailure(result), details: { exit_code: result.status, stderr: result.stderr.trim() } };
  } else {
    try {
      const { groups } = parseUsageJson(result.stdout);
      return { ok: true, usage: { fetched_at: new Date(now()).toISOString(), stale: false, groups } };
    } catch (error) {
      failure = error;
    }
  }
  if (isSignInError(`${result.stderr}\n${result.stdout}`)) {
    return fail("AGY_AUTH_REQUIRED", `Nobody is signed in to agy: ${(result.stderr || result.stdout).trim()}`, { stderr: result.stderr.trim() });
  }
  return fail("ACP_ERROR", failure.message, failure.details);
}

/**
 * The quota values of one daemon: the last known ones, kept in memory and in
 * `<stateRoot>/cache/usage.json`, and at most one read at a time.
 */
export function createQuotaReader({ stateRoot, runCmd, now = Date.now } = {}) {
  const cachePath = stateRoot ? path.join(stateRoot, "cache", "usage.json") : null;
  let last = cachePath ? loadCachedUsage(cachePath) : null;
  let failedAt = null;
  let reading = null;

  const isYoungerThan = (time, limitMs) => {
    const age = now() - time;
    return age >= 0 && age <= limitMs;
  };
  const lastAs = (stale) => last && { fetched_at: last.fetched_at, stale, groups: last.groups };
  const isFresh = (limitMs) => last !== null && isYoungerThan(Date.parse(last.fetched_at), limitMs);

  function freshLimitFor(model, availableModels) {
    const buckets = findQuotaGroupForModel(last, model, availableModels)?.buckets ?? [];
    const low = buckets.some((b) => b.remaining_fraction !== null && b.remaining_fraction < USAGE_LOW_FRACTION);
    return low ? USAGE_LOW_TTL_MS : USAGE_CACHE_TTL_MS;
  }

  async function read({ agyBin, env }) {
    const { ok, usage, code, error, details } = await readUsage({ agyBin, env, runCmd, now });
    if (ok) {
      last = { fetched_at: usage.fetched_at, groups: usage.groups };
      failedAt = null;
      saveCachedUsage(cachePath, last);
      return { usage: lastAs(false), known: true, error: null };
    }
    if (code === "AGY_AUTH_REQUIRED") {
      return { usage: null, known: false, error: { code, message: error, details } };
    }
    failedAt = now();
    return { usage: lastAs(true), known: false, error: null };
  }

  return {
    /** The last known values, at once. Never starts a command. */
    peek() {
      return lastAs(!isFresh(USAGE_CACHE_TTL_MS));
    },

    /** Values that are fresh enough for `model`, read again when they are not. Never rejects. */
    async get({ agyBin, env, model = null, availableModels = [], refresh = false } = {}) {
      if (!refresh && isFresh(freshLimitFor(model, availableModels))) {
        return { usage: lastAs(false), known: true, error: null };
      }
      if (failedAt !== null && now() - failedAt < USAGE_FAILURE_TTL_MS) {
        return { usage: lastAs(true), known: false, error: null };
      }
      reading ??= read({ agyBin, env }).finally(() => {
        reading = null;
      });
      return reading;
    }
  };
}

function loadCachedUsage(cachePath) {
  const cached = readJson(cachePath);
  const usable = Number.isFinite(Date.parse(cached?.fetched_at)) && Array.isArray(cached.groups) && cached.groups.every((g) => Array.isArray(g?.buckets));
  return usable ? { fetched_at: cached.fetched_at, groups: cached.groups } : null;
}

function saveCachedUsage(cachePath, usage) {
  if (!cachePath) return;
  try {
    writeJsonAtomic(cachePath, usage);
  } catch {
    // the values stay in memory; a full disk must not stop a run
  }
}

/**
 * Enforce subscription quota floor for the target model's quota group.
 * Fails with `QUOTA_EXHAUSTED` if any bucket in the group has `remaining_fraction <= 0`.
 */
export function checkQuotaFloor(usage, model, availableModels = []) {
  const group = findQuotaGroupForModel(usage, model, availableModels);
  if (!group) {
    return { ok: true, group: null };
  }
  const buckets = Array.isArray(group.buckets) ? group.buckets : [];
  const exhausted = buckets.find((b) => Number.isFinite(b.remaining_fraction) && b.remaining_fraction <= 0);
  if (exhausted) {
    const details = {
      group: group.name,
      bucket_id: exhausted.id,
      window: exhausted.window,
      remaining_fraction: exhausted.remaining_fraction,
      reset_time: exhausted.reset_time ?? null
    };
    const resetSuffix = details.reset_time ? `, resets at ${details.reset_time}` : "";
    return {
      ok: false,
      group: group.name,
      code: "QUOTA_EXHAUSTED",
      details,
      error: `Quota exhausted for "${group.name}" (${exhausted.window || exhausted.id}: remaining_fraction=${exhausted.remaining_fraction}${resetSuffix}).`
    };
  }
  return { ok: true, group: group.name };
}

/** Delete a conversation that never got a prompt. A failure is in the result, never thrown. */
export async function cleanEmptyConversation(conversationId, { agyBin, env, runCmd, timeoutMs = CLEAN_TIMEOUT_MS } = {}) {
  const id = String(conversationId ?? "");
  if (!CONVERSATION_ID_RE.test(id)) {
    return { ok: false, conversation_id: id, error: `Invalid conversation_id "${id}".` };
  }
  const { result } = await runAgy(["conversations", "clean", "--yes", id], { agyBin, env, runCmd, timeoutMs });
  if (result.error || result.status !== 0) {
    return { ok: false, conversation_id: id, error: formatCommandFailure(result) };
  }
  return { ok: true, conversation_id: id };
}

/** Platform, then Node, then the agy version. The first failure ends it; later checks are null. */
export async function runPreflight({ agyBin, env, cwd, runCmd, platform, nodeVersion } = {}) {
  const checks = { platform: checkPlatform(platform), node: null, agy: null };
  if (checks.platform.ok) checks.node = checkNodeVersion(nodeVersion);
  if (checks.node?.ok) checks.agy = await checkAgyVersion({ agyBin, env, cwd, runCmd });

  const failed = Object.values(checks).find((check) => check && !check.ok);
  if (!failed) return { ok: true, ...checks };
  return { ok: false, ...checks, code: failed.code, error: failed.error, details: failed.details };
}
