// SPDX-License-Identifier: MIT
//
// `agy-bridge doctor`: checks that this Mac is ready, and prints the setup text for each harness.
// Read-only: it starts no daemon, writes no file and spends no quota (docs/contracts.md §5.5).

import process from "node:process";
import { fileURLToPath } from "node:url";

import { SOCKET_PROTOCOL, pingDaemon } from "./daemon-client.mjs";
import {
  MEASURED_AGY_VERSION,
  MIN_AGY_VERSION,
  MIN_NODE_MAJOR,
  checkAgyVersion,
  checkNodeVersion,
  checkPlatform,
  readUsage
} from "./preflight.mjs";
import {
  MAX_SUN_PATH_BYTES,
  canonicalPath,
  readBridgeVersion,
  resolveSocketPaths,
  resolveStateRoot
} from "./session-state.mjs";

export const SUPPORTED_HARNESSES = Object.freeze(["claude_code", "codex_cli", "grok_build"]);
export const UNTESTED_HARNESSES = Object.freeze(["opencode", "gemini_cli", "hermes"]);

const HARNESS_LABELS = {
  claude_code: "Claude Code",
  codex_cli: "Codex CLI",
  grok_build: "Grok Build",
  opencode: "OpenCode",
  gemini_cli: "Gemini CLI",
  hermes: "Hermes"
};
const CODEX_NOTE =
  "In Codex, use the MCP server (agy-bridge mcp). Shell commands in its sandbox may not be able to open Unix sockets (openai/codex#25416, not measured here).";
const CREDITS_NOTE =
  "agy may spend paid AI credits after the plan quota ends when its setting useG1Credits is on. It is off by default according to agy's documentation. The bridge does not read that setting, so check it yourself.";
const MCP_SERVER_PATH = fileURLToPath(new URL("../mcp-server.mjs", import.meta.url));
const MARKETPLACE_REPO = "nikasamadalashvili/claude-code-antigravity";

function buildHarnessSnippets() {
  return {
    claude_code: [
      "# Install via Claude Code plugin marketplace (bundles stdio MCP server + skill):",
      `/plugin marketplace add ${MARKETPLACE_REPO}`,
      "/plugin install antigravity@antigravity-plugin-cc",
      "",
      "# Or register the stdio MCP server directly:",
      "claude mcp add --transport stdio antigravity -- agy-bridge mcp"
    ].join("\n"),

    codex_cli: [
      "# Option A (Codex CLI command):",
      "codex mcp add antigravity -- agy-bridge mcp",
      "",
      "# Option B (~/.codex/config.toml):",
      "[mcp_servers.antigravity]",
      'command = "agy-bridge"',
      'args = ["mcp"]',
      "# Codex passes only a few variables to an MCP server. The bridge needs these too:",
      'env_vars = ["SSH_AUTH_SOCK", "XDG_STATE_HOME", "ANTIGRAVITY_BRIDGE_STATE"]'
    ].join("\n"),

    grok_build: [
      "# Grok Build also loads the plugins that Claude Code has installed. Without Claude Code (MCP server + skill):",
      `grok plugin marketplace add ${MARKETPLACE_REPO}`,
      "grok plugin install antigravity --trust",
      "",
      "# Or register the stdio MCP server directly:",
      "grok mcp add antigravity -- agy-bridge mcp"
    ].join("\n"),

    opencode: [
      "# Add to opencode.json (OpenCode also discovers .agents/skills/antigravity natively):",
      JSON.stringify(
        {
          mcp: {
            antigravity: {
              type: "local",
              command: ["agy-bridge", "mcp"],
              enabled: true
            }
          }
        },
        null,
        2
      )
    ].join("\n"),

    gemini_cli: [
      "# Option A (Gemini CLI extension — uses gemini-extension.json + skills/antigravity):",
      `gemini extensions install https://github.com/${MARKETPLACE_REPO}`,
      "",
      "# Option B (add to ~/.gemini/settings.json):",
      JSON.stringify(
        {
          mcpServers: {
            antigravity: {
              command: "agy-bridge",
              args: ["mcp"]
            }
          }
        },
        null,
        2
      )
    ].join("\n"),

    hermes: [
      "# Add to ~/.hermes/config.yaml (and link/copy SKILL.md to ~/.hermes/skills/antigravity/):",
      "mcp_servers:",
      "  antigravity:",
      '    command: "agy-bridge"',
      '    args: ["mcp"]'
    ].join("\n")
  };
}

