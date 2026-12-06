// SPDX-License-Identifier: MIT
//
// The agy module: the only code that reads agy's wire output (eng review E8).
// It turns the print transport's stream-json events into one run model, and
// parses agy's effective-settings log line, `agy models`, `agy usage --json`
// and `agy --version`. Transport (S1): one
//   agy --input-format stream-json --output-format stream-json ...
// process per turn, prompt as one `user` event on stdin, never in argv.

export const AGY_FLOOR = "1.5.24";
export const AGY_TESTED = "1.5.25";

const KNOWN_EVENTS = new Set(["init", "step_update", "result"]);

const WRITE_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit"
]);
const READ_TOOLS = new Set(["read_file", "view_file", "list_dir", "grep_search", "find_by_name"]);
const COMMAND_TOOLS = new Set(["run_command", "send_command_input", "notebook_execution"]);
const URL_TOOLS = new Set(["read_url_content", "search_web", "open_browser_url", "read_browser_page"]);
const MCP_TOOLS = new Set(["call_mcp_tool", "read_resource", "list_resources"]);

/** Map an agy tool name to a run-model step kind. */
export function toolKind(tool) {
  const name = String(tool ?? "");
  if (WRITE_TOOLS.has(name)) return "write";
  if (READ_TOOLS.has(name)) return "read";
  if (COMMAND_TOOLS.has(name)) return "command";
  if (URL_TOOLS.has(name) || name.startsWith("browser_") || name.includes("_browser_")) return "url";
  if (MCP_TOOLS.has(name)) return "mcp";
  return "other";
}

/** Map a permission action name (from a denial message or denied_actions) to a step kind. */
export function actionKind(action) {
  switch (String(action ?? "")) {
    case "write_file":
    case "write":
      return "write";
    case "read_file":
    case "read":
      return "read";
    case "command":
    case "unsandboxed":
      return "command";
    case "read_url":
    case "execute_url":
    case "download_url":
    case "url":
      return "url";
    case "mcp":
      return "mcp";
    default:
      return "other";
  }
}

const DENIAL_RE = /^permission check failed for (\w+) "((?:[^"\\]|\\.)*)"/;

/** Parse a tool error message into a denial, or null when it is not a permission denial. */
export function parseDenial(message) {
  const text = String(message ?? "");
  if (!text.startsWith("permission check failed")) return null;
  const match = DENIAL_RE.exec(text);
  return {
    action: match ? actionKind(match[1]) : "other",
    target: match ? match[2] : null,
    message: text
  };
}

