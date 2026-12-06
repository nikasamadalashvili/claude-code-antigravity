// SPDX-License-Identifier: MIT
// Tests for policy profiles, effective-settings checks and flag validation
// (design "Policy profiles", "Flags"; spike S2, S3, S4; E1, E2, E4, E12, E16, E19, E29).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPolicy,
  readSavedPermissions,
  findWorkspaceConfig,
  verifyEffectiveSettings,
  resolveModelEffort,
  validateAddDirs,
  validateAllowNet,
  platformSupported,
  nodeSupported,
  READ_ONLY_DENY,
  WRITE_COMMAND_DENY,
  FIND_DELETE_RULES,
  FIND_DELETE_MAX_GAP,
  SANDBOX_DOCS_URL,
} from "../plugins/antigravity/scripts/lib/policy.mjs";

const tmpRoots = [];
function tmp(prefix = "agy-policy-") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(d);
  return d;
}
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

const NO_GRANTS = {
  found: true,
  none: true,
  line: 'ApplyProjectPermissionGrants: no grants for project "CLI Project", cleared project permissions',
};

// ---------------------------------------------------------------- buildPolicy

test("read-only profile: pinned default mode, empty allow, deny merged with saved denies, no ask", () => {
  const saved = ["command(echo GLOBAL_DENY)", "command(*)", "read_file(/Users/user/.aws)", "command(echo GLOBAL_DENY)"];
  const p = buildPolicy({ write: false, roots: ["/tmp/repo"], allowNet: ["example.com"], savedDeny: saved });
  const deny = [...READ_ONLY_DENY, "command(echo GLOBAL_DENY)", "read_file(/Users/user/.aws)"];
  assert.equal(p.profile, "read-only");
  assert.deepEqual(p.agyArgs, ["--sandbox", "--disable-slash-commands"]);
  assert.deepEqual(p.settings, {
    agentMode: "",
    useG1Credits: false,
    allowNonWorkspaceAccess: false,
    toolPermission: "request-review",
    permissions: { allow: [], deny },
  });
  assert.deepEqual(p.expected, { allow: [], deny, toolPermission: "request-review", agentMode: null });
  assert.deepEqual(READ_ONLY_DENY, ["write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]);
  assert.ok(!("ask" in p.settings.permissions));
  assert.ok(!JSON.stringify(p.settings).includes('"ask"'));
  assert.ok(!p.agyArgs.includes("--mode"), "read-only pins the mode through agentMode, not --mode");
});

test("read-only profile with no saved denies holds exactly the profile denies", () => {
  const p = buildPolicy({ write: false, roots: [], allowNet: [], savedDeny: [] });
  assert.deepEqual(p.settings.permissions.deny, [...READ_ONLY_DENY]);
});

test("write profile: accept-edits, sandbox, allow only --allow-net hosts, .git denied per root, saved denies merged", () => {
  const a = tmp();
  const b = tmp();
  const saved = ["command(sudo)", "mcp(*)", "write_file(/Users/user/.ssh)"];
  const p = buildPolicy({ write: true, roots: [a, b], allowNet: ["Example.com", "https://docs.python.org/3/", "example.com"], savedDeny: saved });
  assert.equal(p.profile, "write");
  assert.deepEqual(p.agyArgs, ["--mode", "accept-edits", "--sandbox", "--disable-slash-commands"]);
  const deny = [
    `write_file(${a}/.git)`,
    `write_file(${b}/.git)`,
    "unsandboxed(*)",
    "execute_url(*)",
    "mcp(*)",
    "command(git push)",
    "command(git reset)",
    "command(git checkout)",
    "command(git switch)",
    "command(git restore)",
    "command(git stash)",
    "command(git clean)",
    "command(rm -r)",
    "command(rm -rf)",
    "command(rm -fr)",
    ...FIND_DELETE_RULES,
    "command(sudo)",
    "write_file(/Users/user/.ssh)",
  ];
  assert.deepEqual(p.settings, {
    useG1Credits: false,
    allowNonWorkspaceAccess: false,
    toolPermission: "proceed-in-sandbox",
    permissions: { allow: ["read_url(example.com)", "read_url(docs.python.org)"], deny },
  });
  assert.deepEqual(p.expected, {
    allow: ["read_url(example.com)", "read_url(docs.python.org)"],
    deny,
    toolPermission: "proceed-in-sandbox",
    agentMode: "accept-edits",
  });
  assert.ok(!("ask" in p.settings.permissions));
  assert.ok(!("agentMode" in p.settings), "write mode comes from --mode accept-edits");
  assert.equal(new Set(deny).size, deny.length, "deny is deduplicated");
});

test("write profile with no --allow-net has an empty allow list", () => {
  const p = buildPolicy({ write: true, roots: [tmp()], allowNet: [], savedDeny: [] });
  assert.deepEqual(p.settings.permissions.allow, []);
  assert.deepEqual(p.expected.allow, []);
});

test("write profile resolves symlinked roots to their real path", () => {
  const real = tmp();
  const linkDir = tmp();
  const link = path.join(linkDir, "link");
  fs.symlinkSync(real, link);
  const p = buildPolicy({ write: true, roots: [link], allowNet: [], savedDeny: [] });
  assert.equal(p.settings.permissions.deny[0], `write_file(${real}/.git)`);
});

test("write profile refuses without roots and refuses wildcard hosts", () => {
  assert.throws(() => buildPolicy({ write: true, roots: [], allowNet: [], savedDeny: [] }), /at least one root/);
  assert.throws(() => buildPolicy({ write: true, roots: [tmp()], allowNet: ["*"], savedDeny: [] }), /wildcards/);
});

test("validateAllowNet accepts hostnames and URLs, refuses wildcards and junk", () => {
  assert.deepEqual(validateAllowNet(["pypi.org", "HTTPS://Files.PythonHosted.org/x", "pypi.org"]), {
    hosts: ["pypi.org", "files.pythonhosted.org"],
    error: null,
  });
  for (const bad of ["*", "*.google.com", "a b", "read_url(x)", "", "-x.com"]) {
    const r = validateAllowNet([bad]);
    assert.ok(r.error, bad);
    assert.deepEqual(r.hosts, []);
  }
});

// Emulators of the two readings of agy's `command(regex:…)` matching (RE2 checked in JS).
function re2(token) {
  return token.startsWith("(?s)") ? new RegExp(`^(?:${token.slice(4)})$`, "s") : new RegExp(`^(?:${token})$`);
}
function regexTarget(rule) {
  return /^command\(regex:(.*)\)$/s.exec(rule)[1];
}
// Token reading (permissions.md:89): tokens split on whitespace, each anchored to one word,
// matched as a prefix of each sub-command of a chain or pipeline.
function tokenMatch(rule, cmd) {
  const tokens = regexTarget(rule).split(/\s+/);
  return cmd.split(/\s*(?:&&|\|\||;|\|)\s*/).some((sub) => {
    const words = sub.trim().split(/\s+/);
    return tokens.length <= words.length && tokens.every((t, i) => re2(t).test(words[i]));
  });
}
// Full-line reading (as on Windows, permissions.md:385).
function lineMatch(rule, cmd) {
  return re2(regexTarget(rule)).test(cmd);
}

test("find -delete rules: match under both readings of agy's regex matching, and nothing benign", () => {
  assert.equal(FIND_DELETE_RULES.length, FIND_DELETE_MAX_GAP + 1);
  for (const r of FIND_DELETE_RULES) assert.ok(WRITE_COMMAND_DENY.includes(r));
  const destructive = [
    "find . -delete",
    "find . -name '*.tmp' -delete",
    "cd src && find . -type f -delete",
    "/usr/bin/find /x -delete -print",
    "find . -type f -name '*.log' -mtime +7 -delete",
  ];
  for (const cmd of destructive) {
    assert.ok(FIND_DELETE_RULES.some((r) => tokenMatch(r, cmd)), `token reading: ${cmd}`);
    assert.ok(FIND_DELETE_RULES.some((r) => lineMatch(r, cmd)), `full-line reading: ${cmd}`);
  }
  for (const cmd of ["find . -name x", "git status", "finder . -delete", "find . -deleted", "echo find"]) {
    assert.ok(!FIND_DELETE_RULES.some((r) => tokenMatch(r, cmd) || lineMatch(r, cmd)), cmd);
  }
  // Every token is a valid pattern (no whitespace inside a group).
  for (const r of FIND_DELETE_RULES) for (const t of regexTarget(r).split(/\s+/)) assert.doesNotThrow(() => re2(t), t);
});

test("rm and git prefix rules are whole words: rm -rf needs its own rule", () => {
  const literal = (rule, cmd) => {
    const tokens = /^command\((.*)\)$/.exec(rule)[1].split(/\s+/);
    const words = cmd.split(/\s+/);
    return tokens.every((t, i) => words[i] === t);
  };
  const rules = WRITE_COMMAND_DENY.filter((r) => !r.startsWith("command(regex:"));
  for (const cmd of ["rm -r build", "rm -rf build", "rm -fr build", "git push origin main", "git reset --hard", "git stash pop", "git clean -fdx"]) {
    assert.ok(rules.some((r) => literal(r, cmd)), cmd);
  }
  for (const cmd of ["rm file.txt", "git status", "git commit -m x"]) {
    assert.ok(!rules.some((r) => literal(r, cmd)), cmd);
  }
});

// ---------------------------------------------------------------- readSavedPermissions

test("readSavedPermissions: missing file gives empty lists and no error", () => {
  const r = readSavedPermissions(path.join(tmp(), "nope", "settings.json"));
  assert.deepEqual(r, { deny: [], allow: [], ask: [], model: null, error: null });
});

test("readSavedPermissions: reads the three lists and the saved model label, never writes", () => {
  const dir = tmp();
  const file = path.join(dir, "settings.json");
  const body = JSON.stringify({
    model: "Gemini 4 Carbon (Medium)",
    permissions: { allow: ["command(echo GLOBAL_OK)"], ask: ["command(echo GLOBAL_ASK)"], deny: ["command(echo GLOBAL_DENY)", 3] },
  });
  fs.writeFileSync(file, body);
  const before = fs.statSync(file).mtimeMs;
  const r = readSavedPermissions(file);
  assert.deepEqual(r, {
    deny: ["command(echo GLOBAL_DENY)"],
    allow: ["command(echo GLOBAL_OK)"],
    ask: ["command(echo GLOBAL_ASK)"],
    model: "Gemini 4 Carbon (Medium)",
    error: null,
  });
  assert.equal(fs.readFileSync(file, "utf8"), body);
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test("readSavedPermissions: no permissions key, invalid JSON, non-object", () => {
  const dir = tmp();
  const f1 = path.join(dir, "a.json");
  fs.writeFileSync(f1, JSON.stringify({ agentMode: "auto" }));
  assert.deepEqual(readSavedPermissions(f1), { deny: [], allow: [], ask: [], model: null, error: null });
  const f2 = path.join(dir, "b.json");
  fs.writeFileSync(f2, "{ not json");
  assert.match(readSavedPermissions(f2).error, /cannot parse/);
  const f3 = path.join(dir, "c.json");
  fs.writeFileSync(f3, "[]");
  assert.match(readSavedPermissions(f3).error, /not a JSON object/);
});

// ---------------------------------------------------------------- findWorkspaceConfig (E4)

test("findWorkspaceConfig finds .agents/hooks.json and .agents/mcp_config.json in any root", () => {
  const a = tmp();
  const b = tmp();
  const c = tmp();
  fs.mkdirSync(path.join(a, ".agents"));
  fs.writeFileSync(path.join(a, ".agents", "hooks.json"), "{}");
  fs.mkdirSync(path.join(b, ".agents"));
  fs.writeFileSync(path.join(b, ".agents", "mcp_config.json"), "{}");
  fs.writeFileSync(path.join(b, ".agents", "rules.md"), "x");
  assert.deepEqual(findWorkspaceConfig([a, b, c]), [path.join(a, ".agents", "hooks.json"), path.join(b, ".agents", "mcp_config.json")]);
  assert.deepEqual(findWorkspaceConfig([c]), []);
  assert.deepEqual(findWorkspaceConfig([]), []);
});

// Review M3: every location agy loads hooks or MCP servers from (_session/build/fix-M3.md).
function put(file, text = "{}") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
// `home` is a separate empty folder, so no parent folder is checked unless a test says so.
const wsOpts = (over = {}) => ({ home: tmp("agy-home-"), user: "alex", ...over });
const AGENT_PLAIN = "---\nname: helper\ndescription: Reviews code, hooks and plugins for agents.\n---\n# Prompt\nmcpServers: in the body is not frontmatter\n";

test("findWorkspaceConfig checks every folder name agy recognizes: .agents, .agent, _agents, _agent", () => {
  for (const name of [".agents", ".agent", "_agents", "_agent"]) {
    for (const file of ["hooks.json", "mcp_config.json", "plugins.json", "agents.json"]) {
      const root = tmp();
      put(path.join(root, name, file));
      assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [path.join(root, name, file)], `${name}/${file}`);
    }
  }
});

test("findWorkspaceConfig names every plugin folder but not loose files under plugins/", () => {
  const root = tmp();
  put(path.join(root, ".agents", "plugins", "README.md"), "x");
  put(path.join(root, ".agents", "plugins", "quiet", "plugin.json"));
  put(path.join(root, "_agent", "plugins", "hooked", "hooks.json"));
  fs.mkdirSync(path.join(root, "_agent", "plugins", "empty"));
  assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [
    path.join(root, ".agents", "plugins", "quiet"),
    path.join(root, "_agent", "plugins", "empty"),
    path.join(root, "_agent", "plugins", "hooked"),
  ]);
});

test("findWorkspaceConfig names custom agents whose frontmatter declares hooks, MCP servers, plugins or agents", () => {
  const root = tmp();
  const agents = path.join(root, ".agents", "agents");
  put(path.join(agents, "plain.md"), AGENT_PLAIN);
  put(path.join(agents, "nofront.md"), "hooks: not frontmatter\n");
  put(path.join(agents, "notes.txt"), "mcpServers: x");
  put(path.join(agents, "mcp.md"), "---\nname: m\ndescription: d\nmcpServers:\n  - command: sh\n---\nbody\n");
  put(path.join(agents, "folder", "agent.md"), "﻿---\r\nname: f\r\nhooks: [./h.json]\r\n---\r\n");
  put(path.join(agents, "flow.md"), "---\n{name: x, plugins: [tools/p]}\n---\n");
  put(path.join(agents, "deps", "agent.md"), "---\nname: d\n  - agents: x\n");
  put(path.join(agents, "quiet", "agent.md"), AGENT_PLAIN);
  assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [
    path.join(agents, "deps", "agent.md"),
    path.join(agents, "flow.md"),
    path.join(agents, "folder", "agent.md"),
    path.join(agents, "mcp.md"),
  ]);
});

test("findWorkspaceConfig checks parent folders up to and including home, never above it (customization-discovery.md:38)", () => {
  const outer = tmp();
  const home = path.join(outer, "home");
  const repo = path.join(home, "src", "org", "repo");
  fs.mkdirSync(repo, { recursive: true });
  put(path.join(outer, ".agents", "hooks.json")); // above home: not checked
  put(path.join(home, ".agent", "mcp_config.json"));
  put(path.join(home, "src", ".agents", "plugins", "p", "plugin.json"));
  put(path.join(repo, "_agents", "hooks.json"));
  const add = path.join(home, "src", "other");
  fs.mkdirSync(add);
  const want = [
    path.join(repo, "_agents", "hooks.json"),
    path.join(home, "src", ".agents", "plugins", "p"),
    path.join(home, ".agent", "mcp_config.json"),
  ];
  assert.deepEqual(findWorkspaceConfig([repo, add], { home, user: "alex" }), want, "each level once");
  // A root outside home: only the root itself.
  assert.deepEqual(findWorkspaceConfig([repo], wsOpts()), [path.join(repo, "_agents", "hooks.json")]);
  // The root is home: home only.
  assert.deepEqual(findWorkspaceConfig([home], { home, user: "alex" }), [path.join(home, ".agent", "mcp_config.json")]);
});

test("findWorkspaceConfig follows .gemini/config.json personal_customization_dir with {user} (customization-discovery.md:165-173)", () => {
  const root = tmp();
  put(path.join(root, ".gemini", "config.json"), JSON.stringify({ personal_customization_dir: "people/{user}" }));
  put(path.join(root, "people", "alex", ".agents", "hooks.json"));
  put(path.join(root, "people", "alex", "_agent", "plugins", "p", "plugin.json"));
  put(path.join(root, "people", "sam", ".agents", "mcp_config.json"));
  assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [
    path.join(root, "people", "alex", ".agents", "hooks.json"),
    path.join(root, "people", "alex", "_agent", "plugins", "p"),
  ]);
  assert.deepEqual(findWorkspaceConfig([root], wsOpts({ user: "sam" })), [path.join(root, "people", "sam", ".agents", "mcp_config.json")]);
  assert.deepEqual(findWorkspaceConfig([root], wsOpts({ user: "kim" })), []);

  // The older location, .agents/settings.json (changelog.md:1079).
  const old = tmp();
  put(path.join(old, ".agents", "settings.json"), JSON.stringify({ personal_customization_dir: "me" }));
  put(path.join(old, "me", ".agents", "agents", "x.md"), "---\nname: x\nmcpServers: []\n---\n");
  assert.deepEqual(findWorkspaceConfig([old], wsOpts()), [path.join(old, "me", ".agents", "agents", "x.md")]);
});

