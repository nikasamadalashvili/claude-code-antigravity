// SPDX-License-Identifier: MIT
// Verifies v2 multi-harness manifests, zero hooks, inward skill symlinks,
// plugin self-containment (zero outward symlinks), and canonical SKILL.md portability.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { HEAVY_WORKFLOW_COMMANDS } from "../plugins/antigravity/scripts/lib/permissions.mjs";
import { END_REASONS, SESSION_STATUSES } from "../plugins/antigravity/scripts/lib/session-state.mjs";
import { PLUGIN_ROOT, REPO_ROOT, makeTempDir, rmrf } from "./helpers.mjs";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function readJson(relPath) {
  const fullPath = path.join(REPO_ROOT, relPath);
  assert.ok(fs.existsSync(fullPath), `Expected JSON manifest to exist: ${relPath}`);
  return JSON.parse(fs.readFileSync(fullPath, "utf8"));
}

function listDirIgnoringDsStore(dirPath) {
  return fs.readdirSync(dirPath).filter((entry) => entry !== ".DS_Store").sort();
}

function assertStrictRelativeRepoPath(value, label) {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.ok(value.startsWith("./"), `${label} must start with "./", got: ${value}`);
  assert.ok(!value.includes(".."), `${label} must not contain "..", got: ${value}`);
  const resolved = path.resolve(REPO_ROOT, value);
  assert.ok(fs.existsSync(resolved), `${label} target must exist: ${value}`);
}

/**
 * Minimal strict YAML frontmatter parser for agentskills.io SKILL.md.
 * Supports top-level scalar fields and a single-level mapping (e.g. metadata).
 */
function parseSkillFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, "SKILL.md must begin with valid YAML frontmatter delimited by ---");
  const rawYaml = match[1];
  const body = match[2];

  const data = {};
  const rawScalars = {};
  const topLevelKeys = [];
  let currentMapKey = null;

  for (const rawLine of rawYaml.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) {
      continue;
    }

    if (/^[ \t]+/.test(rawLine)) {
      assert.ok(currentMapKey, `Unexpected indented YAML line outside mapping: ${rawLine}`);
      const nestedMatch = rawLine.match(/^  ([A-Za-z0-9_-]+):\s*(.*)$/);
      assert.ok(nestedMatch, `Invalid indented YAML mapping line: ${rawLine}`);
      const [, k, vRaw] = nestedMatch;
      const trimmed = vRaw.trim();
      assert.ok(trimmed.length > 0, `Empty value for nested key ${currentMapKey}.${k}`);
      data[currentMapKey][k] = unquoteYamlScalar(trimmed);
      continue;
    }

    currentMapKey = null;
    const topMatch = rawLine.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    assert.ok(topMatch, `Invalid top-level YAML line: ${rawLine}`);
    const [, key, vRaw] = topMatch;
    assert.ok(!Object.hasOwn(data, key), `Duplicate YAML frontmatter key: ${key}`);
    topLevelKeys.push(key);

    const trimmed = vRaw.trim();
    if (trimmed === "") {
      data[key] = {};
      currentMapKey = key;
    } else {
      rawScalars[key] = trimmed;
      data[key] = unquoteYamlScalar(trimmed);
    }
  }

  return { data, rawScalars, topLevelKeys, rawYaml, body };
}

function unquoteYamlScalar(raw) {
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function findSymlinksRecursively(rootDir) {
  const found = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        found.push(full);
      } else if (entry.isDirectory()) {
        walk(full);
      }
    }
  }
  walk(rootDir);
  return found;
}

test("all versioned manifests parse cleanly and match package.json version", () => {
  const pkg = readJson("package.json");
  assert.match(pkg.version, SEMVER_RE, "package.json version must be valid semver");

  const claudePlugin = readJson("plugins/antigravity/.claude-plugin/plugin.json");
  const marketplace = readJson(".claude-plugin/marketplace.json");
  const cursorPlugin = readJson(".cursor-plugin/plugin.json");
  const codexPlugin = readJson(".codex-plugin/plugin.json");
  const geminiExt = readJson("gemini-extension.json");

  assert.equal(claudePlugin.version, pkg.version);
  assert.equal(marketplace.metadata?.version, pkg.version);
  const marketEntry = marketplace.plugins?.find((p) => p?.name === "antigravity");
  assert.ok(marketEntry, "marketplace.json must include antigravity plugin entry");
  assert.equal(marketEntry.version, pkg.version);
  assert.equal(cursorPlugin.version, pkg.version);
  assert.equal(codexPlugin.version, pkg.version);
  assert.equal(geminiExt.version, pkg.version);
});

