// SPDX-License-Identifier: MIT
// Unit tests for plugins/antigravity/scripts/lib/capabilities.mjs (OpenSpec Task 3.3).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CORE_BUILTIN_COMMANDS,
  createCapabilityStore,
  formatUsageTelemetry,
  loadCapabilitySnapshot,
  saveCapabilitySnapshot
} from "../plugins/antigravity/scripts/lib/capabilities.mjs";
import { makeTempDir, rmrf } from "./helpers.mjs";

function makeSessionFixture() {
  return {
    models: {
      currentModelId: "alpha-v4-high",
      availableModels: [
        { modelId: "alpha-v4-low", name: "Alpha v4 (Low)" },
        { modelId: "alpha-v4-medium", name: "Alpha v4 (Medium)" },
        { modelId: "alpha-v4-high", name: "Alpha v4 (High)" },
        { modelId: "alpha-v4-xhigh", name: "Alpha v4 (Extra High)" },
        { modelId: "alpha-v4-pro-low", name: "Alpha v4 Pro (Low)" },
        { modelId: "alpha-v4-pro-high", name: "Alpha v4 Pro (High)" },
        { modelId: "beta-v5-low", name: "Beta v5 (Low)" },
        { modelId: "beta-v5-medium", name: "Beta v5 (Medium)" },
        { modelId: "beta-v5-high", name: "Beta v5 (High)" },
        { modelId: "orch-auto", name: "Orchestrator Auto" }
      ]
    },
    modes: {
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "accept-edits", name: "Accept Edits" },
        { id: "plan", name: "Plan" }
      ]
    },
    configOptions: [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "alpha-v4",
        options: [
          { value: "alpha-v4", name: "Alpha v4" },
          { value: "alpha-v4-pro", name: "Alpha v4 Pro" },
          { value: "beta-v5", name: "Beta v5" },
          { value: "orch-auto", name: "Orchestrator Auto" }
        ]
      },
      {
        id: "thought_level",
        name: "Thought Level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra High" }
        ]
      },
      {
        id: "mode",
        name: "Mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept Edits" },
          { value: "plan", name: "Plan" }
        ]
      }
    ],
    _meta: {
      antigravity: {
        tier: "g1-pro-tier"
      }
    }
  };
}

/** The models that agy 1.5.29 lists, with the effort levels measured on 1.5.28. */
const AGY_MODELS = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-pro-orchestrator-neon": [],
  "gemini-pro-orchestrator": [],
  "gemini-pro-orchestrator-argon": [],
  "claude-opus-5-5": ["low", "medium", "high"],
  "claude-sonnet-5-5": ["low", "medium", "high"]
};

function makeAgyFixture(currentModel = "gemini-4-neon") {
  const option = (id, currentValue, values) => ({ id, currentValue, options: values.map((value) => ({ value, name: value })) });
  const efforts = AGY_MODELS[currentModel];
  return {
    models: {
      availableModels: Object.entries(AGY_MODELS).flatMap(([model, levels]) =>
        (levels.length > 0 ? levels.map((level) => `${model}-${level}`) : [model]).map((modelId) => ({ modelId, name: modelId }))
      )
    },
    configOptions: [
      option("model", currentModel, Object.keys(AGY_MODELS)),
      ...(efforts.length > 0 ? [option("thought_level", efforts.at(-1), efforts)] : [])
    ]
  };
}