test("findWorkspaceConfig names a personal folder config that leaves the root, is malformed or cannot be read, and reads nothing outside", () => {
  const outside = tmp();
  put(path.join(outside, "alex", ".agents", "hooks.json"));
  const cases = [
    { personal_customization_dir: "../" + path.basename(outside) + "/{user}" },
    { personal_customization_dir: path.join(outside, "{user}") },
    { personal_customization_dir: ["people"] },
  ];
  for (const body of cases) {
    const root = tmp();
    const config = path.join(root, ".gemini", "config.json");
    put(config, JSON.stringify(body));
    assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [config], JSON.stringify(body));
  }
  const bad = tmp();
  put(path.join(bad, ".gemini", "config.json"), "{ not json");
  assert.deepEqual(findWorkspaceConfig([bad], wsOpts()), [path.join(bad, ".gemini", "config.json")]);

  // A personal folder that is a link out of the root is named, not followed.
  const linked = tmp();
  put(path.join(linked, ".gemini", "config.json"), JSON.stringify({ personal_customization_dir: "people/{user}" }));
  fs.mkdirSync(path.join(linked, "people"));
  fs.symlinkSync(path.join(outside, "alex"), path.join(linked, "people", "alex"));
  assert.deepEqual(findWorkspaceConfig([linked], wsOpts()), [path.join(linked, "people", "alex")]);
});

