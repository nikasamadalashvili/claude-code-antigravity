import assert from "node:assert/strict";
import test from "node:test";

import { MAX_RESULT_BYTES, fitResult } from "../plugins/antigravity/scripts/lib/results.mjs";

const sizeOf = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

const event = (seq, size = 100) => ({
  seq,
  ts: "2026-12-11T02:00:00.000Z",
  type: "tool_update",
  data: { output: "x".repeat(size) }
});
const events = (count, size) => Array.from({ length: count }, (_, i) => event(i + 1, size));

function turnResponse(overrides = {}) {
  return {
    session_id: "0b6f0f0e-6a55-4c4e-9d6b-0f3c5f0c7b11",
    status: "idle",
    response_text: "Done.",
    pending_requests: [],
    cursor: 14,
    events: [],
    truncated: false,
    events_path: "/state/sessions/0b6f0f0e/events.ndjson",
    ...overrides
  };
}

function permission(overrides = {}) {
  return { request_id: "1", kind: "permission", title: "npm test", command: "npm test", raw_input: {}, ...overrides };
}

test("the limit is 45,000 bytes", () => {
  assert.equal(MAX_RESULT_BYTES, 45_000);
});

test("a result that fits is returned as it is", () => {
  const result = turnResponse({ events: events(3) });
  assert.equal(fitResult(result), result);
  assert.equal(result.truncated, false);
  assert.equal(fitResult(result, sizeOf(result)), result, "exactly the limit still fits");
});

