// SPDX-License-Identifier: MIT
// ACP elicitation/create form normalizer and reverse translator
// (OpenSpec Task 3.2, docs/contracts.md §3.4 & §5.3).

import { createBridgeError } from "./errors.mjs";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * One option as the caller sees it. `const` is the value as agy sent it, which may be a number or a
 * boolean. It goes back to agy and is not enumerable, so the caller does not see it.
 */
function makeOption(value, title) {
  const optionId = String(value);
  const label = typeof title === "string" && title.length > 0 ? title : optionId;
  return Object.defineProperty({ option_id: optionId, label }, "const", { value });
}

function mapSchemaChoices(list) {
  const options = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    if (item.const === undefined || item.const === null) continue;
    options.push(makeOption(item.const, item.title));
  }
  return options;
}

function mapEnumChoices(values, names) {
  const options = [];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    if (val === undefined || val === null) continue;
    options.push(makeOption(val, Array.isArray(names) ? names[i] : null));
  }
  return options;
}

function extractOptions(schema) {
  if (!isPlainObject(schema)) return { multiSelect: false, options: [] };

  if (schema.type === "array") {
    const items = isPlainObject(schema.items) ? schema.items : {};
    if (Array.isArray(items.anyOf)) {
      return { multiSelect: true, options: mapSchemaChoices(items.anyOf) };
    }
    if (Array.isArray(items.oneOf)) {
      return { multiSelect: true, options: mapSchemaChoices(items.oneOf) };
    }
    if (Array.isArray(items.enum)) {
      return { multiSelect: true, options: mapEnumChoices(items.enum, items.enumNames) };
    }
    return { multiSelect: true, options: [] };
  }

  if (Array.isArray(schema.oneOf)) {
    return { multiSelect: false, options: mapSchemaChoices(schema.oneOf) };
  }
  if (Array.isArray(schema.anyOf)) {
    return { multiSelect: false, options: mapSchemaChoices(schema.anyOf) };
  }
  if (Array.isArray(schema.enum)) {
    return { multiSelect: false, options: mapEnumChoices(schema.enum, schema.enumNames) };
  }

  return { multiSelect: false, options: [] };
}

/**
 * Normalize an ACP `elicitation/create` JSON-RPC request into the canonical
 * `PendingQuestion` structure (docs/contracts.md §3.4 & §5.3), preserving the
 * exact `raw_id` type (`string` vs `number`).
 */
export function normalizeElicitationRequest(rawMessage) {
  if (!isPlainObject(rawMessage)) {
    throw createBridgeError("INVALID_PARAMS", "Elicitation request must be a JSON-RPC object.", {
      field: "rawMessage",
      reason: "Expected JSON-RPC request object"
    });
  }

  const rawId = rawMessage.id;
  if (
    rawId === undefined ||
    rawId === null ||
    (typeof rawId !== "string" && typeof rawId !== "number")
  ) {
    throw createBridgeError("INVALID_PARAMS", "Elicitation request is missing a valid string or number id.", {
      field: "id",
      reason: "Expected string or number JSON-RPC id"
    });
  }

  const params = isPlainObject(rawMessage.params) ? rawMessage.params : {};
  const requestedSchema = isPlainObject(params.requestedSchema) ? params.requestedSchema : {};
  const properties = isPlainObject(requestedSchema.properties) ? requestedSchema.properties : {};
  const requiredSet = new Set(
    Array.isArray(requestedSchema.required)
      ? requestedSchema.required.filter((k) => typeof k === "string")
      : []
  );

  // Identify `<q>_other` sibling fields up front so key order does not matter.
  const consumedOtherKeys = new Set();
  for (const key of Object.keys(properties)) {
    if (key.endsWith("_other")) {
      const baseKey = key.slice(0, -"_other".length);
      if (baseKey.length > 0 && Object.prototype.hasOwnProperty.call(properties, baseKey)) {
        consumedOtherKeys.add(key);
      }
    }
  }

  const questions = [];
  for (const [key, propSchema] of Object.entries(properties)) {
    if (consumedOtherKeys.has(key)) continue;
    const schema = isPlainObject(propSchema) ? propSchema : {};
    const otherKey = `${key}_other`;
    const hasOtherSibling = consumedOtherKeys.has(otherKey);
    const { multiSelect, options } = extractOptions(schema);
    const isFreeTextOnly = !multiSelect && options.length === 0;

    const prompt =
      typeof schema.title === "string" && schema.title.length > 0
        ? schema.title
        : typeof schema.description === "string" && schema.description.length > 0
          ? schema.description
          : key;

    questions.push({
      id: key,
      prompt,
      multi_select: multiSelect,
      required: requiredSet.has(key),
      allow_other: isFreeTextOnly ? true : hasOtherSibling,
      other_field: hasOtherSibling ? otherKey : isFreeTextOnly ? key : null,
      options
    });
  }

  return {
    raw_id: rawId,
    request_id: String(rawId),
    kind: "question",
    tool_call_id: typeof params.toolCallId === "string" ? params.toolCallId : null,
    message: typeof params.message === "string" ? params.message : "",
    questions,
    received_at: new Date().toISOString()
  };
}

