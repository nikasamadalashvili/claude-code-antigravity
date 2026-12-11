// SPDX-License-Identifier: MIT
// Unit tests for plugins/antigravity/scripts/lib/permissions.mjs (OpenSpec Task 3.1).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { makeTempDir, rmrf } from "./helpers.mjs";
import {
  ALLOWED_MODES,
  BLOCKED_MODES,
  DEFAULT_MODE,
  HEAVY_WORKFLOW_COMMANDS,
  UNSUPPORTED_WORKFLOW_COMMANDS,
  checkHeavyWorkflowGate,
  classifyTurnOutcome,
  evaluateLayer1Permission,
  extractLeadingSlashCommands,
  formatRequestId,
  isPlanBrainArtifactWrite,
  recordSessionAllow,
  validateMode
} from "../plugins/antigravity/scripts/lib/permissions.mjs";

const tempDirs = [];
function createTmp(prefix = "agy-perm-test-") {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmrf(tempDirs.pop());
  }
});

describe("permissions constants and mode validation", () => {
  it("exports frozen contract constants", () => {
    assert.equal(DEFAULT_MODE, "accept-edits");
    assert.deepEqual(ALLOWED_MODES, ["accept-edits", "default", "plan"]);
    assert.deepEqual(BLOCKED_MODES, ["auto"]);
    assert.deepEqual(HEAVY_WORKFLOW_COMMANDS, ["boost", "swarm", "goal", "teamwork", "learn", "run-workflow"]);
    assert.deepEqual(UNSUPPORTED_WORKFLOW_COMMANDS, ["schedule"]);
    assert.ok(Object.isFrozen(ALLOWED_MODES));
    assert.ok(Object.isFrozen(BLOCKED_MODES));
    assert.ok(Object.isFrozen(HEAVY_WORKFLOW_COMMANDS));
    assert.ok(Object.isFrozen(UNSUPPORTED_WORKFLOW_COMMANDS));
  });

  it("defaults omitted/null mode to accept-edits and accepts allowed modes", () => {
    assert.equal(validateMode(), "accept-edits");
    assert.equal(validateMode(undefined), "accept-edits");
    assert.equal(validateMode(null), "accept-edits");
    assert.equal(validateMode("accept-edits"), "accept-edits");
    assert.equal(validateMode("default"), "default");
    assert.equal(validateMode("plan"), "plan");
    assert.equal(validateMode("  plan  "), "plan");
  });

  it("refuses auto mode and unknown modes with MODE_UNSUPPORTED", () => {
    for (const bad of ["auto", "AUTO", "yolo", "", "read-only", 42]) {
      assert.throws(
        () => validateMode(bad),
        (err) => {
          assert.equal(err.code, "MODE_UNSUPPORTED");
          assert.deepEqual(err.details.allowed_modes, ["accept-edits", "default", "plan"]);
          assert.ok("mode" in err.details);
          return true;
        }
      );
    }
  });
});

