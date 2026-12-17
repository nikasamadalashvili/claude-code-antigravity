// SPDX-License-Identifier: MIT
//
// What agy reports about itself (models, modes, settings, commands, skills),
// the last known copy of it on disk, and the form of usage and quota in
// results (docs/contracts.md §5.3).

import path from "node:path";

import { createBridgeError } from "./errors.mjs";
import { readJson, writeJsonAtomic } from "./session-state.mjs";

const SNAPSHOT_SCHEMA_VERSION = 1;

export const CORE_BUILTIN_COMMANDS = Object.freeze([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "swarm",
  "agy-customizations",
  "antigravity-guide",
  "run-workflow"
]);

const CORE_BUILTIN_SET = new Set(CORE_BUILTIN_COMMANDS);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/**
 * Extract flat option values from an ACP SessionConfigOption, supporting both
 * flat `options: [{ value, name }]` and grouped `options: [{ group, options: [...] }]`.
 */
function extractConfigOptionValues(configOption) {
  if (!isPlainObject(configOption) || !Array.isArray(configOption.options)) {
    return [];
  }
  const values = [];
  const seen = new Set();
  const pushValue = (val) => {
    if (typeof val === "string" && val.length > 0 && !seen.has(val)) {
      seen.add(val);
      values.push(val);
    }
  };

  for (const entry of configOption.options) {
    if (!isPlainObject(entry)) continue;
    if (Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (isPlainObject(nested)) pushValue(nested.value);
      }
    } else {
      pushValue(entry.value);
    }
  }
  return values;
}

function findConfigOption(configOptions, id) {
  if (!Array.isArray(configOptions)) return null;
  return configOptions.find((opt) => isPlainObject(opt) && opt.id === id) ?? null;
}

function normalizeAvailableModels(models) {
  if (Array.isArray(models)) {
    return models.filter(isPlainObject).map(cloneJson);
  }
  if (isPlainObject(models) && Array.isArray(models.availableModels)) {
    return models.availableModels.filter(isPlainObject).map(cloneJson);
  }
  return [];
}

function normalizeAvailableModes(modes) {
  if (Array.isArray(modes)) {
    return modes.filter(isPlainObject).map(cloneJson);
  }
  if (isPlainObject(modes) && Array.isArray(modes.availableModes)) {
    return modes.availableModes.filter(isPlainObject).map(cloneJson);
  }
  return [];
}

/**
 * Split a concrete `modelId` into the longest listed model that it begins with
 * and the rest (e.g. `<family>-<effort>` -> `{ family, effort }`). An id that is
 * itself listed is a model of its own, also when a shorter listed id fits.
 */
function matchConcreteVariantToFamily(concreteId, modelFamilies) {
  if (modelFamilies.includes(concreteId)) return null;
  const sortedFamilies = [...modelFamilies].sort((a, b) => b.length - a.length);
  for (const family of sortedFamilies) {
    const prefix = `${family}-`;
    if (concreteId.startsWith(prefix) && concreteId.length > prefix.length) {
      return { family, effort: concreteId.slice(prefix.length) };
    }
  }
  return null;
}

const snapshotPath = (stateRoot) => path.join(stateRoot, "cache", "capabilities.json");

/** What agy reported last, from any session, or null. */
export function loadCapabilitySnapshot(stateRoot) {
  const snapshot = readJson(snapshotPath(stateRoot), null);
  return snapshot?.schema_version === SNAPSHOT_SCHEMA_VERSION ? snapshot : null;
}

export function saveCapabilitySnapshot(stateRoot, snapshot) {
  writeJsonAtomic(snapshotPath(stateRoot), snapshot);
}

/**
 * Create a capability store for one session or for the daemon, empty or from a
 * saved snapshot. Never hardcodes model IDs or effort levels; reads everything
 * from ACP `session/new`, `session/resume`, `session/set_config_option` and
 * `available_commands_update`.
 */