describe("CORE_BUILTIN_COMMANDS and idempotent command filtering", () => {
  it("exports the exact 13 frozen core built-in commands", () => {
    assert.equal(CORE_BUILTIN_COMMANDS.length, 13);
    assert.deepEqual(CORE_BUILTIN_COMMANDS, [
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
    assert.ok(Object.isFrozen(CORE_BUILTIN_COMMANDS));
  });

  it("handles 3x redundant available_commands_update idempotently, separating 13 core vs user skills", () => {
    const store = createCapabilityStore();
    const rawCommands = [
      ...CORE_BUILTIN_COMMANDS.map((name) => ({ name, description: `Core ${name}` })),
      { name: "jira-ticket-authoring", description: "Compose ADF Jira descriptions" },
      { name: "azure-sql-query", description: "Run read-only Azure SQL queries" },
      { name: "bruno-test-writer", description: "Write Bruno API assertions" },
      // Duplicate core command in same payload to test dedup
      { name: "/plan", description: "Plan carefully before executing a task." }
    ];

    // Simulate agy firing available_commands_update 3 times
    store.updateAvailableCommands(rawCommands);
    store.updateAvailableCommands(rawCommands);
    store.updateAvailableCommands({ availableCommands: rawCommands });

    const core = store.getCoreCommands();
    assert.equal(core.length, 13);
    assert.equal(store.getUserSkillsCount(), 3);
    assert.equal(core.find((c) => c.name === "plan")?.description, "Plan carefully before executing a task.");

    // Default snapshot omits user skills (matching_skills === null)
    const defaultSnap = store.getSnapshot();
    assert.equal(defaultSnap.available_commands.length, 13);
    assert.equal(defaultSnap.user_skills_count, 3);
    assert.equal(defaultSnap.matching_skills, null);

    // Explicit query matches case-insensitively on both name and description
    assert.deepEqual(store.searchUserSkills("JIRA"), [
      { name: "jira-ticket-authoring", description: "Compose ADF Jira descriptions" }
    ]);
    assert.deepEqual(store.searchUserSkills("assertions"), [
      { name: "bruno-test-writer", description: "Write Bruno API assertions" }
    ]);
    assert.deepEqual(store.searchUserSkills(""), []);
    assert.deepEqual(store.searchUserSkills("   "), []);
    // Core commands must not appear in searchUserSkills
    assert.deepEqual(store.searchUserSkills("plan"), []);

    // Snapshot with skillsQuery returns matching_skills array
    const queriedSnap = store.getSnapshot({ skillsQuery: "azure" });
    assert.deepEqual(queriedSnap.matching_skills, [
      { name: "azure-sql-query", description: "Run read-only Azure SQL queries" }
    ]);

    // Replacing with a smaller list replaces (does not append)
    store.updateAvailableCommands([{ name: "plan", description: "Plan only" }]);
    assert.equal(store.getCoreCommands().length, 1);
    assert.equal(store.getUserSkillsCount(), 0);
  });
});

describe("dynamic configOptions model/effort validation", () => {
  it("accepts model families and auto-splits concrete availableModels[].modelId variants (including overlapping prefixes)", () => {
    const store = createCapabilityStore();
    store.updateFromSessionResult(makeSessionFixture());

    assert.deepEqual(store.validateModelAndEffort({ model: "alpha-v4" }), {
      model: "alpha-v4",
      thought_level: null
    });
    assert.deepEqual(store.validateModelAndEffort({ model: "alpha-v4-low" }), {
      model: "alpha-v4",
      thought_level: "low"
    });
    // Overlapping prefix: alpha-v4-pro-high must split to alpha-v4-pro + high (NOT alpha-v4 + pro-high)
    assert.deepEqual(store.validateModelAndEffort({ model: "alpha-v4-pro-high" }), {
      model: "alpha-v4-pro",
      thought_level: "high"
    });
    assert.deepEqual(store.validateModelAndEffort({ model: "beta-v5-medium" }), {
      model: "beta-v5",
      thought_level: "medium"
    });
    assert.deepEqual(store.validateModelAndEffort({ model: "orch-auto" }), {
      model: "orch-auto",
      thought_level: null
    });
  });

  it("validates thought_level dynamically on model switches and rejects unsupported levels with valid_values", () => {
    const store = createCapabilityStore();
    store.updateFromSessionResult(makeSessionFixture());

    // Before configOptions switch: beta-v5 only has [low, medium, high] variants -> xhigh rejected
    assert.throws(
      () => store.validateModelAndEffort({ model: "beta-v5", thought_level: "xhigh" }),
      (err) => {
        assert.equal(err.code, "INVALID_CONFIG_OPTION");
        assert.deepEqual(err.details, {
          config_id: "thought_level",
          requested: "xhigh",
          valid_values: ["low", "medium", "high"]
        });
        return true;
      }
    );

    // After agy returns updated configOptions for beta-v5 (without xhigh)
    store.updateConfigOptions([
      {
        id: "model",
        currentValue: "beta-v5",
        options: [
          { value: "alpha-v4", name: "Alpha v4" },
          { value: "beta-v5", name: "Beta v5" },
          { value: "orch-auto", name: "Orchestrator Auto" }
        ]
      },
      {
        id: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" }
        ]
      }
    ]);

    assert.deepEqual(store.validateModelAndEffort({ model: "beta-v5", thought_level: "low" }), {
      model: "beta-v5",
      thought_level: "low"
    });
    assert.throws(
      () => store.validateModelAndEffort({ thought_level: "xhigh" }),
      (err) => {
        assert.equal(err.code, "INVALID_CONFIG_OPTION");
        assert.deepEqual(err.details, {
          config_id: "thought_level",
          requested: "xhigh",
          valid_values: ["low", "medium", "high"]
        });
        return true;
      }
    );
  });

  it("rejects non-null thought_level with valid_values: [] for orchestrators with no thought_level option", () => {
    const store = createCapabilityStore();
    store.updateFromSessionResult(makeSessionFixture());

    // Pre-switch via concrete variants
    assert.throws(
      () => store.validateModelAndEffort({ model: "orch-auto", thought_level: "low" }),
      (err) => {
        assert.equal(err.code, "INVALID_CONFIG_OPTION");
        assert.deepEqual(err.details, {
          config_id: "thought_level",
          requested: "low",
          valid_values: []
        });
        return true;
      }
    );

    // Post-switch when configOptions omits thought_level completely
    store.updateConfigOptions([
      {
        id: "model",
        currentValue: "orch-auto",
        options: [
          { value: "alpha-v4", name: "Alpha v4" },
          { value: "orch-auto", name: "Orchestrator Auto" }
        ]
      }
    ]);

    assert.deepEqual(store.validateModelAndEffort({ model: "orch-auto", thought_level: null }), {
      model: "orch-auto",
      thought_level: null
    });
    assert.throws(
      () => store.validateModelAndEffort({ model: "orch-auto", thought_level: "medium" }),
      (err) => {
        assert.equal(err.code, "INVALID_CONFIG_OPTION");
        assert.deepEqual(err.details, {
          config_id: "thought_level",
          requested: "medium",
          valid_values: []
        });
        return true;
      }
    );

    // Switching away from orchestrator back to a concrete variant with effort still works
    assert.deepEqual(store.validateModelAndEffort({ model: "alpha-v4-low" }), {
      model: "alpha-v4",
      thought_level: "low"
    });
  });

  it("a listed orchestrator model id is never split", () => {
    for (const currentModel of ["gemini-4-neon", "gemini-pro-orchestrator"]) {
      const store = createCapabilityStore();
      store.updateFromSessionResult(makeAgyFixture(currentModel));

      for (const model of Object.keys(AGY_MODELS)) {
        assert.deepEqual(store.validateModelAndEffort({ model }), { model, thought_level: null });
      }
      for (const model of Object.keys(AGY_MODELS).filter((id) => id.includes("orchestrator"))) {
        for (const thought_level of ["high", "neon", "argon"]) {
          assert.throws(
            () => store.validateModelAndEffort({ model, thought_level }),
            (err) => {
              assert.equal(err.code, "INVALID_CONFIG_OPTION");
              assert.deepEqual(err.details, {
                config_id: "thought_level",
                requested: thought_level,
                valid_values: []
              });
              return true;
            }
          );
        }
      }
    }
  });

  it("an id that only availableModels has is split into the longest listed model and the rest", () => {
    const store = createCapabilityStore();
    store.updateFromSessionResult(makeAgyFixture());
    for (const [model, levels] of Object.entries(AGY_MODELS)) {
      for (const thought_level of levels) {
        assert.deepEqual(store.validateModelAndEffort({ model: `${model}-${thought_level}` }), { model, thought_level });
      }
    }
    assert.throws(
      () => store.validateModelAndEffort({ model: "gemini-4-carbon", thought_level: "xhigh" }),
      (err) => {
        assert.deepEqual(err.details.valid_values, ["low", "medium", "high"]);
        return true;
      }
    );
  });

  it("rejects unknown models listing dynamic valid_values and supports grouped configOptions", () => {
    const store = createCapabilityStore();
    store.updateFromSessionResult({
      configOptions: [
        {
          id: "model",
          currentValue: "family-a",
          options: [
            {
              group: "primary",
              name: "Primary",
              options: [
                { value: "family-a", name: "Family A" },
                { value: "family-b", name: "Family B" }
              ]
            }
          ]
        }
      ],
      _meta: { antigravity: { tier: "enterprise-tier" } }
    });

    assert.throws(
      () => store.validateModelAndEffort({ model: "nonexistent-model" }),
      (err) => {
        assert.equal(err.code, "INVALID_CONFIG_OPTION");
        assert.deepEqual(err.details, {
          config_id: "model",
          requested: "nonexistent-model",
          valid_values: ["family-a", "family-b"]
        });
        return true;
      }
    );

    const snap = store.getSnapshot();
    assert.equal(snap.tier, "enterprise-tier");
    assert.equal(snap.config_options.length, 1);
  });
});

describe("where the capabilities come from", () => {
  const snapshot = {
    schema_version: 1,
    fetched_at: "2026-12-11T02:00:00.000Z",
    agy_version: "1.5.28",
    models: [{ modelId: "alpha-v4-high", name: "Alpha v4 (High)" }],
    modes: [{ id: "accept-edits", name: "Accept Edits" }],
    config_options: [{ id: "model", currentValue: "alpha-v4", options: [{ value: "alpha-v4", name: "Alpha v4" }] }],
    core_commands: [{ name: "plan", description: "Plan" }],
    user_skills: [{ name: "my-skill", description: "Mine" }],
    tier: "g1-pro-tier"
  };

  it("an empty store knows nothing and says so", () => {
    const store = createCapabilityStore();
    assert.deepEqual(store.getInfo(), { source: "none", fetched_at: null, agy_version: null });
    assert.deepEqual(store.getSnapshot({ skillsQuery: "skill" }), {
      available_commands: null,
      user_skills_count: null,
      matching_skills: null,
      models: null,
      modes: null,
      config_options: null,
      tier: null
    });
    assert.deepEqual(createCapabilityStore(null).getInfo(), store.getInfo());
  });

  it("a store made from a snapshot is cached and returns what was saved", () => {
    const store = createCapabilityStore(snapshot);
    assert.deepEqual(store.getInfo(), {
      source: "cached",
      fetched_at: "2026-12-11T02:00:00.000Z",
      agy_version: "1.5.28"
    });
    assert.deepEqual(store.getSnapshot({ skillsQuery: "SKILL" }), {
      available_commands: snapshot.core_commands,
      user_skills_count: 1,
      matching_skills: snapshot.user_skills,
      models: snapshot.models,
      modes: snapshot.modes,
      config_options: snapshot.config_options,
      tier: "g1-pro-tier"
    });
    assert.deepEqual(store.validateModelAndEffort({ model: "alpha-v4" }), { model: "alpha-v4", thought_level: null });
    assert.deepEqual(store.exportSnapshot(), snapshot);
  });

  it("data from agy makes a store live", () => {
    const updates = {
      updateFromSessionResult: makeSessionFixture(),
      updateConfigOptions: makeSessionFixture().configOptions,
      updateAvailableCommands: [{ name: "plan", description: "Plan" }]
    };
    for (const [method, data] of Object.entries(updates)) {
      for (const start of [null, snapshot]) {
        const store = createCapabilityStore(start);
        const before = new Date().toISOString();
        store[method](data);
        const { source, fetched_at } = store.getInfo();
        assert.equal(source, "live", method);
        assert.ok(fetched_at >= before && fetched_at <= new Date().toISOString(), method);
      }
    }
  });

  it("an answer without capabilities changes nothing", () => {
    const store = createCapabilityStore(snapshot);
    store.updateFromSessionResult({ sessionId: "conv-1" }, { agyVersion: "1.5.29" });
    store.updateConfigOptions(undefined);
    store.updateAvailableCommands(undefined);
    assert.equal(store.getInfo().source, "cached");
    assert.deepEqual(store.exportSnapshot(), snapshot);
  });

  it("keeps the agy version of the last session result", () => {
    const store = createCapabilityStore(snapshot);
    store.updateFromSessionResult(makeSessionFixture(), { agyVersion: "1.5.29" });
    assert.equal(store.getInfo().agy_version, "1.5.29");
    store.updateConfigOptions([]);
    assert.equal(store.getInfo().agy_version, "1.5.29");
    assert.deepEqual(store.getSnapshot().config_options, []);
    assert.equal(store.exportSnapshot().agy_version, "1.5.29");
  });

  it("saves and loads cache/capabilities.json", (t) => {
    const stateRoot = makeTempDir("agy-cap-");
    t.after(() => rmrf(stateRoot));
    const file = path.join(stateRoot, "cache", "capabilities.json");
    assert.equal(loadCapabilitySnapshot(stateRoot), null);

    const live = createCapabilityStore();
    live.updateFromSessionResult(makeSessionFixture(), { agyVersion: "1.5.28" });
    live.updateAvailableCommands([{ name: "plan", description: "Plan" }, { name: "my-skill", description: "Mine" }]);
    saveCapabilitySnapshot(stateRoot, live.exportSnapshot());
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const cached = createCapabilityStore(loadCapabilitySnapshot(stateRoot));
    assert.equal(cached.getInfo().source, "cached");
    assert.deepEqual(cached.exportSnapshot(), live.exportSnapshot());
    assert.deepEqual(cached.getSnapshot({ skillsQuery: "my" }), live.getSnapshot({ skillsQuery: "my" }));

    for (const content of ["{broken", "null", JSON.stringify({ ...snapshot, schema_version: 2 })]) {
      fs.writeFileSync(file, content);
      assert.equal(loadCapabilitySnapshot(stateRoot), null, content);
    }
  });
});

describe("formatUsageTelemetry", () => {
  it("normalizes camelCase ACP usage_update, turnUsage, and dual-bucket quota without ever auto-compacting", () => {
    const formatted = formatUsageTelemetry({
      usageUpdate: { sessionUpdate: "usage_update", used: 10959, size: 1048576 },
      turnUsage: {
        inputTokens: 12965,
        outputTokens: 230,
        cachedReadTokens: 8652,
        cachedWriteTokens: 0,
        thoughtTokens: 159,
        totalTokens: 21847
      },
      quota: {
        fetched_at: "2026-12-11T02:00:00.000Z",
        stale: false,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.6506,
                reset_time: "2026-12-13T16:19:56Z"
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.2309,
                reset_time: "2026-12-11T07:00:00Z"
              }
            ]
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 0.993,
                reset_time: null
              },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 0.986,
                reset_time: null
              }
            ]
          }
        ]
      }
    });

    assert.deepEqual(formatted, {
      usage: {
        context_used: 10959,
        context_size: 1048576,
        turn: {
          input_tokens: 12965,
          output_tokens: 230,
          cached_read_tokens: 8652,
          cached_write_tokens: 0,
          thought_tokens: 159,
          total_tokens: 21847
        }
      },
      quota: {
        fetched_at: "2026-12-11T02:00:00.000Z",
        stale: false,
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.6506,
                reset_time: "2026-12-13T16:19:56Z"
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.2309,
                reset_time: "2026-12-11T07:00:00Z"
              }
            ]
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                window: "weekly",
                remaining_fraction: 0.993,
                reset_time: null
              },
              {
                id: "3p-5h",
                window: "5h",
                remaining_fraction: 0.986,
                reset_time: null
              }
            ]
          }
        ]
      }
    });
  });

  it("handles missing inputs, snake_case inputs, and near-full context cleanly", () => {
    assert.deepEqual(formatUsageTelemetry(), {
      usage: { context_used: null, context_size: null, turn: null },
      quota: null
    });

    const nearFull = formatUsageTelemetry({
      usageUpdate: { context_used: 1040000, context_size: 1048576 },
      turnUsage: { input_tokens: 100, output_tokens: 50 }
    });
    assert.deepEqual(nearFull, {
      usage: {
        context_used: 1040000,
        context_size: 1048576,
        turn: {
          input_tokens: 100,
          output_tokens: 50,
          cached_read_tokens: 0,
          cached_write_tokens: 0,
          thought_tokens: 0,
          total_tokens: 150
        }
      },
      quota: null
    });
  });
});