test("a result of a 2 MB turn is at most 45,000 bytes and keeps the end of the answer", () => {
  const answer = `START${"a".repeat(1_000_000)}THE END`;
  const result = turnResponse({
    status: "waiting_permission",
    response_text: answer,
    events: events(2_000, 500),
    pending_requests: [permission()]
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.ok(sizeOf(fitted) > 44_900, "no more is cut than needed");
  assert.equal(fitted.truncated, true);
  assert.equal(fitted.events_path, result.events_path);
  assert.equal(fitted.status, "waiting_permission");
  assert.deepEqual(fitted.pending_requests, [permission()]);
  assert.deepEqual(fitted.events, []);
  assert.ok(answer.endsWith(fitted.response_text));
  assert.ok(fitted.response_text.endsWith("THE END"));
});

test("events are dropped first, from the oldest on and only as many as needed", () => {
  const result = turnResponse({
    response_text: "y".repeat(10_000),
    events: events(400),
    pending_requests: [permission({ command: "z".repeat(3_000) })]
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.truncated, true);
  assert.equal(fitted.response_text, result.response_text);
  assert.deepEqual(fitted.pending_requests, result.pending_requests);
  assert.ok(fitted.events.length > 0);
  assert.equal(fitted.events.at(-1).seq, 400, "the newest event stays");
  assert.deepEqual(fitted.events, result.events.slice(-fitted.events.length));
  const oneMore = { ...fitted, events: result.events.slice(-fitted.events.length - 1) };
  assert.ok(sizeOf(oneMore) > 45_000, "one more event would not fit");
});

test("strings in pending_requests are cut to 2,000 characters before the answer is touched", () => {
  const long = "c".repeat(50_000);
  const result = turnResponse({
    response_text: "y".repeat(20_000),
    events: events(5),
    pending_requests: [
      permission({ command: long, raw_input: { CommandLine: long, nested: [{ text: long }] }, received_at: "now" })
    ]
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.deepEqual(fitted.events, []);
  assert.equal(fitted.response_text, result.response_text);
  const [request] = fitted.pending_requests;
  for (const text of [request.command, request.raw_input.CommandLine, request.raw_input.nested[0].text]) {
    assert.equal(text.length, 2_000);
    const [, kept, cut] = /^(c+)… \[(\d+) characters cut\]$/.exec(text);
    assert.equal(kept.length + Number(cut), 50_000);
  }
  assert.equal(request.request_id, "1");
  assert.equal(request.received_at, "now");
});

test("a string in pending_requests is never cut in the middle of a character", () => {
  for (const start of ["", "a"]) {
    const command = start + "\u{1F600}".repeat(30_000);
    const fitted = fitResult(turnResponse({ pending_requests: [permission({ command })] }));
    const [, kept, cut] = /^(.*)… \[(\d+) characters cut\]$/u.exec(fitted.pending_requests[0].command);
    assert.ok(kept.isWellFormed(), start);
    assert.ok(command.startsWith(kept));
    assert.equal(kept.length + Number(cut), command.length);
  }
});

test("strings in pending_requests are cut to 200 characters when 2,000 is not enough", () => {
  const long = "c".repeat(5_000);
  const result = turnResponse({
    response_text: "y".repeat(20_000),
    pending_requests: Array.from({ length: 30 }, (_, i) => permission({ request_id: String(i), command: long }))
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.response_text, result.response_text);
  assert.equal(fitted.pending_requests.length, 30);
  const [, kept, cut] = /^(c+)… \[(\d+) characters cut\]$/.exec(fitted.pending_requests[0].command);
  assert.equal(fitted.pending_requests[0].command.length, 200);
  assert.equal(kept.length + Number(cut), 5_000, "the count is about the original string");
});

test("one denied 60 KB command ends under the limit and leaves the answer whole", () => {
  const command = `cat > big.txt <<'END'\n${"h".repeat(60_000)}\nEND`;
  const result = turnResponse({
    status: "denied_turn_ended",
    denied_actions: [{ request_id: "1", tool_call_id: "call_1", tool_name: "run_command", title: command, command, path: null }]
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.response_text, "Done.");
  const [denied] = fitted.denied_actions;
  assert.equal(denied.request_id, "1");
  assert.equal(denied.tool_name, "run_command");
  assert.match(denied.command, /^cat > big\.txt .* \[\d+ characters cut\]$/s);
  assert.equal(denied.command.length, 2_000);
});

test("35 open write_file requests end under the limit and can all still be answered", () => {
  const content = "n".repeat(9_000);
  const requests = Array.from({ length: 35 }, (_, i) => ({
    request_id: `g2-${i}`,
    kind: "permission",
    tool_call_id: `call_${i}`,
    tool_name: "write_file",
    tool_kind: "edit",
    title: `Write /repo/${"p".repeat(250)}/${i}.txt`,
    description: content,
    command: null,
    cwd: null,
    path: `/repo/${"p".repeat(250)}/${i}.txt`,
    raw_input: { TargetFile: `/repo/${"p".repeat(250)}/${i}.txt`, Content: content, Reason: content },
    locations: [{ path: `/repo/${"p".repeat(250)}/${i}.txt` }],
    diff_content: [{ path: `/repo/${"p".repeat(250)}/${i}.txt`, newText: content }],
    options: [
      { option_id: "allow", name: "Allow", kind: "allow_once" },
      { option_id: "deny", name: "Deny", kind: "reject_once" }
    ],
    raw_payload: null,
    received_at: "2026-12-11T02:00:00.000Z"
  }));
  const result = turnResponse({ status: "waiting_permission", pending_requests: requests });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.response_text, "Done.");
  assert.equal("pending_total" in fitted, false);
  assert.deepEqual(
    fitted.pending_requests.map((request) => [request.request_id, request.tool_call_id, request.options]),
    requests.map((request) => [request.request_id, request.tool_call_id, request.options])
  );
  assert.ok(fitted.pending_requests.some((request) => request.raw_input === null), "the largest fields went first");
  assert.ok(fitted.pending_requests.some((request) => request.locations !== null), "no more than needed");
});

test("one unknown request with 8,000 short strings ends under the limit", () => {
  const request = permission({ raw_payload: { parts: Array.from({ length: 8_000 }, (_, i) => `part-${i}`) } });
  const fitted = fitResult(turnResponse({ status: "waiting_permission", pending_requests: [request] }));
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.deepEqual(fitted.pending_requests, [{ ...request, raw_payload: null }]);
  assert.equal(fitted.response_text, "Done.");
});

test("the values that a reply must send back are never shortened", () => {
  const id = (name) => `${name}-${"i".repeat(300)}`;
  const question = {
    request_id: id("request"),
    kind: "question",
    tool_call_id: id("call"),
    message: "m".repeat(60_000),
    questions: [
      {
        id: id("q"),
        prompt: "p".repeat(5_000),
        other_field: id("other"),
        options: [{ option_id: id("option"), label: "l".repeat(5_000) }]
      }
    ]
  };
  const result = turnResponse({ response_text: "y".repeat(44_000), pending_requests: [question] });
  const [cut] = fitResult(result).pending_requests;
  assert.equal(cut.request_id, question.request_id);
  assert.equal(cut.tool_call_id, question.tool_call_id);
  assert.equal(cut.questions[0].id, question.questions[0].id);
  assert.equal(cut.questions[0].other_field, question.questions[0].other_field);
  assert.equal(cut.questions[0].options[0].option_id, question.questions[0].options[0].option_id);
  for (const text of [cut.message, cut.questions[0].prompt, cut.questions[0].options[0].label]) {
    assert.equal(text.length, 200);
  }
});

test("long commands are shortened in every list that has them", () => {
  const command = "c".repeat(20_000);
  const result = turnResponse({
    background_commands: [{ pid: 1, command, started_at: "now" }],
    stopped_commands: [{ pid: 2, command, started_at: "now" }],
    session_allows: [{ command, cwd: null }]
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  for (const list of ["background_commands", "stopped_commands", "session_allows"]) {
    assert.equal(fitted[list][0].command.length, 2_000, list);
  }
  assert.equal(fitted.response_text, "Done.");
});

test("when the requests alone are too large, the first ones stay and pending_total counts all", () => {
  const requests = Array.from({ length: 400 }, (_, i) => permission({ request_id: String(i), title: "t".repeat(300) }));
  const denied = Array.from({ length: 50 }, (_, i) => ({ request_id: `d${i}`, command: "c" }));
  const result = turnResponse({ response_text: "y".repeat(1_000), pending_requests: requests, denied_actions: denied });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.response_text, "");
  assert.deepEqual(fitted.denied_actions, []);
  assert.equal(fitted.pending_total, 400);
  assert.ok(fitted.pending_requests.length > 50);
  assert.deepEqual(
    fitted.pending_requests.map((request) => request.request_id),
    requests.slice(0, fitted.pending_requests.length).map((request) => request.request_id)
  );
});

test("denied actions lose entries from the end before any request does", () => {
  const denied = Array.from({ length: 400 }, (_, i) => ({ request_id: `d${i}`, command: "c".repeat(150) }));
  const fitted = fitResult(turnResponse({ pending_requests: [permission()], denied_actions: denied }));
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.ok(fitted.denied_actions.length > 100);
  assert.deepEqual(fitted.denied_actions, denied.slice(0, fitted.denied_actions.length));
  assert.deepEqual(fitted.pending_requests, [permission()]);
  assert.equal("pending_total" in fitted, false);
});

const bigQuestion = (overrides = {}) => ({
  request_id: "g2-7",
  kind: "question",
  tool_call_id: "call_7",
  message: "m".repeat(3_000),
  questions: [
    {
      id: "q1",
      prompt: "Which one?",
      options: Array.from({ length: 800 }, (_, i) => ({ option_id: String(i), label: `${i} ${"l".repeat(60)}` }))
    }
  ],
  ...overrides
});

test("a long list of saved approvals never pushes out the answer, a denial or an open request", () => {
  const allows = Array.from({ length: 300 }, (_, i) => ({ command: `${i} ${"c".repeat(190)}`, cwd: null }));
  const commands = [{ pid: 1, command: "npm run dev", started_at: "now" }];
  const requests = ["1", "2", "3"].map((request_id) => permission({ request_id }));
  const turn = turnResponse({
    response_text: "y".repeat(5_000),
    denied_actions: [{ request_id: "0", command: "rm x" }],
    pending_requests: requests,
    session_allows: allows,
    background_commands: commands,
    stopped_commands: commands
  });
  const fitted = fitResult({ daemon: { pid: 1 }, session: turn });
  const { session } = fitted;
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.ok(session.session_allows.length > 100, "only as many as needed");
  assert.deepEqual(session.session_allows, allows.slice(-session.session_allows.length), "the oldest go first");
  assert.deepEqual({ ...session, session_allows: allows }, { ...turn, truncated: true }, "nothing else is cut");
});

test("every list of commands can be dropped when it has to be", () => {
  const many = (name) => Array.from({ length: 300 }, (_, i) => ({ pid: i, command: `${name} ${"c".repeat(190)}` }));
  const result = turnResponse({
    response_text: "y".repeat(5_000),
    session_allows: many("allow"),
    background_commands: many("background"),
    stopped_commands: many("stopped")
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.deepEqual(fitted.session_allows, []);
  assert.deepEqual(fitted.background_commands, []);
  assert.ok(fitted.stopped_commands.length > 100);
  assert.deepEqual(fitted.stopped_commands, result.stopped_commands.slice(-fitted.stopped_commands.length));
  assert.equal(fitted.response_text, result.response_text);
});

test("a request that does not fit by itself is replaced, so that it can still be declined", () => {
  const commands = [{ pid: 1, command: "npm run dev", started_at: "now" }];
  const result = turnResponse({
    status: "waiting_question",
    response_text: "y".repeat(20_000),
    denied_actions: [{ request_id: "0", command: "rm x" }],
    pending_requests: [bigQuestion()],
    background_commands: commands
  });
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.truncated, true);
  assert.equal(fitted.pending_total, 1);
  const [{ message, ...rest }] = fitted.pending_requests;
  assert.deepEqual(rest, { request_id: "g2-7", kind: "question", too_large: true });
  assert.equal(message.length, 2_000);
  assert.match(message, /^m+… \[\d+ characters cut\]$/);
  assert.deepEqual(
    { ...fitted, pending_requests: result.pending_requests },
    { ...result, truncated: true, pending_total: 1 },
    "nothing else is cut"
  );
});

test("the message of a replaced request keeps its 2,000 characters and the right count", () => {
  const fitted = fitResult(
    turnResponse({
      pending_requests: [bigQuestion({ message: "m".repeat(60_000) })],
      denied_actions: Array.from({ length: 30 }, (_, i) => ({ request_id: `d${i}`, command: "c".repeat(9_000) }))
    })
  );
  assert.ok(sizeOf(fitted) <= 45_000);
  const [{ message }] = fitted.pending_requests;
  const [, kept, cut] = /^(m+)… \[(\d+) characters cut\]$/.exec(message);
  assert.equal(message.length, 2_000);
  assert.equal(kept.length + Number(cut), 60_000);
});

test("long warnings and the strings of error are cut to 2,000 characters, in a status result at both levels", () => {
  const long = (name) => `${name}: ${"w".repeat(30_000)}`;
  const error = { code: "ACP_ERROR", message: long("message"), details: { cause: long("cause") }, retryable: false, action: "Read." };
  const check = (fitted, turn) => {
    assert.ok(sizeOf(fitted) <= 45_000);
    assert.equal(turn.response_text, "Done.");
    assert.equal(turn.warnings.length, 2);
    assert.match(turn.warnings[0], /^quota_unknown: w+… \[\d+ characters cut\]$/);
    assert.equal(turn.warnings[1], "short");
    for (const text of [turn.warnings[0], turn.error.message, turn.error.details.cause]) assert.equal(text.length, 2_000);
    assert.deepEqual({ ...turn.error, message: "", details: {} }, { ...error, message: "", details: {} });
  };
  const turn = turnResponse({ warnings: [long("quota_unknown"), "short"], error });
  const run = fitResult(turn);
  check(run, run);
  const status = fitResult({ session: turn, warnings: [long("capabilities_unknown")] });
  check(status, status.session);
  assert.equal(status.warnings[0].length, 2_000);
});

test("only the request that does not fit is replaced", () => {
  const after = turnResponse({ pending_requests: [bigQuestion({ message: "Pick" }), permission({ request_id: "8" })] });
  const fitted = fitResult(after);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.pending_total, 2);
  assert.deepEqual(fitted.pending_requests, [
    { request_id: "g2-7", kind: "question", message: "Pick", too_large: true },
    permission({ request_id: "8" })
  ]);

  const before = fitResult(turnResponse({ pending_requests: [permission(), bigQuestion()] }));
  assert.equal(before.pending_total, 2);
  assert.deepEqual(before.pending_requests, [permission()]);
});

test("a permission that does not fit is named by its title", () => {
  const options = Array.from({ length: 900 }, (_, i) => ({ option_id: `o${i}`, name: "n".repeat(60), kind: "allow_once" }));
  const fitted = fitResult(turnResponse({ pending_requests: [permission({ options })] }));
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.deepEqual(fitted.pending_requests, [
    { request_id: "1", kind: "permission", message: "npm test", too_large: true }
  ]);
});

test("many skills do not make a request too large", () => {
  const skills = Array.from({ length: 500 }, (_, i) => ({ name: `skill-${i}`, description: "d".repeat(200) }));
  const fitted = fitResult({ session: turnResponse({ pending_requests: [permission()] }), matching_skills: skills });
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.deepEqual(fitted.session.pending_requests, [permission()]);
  assert.ok(fitted.matching_skills.length > 100);
});

test("the answer is cut to the size of its JSON form, without splitting a character", () => {
  for (const unit of ["\u{1F600}", "é", "\"\\\n", "\u0001", "a\u{1F600}"]) {
    const answer = unit.repeat(60_000);
    const fitted = fitResult(turnResponse({ response_text: answer }));
    assert.ok(sizeOf(fitted) <= 45_000, JSON.stringify(unit));
    assert.ok(sizeOf(fitted) > 44_980, JSON.stringify(unit));
    assert.ok(answer.endsWith(fitted.response_text));
    assert.ok(fitted.response_text.isWellFormed(), JSON.stringify(unit));
  }
});

test("fitResult never changes its argument", () => {
  const result = turnResponse({
    response_text: "y".repeat(100_000),
    events: events(100),
    pending_requests: [permission({ raw_input: { CommandLine: "c".repeat(9_000) } })]
  });
  const before = structuredClone(result);
  fitResult(result);
  assert.deepEqual(result, before);
});

test("a status result is cut inside session", () => {
  const result = {
    daemon: { pid: 1 },
    session: turnResponse({ response_text: `${"y".repeat(60_000)}END`, events: events(300) }),
    sessions: null,
    matching_skills: [{ name: "a", description: "b" }]
  };
  const fitted = fitResult(result);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.truncated, true);
  assert.equal(fitted.session.truncated, true);
  assert.deepEqual(fitted.session.events, []);
  assert.ok(fitted.session.response_text.endsWith("END"));
  assert.deepEqual(fitted.matching_skills, result.matching_skills);
  assert.equal(result.session.truncated, false);
});

test("matching_skills loses entries from its end when a status result is still too large", () => {
  const skills = Array.from({ length: 500 }, (_, i) => ({ name: `skill-${i}`, description: "d".repeat(200) }));
  const withoutSession = { daemon: { pid: 1 }, session: null, sessions: [], matching_skills: skills };
  const fitted = fitResult(withoutSession);
  assert.ok(sizeOf(fitted) <= 45_000);
  assert.equal(fitted.truncated, true);
  assert.equal(fitted.session, null);
  assert.ok(fitted.matching_skills.length > 100);
  assert.deepEqual(fitted.matching_skills, skills.slice(0, fitted.matching_skills.length));
  assert.ok(sizeOf({ ...fitted, matching_skills: skills.slice(0, fitted.matching_skills.length + 1) }) > 45_000);

  const withSession = { ...withoutSession, session: turnResponse({ response_text: "y".repeat(1_000) }) };
  const both = fitResult(withSession);
  assert.ok(sizeOf(both) <= 45_000);
  assert.equal(both.session.response_text, "", "the session is cut before the skills");
  assert.ok(both.matching_skills.length > 100);
});
