// SPDX-License-Identifier: MIT
// Unit tests for plugins/antigravity/scripts/lib/elicitation.mjs (OpenSpec Task 3.2).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeElicitationRequest,
  translateElicitationReply
} from "../plugins/antigravity/scripts/lib/elicitation.mjs";

function makeMultiQuestionRequest(id = "2") {
  return {
    jsonrpc: "2.0",
    id,
    method: "elicitation/create",
    params: {
      sessionId: "9863885f-8172-4d80-8cb6-e673cc74c30e",
      toolCallId: "call_3241",
      mode: "form",
      message: "The agent has a question.",
      requestedSchema: {
        type: "object",
        required: ["q1"],
        properties: {
          q1: {
            type: "string",
            title: "Favorite color?",
            oneOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
              { const: "3", title: "Yellow" }
            ]
          },
          q1_other: {
            type: "string",
            title: "Other",
            description: "Custom color"
          },
          q2: {
            type: "array",
            title: "Pick pets",
            items: {
              anyOf: [
                { const: "1", title: "Cat" },
                { const: "2", title: "Dog" },
                { const: "3", title: "Bird" }
              ]
            }
          },
          q2_other: {
            type: "string",
            title: "Other"
          },
          q3: {
            type: "array",
            title: "Pick tags (items.oneOf)",
            items: {
              oneOf: [
                { const: "a", title: "Alpha" },
                { const: "b", title: "Beta" }
              ]
            }
          },
          notes: {
            type: "string",
            title: "Additional notes"
          }
        }
      }
    }
  };
}

describe("normalizeElicitationRequest", () => {
  it("normalizes single-select oneOf, multi-select items.anyOf/oneOf, <q>_other siblings, and free-text fields", () => {
    const normalized = normalizeElicitationRequest(makeMultiQuestionRequest("2"));

    assert.equal(normalized.raw_id, "2");
    assert.equal(typeof normalized.raw_id, "string");
    assert.equal(normalized.request_id, "2");
    assert.equal(normalized.kind, "question");
    assert.equal(normalized.tool_call_id, "call_3241");
    assert.equal(normalized.message, "The agent has a question.");
    assert.ok(Date.parse(normalized.received_at) > 0);

    assert.equal(normalized.questions.length, 4);

    assert.deepEqual(normalized.questions[0], {
      id: "q1",
      prompt: "Favorite color?",
      multi_select: false,
      required: true,
      allow_other: true,
      other_field: "q1_other",
      options: [
        { option_id: "1", label: "Red" },
        { option_id: "2", label: "Blue" },
        { option_id: "3", label: "Yellow" }
      ]
    });

    assert.deepEqual(normalized.questions[1], {
      id: "q2",
      prompt: "Pick pets",
      multi_select: true,
      required: false,
      allow_other: true,
      other_field: "q2_other",
      options: [
        { option_id: "1", label: "Cat" },
        { option_id: "2", label: "Dog" },
        { option_id: "3", label: "Bird" }
      ]
    });

    assert.deepEqual(normalized.questions[2], {
      id: "q3",
      prompt: "Pick tags (items.oneOf)",
      multi_select: true,
      required: false,
      allow_other: false,
      other_field: null,
      options: [
        { option_id: "a", label: "Alpha" },
        { option_id: "b", label: "Beta" }
      ]
    });

    assert.deepEqual(normalized.questions[3], {
      id: "notes",
      prompt: "Additional notes",
      multi_select: false,
      required: false,
      allow_other: true,
      other_field: "notes",
      options: []
    });
  });

  it("handles <q>_other appearing before <q> and preserves numeric raw_id types", () => {
    const req = {
      jsonrpc: "2.0",
      id: 42,
      method: "elicitation/create",
      params: {
        message: "Out of order",
        requestedSchema: {
          type: "object",
          properties: {
            choice_other: { type: "string", title: "Other" },
            choice: {
              type: "string",
              title: "Pick one",
              oneOf: [{ const: "1", title: "Yes" }]
            }
          }
        }
      }
    };

    const normalized = normalizeElicitationRequest(req);
    assert.equal(normalized.raw_id, 42);
    assert.equal(typeof normalized.raw_id, "number");
    assert.equal(normalized.request_id, "42");
    assert.equal(normalized.questions.length, 1);
    assert.equal(normalized.questions[0].id, "choice");
    assert.equal(normalized.questions[0].allow_other, true);
    assert.equal(normalized.questions[0].other_field, "choice_other");
  });

  it("rejects requests with missing or invalid id", () => {
    assert.throws(
      () => normalizeElicitationRequest({ jsonrpc: "2.0", method: "elicitation/create", params: {} }),
      { code: "INVALID_PARAMS" }
    );
    assert.throws(
      () => normalizeElicitationRequest({ jsonrpc: "2.0", id: null, params: {} }),
      { code: "INVALID_PARAMS" }
    );
  });
});