function pickParam(parameters, names) {
  if (!parameters || typeof parameters !== "object") return null;
  for (const name of names) {
    const value = parameters[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function parseExitCode(output) {
  const match = /Command exited with code (-?\d+)/.exec(String(output ?? ""));
  return match ? Number(match[1]) : null;
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    thinkingTokens: usage.thinking_tokens ?? 0,
    cacheReadTokens: usage.cache_read_tokens ?? 0,
    totalTokens: usage.total_tokens ?? 0
  };
}

/**
 * Incremental parser for agy's stdout. Feed it one line at a time.
 * `finish(stderrText)` returns the run model (see _session/build/CONTRACT.md).
 */
export function createStreamParser() {
  let conversationId = null;
  let init = null;
  let result = null;
  let parseErrors = 0;
  const steps = new Map();
  const textByStep = new Map();
  const unknownTypes = new Map();
  const initListeners = [];
  const resultListeners = [];

  function applyStep(update) {
    if (!update || typeof update !== "object") return;
    if (update.conversation_id && !conversationId) conversationId = update.conversation_id;
    const index = Number(update.step_index);
    if (update.step_type === "agent_response") {
      if (typeof update.text_delta === "string") {
        textByStep.set(index, (textByStep.get(index) ?? "") + update.text_delta);
      }
      return;
    }
    if (update.step_type !== "tool") return;
    const info = update.tool_info ?? {};
    const tool = update.tool_name ?? info.name ?? "";
    const params = info.parameters ?? {};
    const previous = steps.get(index);
    const errorMessage = info.error?.message ?? null;
    const state = String(update.state ?? "");
    const denial = state === "ERROR" ? parseDenial(errorMessage) : null;
    const kind = toolKind(tool);
    const step = {
      index,
      tool,
      kind,
      path: pickParam(params, ["Path", "AbsolutePath", "TargetFile", "File", "FilePath", "DirectoryPath", "SearchPath"]) ?? previous?.path ?? null,
      command: pickParam(params, ["CommandLine", "Command"]) ?? previous?.command ?? null,
      url: pickParam(params, ["Url", "URL", "url"]) ?? previous?.url ?? null,
      state,
      outcome: state === "DONE" ? "done" : state === "ERROR" ? "error" : "active",
      denied: Boolean(denial),
      denial,
      error: errorMessage ?? previous?.error ?? null,
      exitCode: kind === "command" ? parseExitCode(info.output) ?? previous?.exitCode ?? null : null
    };
    steps.set(index, step);
  }

  function push(line) {
    const text = String(line ?? "").trim();
    if (!text) return;
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      parseErrors += 1;
      return;
    }
    if (!event || typeof event !== "object") {
      parseErrors += 1;
      return;
    }
    const type = event.event ?? event.type;
    if (!KNOWN_EVENTS.has(type)) {
      const key = String(type ?? "(none)");
      unknownTypes.set(key, (unknownTypes.get(key) ?? 0) + 1);
      return;
    }
    if (type === "init") {
      if (event.conversation_id) conversationId = event.conversation_id;
      const body = event.init ?? {};
      init = {
        cwd: body.cwd ?? null,
        model: body.model ?? null,
        permissionMode: body.permission_mode ?? null,
        tools: Array.isArray(body.tools) ? body.tools.slice() : []
      };
      for (const listener of initListeners) listener(init, conversationId);
      return;
    }
    if (type === "step_update") {
      applyStep(event.step_update);
      return;
    }
    if (type === "result") {
      if (result) return; // the first result ends the turn (spike P2)
      const body = event.result ?? {};
      if (body.conversation_id) conversationId = body.conversation_id;
      result = {
        status: String(body.status ?? ""),
        finishedReason: body.finished_reason ?? null,
        error: body.error ?? null,
        durationSeconds: body.duration_seconds ?? null,
        numTurns: body.num_turns ?? null,
        response: typeof body.response === "string" ? body.response : "",
        usage: normalizeUsage(body.usage),
        deniedActions: Array.isArray(body.denied_actions) ? body.denied_actions : [],
        // with --json-schema, agy puts the schema-conforming object here (measured, 1.5.25)
        structuredOutput: body.structured_output && typeof body.structured_output === "object" ? body.structured_output : null
      };
      for (const listener of resultListeners) listener(result);
    }
  }

  function finish(stderrText = "") {
    const orderedSteps = [...steps.values()].sort((a, b) => a.index - b.index);
    const streamedText = [...textByStep.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, value]) => value)
      .join("");
    const stderr = String(stderrText ?? "");
    const errorLines = stderr
      .split(/\r?\n/)
      .filter((line) => /^(error|warning|AGY_ERROR|jetski):?/i.test(line.trim()))
      .map((line) => line.trim());
    const { response, usage, deniedActions, structuredOutput, ...resultRest } = result ?? {};
    return {
      conversationId: conversationId || null,
      structuredOutput: structuredOutput ?? null,
      init,
      steps: orderedSteps,
      deniedActions: (deniedActions ?? []).map((entry) => ({
        action: String(entry?.action ?? ""),
        displayName: entry?.display_name ?? null
      })),
      response: result ? response : streamedText,
      usage: result ? usage : null,
      result: result ? resultRest : null,
      unknownEvents: {
        count: [...unknownTypes.values()].reduce((sum, n) => sum + n, 0),
        types: [...unknownTypes.keys()]
      },
      parseErrors,
      stderr: {
        noOutputDenied: /no output produced/.test(stderr) && /auto-denied/.test(stderr),
        printTimeout: /print timeout after/.test(stderr),
        errorLines
      }
    };
  }

  return {
    push,
    finish,
    onInit(listener) {
      initListeners.push(listener);
    },
    onResult(listener) {
      resultListeners.push(listener);
    },
    get sawInit() {
      return init !== null;
    },
    get sawResult() {
      return result !== null;
    },
    get conversationId() {
      return conversationId;
    }
  };
}

/** Parse a whole stdout transcript (plus stderr) into the run model. */
export function parseStream(stdoutText, stderrText = "") {
  const parser = createStreamParser();
  for (const line of String(stdoutText ?? "").split("\n")) parser.push(line);
  return parser.finish(stderrText);
}

const SETTINGS_RE =
  /CLI settings initialized: permissions=&\{Allow:\[(.*?)\] Deny:\[(.*?)\] Ask:\[(.*?)\](?: V2Migrated:\w+)?\}, toolPermission=([\w-]*)/;
const MODE_RE = /Print mode: applying agent mode ([\w-]+)/;
const GRANTS_RE = /ApplyProjectPermissionGrants: (.*)$/m;

/**
 * Parse agy's effective-settings report from its --log-file (spike S3).
 * Lists are returned exactly as logged (Go %v: rules joined by single spaces);
 * compare them with renderRuleList(expected).
 */
