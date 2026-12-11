// SPDX-License-Identifier: MIT
//
// Modes, the gate for slash workflows, the two automatic allows, and how a
// turn with denials ended (docs/contracts.md §5.3).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createBridgeError } from "./errors.mjs";

export const DEFAULT_MODE = "accept-edits";
export const ALLOWED_MODES = Object.freeze(["accept-edits", "default", "plan"]);
export const BLOCKED_MODES = Object.freeze(["auto"]);
export const HEAVY_WORKFLOW_COMMANDS = Object.freeze([
  "boost",
  "swarm",
  "goal",
  "teamwork",
  "learn",
  "run-workflow"
]);
export const UNSUPPORTED_WORKFLOW_COMMANDS = Object.freeze(["schedule"]);

const SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

// Whitespace and the zero-width characters that could hide a command.
const BLANK = "[\\s\\u200B\\u200C\\u200D\\u2060\\uFEFF]";
const SLASH_COMMAND_RE = new RegExp(`${BLANK}*/([a-z0-9][a-z0-9_-]*):?(?=${BLANK}|$)`, "iy");

/**
 * Validate and normalize an ACP session mode.
 * Defaults omitted/null mode to DEFAULT_MODE ("accept-edits").
 * Refuses "auto" and any unknown mode with MODE_UNSUPPORTED.
 */
export function validateMode(mode) {
  if (mode === undefined || mode === null) {
    return DEFAULT_MODE;
  }
  if (typeof mode !== "string") {
    throw createBridgeError(
      "MODE_UNSUPPORTED",
      `Unsupported mode ${JSON.stringify(mode)}. Allowed modes: ${ALLOWED_MODES.join(", ")}.`,
      { mode, allowed_modes: [...ALLOWED_MODES] }
    );
  }
  const normalized = mode.trim();
  if (BLOCKED_MODES.includes(normalized) || BLOCKED_MODES.includes(normalized.toLowerCase())) {
    throw createBridgeError(
      "MODE_UNSUPPORTED",
      `Mode "${normalized}" is unsupported (deferred until git status is verified in auto mode on macOS). Allowed modes: ${ALLOWED_MODES.join(", ")}.`,
      { mode: normalized, allowed_modes: [...ALLOWED_MODES] }
    );
  }
  if (!ALLOWED_MODES.includes(normalized)) {
    throw createBridgeError(
      "MODE_UNSUPPORTED",
      `Unsupported mode "${normalized}". Allowed modes: ${ALLOWED_MODES.join(", ")}.`,
      { mode: normalized, allowed_modes: [...ALLOWED_MODES] }
    );
  }
  return normalized;
}

/**
 * Every command of the leading run of slash commands, as in "/plan /goal x",
 * in lower case and without "/" and a trailing colon. The run ends at the first
 * word that is not a slash command; a path such as "/Users/x" is not one.
 */
export function extractLeadingSlashCommands(prompt) {
  const commands = [];
  if (typeof prompt !== "string") return commands;
  SLASH_COMMAND_RE.lastIndex = 0;
  for (let match = SLASH_COMMAND_RE.exec(prompt); match; match = SLASH_COMMAND_RE.exec(prompt)) {
    commands.push(match[1].toLowerCase());
  }
  return commands;
}

/**
 * Refuse a prompt whose leading slash commands contain one that can never work
 * here, or a quota-heavy one without the caller's explicit flag.
 */
export function checkHeavyWorkflowGate(prompt, allowHeavyWorkflow = false) {
  const commands = extractLeadingSlashCommands(prompt);
  const unsupported = commands.find((name) => UNSUPPORTED_WORKFLOW_COMMANDS.includes(name));
  if (unsupported) {
    throw createBridgeError(
      "WORKFLOW_UNSUPPORTED",
      `/${unsupported} is not supported: its timer stops when the session sleeps.`,
      { command: `/${unsupported}` }
    );
  }
  const heavy = commands.find((name) => HEAVY_WORKFLOW_COMMANDS.includes(name));
  if (heavy && allowHeavyWorkflow !== true) {
    throw createBridgeError(
      "HEAVY_WORKFLOW_BLOCKED",
      `Heavy workflow command /${heavy} requires allow_heavy_workflow: true (or --allow-heavy-workflow).`,
      { command: `/${heavy}`, required_flag: "allow_heavy_workflow" }
    );
  }
  return { commands };
}

/**
 * The request_id that callers see. agy numbers its requests anew in every
 * child, so an answer to an old request must not fit a new one.
 */
export function formatRequestId(generation, acpRequestId) {
  return generation > 1 ? `g${generation}-${acpRequestId}` : acpRequestId;
}

/**
 * Resolve a path canonically via fs.realpathSync.native on its longest existing
 * ancestor, failing closed (returning null) on dangling symlinks or fs errors.
 */
