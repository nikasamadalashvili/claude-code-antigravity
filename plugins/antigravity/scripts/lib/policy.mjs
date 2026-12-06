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

/**
 * Workspace agy config that agy runs itself and `--settings` cannot turn off (E4).
 * @param {string[]} roots
 * @returns {string[]} absolute paths found
 */
export function findWorkspaceConfig(roots = []) {
  const found = [];
  for (const root of roots ?? []) {
    for (const name of ["hooks.json", "mcp_config.json"]) {
      const p = path.join(path.resolve(root), ".agents", name);
      if (fs.existsSync(p) && !found.includes(p)) found.push(p);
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