/** The fields of a check that a report shows: `code` and `error` only when it failed. */
function summarize({ ok, code, error }, facts) {
  return ok ? { ok, ...facts } : { ok, ...facts, code, error };
}

function checkSocket({ env, uid, execFileSyncFn }) {
  try {
    const { socketPath } = resolveSocketPaths({ env, uid, execFileSyncFn });
    return { ok: true, socket_path: socketPath, byte_length: Buffer.byteLength(socketPath), max_bytes: MAX_SUN_PATH_BYTES };
  } catch ({ code, message, details }) {
    const facts = {
      socket_path: details?.socket_path ?? null,
      byte_length: details?.byte_length ?? null,
      max_bytes: MAX_SUN_PATH_BYTES
    };
    return summarize({ ok: false, code, error: message }, facts);
  }
}

async function checkUsage(agy, options) {
  if (agy.code === "AGY_NOT_FOUND") {
    return { ok: false, groups: [], code: agy.code, error: "Not checked, because agy was not found." };
  }
  const result = await readUsage(options);
  const error = result.code === "AGY_AUTH_REQUIRED" ? `${result.error}. Run \`agy\` in a terminal and sign in.` : result.error;
  return summarize({ ...result, error }, { groups: result.usage?.groups ?? [] });
}

async function checkDaemon({ env, ping }) {
  const describe = ({ running, responsive, pid, info }) => ({
    running,
    responsive,
    pid,
    bridge_version: info?.bridge_version ?? null,
    socket_protocol: info?.socket_protocol ?? null,
    state_root: info?.state_root ?? null,
    active_turns: info?.active_turns ?? 0,
    daemon_upgrade_pending: info?.daemon_upgrade_pending ?? false
  });
  let found;
  try {
    found = await ping({ env });
  } catch ({ code, message }) {
    return summarize({ ok: false, code, error: message }, describe({ running: false, responsive: false, pid: null, info: null }));
  }
  const fail = (code, error) => summarize({ ok: false, code, error }, describe(found));

  const { running, responsive, pid, info } = found;
  if (!running) return summarize({ ok: true }, describe(found));
  if (!responsive) {
    return fail("DAEMON_UNAVAILABLE", `The daemon (pid ${pid}) does not answer. Stop that process; the next call starts a new one.`);
  }
  if (info?.socket_protocol !== SOCKET_PROTOCOL) {
    return fail(
      "DAEMON_VERSION_MISMATCH",
      `The daemon (pid ${pid}) speaks socket protocol ${info?.socket_protocol ?? "unknown"}, and this bridge ${SOCKET_PROTOCOL}.`
    );
  }
  const stateRoot = resolveStateRoot(env);
  if (canonicalPath(info.state_root) !== canonicalPath(stateRoot)) {
    return fail("STATE_DIR_MISMATCH", `The daemon (pid ${pid}) uses the state folder ${info.state_root}, and this bridge ${stateRoot}.`);
  }
  return summarize({ ok: true }, describe(found));
}