function resolveOptionById(question, rawOptionId) {
  if (typeof rawOptionId !== "string" && typeof rawOptionId !== "number") {
    throw createBridgeError("INVALID_PARAMS", `Invalid option_id for question "${question.id}".`, {
      field: question.id,
      reason: "option_id must be a string"
    });
  }
  const key = String(rawOptionId);
  const found = question.options.find((opt) => opt.option_id === key);
  if (!found) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Unknown option_id "${key}" for question "${question.id}".`,
      {
        field: question.id,
        reason: `Unknown option_id "${key}"`,
        valid_option_ids: question.options.map((o) => o.option_id)
      }
    );
  }
  return found.const;
}

function resolveOptionByLabel(question, rawLabel) {
  if (typeof rawLabel !== "string") {
    throw createBridgeError("INVALID_PARAMS", `Invalid label for question "${question.id}".`, {
      field: question.id,
      reason: "label must be a string"
    });
  }
  const [found, ...others] = question.options.filter((opt) => opt.label === rawLabel);
  if (!found) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Unknown label "${rawLabel}" for question "${question.id}".`,
      {
        field: question.id,
        reason: `Unknown label "${rawLabel}"`,
        valid_labels: question.options.map((o) => o.label)
      }
    );
  }
  if (others.length > 0) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Label "${rawLabel}" fits more than one option of question "${question.id}". Use its option_id.`,
      {
        field: question.id,
        reason: `Label "${rawLabel}" fits more than one option`,
        valid_option_ids: question.options.map((o) => o.option_id)
      }
    );
  }
  return found.const;
}

/**
 * Reverse-translate a normalized caller reply into an ACP `elicitation/create`
 * JSON-RPC response, preserving exact `raw_id` type and strictly enforcing
 * mutual exclusion between predefined choices and `other_text`.
 */
export function translateElicitationReply(normalized, { action, responses } = {}) {
  if (!isPlainObject(normalized)) {
    throw createBridgeError("INVALID_PARAMS", "Normalized elicitation request is required.", {
      field: "normalized",
      reason: "Expected normalized PendingQuestion object"
    });
  }

  const rawId =
    "raw_id" in normalized && normalized.raw_id !== undefined
      ? normalized.raw_id
      : normalized.request_id;
  if (
    rawId === undefined ||
    rawId === null ||
    (typeof rawId !== "string" && typeof rawId !== "number")
  ) {
    throw createBridgeError("INVALID_PARAMS", "Normalized elicitation is missing raw_id.", {
      field: "raw_id",
      reason: "Expected string or number raw_id"
    });
  }

  if (action === "decline") {
    return { jsonrpc: "2.0", id: rawId, result: { action: "decline" } };
  }
  if (action === "cancel") {
    return { jsonrpc: "2.0", id: rawId, result: { action: "cancel" } };
  }
  if (action !== "accept") {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Unsupported elicitation action ${JSON.stringify(action)}. Expected "accept", "decline", or "cancel".`,
      {
        field: "action",
        reason: `Expected "accept", "decline", or "cancel"`
      }
    );
  }

  if (!isPlainObject(responses)) {
    throw createBridgeError(
      "INVALID_PARAMS",
      `Elicitation action "accept" requires a "responses" object keyed by question id.`,
      {
        field: "responses",
        reason: `Required object when action === "accept"`
      }
    );
  }

  const questions = Array.isArray(normalized.questions) ? normalized.questions : [];
  const questionById = new Map(questions.map((q) => [q.id, q]));

  for (const key of Object.keys(responses)) {
    if (!questionById.has(key)) {
      throw createBridgeError("INVALID_PARAMS", `Unknown question id "${key}" in elicitation responses.`, {
        field: key,
        reason: `Unknown question id "${key}"`
      });
    }
  }

  const content = {};

  for (const question of questions) {
    const answer = responses[question.id];
    if (answer === undefined || answer === null) {
      if (question.required) {
        throw createBridgeError(
          "INVALID_PARAMS",
          `Missing required answer for question "${question.id}".`,
          {
            field: question.id,
            reason: `Required question "${question.id}" was not answered`
          }
        );
      }
      continue;
    }

    if (!isPlainObject(answer)) {
      throw createBridgeError(
        "INVALID_PARAMS",
        `Answer for question "${question.id}" must be an object.`,
        {
          field: question.id,
          reason: "Expected answer object"
        }
      );
    }

    const hasOptionId = answer.option_id !== undefined && answer.option_id !== null;
    const hasOptionIds = answer.option_ids !== undefined && answer.option_ids !== null;
    const hasLabel = answer.label !== undefined && answer.label !== null;
    const hasLabels = answer.labels !== undefined && answer.labels !== null;
    const hasOtherText = answer.other_text !== undefined && answer.other_text !== null;
    const hasPredefined = hasOptionId || hasOptionIds || hasLabel || hasLabels;

    if (hasPredefined && hasOtherText) {
      throw createBridgeError(
        "INVALID_PARAMS",
        `Answer for question "${question.id}" cannot specify both predefined option(s) and other_text (would double answers on the wire).`,
        {
          field: question.id,
          reason: "Mutual exclusion violated: predefined option(s) and other_text cannot both be set"
        }
      );
    }

    if (!hasPredefined && !hasOtherText) {
      throw createBridgeError(
        "INVALID_PARAMS",
        `Answer for question "${question.id}" must specify option_id/option_ids/label/labels or other_text.`,
        {
          field: question.id,
          reason: "Empty answer object"
        }
      );
    }

    if (hasOtherText) {
      if (!question.allow_other || typeof question.other_field !== "string" || !question.other_field) {
        throw createBridgeError(
          "INVALID_PARAMS",
          `Question "${question.id}" does not allow custom other_text.`,
          {
            field: question.id,
            reason: "Custom other_text is not supported for this question"
          }
        );
      }
      if (typeof answer.other_text !== "string" || answer.other_text.length === 0) {
        throw createBridgeError(
          "INVALID_PARAMS",
          `other_text for question "${question.id}" must be a non-empty string.`,
          {
            field: question.id,
            reason: "other_text must be a non-empty string"
          }
        );
      }
      // Set ONLY the other_field; omit question.id (unless free-text-only where other_field === question.id).
      content[question.other_field] = answer.other_text;
      continue;
    }

    // Predefined choice(s) path: omit `<q>_other`.
    if (!Array.isArray(question.options) || question.options.length === 0) {
      throw createBridgeError(
        "INVALID_PARAMS",
        `Question "${question.id}" is free-text only; provide other_text instead of predefined options.`,
        {
          field: question.id,
          reason: "Free-text question has no predefined options"
        }
      );
    }

    if (question.multi_select) {
      if (hasOptionId || hasLabel) {
        throw createBridgeError(
          "INVALID_PARAMS",
          `Question "${question.id}" is multi-select; provide option_ids or labels array.`,
          {
            field: question.id,
            reason: "Use option_ids or labels for multi-select questions"
          }
        );
      }

      const resolved = [];
      const seen = new Set();

      if (hasOptionIds) {
        if (!Array.isArray(answer.option_ids)) {
          throw createBridgeError(
            "INVALID_PARAMS",
            `option_ids for question "${question.id}" must be an array.`,
            { field: question.id, reason: "option_ids must be an array" }
          );
        }
        for (const id of answer.option_ids) {
          const constVal = resolveOptionById(question, id);
          if (!seen.has(constVal)) {
            seen.add(constVal);
            resolved.push(constVal);
          }
        }
      }

      if (hasLabels) {
        if (!Array.isArray(answer.labels)) {
          throw createBridgeError(
            "INVALID_PARAMS",
            `labels for question "${question.id}" must be an array.`,
            { field: question.id, reason: "labels must be an array" }
          );
        }
        for (const label of answer.labels) {
          const constVal = resolveOptionByLabel(question, label);
          if (!seen.has(constVal)) {
            seen.add(constVal);
            resolved.push(constVal);
          }
        }
      }

      if (resolved.length === 0) {
        if (!question.required) continue;
        throw createBridgeError(
          "INVALID_PARAMS",
          `Multi-select question "${question.id}" requires at least one selected option.`,
          { field: question.id, reason: "Empty selection array" }
        );
      }

      content[question.id] = resolved;
    } else {
      if (hasOptionIds || hasLabels) {
        throw createBridgeError(
          "INVALID_PARAMS",
          `Question "${question.id}" is single-select; provide option_id or label.`,
          {
            field: question.id,
            reason: "Use option_id or label for single-select questions"
          }
        );
      }

      const fromId = hasOptionId ? resolveOptionById(question, answer.option_id) : null;
      const fromLabel = hasLabel ? resolveOptionByLabel(question, answer.label) : null;
      if (fromId !== null && fromLabel !== null && fromId !== fromLabel) {
        throw createBridgeError(
          "INVALID_PARAMS",
          `Conflicting option_id "${answer.option_id}" and label "${answer.label}" for question "${question.id}".`,
          {
            field: question.id,
            reason: "option_id and label refer to different options"
          }
        );
      }

      content[question.id] = fromId ?? fromLabel;
    }
  }

  return {
    jsonrpc: "2.0",
    id: rawId,
    result: {
      action: "accept",
      content
    }
  };
}