test("Claude Code manifests follow strict plugin and MCP rules", () => {
  const claudeDir = path.join(PLUGIN_ROOT, ".claude-plugin");
  assert.deepEqual(
    listDirIgnoringDsStore(claudeDir),
    ["plugin.json"],
    "plugins/antigravity/.claude-plugin/ must contain only plugin.json"
  );

  const plugin = readJson("plugins/antigravity/.claude-plugin/plugin.json");
  assert.equal(plugin.name, "antigravity");
  assert.equal(plugin.author?.name, "nikasamadalashvili");
  assert.equal(plugin.license, "MIT");
  assert.equal(typeof plugin.repository, "string");
  assert.match(plugin.description, /ACP/i);
  assert.equal(plugin.hooks, undefined);

  const marketplace = readJson(".claude-plugin/marketplace.json");
  assert.equal(marketplace.name, "antigravity-plugin-cc");
  assert.equal(marketplace.owner?.name, "nikasamadalashvili");
  assert.match(marketplace.metadata?.description ?? "", /ACP/i);
  const entry = marketplace.plugins.find((p) => p.name === "antigravity");
  assert.equal(entry.source, "./plugins/antigravity");
  assert.match(entry.description, /ACP/i);
  assert.equal(entry.hooks, undefined);

  const pluginMcp = readJson("plugins/antigravity/.mcp.json");
  assert.deepEqual(pluginMcp, {
    mcpServers: {
      antigravity: {
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/scripts/mcp-server.mjs"]
      }
    }
  });
});

test("Codex, Grok Build and Gemini plugin files are exactly what docs/contracts.md section 1.1 says", () => {
  const { version } = readJson("package.json");
  const description =
    "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission and question control. Not affiliated with Google.";

  // Codex: a relative cwd is joined to the plugin root, args are left alone.
  assert.deepEqual(readJson(".mcp.json"), {
    mcpServers: {
      antigravity: {
        command: "node",
        args: ["./plugins/antigravity/scripts/mcp-server.mjs"],
        cwd: "."
      }
    }
  });
  assert.deepEqual(
    listDirIgnoringDsStore(path.join(REPO_ROOT, ".codex-plugin")),
    ["plugin.json"],
    ".codex-plugin/ must contain only plugin.json"
  );
  const codex = readJson(".codex-plugin/plugin.json");
  assert.deepEqual(codex, {
    name: "antigravity",
    version,
    description,
    skills: "./plugins/antigravity/skills/",
    mcpServers: "./.mcp.json"
  });

  // Codex as `codex plugin add` installs it: the plugin folder, with its own manifest and MCP file.
  assert.deepEqual(
    listDirIgnoringDsStore(path.join(PLUGIN_ROOT, ".codex-plugin")),
    ["mcp.json", "plugin.json"],
    "plugins/antigravity/.codex-plugin/ must contain only plugin.json and mcp.json"
  );
  assert.deepEqual(readJson("plugins/antigravity/.codex-plugin/plugin.json"), {
    name: "antigravity",
    version,
    description,
    skills: "./skills/",
    mcpServers: "./.codex-plugin/mcp.json"
  });
  assert.deepEqual(readJson("plugins/antigravity/.codex-plugin/mcp.json"), {
    mcpServers: {
      antigravity: {
        command: "node",
        args: ["./scripts/mcp-server.mjs"],
        cwd: "."
      }
    }
  });

  // Grok Build reads .cursor-plugin/ when it installs from the repository itself.
  assert.deepEqual(readJson(".cursor-plugin/mcp.json"), {
    mcpServers: {
      antigravity: {
        command: "node",
        args: ["${CURSOR_PLUGIN_ROOT}/plugins/antigravity/scripts/mcp-server.mjs"]
      }
    }
  });
  const grok = readJson(".cursor-plugin/plugin.json");

  assert.deepEqual(readJson("gemini-extension.json"), {
    name: "antigravity",
    version,
    description,
    mcpServers: {
      antigravity: {
        command: "node",
        args: ["${extensionPath}/plugins/antigravity/scripts/mcp-server.mjs"],
        cwd: "${extensionPath}"
      }
    }
  });

  for (const [harness, manifest] of Object.entries({ codex, grok })) {
    assert.match(manifest.name, KEBAB_RE);
    assertStrictRelativeRepoPath(manifest.skills, `${harness}.skills`);
    assertStrictRelativeRepoPath(manifest.mcpServers, `${harness}.mcpServers`);
  }
});

