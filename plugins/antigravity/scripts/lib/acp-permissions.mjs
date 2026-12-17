// SPDX-License-Identifier: MIT
//
// The only module that reads fields of an ACP `session/request_permission`
// request (protocol version 1) and builds the answers to it.

import { createBridgeError } from "./errors.mjs";

const OPTION_KINDS = Object.freeze({
  allow: ["allow_once", "allow_always"],
  deny: ["reject_once", "reject_always"]
});

const asObject = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : null);
const asObjects = (value) => (Array.isArray(value) ? value.filter((item) => asObject(item)) : []);
const asText = (value) => (typeof value === "string" && value.length > 0 ? value : null);

/** The first non-empty string under one of `keys`, looking through `sources` in order. */
function firstText(sources, keys) {
  for (const source of sources) {
    for (const key of keys) {
      const text = asText(source?.[key]);
      if (text) return text;
    }
  }
  return null;
}

function normalizeOptions(rawOptions) {
  return asObjects(rawOptions)
    .filter((option) => asText(option.optionId))
    .map((option) => ({
      option_id: option.optionId,
      name: asText(option.name) ?? "",
      kind: asText(option.kind) ?? ""
    }));
}

/**
 * Parse a permission request into the bridge's own form. Never throws: a request
 * without `toolCall` gets `shape: "unknown"` and its complete params in `raw_payload`.
 * `raw_id` keeps its JSON type.
 */
export function parsePermissionRequest(msg) {
  const params = msg?.params ?? null;
  const toolCall = asObject(params?.toolCall);
  const inputs = [asObject(toolCall?.rawInput), asObject(toolCall?.args)].filter(Boolean);
  const locations = asObjects(toolCall?.locations);
  const diffContent = asObjects(toolCall?.content).filter((item) => item.type === "diff");
  const command = firstText(inputs, ["CommandLine"]);
  const toolName = asText(toolCall?.name);
  return {
    raw_id: msg?.id,
    request_id: String(msg?.id),
    shape: toolCall ? "v1" : "unknown",
    tool_call_id: asText(toolCall?.toolCallId),
    tool_name: toolName,
    tool_kind: asText(toolCall?.kind),
    title: asText(toolCall?.title) ?? command ?? toolName,
    description: asText(toolCall?.description),
    command,
    cwd: firstText(inputs, ["Cwd", "cwd"]),
    path: firstText(inputs, ["Path", "TargetFile"]) ?? asText(locations[0]?.path) ?? asText(diffContent[0]?.path),
    raw_input: inputs[0] ?? {},
    locations,
    diff_content: diffContent,
    options: normalizeOptions(params?.options),
    raw_payload: toolCall ? null : params,
    received_at: new Date().toISOString()
  };
}

/** The id of the offered option that fits `decision`, found by `kind`; null when none does. */
export function resolvePermissionOptionId(options, decision) {
  for (const kind of OPTION_KINDS[decision] ?? []) {
    const match = options.find((option) => option.kind === kind);
    if (match) return match.option_id;
  }
  return null;
}

export function buildPermissionCancelledResponse(rawId) {
  return { jsonrpc: "2.0", id: rawId, result: { outcome: { outcome: "cancelled" } } };
}

/** The JSON-RPC answer to a parsed request. Only an option that `agy` offered is ever selected. */
export function buildPermissionResponse(parsed, { decision }) {
  if (decision === "cancel") return buildPermissionCancelledResponse(parsed.raw_id);
  const optionId = resolvePermissionOptionId(parsed.options, decision);
  if (!optionId) {
    throw createBridgeError("INVALID_PARAMS", `agy offers no option for the decision "${decision}".`, {
      field: "decision",
      reason: `no offered option matches "${decision}"`
    });
  }
  return { jsonrpc: "2.0", id: parsed.raw_id, result: { outcome: { outcome: "selected", optionId } } };
}