export function createCapabilityStore(snapshot = null) {
  let source = snapshot ? "cached" : "none";
  let fetchedAt = snapshot?.fetched_at ?? null;
  let knownAgyVersion = snapshot?.agy_version ?? null;
  let availableModels = snapshot?.models ?? [];
  let availableModes = snapshot?.modes ?? [];
  let configOptions = snapshot?.config_options ?? [];
  let tier = snapshot?.tier ?? null;
  let coreCommands = snapshot?.core_commands ?? [];
  let userSkills = snapshot?.user_skills ?? [];

  function markLive() {
    source = "live";
    fetchedAt = new Date().toISOString();
  }

  function updateConfigOptions(nextConfigOptions) {
    if (!Array.isArray(nextConfigOptions)) return;
    configOptions = nextConfigOptions.filter(isPlainObject).map(cloneJson);
    markLive();
  }

  function updateAvailableCommands(incoming) {
    const list = Array.isArray(incoming) ? incoming : incoming?.availableCommands;
    if (!Array.isArray(list)) return;

    // Idempotent full-list replacement, deduplicating by command name.
    const nextCore = new Map();
    const nextSkills = new Map();

    for (const item of list) {
      if (!isPlainObject(item) || typeof item.name !== "string") continue;
      const cleanName = item.name.trim().replace(/^\/+/, "");
      if (!cleanName) continue;
      const normalized = {
        name: cleanName,
        description: typeof item.description === "string" ? item.description : ""
      };
      if (CORE_BUILTIN_SET.has(cleanName.toLowerCase())) {
        const canonicalCore = cleanName.toLowerCase();
        nextCore.set(canonicalCore, {
          name: canonicalCore,
          description: normalized.description
        });
      } else {
        nextSkills.set(cleanName, normalized);
      }
    }

    coreCommands = [...nextCore.values()];
    userSkills = [...nextSkills.values()];
    markLive();
  }

  function updateFromSessionResult({ models, modes, configOptions: nextConfig, _meta } = {}, { agyVersion = null } = {}) {
    const meta = _meta?.antigravity;
    if (!models && !modes && !nextConfig && !meta) return;
    if (models) availableModels = normalizeAvailableModels(models);
    if (modes) availableModes = normalizeAvailableModes(modes);
    updateConfigOptions(nextConfig);
    if (meta && "tier" in meta) tier = meta.tier ?? null;
    if (agyVersion) knownAgyVersion = agyVersion;
    markLive();
  }

  function getCoreCommands() {
    return coreCommands.map((cmd) => ({ ...cmd }));
  }

  function getUserSkillsCount() {
    return userSkills.length;
  }

  function searchUserSkills(query) {
    if (typeof query !== "string") return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return userSkills
      .filter(
        (skill) =>
          skill.name.toLowerCase().includes(needle) ||
          skill.description.toLowerCase().includes(needle)
      )
      .map((skill) => ({ ...skill }));
  }

  function deriveValidEffortsForModel(resolvedModel, modelFamilies, currentModelValue) {
    const thoughtLevelOpt = findConfigOption(configOptions, "thought_level");
    const currentConfigEfforts = thoughtLevelOpt ? extractConfigOptionValues(thoughtLevelOpt) : [];

    // When validating against the currently active model (or when no model was passed),
    // configOptions[id="thought_level"] is the authoritative source from agy.
    if (!resolvedModel || (currentModelValue && resolvedModel === currentModelValue)) {
      return currentConfigEfforts;
    }

    // When validating a target model prior to switching configOptions, inspect
    // concrete variants in availableModels if availableModels enumerates `<family>-<effort>` IDs.
    if (availableModels.length > 0 && modelFamilies.length > 0) {
      const concreteEfforts = [];
      const seen = new Set();
      let anyFamilyHasVariants = false;
      let hasExactEntry = false;

      for (const entry of availableModels) {
        const id = entry.modelId;
        if (typeof id !== "string" || !id) continue;
        if (id === resolvedModel) hasExactEntry = true;
        const matched = matchConcreteVariantToFamily(id, modelFamilies);
        if (matched) {
          anyFamilyHasVariants = true;
          if (matched.family === resolvedModel && !seen.has(matched.effort)) {
            seen.add(matched.effort);
            concreteEfforts.push(matched.effort);
          }
        }
      }

      if (concreteEfforts.length > 0) {
        return concreteEfforts;
      }
      if (anyFamilyHasVariants && hasExactEntry) {
        // Target model exists as a standalone entry (e.g. orchestrator) with zero effort variants.
        return [];
      }
    }

    return currentConfigEfforts;
  }

  function validateModelAndEffort({ model, thought_level } = {}) {
    const modelOpt = findConfigOption(configOptions, "model");
    const configModelValues = modelOpt ? extractConfigOptionValues(modelOpt) : [];
    const concreteModelIds = availableModels
      .map((entry) => entry.modelId)
      .filter((id) => typeof id === "string" && id.length > 0);
    const validModelValues = configModelValues.length > 0 ? configModelValues : concreteModelIds;
    const currentModelValue =
      typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : null;

    let resolvedModel = null;
    let splitEffort = null;

    if (model !== undefined && model !== null) {
      if (typeof model !== "string" || model.trim().length === 0) {
        throw createBridgeError(
          "INVALID_CONFIG_OPTION",
          `Invalid model ${JSON.stringify(model)}. Valid values: ${validModelValues.join(", ") || "(none)"}.`,
          { config_id: "model", requested: model, valid_values: [...validModelValues] }
        );
      }

      if (configModelValues.includes(model)) {
        resolvedModel = model;
      } else {
        const concreteEntry = availableModels.find((entry) => entry.modelId === model);
        if (concreteEntry) {
          const matched = matchConcreteVariantToFamily(model, configModelValues);
          if (matched) {
            resolvedModel = matched.family;
            splitEffort = matched.effort;
          } else {
            // Concrete entry without a distinct family in configOptions (or configOptions absent).
            resolvedModel = model;
          }
        } else {
          throw createBridgeError(
            "INVALID_CONFIG_OPTION",
            `Invalid model "${model}". Valid values: ${validModelValues.join(", ") || "(none)"}.`,
            { config_id: "model", requested: model, valid_values: [...validModelValues] }
          );
        }
      }
    }

    const explicitEffortProvided = thought_level !== undefined && thought_level !== null;
    const requestedEffort = explicitEffortProvided ? thought_level : splitEffort;

    if (requestedEffort !== undefined && requestedEffort !== null) {
      const validEfforts = deriveValidEffortsForModel(
        resolvedModel,
        configModelValues,
        currentModelValue
      );

      if (typeof requestedEffort !== "string" || !validEfforts.includes(requestedEffort)) {
        const targetLabel = resolvedModel ?? currentModelValue ?? "current model";
        const suffix =
          validEfforts.length > 0
            ? `Valid values: ${validEfforts.join(", ")}.`
            : `Model "${targetLabel}" does not support thought_level (valid values: none).`;
        throw createBridgeError(
          "INVALID_CONFIG_OPTION",
          `Invalid thought_level ${JSON.stringify(requestedEffort)} for "${targetLabel}". ${suffix}`,
          {
            config_id: "thought_level",
            requested: requestedEffort,
            valid_values: [...validEfforts]
          }
        );
      }
    }

    return {
      model: resolvedModel,
      thought_level: requestedEffort ?? null
    };
  }

  function getInfo() {
    return { source, fetched_at: fetchedAt, agy_version: knownAgyVersion };
  }

  function getSnapshot({ skillsQuery } = {}) {
    const known = source !== "none";
    const hasQuery = typeof skillsQuery === "string" && skillsQuery.trim().length > 0;
    return {
      available_commands: known ? getCoreCommands() : null,
      user_skills_count: known ? getUserSkillsCount() : null,
      matching_skills: known && hasQuery ? searchUserSkills(skillsQuery) : null,
      models: known ? availableModels.map(cloneJson) : null,
      modes: known ? availableModes.map(cloneJson) : null,
      config_options: known ? configOptions.map(cloneJson) : null,
      tier
    };
  }

  function exportSnapshot() {
    return structuredClone({
      schema_version: SNAPSHOT_SCHEMA_VERSION,
      fetched_at: fetchedAt,
      agy_version: knownAgyVersion,
      models: availableModels,
      modes: availableModes,
      config_options: configOptions,
      core_commands: coreCommands,
      user_skills: userSkills,
      tier
    });
  }

  return {
    updateFromSessionResult,
    updateConfigOptions,
    updateAvailableCommands,
    getCoreCommands,
    getUserSkillsCount,
    searchUserSkills,
    validateModelAndEffort,
    getInfo,
    getSnapshot,
    exportSnapshot
  };
}

function finiteNumberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function finiteNumberOrZero(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return 0;
}

function normalizeTurnUsage(turnUsage) {
  if (!isPlainObject(turnUsage)) return null;

  const inputTokens = finiteNumberOrZero(turnUsage.inputTokens ?? turnUsage.input_tokens);
  const outputTokens = finiteNumberOrZero(turnUsage.outputTokens ?? turnUsage.output_tokens);
  const cachedReadTokens = finiteNumberOrZero(
    turnUsage.cachedReadTokens ?? turnUsage.cached_read_tokens
  );
  const cachedWriteTokens = finiteNumberOrZero(
    turnUsage.cachedWriteTokens ?? turnUsage.cached_write_tokens
  );
  const thoughtTokens = finiteNumberOrZero(turnUsage.thoughtTokens ?? turnUsage.thought_tokens);
  const rawTotal = turnUsage.totalTokens ?? turnUsage.total_tokens;
  const totalTokens =
    typeof rawTotal === "number" && Number.isFinite(rawTotal)
      ? rawTotal
      : inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens + thoughtTokens;

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_read_tokens: cachedReadTokens,
    cached_write_tokens: cachedWriteTokens,
    thought_tokens: thoughtTokens,
    total_tokens: totalTokens
  };
}

function normalizeQuota(quota) {
  if (!isPlainObject(quota)) return null;

  const groups = Array.isArray(quota.groups)
    ? quota.groups.filter(isPlainObject).map((group) => {
        const normalizedGroup = {
          name: typeof group.name === "string" ? group.name : "",
          buckets: Array.isArray(group.buckets)
            ? group.buckets.filter(isPlainObject).map((bucket) => {
                const entry = {
                  id: typeof bucket.id === "string" ? bucket.id : "",
                  window: bucket.window ?? null,
                  remaining_fraction: finiteNumberOrNull(
                    bucket.remaining_fraction ?? bucket.remainingFraction
                  ),
                  reset_time: bucket.reset_time ?? bucket.resetTime ?? null
                };
                if (typeof bucket.name === "string") {
                  entry.name = bucket.name;
                }
                return entry;
              })
            : []
        };
        if (Array.isArray(group.models)) {
          normalizedGroup.models = [...group.models];
        }
        return normalizedGroup;
      })
    : [];

  return {
    fetched_at: quota.fetched_at ?? quota.fetchedAt ?? null,
    stale: Boolean(quota.stale),
    groups
  };
}

/**
 * Format inline ACP `usage_update`, turn token usage, and cached dual-bucket
 * quota summary for `TurnResponse` and `status`. Pure formatter; never invokes `/compact`.
 */
export function formatUsageTelemetry({ usageUpdate, turnUsage, quota } = {}) {
  const contextUsed = isPlainObject(usageUpdate)
    ? finiteNumberOrNull(usageUpdate.used ?? usageUpdate.contextUsed ?? usageUpdate.context_used)
    : null;
  const contextSize = isPlainObject(usageUpdate)
    ? finiteNumberOrNull(usageUpdate.size ?? usageUpdate.contextSize ?? usageUpdate.context_size)
    : null;

  return {
    usage: {
      context_used: contextUsed,
      context_size: contextSize,
      turn: normalizeTurnUsage(turnUsage)
    },
    quota: normalizeQuota(quota)
  };
}