describe("leading slash commands and the workflow gate", () => {
  it("extractLeadingSlashCommands returns the whole leading run in lower case", () => {
    const cases = [
      ["/plan /goal fix the build", ["plan", "goal"]],
      ["/Goal: x", ["goal"]],
      ["/Goal finish the PR", ["goal"]],
      ["   \t\n/plan refactor parser", ["plan"]],
      ["/SWARM", ["swarm"]],
      ["/plan\n/grill-me\t/teamwork x", ["plan", "grill-me", "teamwork"]],
      ["\u200B\uFEFF /plan \u2060/goal\u200D x", ["plan", "goal"]],
      ["/plan: /goal: x", ["plan", "goal"]],
      ["/plan add tests /goal", ["plan"]]
    ];
    for (const [prompt, expected] of cases) {
      assert.deepEqual(extractLeadingSlashCommands(prompt), expected, JSON.stringify(prompt));
    }
  });

  it("extractLeadingSlashCommands finds nothing in normal text and paths", () => {
    const prompts = [
      "Explain what /goal does",
      "/Users/example/repo/file.mjs has a bug",
      "/tmp/out.txt",
      "// comment",
      "/",
      "   ",
      "",
      null,
      undefined
    ];
    for (const prompt of prompts) assert.deepEqual(extractLeadingSlashCommands(prompt), [], String(prompt));
    assert.deepEqual(extractLeadingSlashCommands("/plan /Users/x/goal"), ["plan"]);
  });

  it("prompts without a heavy command need no flag", () => {
    const cases = [
      ["Fix the bug in parser.mjs", []],
      ["/plan add tests", ["plan"]],
      ["  /COMPACT", ["compact"]],
      ["/grill-me on this design", ["grill-me"]],
      ["/Users/example/goal/file.txt", []]
    ];
    for (const [prompt, commands] of cases) assert.deepEqual(checkHeavyWorkflowGate(prompt), { commands }, prompt);
  });

  it("every heavy command is blocked unless the flag is exactly true", () => {
    for (const command of HEAVY_WORKFLOW_COMMANDS) {
      assert.throws(
        () => checkHeavyWorkflowGate(`  /${command.toUpperCase()} do work`),
        (err) => {
          assert.equal(err.code, "HEAVY_WORKFLOW_BLOCKED");
          assert.deepEqual(err.details, { command: `/${command}`, required_flag: "allow_heavy_workflow" });
          assert.match(err.message, /allow_heavy_workflow/);
          return true;
        }
      );
      for (const flag of ["true", 1]) {
        assert.throws(() => checkHeavyWorkflowGate(`/${command} do work`, flag), { code: "HEAVY_WORKFLOW_BLOCKED" });
      }
      assert.deepEqual(checkHeavyWorkflowGate(`/${command} do work`, true), { commands: [command] });
    }
  });

  it("the gate catches a stacked command, a trailing colon, a leading zero-width character and /run-workflow", () => {
    const cases = [
      ["/plan /goal make all tests pass", "/goal"],
      ["/compact /swarm refactor", "/swarm"],
      ["/plan /grill-me /teamwork x", "/teamwork"],
      ["/goal: x", "/goal"],
      ["\u200B/goal x", "/goal"],
      ["/run-workflow nightly", "/run-workflow"],
      ["/learn /boost x", "/learn"]
    ];
    for (const [prompt, command] of cases) {
      assert.throws(
        () => checkHeavyWorkflowGate(prompt),
        (err) => err.code === "HEAVY_WORKFLOW_BLOCKED" && err.details.command === command,
        JSON.stringify(prompt)
      );
    }
    assert.deepEqual(checkHeavyWorkflowGate("/plan /goal x", true), { commands: ["plan", "goal"] });
  });

  it("/schedule is refused even with the flag", () => {
    for (const prompt of ["/schedule x", "/plan /schedule: x", "/goal /schedule x"]) {
      for (const flag of [false, true]) {
        assert.throws(
          () => checkHeavyWorkflowGate(prompt, flag),
          (err) => {
            assert.equal(err.code, "WORKFLOW_UNSUPPORTED");
            assert.deepEqual(err.details, { command: "/schedule" });
            assert.match(err.message, /sleeps/);
            return true;
          }
        );
      }
    }
  });

  it("a command later in the text is not checked", () => {
    for (const prompt of ["Explain what /goal does", "/plan explain /schedule and /swarm"]) {
      assert.doesNotThrow(() => checkHeavyWorkflowGate(prompt));
    }
  });
});

describe("formatRequestId", () => {
  it("uses agy's id for the first child and a prefix for every later one", () => {
    assert.equal(formatRequestId(1, "1"), "1");
    assert.equal(formatRequestId(2, "1"), "g2-1");
    assert.equal(formatRequestId(11, "abc"), "g11-abc");
  });
});

