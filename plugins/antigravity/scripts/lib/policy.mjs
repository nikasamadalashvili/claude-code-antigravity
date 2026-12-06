// SPDX-License-Identifier: MIT
//
// Policy profiles, effective-settings verification and flag validation
// (design "Policy profiles", "Commands" / "Flags"; spike S2, S3, S4;
// ledger E1, E2, E4, E12, E16, E19, E29).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NODE_FLOOR = 22;
export const SANDBOX_DOCS_URL = "https://antigravity.google/docs/sandbox";
export const EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

// Read-only profile: every write, command, URL and MCP action is denied (design table).
export const READ_ONLY_DENY = Object.freeze([
  "write_file(*)",
  "command(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
]);

// Write profile, best effort (design "Deny rules for the write profile"). Command rules
// match word by word (permissions.md:364), so variants such as `git -C . reset` slip
// through; the pre-run snapshot is the real protection.
//
// `find … -delete`: a `regex:` target is split on whitespace and each token is matched
// as `^(?:token)$` against one word of the command, as a prefix (permissions.md:89, App
// section; the CLI section, permissions.md:364, says only "word-by-word", so the same
// engine is inferred). One token matches exactly one word, so one rule cannot skip a
// variable number of words: there is one rule per gap of 1..FIND_DELETE_MAX_GAP words.
// The first rule is a single-token, full-line RE2 pattern that matches only if agy
// instead applies the regex to the whole command line (as it does on Windows,
// permissions.md:385); under token matching it is inert.
export const FIND_DELETE_MAX_GAP = 10;
export const FIND_DELETE_RULES = Object.freeze([
  "command(regex:(?s).*\\bfind\\b.*\\s-delete\\b.*)",
  ...Array.from({ length: FIND_DELETE_MAX_GAP }, (_, i) => `command(regex:(.*/)?find${" .*".repeat(i + 1)} -delete)`),
]);
export const WRITE_COMMAND_DENY = Object.freeze([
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
]);
export const WRITE_DENY = Object.freeze(["unsandboxed(*)", "execute_url(*)", "mcp(*)", ...WRITE_COMMAND_DENY]);