function resolveCanonicalSafe(inputPath) {
  const resolved = path.resolve(inputPath);
  const suffix = [];
  let current = resolved;

  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT") return null;
      // Fail closed if `current` is a dangling symlink rather than truly absent.
      try {
        fs.lstatSync(current);
        return null;
      } catch (lstatErr) {
        if (lstatErr?.code !== "ENOENT") return null;
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

/** Every path that a permission request names. */
function collectCandidatePaths(parsed) {
  const { path: mainPath, raw_input: input, locations = [], diff_content: diffs = [] } = parsed;
  const paths = [
    mainPath,
    input?.Path,
    input?.TargetFile,
    input?.path,
    ...locations.map((location) => location?.path),
    ...diffs.map((diff) => diff?.path)
  ];
  return paths.filter((item) => typeof item === "string" && item.length > 0);
}

function isSinglePathPlanBrainArtifact(targetPath, conversationDirs) {
  if (typeof targetPath !== "string" || targetPath.length === 0) return false;
  if (targetPath.includes("\0")) return false;
  if (!path.isAbsolute(targetPath)) return false;
  if (targetPath.endsWith("/") || targetPath.endsWith("\\")) return false;

  // Reject any explicit '..' traversal segment before resolution.
  const segments = targetPath.split(/[\\/]/);
  if (segments.includes("..")) return false;

  const base = path.basename(targetPath);
  if (path.extname(base) !== ".md") return false;

  const parentDir = path.dirname(targetPath);
  const realParent = resolveCanonicalSafe(parentDir);
  if (!realParent) return false;

  if (!conversationDirs.includes(realParent)) return false;

  // Guard against symlinked (including dangling) or directory targets at the file path itself.
  const candidateFile = path.join(realParent, base);
  let stat = null;
  try {
    stat = fs.lstatSync(candidateFile);
  } catch (err) {
    // ENOENT is normal when creating a new markdown artifact; any other error fails closed.
    if (err?.code !== "ENOENT") return false;
  }

  if (stat) {
    if (stat.isDirectory()) return false;
    if (stat.isSymbolicLink()) {
      let realTarget;
      let targetStat;
      try {
        realTarget = fs.realpathSync.native(candidateFile);
        targetStat = fs.statSync(realTarget);
      } catch {
        // Dangling symlink or unreadable target -> fail closed.
        return false;
      }
      if (targetStat.isDirectory()) return false;
      const realTargetDir = path.dirname(realTarget);
      const realTargetBase = path.basename(realTarget);
      if (!conversationDirs.includes(realTargetDir)) return false;
      if (path.extname(realTargetBase) !== ".md") return false;
    }
  }

  return true;
}

/**
 * True only for a `write_file` request in which every path is a `.md` file
 * directly in agy's own folder of this conversation, `brain/<conversationId>/`,
 * without `..` and without a symlink that leads outside.
 */
export function isPlanBrainArtifactWrite(parsed, conversationId, { homeDir = os.homedir(), brainRoots } = {}) {
  if (parsed?.tool_name !== "write_file") return false;
  if (parsed.tool_kind != null && parsed.tool_kind !== "edit") return false;
  if (
    typeof conversationId !== "string" ||
    !SESSION_ID_RE.test(conversationId) ||
    conversationId === "." ||
    conversationId === ".."
  ) {
    return false;
  }

  const roots = brainRoots ?? [path.join(homeDir, ".gemini", "antigravity-cli", "brain")];
  const conversationDirs = roots
    .map(resolveCanonicalSafe)
    .filter(Boolean)
    .map((root) => path.join(root, conversationId));
  const paths = collectCandidatePaths(parsed);
  return paths.length > 0 && paths.every((item) => isSinglePathPlanBrainArtifact(item, conversationDirs));
}

const hasCommand = (parsed) => typeof parsed?.command === "string" && parsed.command.trim().length > 0;

// State files of earlier versions have plain command strings.
const toSessionAllow = (entry) =>
  typeof entry === "string" ? { command: entry, cwd: null } : { command: entry.command, cwd: entry.cwd ?? null };

const isAllowedInSession = (allows, { command, cwd }) =>
  allows.some((allow) => allow.command === command && allow.cwd === (cwd ?? null));

/**
 * The only two automatic allows: a command that the caller allowed for the
 * session, and the plan file after `/plan`. Everything else goes to the caller.
 */
export function evaluateLayer1Permission(
  parsed,
  { conversationId, activePlan = false, sessionAllows = [], homeDir, brainRoots } = {}
) {
  if (parsed.shape === "unknown") return { action: "escalate" };
  if (hasCommand(parsed) && isAllowedInSession(sessionAllows.map(toSessionAllow), parsed)) {
    return { action: "allow", reason: "session_allow" };
  }
  if (activePlan === true && isPlanBrainArtifactWrite(parsed, conversationId, { homeDir, brainRoots })) {
    return { action: "allow", reason: "plan_brain_artifact" };
  }
  return { action: "escalate" };
}

/**
 * Add the command of an allowed request to the session's allows. `recorded` is
 * false when the request has no command, so that nothing can be remembered.
 */
export function recordSessionAllow(sessionAllows, parsed) {
  if (!hasCommand(parsed)) return { allows: sessionAllows, recorded: false };
  const allows = sessionAllows.map(toSessionAllow);
  if (!isAllowedInSession(allows, parsed)) allows.push(toSessionAllow(parsed));
  return { allows, recorded: true };
}

/**
 * Honest turn-outcome classification (no hidden automatic follow-up retries).
 * - "cancelled" when stopReason === "cancelled".
 * - "denied_turn_ended" when stopReason === "end_turn", deniedActions is non-empty,
 *   and no agent text was emitted after the last deny.
 * - "idle" otherwise.
 */
export function classifyTurnOutcome({
  stopReason,
  deniedActions = [],
  textAfterLastDeny = false
} = {}) {
  if (stopReason === "cancelled") {
    return "cancelled";
  }
  const hasDenied = Array.isArray(deniedActions) && deniedActions.length > 0;
  const hasText =
    typeof textAfterLastDeny === "string"
      ? textAfterLastDeny.trim().length > 0
      : Boolean(textAfterLastDeny);

  if (stopReason === "end_turn" && hasDenied && !hasText) {
    return "denied_turn_ended";
  }
  return "idle";
}