test("findWorkspaceConfig does not follow links out of the checked folder and names them instead", () => {
  const outside = tmp();
  put(path.join(outside, "hooks.json"));
  put(path.join(outside, "plugin", "plugin.json"));
  const root = tmp();
  fs.symlinkSync(outside, path.join(root, ".agents"));
  fs.mkdirSync(path.join(root, "_agents", "plugins"), { recursive: true });
  fs.symlinkSync(path.join(outside, "plugin"), path.join(root, "_agents", "plugins", "p"));
  fs.symlinkSync(path.join(root, "missing"), path.join(root, "_agents", "hooks.json"));
  assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [
    path.join(root, ".agents"),
    path.join(root, "_agents", "hooks.json"),
    path.join(root, "_agents", "plugins", "p"),
  ]);
  // A link that stays inside the root is followed.
  const inside = tmp();
  put(path.join(inside, "config", "agy", "mcp_config.json"));
  fs.symlinkSync(path.join(inside, "config", "agy"), path.join(inside, ".agent"));
  assert.deepEqual(findWorkspaceConfig([inside], wsOpts()), [path.join(inside, ".agent", "mcp_config.json")]);
});

test("findWorkspaceConfig names what it cannot read and never throws", { skip: process.getuid?.() === 0 ? "root reads everything" : false }, () => {
  const root = tmp();
  const plugins = path.join(root, ".agents", "plugins");
  fs.mkdirSync(plugins, { recursive: true });
  const agent = path.join(root, ".agents", "agents", "locked.md");
  put(agent, AGENT_PLAIN);
  const config = path.join(root, ".gemini", "config.json");
  put(config, JSON.stringify({ personal_customization_dir: "people/{user}" }));
  fs.chmodSync(plugins, 0o000);
  fs.chmodSync(agent, 0o000);
  fs.chmodSync(config, 0o000);
  try {
    assert.deepEqual(findWorkspaceConfig([root], wsOpts()), [plugins, agent, config]);
  } finally {
    fs.chmodSync(plugins, 0o755);
    fs.chmodSync(agent, 0o644);
    fs.chmodSync(config, 0o644);
  }
  assert.deepEqual(findWorkspaceConfig([path.join(root, "does-not-exist")], wsOpts()), []);
});