const READ_ONLY_ARGS = Object.freeze(["--sandbox", "--disable-slash-commands"]);
const WRITE_ARGS = Object.freeze(["--mode", "accept-edits", "--sandbox", "--disable-slash-commands"]);

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function canonical(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Validate `--allow-net` values. Each must be a hostname (a URL is reduced to its
 * hostname). Wildcards are refused while Open Question 5 is open: the default stays none.
 * @param {string[]} hosts
 * @returns {{ hosts: string[], error: string|null }}
 */
export function validateAllowNet(hosts = []) {
  const out = [];
  const errors = [];
  for (const raw of hosts ?? []) {
    let h = String(raw ?? "").trim().toLowerCase();
    if (h.includes("://")) {
      try {
        h = new URL(h).hostname;
      } catch {
        errors.push(`--allow-net ${raw}: not a valid URL or hostname`);
        continue;
      }
    }
    if (h.includes("*")) {
      errors.push(`--allow-net ${raw}: wildcards are not accepted; name each host`);
      continue;
    }
    if (!HOST_RE.test(h)) {
      errors.push(`--allow-net ${raw}: not a hostname`);
      continue;
    }
    out.push(h);
  }
  return errors.length ? { hosts: [], error: errors.join("\n") } : { hosts: dedupe(out), error: null };
}

/**
 * Build the agy arguments and the `--settings` object for a run.
 * `deny` = profile denies, then the user's saved denies, deduplicated (S2).
 * `allow` holds only the profile's allows; `ask` is never passed (S2).
 * @param {{ write: boolean, roots: string[], allowNet: string[], savedDeny: string[] }} opts
 */
export function buildPolicy({ write = false, roots = [], allowNet = [], savedDeny = [] } = {}) {
  const saved = (savedDeny ?? []).filter((r) => typeof r === "string" && r.trim() !== "");

  if (!write) {
    // allowNet is ignored: read_url(*) is denied and deny beats allow.
    const deny = dedupe([...READ_ONLY_DENY, ...saved]);
    return {
      profile: "read-only",
      agyArgs: [...READ_ONLY_ARGS],
      settings: {
        agentMode: "", // pin default mode (E1, S4)
        useG1Credits: false,
        allowNonWorkspaceAccess: false,
        toolPermission: "request-review",
        permissions: { allow: [], deny },
      },
      expected: { allow: [], deny: [...deny], toolPermission: "request-review", agentMode: null },
    };
  }

  if (!Array.isArray(roots) || roots.length === 0) {
    throw new Error("the write profile needs at least one root");
  }
  const net = validateAllowNet(allowNet);
  if (net.error) throw new Error(net.error);
  const allow = net.hosts.map((h) => `read_url(${h})`);
  const gitDeny = roots.map((r) => `write_file(${path.join(canonical(r), ".git")})`);
  const deny = dedupe([...gitDeny, ...WRITE_DENY, ...saved]);
  return {
    profile: "write",
    agyArgs: [...WRITE_ARGS],
    settings: {
      useG1Credits: false,
      allowNonWorkspaceAccess: false,
      toolPermission: "proceed-in-sandbox",
      permissions: { allow, deny },
    },
    expected: { allow: [...allow], deny: [...deny], toolPermission: "proceed-in-sandbox", agentMode: "accept-edits" },
  };
}

export function defaultSettingsPath(home = os.homedir()) {
  return path.join(home, ".gemini", "antigravity-cli", "settings.json");
}

function stringList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

/**
 * Read the user's saved agy settings. Never writes. A missing file gives empty lists.
 * Also returns the saved `model` label (settings.md:292), for resolveModelEffort.
 * @returns {{ deny: string[], allow: string[], ask: string[], model: string|null, error: string|null }}
 */
export function readSavedPermissions(settingsPath = defaultSettingsPath()) {
  const empty = { deny: [], allow: [], ask: [], model: null };
  let text;
  try {
    text = fs.readFileSync(settingsPath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { ...empty, error: null };
    return { ...empty, error: `cannot read ${settingsPath}: ${err.message}` };
  }
  if (text.trim() === "") return { ...empty, error: null };
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return { ...empty, error: `cannot parse ${settingsPath}: ${err.message}` };
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { ...empty, error: `${settingsPath} is not a JSON object` };
  }
  const p = json.permissions && typeof json.permissions === "object" ? json.permissions : {};
  return {
    deny: stringList(p.deny),
    allow: stringList(p.allow),
    ask: stringList(p.ask),
    model: typeof json.model === "string" && json.model.trim() !== "" ? json.model : null,
    error: null,
  };
}

// ---------------------------------------------------------------- workspace agy config (E4, review M3)
// Doc citations for every location: _session/build/fix-M3.md.

// Folder names agy reads workspace customizations from (customization-discovery.md:11, :29).
const CUSTOMIZATION_DIRS = Object.freeze([".agents", ".agent", "_agents", "_agent"]);
// Files whose presence in such a folder can make agy run code: hooks, MCP servers, and the manifests
// that load plugins and custom agents from other folders (customization-discovery.md:22-23, :79).
const CONFIG_FILES = Object.freeze(["hooks.json", "mcp_config.json", "plugins.json", "agents.json"]);
// Custom agent frontmatter keys that start hooks or MCP servers or load more plugins or agents
// (subagents.md:54-55, changelog.md:1076, :3012, :3542). Matches block and flow keys; a false match only refuses.
const AGENT_CODE_KEY = /(?:^|[{,])[ \t-]*["']?(?:hooks|mcpServers|plugins|agents)["']?[ \t]*:/m;

function addOnce(found, p) {
  if (!found.includes(p)) found.push(p);
}

/**
 * What is at `p`, without following a link out of `tree` (a canonical folder).
 * @returns {"missing"|"dir"|"file"|"other"|"outside"|"unreadable"}
 */
function probe(p, tree) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    return err && (err.code === "ENOENT" || err.code === "ENOTDIR") ? "missing" : "unreadable";
  }
  let real;
  try {
    real = fs.realpathSync.native(p);
  } catch {
    return "outside"; // a dangling or looping link is not followed
  }
  if (real !== tree && !isInside(real, tree)) return "outside";
  if (st.isSymbolicLink()) {
    try {
      st = fs.statSync(real);
    } catch {
      return "unreadable";
    }
  }
  return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
}

// Entries of folder `dir` as [path, kind] pairs. A folder that leaves `tree` or cannot be listed is
// added to `found` and gives no entries.
function entries(dir, tree, found) {
  const kind = probe(dir, tree);
  if (kind === "missing" || kind === "file") return [];
  if (kind !== "dir") {
    addOnce(found, dir);
    return [];
  }
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    addOnce(found, dir);
    return [];
  }
  return names.map((n) => [path.join(dir, n), probe(path.join(dir, n), tree)]);
}