test("the .cursor-plugin file has only documented keys", () => {
  const { version } = readJson("package.json");
  assert.deepEqual(readJson(".cursor-plugin/plugin.json"), {
    name: "antigravity",
    version,
    description:
      "Unofficial cross-harness bridge to Google's Antigravity CLI (agy) over ACP with hybrid permission and question control. Not affiliated with Google.",
    author: { name: "nikasamadalashvili" },
    repository: "https://github.com/nikasamadalashvili/claude-code-antigravity",
    license: "MIT",
    skills: "./plugins/antigravity/skills/",
    mcpServers: "./.cursor-plugin/mcp.json"
  });
});

/** Replaces `${NAME}` in every string of an MCP server entry, as a harness does. */
function expandVariables(entry, variables) {
  const expand = (text) => text.replace(/\$\{([^}]+)\}/g, (whole, name) => variables[name] ?? whole);
  return {
    command: expand(entry.command),
    args: entry.args.map(expand),
    cwd: entry.cwd === undefined ? undefined : expand(entry.cwd)
  };
}

/**
 * How each harness turns its plugin file into a process. `install` is what the harness copies;
 * `launch` returns { command, args, cwd }, where cwd undefined means: the user's current project.
 * The rules of Codex and Grok Build were measured, the others are from their docs.
 */
const MARKETPLACE_SOURCE = readJson(".claude-plugin/marketplace.json").plugins.find((p) => p.name === "antigravity").source;

const HARNESSES = {
  "Claude Code": {
    install: { from: "plugins/antigravity", paths: ["."] },
    launch: (root) => {
      const file = JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8"));
      return expandVariables(file.mcpServers.antigravity, { CLAUDE_PLUGIN_ROOT: root });
    }
  },
  // Measured with Grok Build 2.0.21 on 2026-12-16: from the marketplace, and from the plugins that Claude Code
  // has installed, it uses the plugin folder and expands ${CLAUDE_PLUGIN_ROOT}.
  "Grok Build, from the marketplace": {
    install: { from: MARKETPLACE_SOURCE, paths: ["."] },
    launch: (root) => {
      const file = JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8"));
      return expandVariables(file.mcpServers.antigravity, { CLAUDE_PLUGIN_ROOT: root });
    }
  },
  // Measured the same day: `grok plugin install <repository>` copies the repository, reads .cursor-plugin/
  // and expands ${CURSOR_PLUGIN_ROOT}. Without that folder it used the root .mcp.json and did not start.
  "Grok Build, from the repository": {
    install: { from: ".", paths: [".cursor-plugin", ".mcp.json", "plugins"] },
    launch: (root) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, ".cursor-plugin", "plugin.json"), "utf8"));
      const entry = JSON.parse(fs.readFileSync(path.join(root, manifest.mcpServers), "utf8")).mcpServers.antigravity;
      return expandVariables(entry, { CURSOR_PLUGIN_ROOT: root });
    }
  },
  // Measured with Codex CLI 0.171 on 2026-12-14: `codex plugin marketplace add <repo>` reads
  // .claude-plugin/marketplace.json, and `codex plugin add` copies that plugin's `source` folder. It reads
  // the MCP file named in that folder's .codex-plugin/plugin.json, else the folder's .mcp.json. It expands
  // no variables and joins a relative cwd to the copied folder.
  Codex: {
    install: { from: MARKETPLACE_SOURCE, paths: ["."] },
    launch: (root) => {
      const manifestPath = path.join(root, ".codex-plugin", "plugin.json");
      const mcpFile = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")).mcpServers : "./.mcp.json";
      const entry = JSON.parse(fs.readFileSync(path.join(root, mcpFile), "utf8")).mcpServers.antigravity;
      return {
        command: entry.command,
        args: entry.args,
        cwd: typeof entry.cwd === "string" && !path.isAbsolute(entry.cwd) ? path.join(root, entry.cwd) : entry.cwd
      };
    }
  },
  "Gemini CLI": {
    install: { from: ".", paths: ["gemini-extension.json", "plugins"] },
    launch: (root) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, "gemini-extension.json"), "utf8"));
      return expandVariables(manifest.mcpServers.antigravity, { extensionPath: root });
    }
  }
};