/** Run every check. `ok` is true only when all of them passed. */
export async function runDoctor({
  env = process.env,
  agyBin,
  runCmd,
  ping = pingDaemon,
  platform = process.platform,
  nodeVersion = process.versions.node,
  uid,
  execFileSyncFn
} = {}) {
  const platformResult = checkPlatform(platform);
  const nodeResult = checkNodeVersion(nodeVersion);
  const agyResult = await checkAgyVersion({ agyBin, env, runCmd });
  const socket = checkSocket({ env, uid, execFileSyncFn });
  const checks = {
    platform: summarize(platformResult, { platform: platformResult.platform }),
    node: summarize(nodeResult, { version: nodeResult.version }),
    agy: summarize(agyResult, { bin: agyResult.bin, version: agyResult.version, untested: agyResult.untested }),
    usage: await checkUsage(agyResult, { agyBin, env, runCmd }),
    socket,
    // Without a valid socket path there can be no daemon.
    daemon: await checkDaemon({
      env,
      ping: socket.ok ? ping : async () => ({ running: false, responsive: false, pid: null, info: null })
    })
  };
  return {
    ok: Object.values(checks).every(({ ok }) => ok),
    bridge_version: readBridgeVersion(),
    checks,
    notes: {
      codex: CODEX_NOTE,
      credits: CREDITS_NOTE,
      agy_version: agyResult.untested
        ? `agy ${agyResult.version} is newer than ${MEASURED_AGY_VERSION}, and its behaviour was not fully measured.`
        : null
    },
    snippets: buildHarnessSnippets()
  };
}

function formatBuckets({ name, buckets }) {
  const parts = buckets.map(({ id, window, remaining_fraction: left, reset_time: reset }) => {
    const percent = Number.isFinite(left) ? `${Math.round(left * 100)}%` : "unknown";
    return `${window || id} ${percent}${reset ? ` (resets ${reset})` : ""}`;
  });
  return `    - ${name}: ${parts.join(", ")}`;
}

function formatDaemonText(daemon) {
  if (!daemon.running) return "not running (the first call starts it)";
  const facts = [`pid ${daemon.pid}`, `version ${daemon.bridge_version}`, `active turns: ${daemon.active_turns}`];
  if (daemon.daemon_upgrade_pending) facts.push("a newer bridge restarts it when it is no longer busy");
  return `running (${facts.join(", ")})`;
}

/** The report as text for a person. */
export function formatDoctorText({ ok, bridge_version: version, checks, notes, snippets }) {
  const { agy, node, platform, socket, usage, daemon } = checks;
  const line = (name, check, text) => (check.ok ? `  [PASS] ${name}: ${text}` : `  [FAIL] ${name}: ${check.error}`);
  const setup = (harnesses) => harnesses.flatMap((harness) => ["", `--- ${HARNESS_LABELS[harness]} ---`, snippets[harness]]);

  return `${[
    `Antigravity bridge doctor (version ${version}): ${ok ? "READY" : "NOT READY"}`,
    "",
    "Checks:",
    line("platform", platform, platform.platform),
    line("node", node, `${node.version} (needs ${MIN_NODE_MAJOR} or newer)`),
    line("agy", agy, `${agy.bin} ${agy.version} (needs ${MIN_AGY_VERSION} or newer${agy.untested ? "; this version is untested" : ""})`),
    line("usage", usage, "quota can be read"),
    ...usage.groups.map(formatBuckets),
    line("socket", socket, `${socket.socket_path} (${socket.byte_length} of at most ${socket.max_bytes} bytes)`),
    line("daemon", daemon, formatDaemonText(daemon)),
    "",
    "Notes:",
    ...Object.values(notes)
      .filter(Boolean)
      .map((note) => `  - ${note}`),
    "",
    "Setup texts. Nothing was written to any configuration file.",
    `If \`agy-bridge\` is not on PATH, use the command "node" with the argument "${MCP_SERVER_PATH}" instead of "agy-bridge mcp".`,
    "",
    "Supported harnesses:",
    ...setup(SUPPORTED_HARNESSES),
    "",
    "Untested harnesses (nobody has tried these):",
    ...setup(UNTESTED_HARNESSES)
  ].join("\n")}\n`;
}