// True when a custom agent file's frontmatter has a code-running key, or the file cannot be read.
function agentRunsCode(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return true;
  }
  const lines = text.replace(/^﻿/, "").trimStart().split(/\r?\n/);
  if (lines[0].trim() !== "---") return false; // no frontmatter, so no keys
  const end = lines.findIndex((l, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(l));
  return AGENT_CODE_KEY.test(lines.slice(1, end === -1 ? undefined : end).join("\n"));
}

// One customization folder, such as <root>/.agents: hooks, MCP servers, manifests, every plugin folder
// (a plugin can bundle hooks and MCP servers, customization-discovery.md:25) and code-running custom agents.
function checkFolder(folder, tree, found) {
  const kind = probe(folder, tree);
  if (kind === "missing" || kind === "file") return;
  if (kind !== "dir") return addOnce(found, folder);
  for (const name of CONFIG_FILES) {
    const p = path.join(folder, name);
    if (probe(p, tree) !== "missing") addOnce(found, p);
  }
  for (const [p, k] of entries(path.join(folder, "plugins"), tree, found)) {
    if (k !== "missing" && k !== "file") addOnce(found, p);
  }
  for (const [p, k] of entries(path.join(folder, "agents"), tree, found)) {
    if (k === "file") {
      if (p.endsWith(".md") && agentRunsCode(p)) addOnce(found, p);
    } else if (k === "dir") {
      const file = path.join(p, "agent.md");
      const fk = probe(file, tree);
      if (fk === "file" ? agentRunsCode(file) : fk !== "missing" && fk !== "dir") addOnce(found, file);
    } else if (k !== "missing") addOnce(found, p);
  }
}