/** Starts the server, sends the requests, closes stdin. Resolves with the answers and the exit code. */
function askMcpServer({ command, args, cwd, env, requests, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (stdout.split("\n").length > requests.length) child.stdin.end();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const answers = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      resolve({ answers, code, signal, stderr });
    });
    child.stdin.write(requests.map((request) => `${JSON.stringify(request)}\n`).join(""));
  });
}

for (const [harness, { install, launch }] of Object.entries(HARNESSES)) {
  test(`the MCP server starts as each plugin file describes, from another folder, with the plugin root resolved the way that harness does it: ${harness}`, async (t) => {
    const temp = makeTempDir("agy-plugin-load-");
    t.after(() => rmrf(temp));
    const root = path.join(temp, "installed plugin");
    const project = path.join(temp, "other-project");
    fs.mkdirSync(project);
    for (const entry of install.paths) {
      fs.cpSync(path.join(REPO_ROOT, install.from, entry), path.join(root, entry), { recursive: true });
    }

    const { command, args, cwd } = launch(root);
    const { answers, code, stderr } = await askMcpServer({
      command,
      args,
      cwd: cwd ?? project,
      env: {
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: temp,
        ANTIGRAVITY_BRIDGE_STATE: path.join(temp, "state"),
        AGY_BRIDGE_SOCKET_DIR: path.join(temp, "socket")
      },
      requests: [
        { jsonrpc: "2.0", id: "ping-1", method: "ping" },
        { jsonrpc: "2.0", id: "list-1", method: "tools/list" }
      ]
    });

    const shown = `command: ${command} ${args.join(" ")}\ncwd: ${cwd ?? project}\nstderr: ${stderr}`;
    const ping = answers.find((answer) => answer.id === "ping-1");
    assert.ok(ping?.result, `no answer to ping\n${shown}`);
    const list = answers.find((answer) => answer.id === "list-1");
    assert.deepEqual(list?.result?.tools?.map((tool) => tool.name), ["run", "reply", "cancel", "status"], shown);
    assert.equal(code, 0, shown);
  });
}

test("legacy SessionEnd hooks and lifecycle hook script are completely removed", () => {
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, "hooks")),
    false,
    "plugins/antigravity/hooks/ directory must not exist"
  );
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, "hooks", "hooks.json")),
    false,
    "plugins/antigravity/hooks/hooks.json must not exist"
  );
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs")),
    false,
    "plugins/antigravity/scripts/session-lifecycle-hook.mjs must not exist"
  );

  for (const manifest of [
    "plugins/antigravity/.claude-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    "plugins/antigravity/.mcp.json",
    ".mcp.json",
    ".cursor-plugin/plugin.json",
    ".cursor-plugin/mcp.json",
    ".codex-plugin/plugin.json",
    "gemini-extension.json"
  ]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, manifest), "utf8");
    assert.doesNotMatch(raw, /SessionEnd|session-lifecycle-hook/, `${manifest} must not reference legacy hooks`);
  }
});

test("canonical skill symlinks resolve inward and plugins/antigravity has zero outward symlinks", () => {
  const canonicalSkillDir = path.join(PLUGIN_ROOT, "skills", "antigravity");
  const canonicalSkillFile = path.join(canonicalSkillDir, "SKILL.md");

  assert.ok(fs.existsSync(canonicalSkillFile), "Canonical SKILL.md must exist");
  const canonicalStat = fs.lstatSync(canonicalSkillFile);
  assert.equal(canonicalStat.isSymbolicLink(), false, "Canonical SKILL.md must be a real file, not a symlink");
  assert.equal(canonicalStat.isFile(), true);

  const canonicalRealFile = fs.realpathSync.native(canonicalSkillFile);

  const expectedLinks = [
    {
      relLink: ".agents/skills/antigravity",
      expectedTarget: "../../plugins/antigravity/skills/antigravity"
    },
    {
      relLink: "skills/antigravity",
      expectedTarget: "../plugins/antigravity/skills/antigravity"
    }
  ];

  for (const { relLink, expectedTarget } of expectedLinks) {
    const linkPath = path.join(REPO_ROOT, relLink);
    const lstat = fs.lstatSync(linkPath);
    assert.equal(lstat.isSymbolicLink(), true, `${relLink} must be a symlink`);
    const target = fs.readlinkSync(linkPath);
    assert.equal(path.isAbsolute(target), false, `${relLink} must be a relative symlink`);
    assert.equal(target, expectedTarget, `${relLink} target mismatch`);

    const resolvedSkill = fs.realpathSync.native(path.join(linkPath, "SKILL.md"));
    assert.equal(resolvedSkill, canonicalRealFile, `${relLink}/SKILL.md must resolve to canonical SKILL.md`);
  }

  // Zero outward symlinks anywhere inside plugins/antigravity/
  const pluginRealRoot = fs.realpathSync.native(PLUGIN_ROOT);
  const symlinksInsidePlugin = findSymlinksRecursively(PLUGIN_ROOT);
  for (const symPath of symlinksInsidePlugin) {
    const targetReal = fs.realpathSync.native(symPath);
    const withinPlugin =
      targetReal === pluginRealRoot || targetReal.startsWith(`${pluginRealRoot}${path.sep}`);
    assert.ok(withinPlugin, `Outward symlink found inside plugins/antigravity/: ${symPath} -> ${targetReal}`);
  }
});