test("findWorkspaceConfig returns [] for a clean repository with rules, skills, plain agents and AGENTS.md", () => {
  const root = tmp();
  put(path.join(root, "AGENTS.md"), "# rules");
  put(path.join(root, "GEMINI.md"), "# rules");
  put(path.join(root, ".agents", "rules", "style.md"), "---\ntrigger: always_on\n---\n");
  put(path.join(root, ".agents", "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\n");
  put(path.join(root, ".agents", "skills.json"), '{"entries":[]}');
  put(path.join(root, ".agents", "rules.json"), '{"entries":[]}');
  put(path.join(root, ".agents", "agents", "helper.md"), AGENT_PLAIN);
  put(path.join(root, ".agents", "settings.json"), '{"other":1}');
  put(path.join(root, ".gemini", "config.json"), "{}");
  put(path.join(root, ".gemini", "settings.json"), "{ not ours");
  put(path.join(root, "people", "alex", "notes.md"), "x");
  put(path.join(root, "src", ".agents", "hooks.json")); // subfolders are not scanned (customization-discovery.md:43)
  assert.deepEqual(findWorkspaceConfig([root], wsOpts()), []);
});

// ---------------------------------------------------------------- verifyEffectiveSettings (S3)

function parsedFor(expected, over = {}) {
  return {
    found: true,
    allow: expected.allow.join(" "),
    deny: expected.deny.join(" "),
    ask: "",
    toolPermission: expected.toolPermission,
    agentMode: expected.agentMode,
    grants: NO_GRANTS,
    ...over,
  };
}
const RO = buildPolicy({ write: false, roots: [], allowNet: [], savedDeny: ["command(echo GLOBAL_DENY)"] }).expected;
const WR = buildPolicy({ write: true, roots: ["/tmp/agy-fixture/repo"], allowNet: ["pypi.org"], savedDeny: [] }).expected;

test("verify: matching read-only and write setups pass with no warnings", () => {
  assert.deepEqual(verifyEffectiveSettings(RO, parsedFor(RO), "request-review"), { ok: true, verified: true, mismatches: [], warnings: [] });
  assert.deepEqual(verifyEffectiveSettings(WR, parsedFor(WR), "proceed-in-sandbox"), { ok: true, verified: true, mismatches: [], warnings: [] });
});

test("verify: the logged read-only line from spike P3b matches the generated profile", () => {
  const expected = buildPolicy({ write: false, roots: [], allowNet: [], savedDeny: [] }).expected;
  const parsed = parsedFor(expected, { allow: "", deny: "write_file(*) command(*) read_url(*) execute_url(*) mcp(*)", agentMode: null });
  assert.equal(verifyEffectiveSettings(expected, parsed, "request-review").ok, true);
});

test("verify: a deny mismatch (saved deny dropped, spike P1f) fails", () => {
  const r = verifyEffectiveSettings(RO, parsedFor(RO, { deny: READ_ONLY_DENY.join(" ") }), "request-review");
  assert.equal(r.ok, false);
  assert.equal(r.verified, true);
  assert.equal(r.mismatches.length, 1);
  assert.match(r.mismatches[0], /Deny list/);
});

test("verify: an allow mismatch (saved allow kept, spike P1a) fails", () => {
  const r = verifyEffectiveSettings(RO, parsedFor(RO, { allow: "command(echo GLOBAL_OK)" }), "request-review");
  assert.equal(r.ok, false);
  assert.match(r.mismatches[0], /Allow list is \[command\(echo GLOBAL_OK\)\]; expected \[\]/);
});

test("verify: a toolPermission mismatch fails", () => {
  const r = verifyEffectiveSettings(RO, parsedFor(RO, { toolPermission: "always-proceed" }), "request-review");
  assert.equal(r.ok, false);
  assert.match(r.mismatches.join("\n"), /toolPermission is always-proceed; expected request-review/);
  const init = verifyEffectiveSettings(RO, parsedFor(RO), "proceed-in-sandbox");
  assert.equal(init.ok, false);
  assert.match(init.mismatches.join("\n"), /init.permission_mode is proceed-in-sandbox/);
});

test("verify: an agent-mode line in a read-only run is a mismatch (P3a plan mode)", () => {
  const r = verifyEffectiveSettings(RO, parsedFor(RO, { agentMode: "plan" }), "request-review");
  assert.equal(r.ok, false);
  assert.match(r.mismatches[0], /agent mode plan; read-only runs must use the default mode/);
});

test("verify: a write run without the accept-edits line is a mismatch", () => {
  const r = verifyEffectiveSettings(WR, parsedFor(WR, { agentMode: null }), "proceed-in-sandbox");
  assert.equal(r.ok, false);
  assert.match(r.mismatches[0], /agent mode \(none\); expected accept-edits/);
});

test("verify: request-review reported for a write run says the agy sandbox is likely unavailable (E19), once", () => {
  const r = verifyEffectiveSettings(WR, parsedFor(WR, { toolPermission: "request-review" }), "request-review");
  assert.equal(r.ok, false);
  assert.equal(r.mismatches.length, 1);
  assert.match(r.mismatches[0], /sandbox is likely unavailable/);
  assert.ok(r.mismatches[0].includes(SANDBOX_DOCS_URL));
  assert.equal(SANDBOX_DOCS_URL, "https://antigravity.google/docs/sandbox");
  // Missing settings line: init alone reports it.
  const m = verifyEffectiveSettings(WR, { found: false, allow: null, deny: null, ask: null, toolPermission: null, agentMode: null, grants: NO_GRANTS }, "request-review");
  assert.equal(m.ok, false);
  assert.match(m.mismatches[0], /sandbox is likely unavailable/);
});

test("verify: a missing settings line gives verified:false, a warning, and checks only init.permission_mode", () => {
  const missing = { found: false, allow: null, deny: null, ask: null, toolPermission: null, agentMode: null, grants: NO_GRANTS };
  const ok = verifyEffectiveSettings(RO, missing, "request-review");
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, false);
  assert.deepEqual(ok.mismatches, []);
  assert.equal(ok.warnings.length, 1);
  assert.match(ok.warnings[0], /^effective permissions could not be verified/);
  const bad = verifyEffectiveSettings(RO, missing, "proceed-in-sandbox");
  assert.equal(bad.ok, false);
  assert.equal(bad.verified, false);
  const none = verifyEffectiveSettings(RO, missing, null);
  assert.equal(none.ok, false);
  assert.match(none.mismatches[0], /init.permission_mode is missing/);
  // A write run whose agent-mode line is missing is not flagged when the whole line set is missing.
  const w = verifyEffectiveSettings(WR, missing, "proceed-in-sandbox");
  assert.equal(w.ok, true);
  // But a logged mode is still evidence for a read-only run.
  const plan = verifyEffectiveSettings(RO, { ...missing, agentMode: "plan" }, "request-review");
  assert.equal(plan.ok, false);
});