// The folder a repo-defined `personal_customization_dir` points to (customization-discovery.md:165-173),
// or null. A config that cannot be read or parsed, or that points outside `level`, is added to `found`.
function personalFolder(config, level, user, found) {
  const kind = probe(config, level);
  if (kind === "missing" || kind === "dir") return null;
  let json;
  try {
    if (kind !== "file") throw new Error(kind);
    json = JSON.parse(fs.readFileSync(config, "utf8").replace(/^﻿/, ""));
  } catch {
    addOnce(found, config);
    return null;
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const dir = json.personal_customization_dir;
  if (dir === undefined || dir === null) return null;
  const target = typeof dir === "string" ? path.resolve(level, dir.replaceAll("{user}", user)) : null;
  if (target === null || (target !== level && !isInside(target, level))) {
    addOnce(found, config);
    return null;
  }
  return target;
}

// One folder level: the four folder names, then the personal folder named by `.gemini/config.json` or
// by the older `<folder>/settings.json` (changelog.md:1079). Links out of `level` are named, not followed.
function checkLevel(level, user, found) {
  for (const name of CUSTOMIZATION_DIRS) checkFolder(path.join(level, name), level, found);
  const configs = [path.join(level, ".gemini", "config.json"), ...CUSTOMIZATION_DIRS.map((n) => path.join(level, n, "settings.json"))];
  for (const config of configs) {
    const target = personalFolder(config, level, user, found);
    if (target === null) continue;
    const kind = probe(target, level);
    if (kind === "dir") {
      for (const name of CUSTOMIZATION_DIRS) checkFolder(path.join(target, name), level, found);
    } else if (kind !== "missing" && kind !== "file") addOnce(found, target);
  }
}

// `{user}` as agy fills it in: USER (USERNAME on Windows), else the OS account name.
function currentUser() {
  const env = process.platform === "win32" ? process.env.USERNAME : process.env.USER;
  if (env) return env;
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

/**
 * Workspace agy config that agy loads itself and `--settings` cannot turn off (E4, review M3): in each
 * root and each parent folder up to and including the home directory (none when the root is outside it),
 * the folders `.agents`, `.agent`, `_agents` and `_agent` holding `hooks.json`, `mcp_config.json`,
 * `plugins.json`, `agents.json`, any `plugins/<folder>/`, or a custom agent that declares hooks, MCP
 * servers, plugins or agents; plus the same inside a repo-defined personal folder. Never throws: what
 * cannot be read, or is a link out of the folder level being checked, is named as found.
 * @param {string[]} roots
 * @param {{ home?: string, user?: string }} [opts]
 * @returns {string[]} absolute paths found
 */
export function findWorkspaceConfig(roots = [], { home = os.homedir(), user = currentUser() } = {}) {
  const found = [];
  const homeReal = home ? canonical(home) : null;
  const seen = new Set();
  for (const root of roots ?? []) {
    const start = canonical(root);
    const levels = [start];
    if (homeReal && isInside(start, homeReal)) {
      for (let dir = path.dirname(start); ; dir = path.dirname(dir)) {
        levels.push(dir);
        if (dir === homeReal || dir === path.dirname(dir)) break;
      }
    }
    for (const level of levels) {
      if (seen.has(level)) continue;
      seen.add(level);
      checkLevel(level, user, found);
    }
  }
  return found;
}

/**
 * Compare agy's logged effective settings with the profile (S3, E19, E29 as amended by S2).
 * @param {{ allow: string[], deny: string[], toolPermission: string, agentMode: string|null }} expected
 * @param {ReturnType<import('./agy.mjs').parseEffectiveSettings>|null} parsed
 * @param {string|null} initPermissionMode init.permission_mode
 * @param {{ acceptSavedAllows?: boolean }} [opts]
 * @returns {{ ok: boolean, verified: boolean, mismatches: string[], warnings: string[] }}
 */
export function verifyEffectiveSettings(expected, parsed, initPermissionMode, { acceptSavedAllows = false } = {}) {
  const mismatches = [];
  const warnings = [];
  const found = !!(parsed && parsed.found);
  const wantMode = expected.toolPermission;
  const isWrite = wantMode === "proceed-in-sandbox";

  // toolPermission as reported by the log and by init.
  const reported = [];
  if (found) reported.push(["agy.log toolPermission", parsed.toolPermission ?? null]);
  reported.push(["init.permission_mode", initPermissionMode ?? null]);
  let sandboxReported = false;
  for (const [label, value] of reported) {
    if (value === wantMode) continue;
    if (value == null) {
      if (found && label === "init.permission_mode") warnings.push("init did not report permission_mode");
      else mismatches.push(`${label} is missing; expected ${wantMode}`);
      continue;
    }
    if (isWrite && value === "request-review") {
      if (!sandboxReported) {
        mismatches.push(
          `agy reports request-review instead of proceed-in-sandbox (${label}): the agy sandbox is likely unavailable on this machine; see ${SANDBOX_DOCS_URL}`,
        );
        sandboxReported = true;
      }
      continue;
    }
    mismatches.push(`${label} is ${value}; expected ${wantMode}`);
  }

  if (found) {
    for (const [key, label] of [
      ["allow", "Allow"],
      ["deny", "Deny"],
    ]) {
      const want = (expected[key] ?? []).join(" ");
      const got = parsed[key];
      if (got == null) mismatches.push(`agy.log has no ${label} list; expected [${want}]`);
      else if (got !== want) mismatches.push(`agy.log ${label} list is [${got}]; expected [${want}]`);
    }
  } else {
    warnings.push(
      "effective permissions could not be verified: agy.log has no \"CLI settings initialized\" line; only init.permission_mode was checked",
    );
  }

  // Agent mode: a logged mode is always evidence; a missing line is trusted only when
  // the settings line was found (otherwise the log format may have changed).
  const loggedMode = parsed ? parsed.agentMode ?? null : null;
  if (expected.agentMode == null) {
    if (loggedMode != null) {
      mismatches.push(`agy applied agent mode ${loggedMode}; read-only runs must use the default mode`);
    }
  } else if (loggedMode !== expected.agentMode && (found || loggedMode != null)) {
    mismatches.push(`agy applied agent mode ${loggedMode ?? "(none)"}; expected ${expected.agentMode}`);
  }

  // Project permission grants (S2, E29 amended).
  const grants = parsed && parsed.grants;
  if (!grants || !grants.found) {
    warnings.push("project grants could not be checked: agy.log has no ApplyProjectPermissionGrants line");
  } else if (!grants.none) {
    const project = grants.line && /project "([^"]*)"/.exec(grants.line);
    const what = `agy applies saved project permission grants${project ? ` for project "${project[1]}"` : ""}${grants.line ? ` (${grants.line})` : ""}`;
    if (acceptSavedAllows) warnings.push(`${what}; accepted with --accept-saved-allows`);
    else mismatches.push(`${what}; rerun with --accept-saved-allows to accept them`);
  }

  return { ok: mismatches.length === 0, verified: found, mismatches, warnings };
}