test("canonical SKILL.md satisfies agentskills.io portability, frontmatter, and playbook invariants", () => {
  const skillPath = path.join(PLUGIN_ROOT, "skills", "antigravity", "SKILL.md");
  const content = fs.readFileSync(skillPath, "utf8");
  const { data, rawScalars, topLevelKeys, body } = parseSkillFrontmatter(content);

  // Strict agentskills.io frontmatter
  const allowedTopKeys = new Set(["name", "description", "license", "compatibility", "metadata"]);
  for (const key of topLevelKeys) {
    assert.ok(allowedTopKeys.has(key), `Forbidden or non-portable SKILL.md frontmatter key: ${key}`);
  }

  assert.equal(data.name, "antigravity");
  assert.match(data.name, KEBAB_RE);
  assert.ok(data.name.length >= 1 && data.name.length <= 64);

  assert.equal(typeof data.description, "string");
  assert.ok(data.description.length >= 1 && data.description.length <= 1024);
  assert.ok(
    rawScalars.description.startsWith('"') && rawScalars.description.endsWith('"'),
    "SKILL.md frontmatter description must be a quoted YAML scalar"
  );

  assert.equal(data.license, "MIT");
  assert.equal(typeof data.compatibility, "string");
  assert.ok(data.compatibility.length > 0 && data.compatibility.length <= 500);

  assert.equal(typeof data.metadata, "object");
  assert.equal(data.metadata.author, "nikasamadalashvili");
  assert.equal(
    Object.hasOwn(data.metadata, "version"),
    false,
    "SKILL.md metadata must omit version to avoid manifest drift"
  );

  // Portability bans across entire SKILL.md
  assert.doesNotMatch(content, /disable-model-invocation/i, "SKILL.md must not set disable-model-invocation");
  assert.doesNotMatch(content, /\$ARGUMENTS/, "SKILL.md must not contain Claude-only $ARGUMENTS token");
  assert.doesNotMatch(content, /\bAskUserQuestion\b/, "SKILL.md must not hardcode AskUserQuestion");

  // No hardcoded agy model IDs
  const bannedModelPatterns = [
    /\bgemini-\d/i,
    /\bgemini-[a-z0-9-]+-(?:pro|flash|ultra|neon|carbon|hydrogen)\b/i,
    /\bclaude-(?:sonnet|opus|haiku)\b/i,
    /\bgpt-\d/i,
    /\b(?:gemini-4|neon|carbon|hydrogen)\b/i
  ];
  for (const pattern of bannedModelPatterns) {
    assert.doesNotMatch(content, pattern, `SKILL.md must not hardcode agy model IDs (${pattern})`);
  }

  for (const recipe of ["review", "critique", "handoff"]) {
    assert.match(body, new RegExp(`^### .*\`${recipe}\``, "m"), `SKILL.md must have a ${recipe} recipe`);
  }
});

const SKILL_FILE = path.join(PLUGIN_ROOT, "skills", "antigravity", "SKILL.md");

/** The body of SKILL.md on one line, so that a line break in the text does not matter. */
function skillText() {
  return parseSkillFrontmatter(fs.readFileSync(SKILL_FILE, "utf8")).body.replace(/\s+/g, " ");
}