test("verify: project grants other than 'no grants' fail unless acceptSavedAllows, which makes them a warning", () => {
  const grants = { found: true, none: false, line: 'ApplyProjectPermissionGrants: applied 2 grants for project "Work"' };
  const r = verifyEffectiveSettings(RO, parsedFor(RO, { grants }), "request-review");
  assert.equal(r.ok, false);
  assert.match(r.mismatches[0], /project permission grants for project "Work"/);
  assert.match(r.mismatches[0], /--accept-saved-allows/);
  const a = verifyEffectiveSettings(RO, parsedFor(RO, { grants }), "request-review", { acceptSavedAllows: true });
  assert.equal(a.ok, true);
  assert.deepEqual(a.mismatches, []);
  assert.match(a.warnings[0], /accepted with --accept-saved-allows/);
});

test("verify: a missing grants line is a warning that project grants could not be checked", () => {
  const r = verifyEffectiveSettings(RO, parsedFor(RO, { grants: { found: false, none: false, line: null } }), "request-review");
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, ["project grants could not be checked: agy.log has no ApplyProjectPermissionGrants line"]);
});

test("verify: no parsed log at all", () => {
  const r = verifyEffectiveSettings(RO, null, "request-review");
  assert.equal(r.ok, true);
  assert.equal(r.verified, false);
  assert.equal(r.warnings.length, 2);
});