export function parseEffectiveSettings(logText) {
  const text = String(logText ?? "");
  const settings = SETTINGS_RE.exec(text);
  const mode = MODE_RE.exec(text);
  const grants = GRANTS_RE.exec(text);
  return {
    found: Boolean(settings),
    allow: settings ? settings[1] : null,
    deny: settings ? settings[2] : null,
    ask: settings ? settings[3] : null,
    toolPermission: settings ? settings[4] : null,
    agentMode: mode ? mode[1] : null,
    grants: {
      found: Boolean(grants),
      none: grants ? /^no grants\b/.test(grants[1]) : false,
      line: grants ? grants[1].trim() : null
    }
  };
}

/** Render a rule list the way agy logs it, for comparison with parseEffectiveSettings. */
export function renderRuleList(rules) {
  return (rules ?? []).join(" ");
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;

/** Parse `agy models` output: lines of "<slug>\t<display name>". */
export function parseModels(text) {
  const models = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9.-]*)\t+(.+)$/.exec(line.trim());
    if (match) models.push({ slug: match[1], name: match[2].trim() });
  }
  return models;
}

/** Split a model slug into its family and effort suffix. */
export function modelFamily(slug) {
  const match = EFFORT_SUFFIX_RE.exec(String(slug ?? ""));
  if (!match) return { family: String(slug ?? ""), effort: null };
  return { family: slug.slice(0, -match[0].length), effort: match[1] };
}

/** Parse `agy usage --json` (its `command.data.groups`). Throws on unparseable input. */
export function parseUsage(jsonText) {
  const payload = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
  const data = payload?.command?.data ?? payload?.data ?? payload;
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  return {
    groups: groups.map((group) => {
      const described = /Models within this group:\s*(.+)$/.exec(String(group.description ?? ""));
      return {
        name: String(group.name ?? ""),
        models: described ? described[1].split(",").map((m) => m.trim()).filter(Boolean) : [],
        buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => ({
          id: String(bucket.id ?? ""),
          name: String(bucket.name ?? ""),
          window: String(bucket.window ?? ""),
          remainingFraction: Number(bucket.remaining_fraction ?? NaN),
          resetTime: bucket.reset_time ?? null
        }))
      };
    })
  };
}

/** Find the usage group whose model list covers a model (by display name or slug). */
export function usageGroupForModel(usage, model, models = []) {
  if (!usage?.groups?.length) return null;
  const known = models.find((m) => m.slug === model || m.name === model);
  const display = known?.name ?? model ?? "";
  const base = display.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();
  for (const group of usage.groups) {
    if (group.models.some((name) => name.toLowerCase() === base || display.toLowerCase().startsWith(name.toLowerCase()))) {
      return group;
    }
  }
  const slug = String(known?.slug ?? model ?? "").toLowerCase();
  if (slug.startsWith("gemini")) return usage.groups.find((g) => /gemini/i.test(g.name)) ?? null;
  if (slug.startsWith("claude") || slug.startsWith("gpt")) {
    return usage.groups.find((g) => /claude|gpt/i.test(g.name)) ?? null;
  }
  return null;
}

/** Parse "1.5.25" (or "agy 1.5.25") into [1, 5, 25]. */
export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(a, b) {
  const left = Array.isArray(a) ? a : parseVersion(a);
  const right = Array.isArray(b) ? b : parseVersion(b);
  if (!left || !right) return NaN;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** Version rule: below the floor refuses; above the tested version warns. */
export function versionVerdict(versionText) {
  const version = parseVersion(versionText);
  if (!version) return { ok: false, version: null, error: `could not read the agy version from "${String(versionText).trim()}"` };
  const text = version.join(".");
  if (compareVersions(version, AGY_FLOOR) < 0) {
    return { ok: false, version: text, error: `agy ${text} is older than the supported floor ${AGY_FLOOR}; run \`agy update\`` };
  }
  const warning =
    compareVersions(version, AGY_TESTED) > 0
      ? `agy ${text} is newer than the tested version ${AGY_TESTED}; the stream format may have changed`
      : null;
  return { ok: true, version: text, warning, error: null };
}

/** Build agy's argv for one print-transport turn. Never `-p`, never `--print-timeout` (S5). */
export function buildAgyArgs({
  profileArgs = [],
  settingsJson,
  logFile,
  model = null,
  effort = null,
  addDirs = [],
  conversationId = null,
  jsonSchema = null
} = {}) {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", ...profileArgs];
  if (settingsJson) args.push("--settings", typeof settingsJson === "string" ? settingsJson : JSON.stringify(settingsJson));
  if (logFile) args.push("--log-file", logFile);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  for (const dir of addDirs) args.push("--add-dir", dir);
  if (conversationId) args.push("--conversation", conversationId);
  if (jsonSchema) args.push("--json-schema", jsonSchema);
  return args;
}

/** One NDJSON line carrying the prompt, written to agy's stdin before closing it. */
export function userEvent(prompt) {
  return `${JSON.stringify({ event: "user", message: { content: String(prompt) } })}\n`;
}