/** Maps every `name` in the first column of a SKILL.md table to the text of its other columns. */
function skillTableRows() {
  const rows = new Map();
  for (const line of fs.readFileSync(SKILL_FILE, "utf8").split("\n")) {
    if (!line.startsWith("|")) continue;
    const [first, ...rest] = line.split("|").slice(1, -1).map((cell) => cell.trim());
    for (const [, name] of first.matchAll(/`([^`]+)`/g)) rows.set(name, rest);
  }
  return rows;
}

test("the skill needs the agy version that the bridge needs", () => {
  const { data } = parseSkillFrontmatter(fs.readFileSync(SKILL_FILE, "utf8"));
  assert.match(data.compatibility, /macOS/);
  assert.match(data.compatibility, /Node >= 22/);
  assert.match(data.compatibility, /agy >= 1\.5\.28/);
});

test("the skill says what each status and end_reason means and what to do next", () => {
  const rows = skillTableRows();
  for (const status of SESSION_STATUSES) {
    const cells = rows.get(status);
    assert.ok(cells, `no table row for status ${status}`);
    assert.equal(cells.filter(Boolean).length, 2, `status ${status} needs a meaning and a next step`);
  }
  for (const reason of END_REASONS) {
    const cells = rows.get(reason);
    assert.ok(cells, `no table row for end_reason ${reason}`);
    assert.equal(cells.filter(Boolean).length, 2, `end_reason ${reason} needs a meaning and a next step`);
  }
});

test("the skill says that the answer of an idle session may be cut or refused", () => {
  const [meaning] = skillTableRows().get("idle");
  assert.match(meaning, /`stop_reason` other than `end_turn`[^.]*cut or refused/);
});

test("the skill explains prompt_sent: false and truncated results", () => {
  const text = skillText();
  assert.match(text, /`prompt_sent: false`[^|]*never reached `agy`/);
  assert.match(text, /`truncated: true`[^|]*`events_path`/);
  assert.match(text, /`pending_total`/);
});

test("the skill says what to do with a request that is too large for the result", () => {
  assert.match(skillText(), /`too_large: true`[^.]*deny, decline or cancel/);
});

test("the skill says that a request is cancelled after 15 minutes without a call, and what to do then", () => {
  const text = skillText();
  assert.match(text, /15 minutes without a call/);
  assert.match(text, /`status` (calls )?do(es)? not count/);
  assert.match(text, /`unattended`[^|]*\|[^|]*\|[^|]*new prompt/);
});

test("the skill says that a checkout is held only during a turn", () => {
  const text = skillText();
  assert.match(text, /holds? (the|its) checkout only (while|during)/);
  assert.match(text, /WRITE_LEASE_CONFLICT/);
  assert.doesNotMatch(text, /release[sd]? (any|the|its) (checkout )?write-lease/i, "closing is not needed to free a checkout");
});

test("the skill says that a denial ends the turn only sometimes", () => {
  const text = skillText();
  assert.match(text, /denial ends the turn only sometimes/i);
  assert.match(text, /denied_actions/);
  assert.match(text, /at most 2/);
  assert.doesNotMatch(text, /immediately terminates/);
});

test("the skill names every gated workflow, and says that /schedule is refused", () => {
  const text = skillText();
  for (const command of HEAVY_WORKFLOW_COMMANDS) {
    assert.ok(text.includes(`\`/${command}\``), `SKILL.md must name /${command}`);
  }
  assert.match(text, /allow_heavy_workflow/);
  assert.match(text, /`\/schedule` is always refused/);
});

test("the skill says that models are unknown before the first session", () => {
  assert.match(skillText(), /`models` is `null` before the first session/);
});

test("the skill says how to leave plan mode", () => {
  assert.match(skillText(), /leave plan mode[^.]*`run`[^.]*`mode: "accept-edits"`/i);
});

test("the skill gives a form of the CLI that works when agy-bridge is not on PATH", () => {
  const form = "node <skill folder>/../../scripts/agy-bridge.mjs";
  assert.ok(skillText().includes(form), `SKILL.md must contain: ${form}`);
  const script = form.replace("node ", "").replace("<skill folder>", path.dirname(SKILL_FILE));
  const result = spawnSync(process.execPath, [script, "--version"], { cwd: "/", encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /agy-bridge \d/);
});

test("the skill does not call the review and critique recipes read-only", () => {
  const text = skillText();
  const recipes = text.slice(text.search(/### [^#]*`review`/), text.search(/### [^#]*`handoff`/));
  assert.match(recipes, /not read-only/);
  assert.match(recipes, /1\.5\.29/);
  assert.match(recipes, /compare[^.]*`git status`[^.]*before and after/i);
  assert.doesNotMatch(text.replace(/not read-only/g, ""), /read-only (code )?review|\(read-only/i);
});