describe("isPlanBrainArtifactWrite and Layer 1 evaluation", () => {
  it("allows write_file directly under brain/<sessionId>/*.md (default homeDir and custom brainRoots)", () => {
    const fakeHome = createTmp("agy-home-");
    const sessionId = "9863885f-8172-4d80-8cb6-e673cc74c30e";
    const cliBrainSess = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", sessionId);
    fs.mkdirSync(cliBrainSess, { recursive: true });

    const newPlanPath = path.join(cliBrainSess, "implementation_plan.md");
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", tool_kind: "edit", path: newPlanPath },
        sessionId,
        { homeDir: fakeHome }
      ),
      true
    );

    // Also works when updating an existing regular .md file under brain/<sessionId>/
    fs.writeFileSync(newPlanPath, "# Initial plan\n");
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", tool_kind: "edit", path: newPlanPath },
        sessionId,
        { homeDir: fakeHome }
      ),
      true
    );

    // Also works when brain/<sessionId>/ does not exist yet on disk.
    const otherSessionId = "sess-new-123";
    const uncreatedPlan = path.join(
      fakeHome,
      ".gemini",
      "antigravity-cli",
      "brain",
      otherSessionId,
      "task.md"
    );
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: uncreatedPlan },
        otherSessionId,
        { homeDir: fakeHome }
      ),
      true
    );

    // That is the only default root.
    assert.equal(
      isPlanBrainArtifactWrite(
        {
          tool_name: "write_file",
          path: path.join(fakeHome, ".gemini", "antigravity", "brain", otherSessionId, "task.md")
        },
        otherSessionId,
        { homeDir: fakeHome }
      ),
      false
    );

    // Works with explicit brainRoots override.
    const customBrain = path.join(fakeHome, "custom-brain");
    fs.mkdirSync(path.join(customBrain, sessionId), { recursive: true });
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(customBrain, sessionId, "walkthrough.md") },
        sessionId,
        { brainRoots: [customBrain] }
      ),
      true
    );
  });

  it("rejects non-write_file tools, non-.md files, wrong session IDs, nested subdirs, and workspace files", () => {
    const root = createTmp("agy-brain-");
    const brainRoot = path.join(root, "brain");
    const sessionId = "sess-A";
    const sessDir = path.join(brainRoot, sessionId);
    const otherSessDir = path.join(brainRoot, "sess-B");
    const subDir = path.join(sessDir, "nested");
    const workspaceDir = path.join(root, "repo");
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(otherSessDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const opts = { brainRoots: [brainRoot] };

    // Non-write_file tool
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "run_command", path: path.join(sessDir, "plan.md") },
        sessionId,
        opts
      ),
      false
    );
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "edit_file", path: path.join(sessDir, "plan.md") },
        sessionId,
        opts
      ),
      false
    );
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", tool_kind: "execute", path: path.join(sessDir, "plan.md") },
        sessionId,
        opts
      ),
      false
    );

    // Non-.md files
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(sessDir, "script.sh") },
        sessionId,
        opts
      ),
      false
    );
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(sessDir, ".md") },
        sessionId,
        opts
      ),
      false
    );

    // Different session id
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(otherSessDir, "plan.md") },
        sessionId,
        opts
      ),
      false
    );

    // Nested subdirectory under brain/<sessionId>/
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(subDir, "plan.md") },
        sessionId,
        opts
      ),
      false
    );

    // Workspace file outside brain root
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(workspaceDir, "README.md") },
        sessionId,
        opts
      ),
      false
    );

    // Relative path
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: `brain/${sessionId}/plan.md` },
        sessionId,
        opts
      ),
      false
    );

    // Invalid sessionId traversal
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(brainRoot, "plan.md") },
        "..",
        opts
      ),
      false
    );

    // Smuggled second location outside brain/<sessionId>/
    assert.equal(
      isPlanBrainArtifactWrite(
        {
          tool_name: "write_file",
          path: path.join(sessDir, "plan.md"),
          locations: [{ path: path.join(workspaceDir, "evil.md") }]
        },
        sessionId,
        opts
      ),
      false
    );
    assert.equal(
      isPlanBrainArtifactWrite(
        {
          tool_name: "write_file",
          path: path.join(sessDir, "plan.md"),
          raw_input: { Path: path.join(sessDir, "plan.md"), TargetFile: path.join(workspaceDir, "evil.md") }
        },
        sessionId,
        opts
      ),
      false
    );

    // No conversation yet
    assert.equal(
      isPlanBrainArtifactWrite({ tool_name: "write_file", path: path.join(sessDir, "plan.md") }, null, opts),
      false
    );
  });

  it("blocks .. path traversal and symlink escapes (directory, file, and dangling symlinks)", () => {
    const root = createTmp("agy-sec-");
    const brainRoot = path.join(root, "brain");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(brainRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideMd = path.join(outsideDir, "pwn.md");
    fs.writeFileSync(outsideMd, "secret");

    const sessionId = "sess-sec";
    const sessDir = path.join(brainRoot, sessionId);
    fs.mkdirSync(sessDir, { recursive: true });

    const opts = { brainRoots: [brainRoot] };

    // 1. Explicit '..' traversal out of brain/<sessionId>/
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: `${sessDir}/../outside/pwn.md` },
        sessionId,
        opts
      ),
      false
    );
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: `${sessDir}/sub/../plan.md` },
        sessionId,
        opts
      ),
      false
    );

    // 2. Session directory itself is a symlink escaping outside brainRoot
    const escapedSessionId = "sess-dir-symlink";
    fs.symlinkSync(outsideDir, path.join(brainRoot, escapedSessionId));
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(brainRoot, escapedSessionId, "plan.md") },
        escapedSessionId,
        opts
      ),
      false
    );

    // 3. Dangling directory symlink for session dir
    const danglingDirSessionId = "sess-dangling-dir";
    fs.symlinkSync(path.join(root, "does-not-exist"), path.join(brainRoot, danglingDirSessionId));
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: path.join(brainRoot, danglingDirSessionId, "plan.md") },
        danglingDirSessionId,
        opts
      ),
      false
    );

    // 4. Target .md file inside brain/<sessionId>/ is a symlink pointing outside
    const escapeFileLink = path.join(sessDir, "escape.md");
    fs.symlinkSync(outsideMd, escapeFileLink);
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: escapeFileLink },
        sessionId,
        opts
      ),
      false
    );

    // 5. Target .md file is a dangling symlink pointing outside
    const danglingFileLink = path.join(sessDir, "dangling.md");
    fs.symlinkSync(path.join(outsideDir, "future-pwn.md"), danglingFileLink);
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: danglingFileLink },
        sessionId,
        opts
      ),
      false
    );

    // 6. Target path is a directory named foo.md
    const dirNamedMd = path.join(sessDir, "dir.md");
    fs.mkdirSync(dirNamedMd);
    assert.equal(
      isPlanBrainArtifactWrite(
        { tool_name: "write_file", path: dirNamedMd },
        sessionId,
        opts
      ),
      false
    );
  });

  it("evaluateLayer1Permission allows ONLY exact session_allow commands and activePlan brain writes", () => {
    const root = createTmp("agy-l1-");
    const brainRoot = path.join(root, "brain");
    const conversationId = "conv-l1";
    const sessDir = path.join(brainRoot, conversationId);
    fs.mkdirSync(sessDir, { recursive: true });
    const planFile = path.join(sessDir, "implementation_plan.md");

    // Exact command match -> allow
    assert.deepEqual(
      evaluateLayer1Permission(
        { tool_name: "run_command", command: "npm test" },
        { conversationId, activePlan: false, sessionAllows: [{ command: "npm test", cwd: null }], brainRoots: [brainRoot] }
      ),
      { action: "allow", reason: "session_allow" }
    );

    // Non-exact command variations MUST escalate (no regex/prefix matching)
    for (const cmd of ["npm test --watch", "npm test && echo hi", "npm test ", "NPM TEST"]) {
      assert.deepEqual(
        evaluateLayer1Permission(
          { tool_name: "run_command", command: cmd },
          { conversationId, activePlan: false, sessionAllows: [{ command: "npm test", cwd: null }], brainRoots: [brainRoot] }
        ),
        { action: "escalate" }
      );
    }

    // Plan brain artifact write allowed ONLY while activePlan === true
    assert.deepEqual(
      evaluateLayer1Permission(
        { tool_name: "write_file", tool_kind: "edit", path: planFile },
        { conversationId, activePlan: true, sessionAllows: [], brainRoots: [brainRoot] }
      ),
      { action: "allow", reason: "plan_brain_artifact" }
    );

    // Same file MUST escalate when activePlan is false or non-boolean truthy
    assert.deepEqual(
      evaluateLayer1Permission(
        { tool_name: "write_file", tool_kind: "edit", path: planFile },
        { conversationId, activePlan: false, sessionAllows: [], brainRoots: [brainRoot] }
      ),
      { action: "escalate" }
    );
    assert.deepEqual(
      evaluateLayer1Permission(
        { tool_name: "write_file", tool_kind: "edit", path: planFile },
        { conversationId, activePlan: "yes", sessionAllows: [], brainRoots: [brainRoot] }
      ),
      { action: "escalate" }
    );

    // Workspace write escalates even while activePlan === true
    assert.deepEqual(
      evaluateLayer1Permission(
        { tool_name: "write_file", tool_kind: "edit", path: path.join(root, "src.md") },
        { conversationId, activePlan: true, sessionAllows: [], brainRoots: [brainRoot] }
      ),
      { action: "escalate" }
    );
  });

  it("a session allow matches the command and the working directory", () => {
    const allow = { action: "allow", reason: "session_allow" };
    const escalate = { action: "escalate" };
    const evaluate = (request, sessionAllows) => evaluateLayer1Permission(request, { sessionAllows });
    const inRepo = [{ command: "npm run clean", cwd: "/repo/pkg-a" }];
    assert.deepEqual(evaluate({ command: "npm run clean", cwd: "/repo/pkg-a" }, inRepo), allow);
    assert.deepEqual(evaluate({ command: "npm run clean", cwd: "/other" }, inRepo), escalate);
    assert.deepEqual(evaluate({ command: "npm run clean", cwd: null }, inRepo), escalate);
    assert.deepEqual(evaluate({ command: "npm run clean" }, inRepo), escalate);

    for (const withoutCwd of [[{ command: "npm test", cwd: null }], [{ command: "npm test" }], ["npm test"]]) {
      assert.deepEqual(evaluate({ command: "npm test", cwd: null }, withoutCwd), allow);
      assert.deepEqual(evaluate({ command: "npm test" }, withoutCwd), allow);
      assert.deepEqual(evaluate({ command: "npm test", cwd: "/repo" }, withoutCwd), escalate);
    }
  });

  it("a request with an unknown shape always escalates", () => {
    assert.deepEqual(
      evaluateLayer1Permission(
        { shape: "unknown", command: "npm test", cwd: null },
        { sessionAllows: [{ command: "npm test", cwd: null }], activePlan: true, conversationId: "conv" }
      ),
      { action: "escalate" }
    );
  });
});