describe("translateElicitationReply", () => {
  it("translates custom other_text on Q1 (omitting q1) + multi-select labels on Q2 (omitting q2_other) + free-text notes", () => {
    const normalized = normalizeElicitationRequest(makeMultiQuestionRequest("7"));
    const reply = translateElicitationReply(normalized, {
      action: "accept",
      responses: {
        q1: { other_text: "Green" },
        q2: { labels: ["Cat", "Dog", "Cat"] },
        notes: { other_text: "Ship it" }
      }
    });

    assert.deepEqual(reply, {
      jsonrpc: "2.0",
      id: "7",
      result: {
        action: "accept",
        content: {
          q1_other: "Green",
          q2: ["1", "2"],
          notes: "Ship it"
        }
      }
    });
    assert.equal(typeof reply.id, "string");
    assert.equal("q1" in reply.result.content, false);
    assert.equal("q2_other" in reply.result.content, false);
  });

  it("translates single-select option_id and label, and multi-select option_ids preserving order & deduplicating", () => {
    const normalized = normalizeElicitationRequest(makeMultiQuestionRequest(99));
    const reply = translateElicitationReply(normalized, {
      action: "accept",
      responses: {
        q1: { label: "Blue" },
        q2: { option_ids: ["3", "1", "3"] },
        q3: { option_ids: ["b"] }
      }
    });

    assert.deepEqual(reply, {
      jsonrpc: "2.0",
      id: 99,
      result: {
        action: "accept",
        content: {
          q1: "2",
          q2: ["3", "1"],
          q3: ["b"]
        }
      }
    });
    assert.equal(typeof reply.id, "number");
    assert.equal("q1_other" in reply.result.content, false);
    assert.equal("q2_other" in reply.result.content, false);
  });

  it("sends back the exact const of agy, also when it is a number or a boolean", () => {
    const properties = {
      count: { type: "integer", oneOf: [{ const: 0, title: "None" }, { const: 2, title: "Two" }] },
      sure: { type: "boolean", oneOf: [{ const: true, title: "Yes" }, { const: false, title: "No" }] },
      sizes: { type: "array", items: { anyOf: [{ const: 1.5, title: "Small" }, { const: "2", title: "Large" }] } }
    };
    const normalized = normalizeElicitationRequest({ id: "1", params: { requestedSchema: { type: "object", properties } } });
    assert.deepEqual(JSON.parse(JSON.stringify(normalized.questions[0].options)), [
      { option_id: "0", label: "None" },
      { option_id: "2", label: "Two" }
    ]);
    const contentOf = (responses) => translateElicitationReply(normalized, { action: "accept", responses }).result.content;
    assert.deepEqual(
      contentOf({ count: { option_id: "0" }, sure: { option_id: "false" }, sizes: { option_ids: ["2", "1.5"] } }),
      { count: 0, sure: false, sizes: ["2", 1.5] }
    );
    assert.deepEqual(
      contentOf({ count: { label: "Two" }, sure: { label: "No", option_id: "false" }, sizes: { labels: ["Small"] } }),
      { count: 2, sure: false, sizes: [1.5] }
    );
  });

  it("refuses a label that fits two options, and an option_id and a label of different options", () => {
    const oneOf = [{ const: "1", title: "Yes" }, { const: "2", title: "Yes" }, { const: "3", title: "No" }];
    const properties = { q1: { type: "string", oneOf }, q2: { type: "array", items: { anyOf: oneOf } } };
    const normalized = normalizeElicitationRequest({ id: "1", params: { requestedSchema: { type: "object", properties } } });
    const accept = (responses) => translateElicitationReply(normalized, { action: "accept", responses });
    for (const [responses, reason] of [
      [{ q1: { label: "Yes" } }, /fits more than one option/],
      [{ q2: { labels: ["No", "Yes"] } }, /fits more than one option/],
      [{ q1: { option_id: "1", label: "No" } }, /refer to different options/]
    ]) {
      assert.throws(() => accept(responses), (err) => {
        assert.equal(err.code, "INVALID_PARAMS");
        assert.equal(err.details.field, Object.keys(responses)[0]);
        assert.match(err.details.reason, reason);
        return true;
      });
    }
    const { content } = accept({ q1: { option_id: "2" }, q2: { option_ids: ["1"], labels: ["No"] } }).result;
    assert.deepEqual(content, { q1: "2", q2: ["1", "3"] });
  });

  it("an empty choice means that an optional question is not answered", () => {
    const items = { anyOf: [{ const: "1", title: "Cat" }, { const: "2", title: "Dog" }] };
    const requestedSchema = {
      type: "object",
      required: ["must"],
      properties: { must: { type: "array", items }, may: { type: "array", items }, may_other: { type: "string" } }
    };
    const normalized = normalizeElicitationRequest({ id: "1", params: { requestedSchema } });
    const accept = (responses) => translateElicitationReply(normalized, { action: "accept", responses });
    for (const none of [{ option_ids: [] }, { labels: [] }, { option_ids: [], labels: [] }]) {
      assert.deepEqual(accept({ must: { option_ids: ["1"] }, may: none }).result.content, { must: ["1"] });
      assert.throws(() => accept({ must: none }), (err) => err.code === "INVALID_PARAMS" && err.details.field === "must");
    }
    assert.throws(() => accept({ must: { option_ids: ["1"] }, may: { option_ids: [], other_text: "Fish" } }), { code: "INVALID_PARAMS" });
  });

  it("enforces strict mutual exclusion between predefined choices and other_text", () => {
    const normalized = normalizeElicitationRequest(makeMultiQuestionRequest("3"));

    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: {
            q1: { option_id: "1", other_text: "Green" }
          }
        }),
      (err) => {
        assert.equal(err.code, "INVALID_PARAMS");
        assert.equal(err.details.field, "q1");
        return true;
      }
    );

    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: {
            q1: { label: "Red", other_text: "Green" }
          }
        }),
      { code: "INVALID_PARAMS" }
    );

    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: {
            q1: { option_id: "1" },
            q2: { option_ids: ["1"], other_text: "Hamster" }
          }
        }),
      (err) => {
        assert.equal(err.code, "INVALID_PARAMS");
        assert.equal(err.details.field, "q2");
        return true;
      }
    );
  });

  it("supports safe non-aborting decline and cancel preserving exact raw_id type", () => {
    const strNorm = normalizeElicitationRequest(makeMultiQuestionRequest("12"));
    assert.deepEqual(translateElicitationReply(strNorm, { action: "decline" }), {
      jsonrpc: "2.0",
      id: "12",
      result: { action: "decline" }
    });
    assert.deepEqual(translateElicitationReply(strNorm, { action: "cancel" }), {
      jsonrpc: "2.0",
      id: "12",
      result: { action: "cancel" }
    });

    const numNorm = normalizeElicitationRequest(makeMultiQuestionRequest(0));
    const reply = translateElicitationReply(numNorm, { action: "decline" });
    assert.equal(reply.id, 0);
    assert.equal(typeof reply.id, "number");
    assert.deepEqual(reply.result, { action: "decline" });
  });

  it("an invalid answer says what the caller must do", () => {
    const normalized = normalizeElicitationRequest(makeMultiQuestionRequest());
    assert.throws(
      () => translateElicitationReply(normalized, { action: "accept", responses: {} }),
      (err) => {
        assert.equal(err.code, "INVALID_PARAMS");
        assert.equal(err.details.field, "q1");
        assert.equal(err.retryable, false);
        assert.match(err.action, /details\.field/);
        return true;
      }
    );
  });

  it("rejects missing required question, unknown question/option/label, disallowed other_text, and wrong arity", () => {
    const normalized = normalizeElicitationRequest(makeMultiQuestionRequest("5"));

    // Missing required q1
    assert.throws(
      () => translateElicitationReply(normalized, { action: "accept", responses: {} }),
      (err) => err.code === "INVALID_PARAMS" && err.details.field === "q1"
    );

    // Unknown question id
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { option_id: "1" }, bogus: { other_text: "x" } }
        }),
      (err) => err.code === "INVALID_PARAMS" && err.details.field === "bogus"
    );

    // Unknown option_id
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { option_id: "99" } }
        }),
      { code: "INVALID_PARAMS" }
    );

    // Unknown label
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { label: "Purple" } }
        }),
      { code: "INVALID_PARAMS" }
    );

    // other_text on question where allow_other is false (q3)
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { option_id: "1" }, q3: { other_text: "Gamma" } }
        }),
      (err) => err.code === "INVALID_PARAMS" && err.details.field === "q3"
    );

    // Array option_ids passed to single-select q1
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { option_ids: ["1"] } }
        }),
      { code: "INVALID_PARAMS" }
    );

    // Single option_id passed to multi-select q2
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { option_id: "1" }, q2: { option_id: "1" } }
        }),
      { code: "INVALID_PARAMS" }
    );

    // Predefined option passed to free-text-only notes
    assert.throws(
      () =>
        translateElicitationReply(normalized, {
          action: "accept",
          responses: { q1: { option_id: "1" }, notes: { option_id: "1" } }
        }),
      { code: "INVALID_PARAMS" }
    );

    // Missing responses object on accept
    assert.throws(
      () => translateElicitationReply(normalized, { action: "accept" }),
      { code: "INVALID_PARAMS" }
    );

    // Unknown action
    assert.throws(
      () => translateElicitationReply(normalized, { action: "allow" }),
      { code: "INVALID_PARAMS" }
    );
  });
});