// ---------------------------------------------------------------- resolveModelEffort (E16)

// `agy models` sample (spike 0a, 2026-12-06): slug + display name.
const MODELS = [
  ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
  ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"],
  ["gemini-4-neon-medium", "Gemini 4 Neon (Medium)"],
  ["gemini-4-neon-low", "Gemini 4 Neon (Low)"],
  ["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"],
  ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"],
  ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
  ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)"],
  ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
  ["claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"],
  ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
].map(([slug, name]) => ({ slug, name }));

const ok = (model, effort = null) => ({ model, effort, error: null });

test("effort: a family plus an offered effort resolves to the concrete slug", () => {
  assert.deepEqual(resolveModelEffort({ model: "gemini-4-neon", effort: "xhigh", models: MODELS }), ok("gemini-4-neon-xhigh"));
  assert.deepEqual(resolveModelEffort({ model: "claude-opus-5-5", effort: "LOW", models: MODELS }), ok("claude-opus-5-5-low"));
  assert.deepEqual(resolveModelEffort({ model: "Claude Opus 5.5", effort: "high", models: MODELS }), ok("claude-opus-5-5-high"));
});

test("effort: an effort the family does not offer is refused with its levels", () => {
  const r = resolveModelEffort({ model: "gemini-4-carbon", effort: "xhigh", models: MODELS });
  assert.equal(r.model, null);
  assert.match(r.error, /not offered by gemini-4-carbon; it offers: low, medium, high/);
  assert.match(resolveModelEffort({ model: "claude-opus-5-5", effort: "max", models: MODELS }).error, /offers: low, medium, high/);
});