describe("recordSessionAllow and classifyTurnOutcome", () => {
  it("recordSessionAllow adds the command with its working directory once, without changing the input", () => {
    const initial = [{ command: "git status", cwd: null }];
    const first = recordSessionAllow(initial, { command: "npm test", cwd: "/repo" });
    assert.deepEqual(initial, [{ command: "git status", cwd: null }]);
    assert.deepEqual(first, {
      allows: [
        { command: "git status", cwd: null },
        { command: "npm test", cwd: "/repo" }
      ],
      recorded: true
    });

    assert.deepEqual(recordSessionAllow(first.allows, { command: "npm test", cwd: "/repo" }), first);
    assert.deepEqual(recordSessionAllow(first.allows, { command: "npm test" }).allows.at(-1), {
      command: "npm test",
      cwd: null
    });
    assert.deepEqual(recordSessionAllow(["git status"], { command: "git status", cwd: null }), {
      allows: [{ command: "git status", cwd: null }],
      recorded: true
    });
  });

  it("recordSessionAllow records nothing for a request without a command", () => {
    const allows = [{ command: "git status", cwd: null }];
    for (const request of [{ command: null }, { command: "" }, { tool_name: "read_url" }]) {
      assert.deepEqual(recordSessionAllow(allows, request), { allows, recorded: false });
    }
  });

  it("classifyTurnOutcome reports denied_turn_ended honestly with zero hidden retry", () => {
    assert.equal(
      classifyTurnOutcome({
        stopReason: "end_turn",
        deniedActions: [{ request_id: "1", tool_name: "run_command" }],
        textAfterLastDeny: false
      }),
      "denied_turn_ended"
    );
    assert.equal(
      classifyTurnOutcome({
        stopReason: "end_turn",
        deniedActions: [{ request_id: "1" }],
        textAfterLastDeny: ""
      }),
      "denied_turn_ended"
    );
    assert.equal(
      classifyTurnOutcome({
        stopReason: "end_turn",
        deniedActions: [{ request_id: "1" }],
        textAfterLastDeny: "   \n"
      }),
      "denied_turn_ended"
    );

    // If agent emitted text after deny, turn recovered normally -> idle
    assert.equal(
      classifyTurnOutcome({
        stopReason: "end_turn",
        deniedActions: [{ request_id: "1" }],
        textAfterLastDeny: true
      }),
      "idle"
    );
    assert.equal(
      classifyTurnOutcome({
        stopReason: "end_turn",
        deniedActions: [{ request_id: "1" }],
        textAfterLastDeny: "Continuing without running that command."
      }),
      "idle"
    );

    // Cancelled always classifies as cancelled
    assert.equal(
      classifyTurnOutcome({
        stopReason: "cancelled",
        deniedActions: [{ request_id: "1" }],
        textAfterLastDeny: false
      }),
      "cancelled"
    );

    // Normal end_turn with no denials -> idle
    assert.equal(
      classifyTurnOutcome({
        stopReason: "end_turn",
        deniedActions: [],
        textAfterLastDeny: false
      }),
      "idle"
    );
  });
});