// ---------------------------------------------------------------- models and effort (E16)

const EFFORT_LABELS = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", extra: "xhigh", max: "max" };

function norm(s) {
  return String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function splitSlug(slug) {
  const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(slug);
  return m ? { family: m[1], effort: m[2] } : { family: slug, effort: null };
}

function splitName(name) {
  const m = /^(.*\S)\s*\(([^()]+)\)\s*$/.exec(String(name ?? ""));
  if (m && EFFORT_LABELS[norm(m[2])]) return { familyName: m[1], effort: EFFORT_LABELS[norm(m[2])] };
  return { familyName: name ?? null, effort: null };
}

function catalog(models) {
  const families = new Map();
  for (const entry of models ?? []) {
    if (!entry || typeof entry.slug !== "string" || entry.slug === "") continue;
    const { family, effort } = splitSlug(entry.slug);
    let f = families.get(family);
    if (!f) {
      f = { family, names: new Set(), efforts: new Map(), plain: null, entries: [] };
      families.set(family, f);
    }
    if (effort) f.efforts.set(effort, entry.slug);
    else f.plain = entry.slug;
    f.entries.push({ slug: entry.slug, name: entry.name ?? null, effort });
    if (entry.name) f.names.add(norm(effort ? splitName(entry.name).familyName : entry.name));
  }
  return families;
}

/** Find a model by slug, family slug, display name or family display name. */
function lookup(families, input) {
  const q = norm(input);
  for (const f of families.values()) {
    for (const e of f.entries) if (norm(e.slug) === q) return { f, slug: e.slug, effort: e.effort };
  }
  for (const f of families.values()) if (norm(f.family) === q) return { f, slug: null, effort: null };
  for (const f of families.values()) {
    for (const e of f.entries) if (e.name && norm(e.name) === q) return { f, slug: e.slug, effort: e.effort };
  }
  for (const f of families.values()) if (f.names.has(q)) return { f, slug: null, effort: null };
  return null;
}

function levels(f) {
  return EFFORTS.filter((e) => f.efforts.has(e));
}

function familyList(families) {
  return [...families.values()].map((f) => (f.efforts.size ? `${f.family} (${levels(f).join(", ")})` : f.family)).join("; ");
}

/**
 * Check `--model` and `--effort` against `agy models` (E16). Returns the value to pass
 * as `--model` (a concrete slug when determinable) and as `--effort` (only when no
 * model could be determined, so agy validates it against its own default).
 * @param {{ model?: string|null, effort?: string|null, models?: {slug: string, name?: string|null}[]|null, savedModel?: string|null }} opts
 * @returns {{ model: string|null, effort: string|null, error: string|null }}
 */
export function resolveModelEffort({ model = null, effort = null, models = null, savedModel = null } = {}) {
  const fail = (error) => ({ model: null, effort: null, error });
  const wantModel = model != null && String(model).trim() !== "" ? String(model).trim() : null;
  let wantEffort = null;
  if (effort != null && String(effort).trim() !== "") {
    wantEffort = norm(effort);
    if (!EFFORTS.includes(wantEffort)) return fail(`--effort must be one of ${EFFORTS.join(", ")}; got "${effort}"`);
  }

  const families = catalog(models);
  if (families.size === 0) {
    // `agy models` gave nothing to check against: pass both through and let agy decide.
    return { model: wantModel, effort: wantEffort, error: null };
  }

  if (wantModel) {
    const hit = lookup(families, wantModel);
    if (!hit) return fail(`unknown model "${wantModel}"; agy models lists: ${familyList(families)}`);
    const { f } = hit;
    if (hit.effort) {
      // A concrete slug or display name that already carries an effort.
      if (!wantEffort || wantEffort === hit.effort) return { model: hit.slug, effort: null, error: null };
      return fail(
        `--model ${wantModel} already selects effort ${hit.effort}; use --model ${f.family} --effort ${wantEffort}` +
          (f.efforts.has(wantEffort) ? "" : ` (${f.family} offers: ${levels(f).join(", ")})`),
      );
    }
    if (!wantEffort) return { model: hit.slug ?? f.plain ?? f.family, effort: null, error: null };
    if (f.efforts.size === 0) return fail(`model ${hit.slug ?? f.family} has no effort levels; drop --effort`);
    if (!f.efforts.has(wantEffort)) {
      return fail(`--effort ${wantEffort} is not offered by ${f.family}; it offers: ${levels(f).join(", ")}`);
    }
    return { model: f.efforts.get(wantEffort), effort: null, error: null };
  }

  if (!wantEffort) return { model: null, effort: null, error: null };

  const saved = savedModel ? lookup(families, savedModel) : null;
  if (!saved) {
    // No model chosen and no usable saved model: agy validates --effort against its default.
    return { model: null, effort: wantEffort, error: null };
  }
  const { f } = saved;
  if (f.efforts.size === 0) return fail(`your saved model ${savedModel} has no effort levels; drop --effort or pass --model`);
  if (!f.efforts.has(wantEffort)) {
    return fail(`--effort ${wantEffort} is not offered by your saved model ${f.family}; it offers: ${levels(f).join(", ")}`);
  }
  return { model: f.efforts.get(wantEffort), effort: null, error: null };
}

// ---------------------------------------------------------------- add-dir, platform, Node

function defaultIsGitRepo(dir) {
  return fs.existsSync(path.join(dir, ".git"));
}

/**
 * Validate `--add-dir` values: each must exist, be a directory and a git repository,
 * not be `/` or the home directory, be inside the home directory, and not be above
 * the repo root. The repo root itself and duplicates are dropped.
 * @param {string[]} dirs
 * @param {string} repoRoot
 * @param {string} [home]
 * @param {{ isGitRepo?: (dir: string) => boolean, cwd?: string }} [opts]
 * @returns {{ dirs: string[], error: string|null }}
 */
export function validateAddDirs(dirs, repoRoot, home = os.homedir(), { isGitRepo = defaultIsGitRepo, cwd = process.cwd() } = {}) {
  const out = [];
  const errors = [];
  const homeReal = canonical(home);
  const repoReal = canonical(repoRoot);
  for (const raw of dirs ?? []) {
    const given = typeof raw === "string" ? raw.trim() : "";
    if (given === "") {
      errors.push("--add-dir needs a directory");
      continue;
    }
    let p = given;
    if (p === "~") p = home;
    else if (p.startsWith("~/")) p = path.join(home, p.slice(2));
    const abs = path.resolve(cwd, p);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      errors.push(`--add-dir ${given}: does not exist`);
      continue;
    }
    if (!st.isDirectory()) {
      errors.push(`--add-dir ${given}: not a directory`);
      continue;
    }
    const real = canonical(abs);
    if (real === path.parse(real).root) {
      errors.push(`--add-dir ${given}: the filesystem root is not allowed`);
      continue;
    }
    if (real === homeReal) {
      errors.push(`--add-dir ${given}: your home directory is not allowed`);
      continue;
    }
    if (!isInside(real, homeReal)) {
      errors.push(`--add-dir ${given}: must be inside your home directory`);
      continue;
    }
    if (real === repoReal) continue;
    if (isInside(repoReal, real)) {
      errors.push(`--add-dir ${given}: is above the repository root ${repoReal}`);
      continue;
    }
    if (!isGitRepo(real)) {
      errors.push(`--add-dir ${given}: not a git repository (no .git at its top)`);
      continue;
    }
    if (!out.includes(real)) out.push(real);
  }
  return errors.length ? { dirs: [], error: errors.join("\n") } : { dirs: out, error: null };
}

/** v1 supports macOS and Linux only (E2). */
export function platformSupported(platform = process.platform) {
  return platform === "darwin" || platform === "linux";
}

/** Node floor 22 (E12). */
export function nodeSupported(version = process.versions.node) {
  const m = /^v?(\d+)/.exec(String(version ?? ""));
  return !!m && Number(m[1]) >= NODE_FLOOR;
}