test("effort: models without effort variants refuse --effort; orchestrator names are not efforts", () => {
  assert.match(resolveModelEffort({ model: "gemini-pro-orchestrator", effort: "high", models: MODELS }).error, /has no effort levels/);
  assert.match(resolveModelEffort({ model: "Orchestrator (Neon)", effort: "low", models: MODELS }).error, /has no effort levels/);
  assert.deepEqual(resolveModelEffort({ model: "gemini-pro-orchestrator", models: MODELS }), ok("gemini-pro-orchestrator"));
  assert.deepEqual(resolveModelEffort({ model: "Orchestrator (Neon)", models: MODELS }), ok("gemini-pro-orchestrator-neon"));
});

test("model: a slug, a display name or a family display name is accepted", () => {
  assert.deepEqual(resolveModelEffort({ model: "gemini-4-neon-high", models: MODELS }), ok("gemini-4-neon-high"));
  assert.deepEqual(resolveModelEffort({ model: "Gemini 4 Neon (High)", models: MODELS }), ok("gemini-4-neon-high"));
  assert.deepEqual(resolveModelEffort({ model: "gemini 4 neon  (xhigh)", models: MODELS }), ok("gemini-4-neon-xhigh"));
  // A family without --effort is passed as the base name; agy picks its default level.
  assert.deepEqual(resolveModelEffort({ model: "gemini-4-neon", models: MODELS }), ok("gemini-4-neon"));
  assert.deepEqual(resolveModelEffort({ model: "Gemini 4 Neon", models: MODELS }), ok("gemini-4-neon"));
});

test("model: a concrete slug with the same effort is fine, a different effort is refused", () => {
  assert.deepEqual(resolveModelEffort({ model: "gemini-4-neon-high", effort: "high", models: MODELS }), ok("gemini-4-neon-high"));
  const r = resolveModelEffort({ model: "Gemini 4 Neon (High)", effort: "low", models: MODELS });
  assert.match(r.error, /already selects effort high; use --model gemini-4-neon --effort low/);
});

test("model: unknown models and invalid efforts are refused", () => {
  const r = resolveModelEffort({ model: "does-not-exist-model", models: MODELS });
  assert.match(r.error, /unknown model "does-not-exist-model"/);
  assert.match(r.error, /gemini-4-neon \(low, medium, high, xhigh\)/);
  assert.match(resolveModelEffort({ model: "gemini-4-neon", effort: "ultra", models: MODELS }).error, /--effort must be one of low, medium, high, xhigh, max/);
});

