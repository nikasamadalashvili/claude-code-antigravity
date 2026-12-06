// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";

import { parseStream } from "../plugins/antigravity/scripts/lib/agy.mjs";
import { parseReview, renderRunResult } from "../plugins/antigravity/scripts/lib/render.mjs";
import { readFixture } from "./helpers.mjs";

const review = { verdict: "approve", summary: "ok", findings: [{ severity: "low", title: "t", body: "b", file: "a.py", line_start: 1, line_end: 2, confidence: 0.5, recommendation: "r" }], next_steps: [] };

test("parseReview prefers structured_output, then any valid JSON object in the text", () => {
  assert.equal(parseReview("garbage", review).data.verdict, "approve");
  const doubled = `${JSON.stringify(review, null, 2)}\n${JSON.stringify(review)}`;
  assert.equal(parseReview(doubled).ok, true);
  assert.equal(parseReview("```json\n" + JSON.stringify(review) + "\n```").ok, true);
  assert.equal(parseReview('{"a": "}"} not a review').ok, false);
  assert.match(parseReview("plain words").error, /not JSON/);
});

test("a live review result renders as findings, not a parse warning", () => {
  const model = parseStream(readFixture("review-json-schema"));
  const record = {
    id: "review-x",
    kind: "review",
    write: false,
    status: "completed",
    repoRoot: "/tmp/agy-fixture/repo",
    createdAt: "2026-12-07T00:00:00Z",
    finishedAt: "2026-12-07T00:00:19Z",
    meta: { target: "working tree diff" },
    result: { status: "completed", response: model.response, structuredOutput: model.structuredOutput, usage: model.usage, conversationId: model.conversationId, warnings: [], notes: [], denials: [], policyBlocked: [] }
  };
  const text = renderRunResult(record);
  assert.match(text, /Verdict: needs-attention/);
  assert.match(text, /- \[medium\] Unhandled division by zero in div\(\) \(calc\.py:4-5\)/);
  assert.doesNotMatch(text, /Warning: review output/);
});