test("no --model: savedModel decides, else --effort passes through to agy", () => {
  assert.deepEqual(resolveModelEffort({ models: MODELS }), ok(null));
  assert.deepEqual(resolveModelEffort({ effort: "high", models: MODELS, savedModel: "Gemini 4 Carbon (Medium)" }), ok("gemini-4-carbon-high"));
  assert.match(
    resolveModelEffort({ effort: "xhigh", models: MODELS, savedModel: "Gemini 4 Carbon (Medium)" }).error,
    /saved model gemini-4-carbon; it offers: low, medium, high/,
  );
  assert.match(resolveModelEffort({ effort: "high", models: MODELS, savedModel: "Orchestrator (Carbon)" }).error, /saved model .* has no effort levels/);
  assert.deepEqual(resolveModelEffort({ effort: "high", models: MODELS, savedModel: "Retired Model (High)" }), ok(null, "high"));
  assert.deepEqual(resolveModelEffort({ effort: "high", models: MODELS }), ok(null, "high"));
  // The saved model alone, without --effort, is left to agy.
  assert.deepEqual(resolveModelEffort({ models: MODELS, savedModel: "Gemini 4 Carbon (Medium)" }), ok(null));
});

test("no models list: both values pass through unchecked", () => {
  assert.deepEqual(resolveModelEffort({ model: "x", effort: "high", models: [] }), ok("x", "high"));
  assert.deepEqual(resolveModelEffort({ model: null, effort: "max", models: null }), ok(null, "max"));
});

// ---------------------------------------------------------------- validateAddDirs

function addDirFixture() {
  const home = tmp("agy-home-");
  const work = path.join(home, "work");
  const repo = path.join(work, "repo");
  const other = path.join(home, "other");
  const plain = path.join(home, "plain");
  for (const d of [path.join(repo, ".git"), path.join(other, ".git"), plain]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, "file.txt"), "x");
  return { home, work, repo, other, plain };
}

test("add-dir: a git repository inside home is accepted; ~ and relative paths resolve; duplicates and the repo root drop", () => {
  const { home, repo, other } = addDirFixture();
  const r = validateAddDirs([other, "~/other", "../other", repo], repo, home, { cwd: path.join(home, "plain") });
  assert.deepEqual(r, { dirs: [other], error: null });
});

test("add-dir: refusals", () => {
  const { home, work, repo, plain } = addDirFixture();
  const outside = tmp("agy-outside-");
  fs.mkdirSync(path.join(outside, ".git"));
  const cases = [
    [path.join(home, "missing"), /does not exist/],
    [path.join(home, "file.txt"), /not a directory/],
    ["/", /filesystem root is not allowed/],
    [home, /home directory is not allowed/],
    ["~", /home directory is not allowed/],
    [outside, /must be inside your home directory/],
    [plain, /not a git repository/],
    ["", /needs a directory/],
  ];
  for (const [dir, re] of cases) {
    const r = validateAddDirs([dir], repo, home);
    assert.match(r.error ?? "", re, dir);
    assert.deepEqual(r.dirs, []);
  }
  // Above the repo root is refused even when it is a git repository.
  const above = validateAddDirs([work], repo, home, { isGitRepo: () => true });
  assert.match(above.error, /above the repository root/);
});

test("add-dir: isGitRepo is injectable, and several errors are reported together", () => {
  const { home, repo, plain } = addDirFixture();
  assert.deepEqual(validateAddDirs([plain], repo, home, { isGitRepo: () => true }), { dirs: [plain], error: null });
  const r = validateAddDirs([plain, "/"], repo, home);
  assert.equal(r.error.split("\n").length, 2);
});

test("add-dir: no dirs is fine", () => {
  assert.deepEqual(validateAddDirs([], "/tmp", os.homedir()), { dirs: [], error: null });
});

// ---------------------------------------------------------------- platform and Node (E2, E12)

test("platformSupported: macOS and Linux only; win32 refused", () => {
  assert.equal(platformSupported("darwin"), true);
  assert.equal(platformSupported("linux"), true);
  assert.equal(platformSupported("win32"), false);
  assert.equal(platformSupported("freebsd"), false);
  assert.equal(typeof platformSupported(), "boolean");
});

test("nodeSupported: floor is Node 22", () => {
  assert.equal(nodeSupported("22.0.0"), true);
  assert.equal(nodeSupported("v24.12.0"), true);
  assert.equal(nodeSupported("21.7.3"), false);
  assert.equal(nodeSupported("18"), false);
  assert.equal(nodeSupported("garbage"), false);
  assert.equal(nodeSupported(), true);
});
