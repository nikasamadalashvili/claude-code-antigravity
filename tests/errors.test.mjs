import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  ERROR_TABLE,
  createBridgeError,
  deserializeError,
  serializeError
} from "../plugins/antigravity/scripts/lib/errors.mjs";
import { REPO_ROOT } from "./helpers.mjs";

/** The rows of the error table in docs/contracts.md Section 3.7. */
function contractRows() {
  const text = fs.readFileSync(path.join(REPO_ROOT, "docs", "contracts.md"), "utf8");
  const section = text.slice(text.indexOf("### 3.7 Errors"), text.indexOf("**Failed start.**"));
  return section
    .split("\n")
    .filter((line) => /^\| `[A-Z_]+` \|/.test(line))
    .map((line) => {
      const cells = line.split(" | ").map((cell) => cell.replace(/^\| /, "").trim());
      return { code: cells[0].replaceAll("`", ""), retryable: cells[2], action: cells[3] };
    });
}

test("ERROR_TABLE has exactly the codes, retryable values and actions of the contract", () => {
  const rows = contractRows();
  assert.equal(rows.length, 26);
  assert.deepEqual(Object.keys(ERROR_TABLE).sort(), rows.map((row) => row.code).sort());
  for (const { code, retryable, action } of rows) {
    const entry = ERROR_TABLE[code];
    if (code === "DAEMON_VERSION_MISMATCH") {
      assert.equal(entry.retryable, false);
      assert.equal(entry.action, "Update this copy of the bridge to `details.daemon_version` or newer.");
      continue;
    }
    assert.equal(String(entry.retryable), retryable, code);
    assert.equal(entry.action, action.replace(/ \*\(.*\)\*$/, ""), code);
  }
});

test("DAEMON_UNAVAILABLE warns that the call may have been accepted", () => {
  assert.equal(
    ERROR_TABLE.DAEMON_UNAVAILABLE.action,
    "The call may have been accepted. Call `status` and look for the session before you send the prompt again. If `status` fails too, run `agy-bridge doctor` and stop the process in `details.pid`."
  );
});

test("ERROR_TABLE cannot be changed", () => {
  assert.throws(() => {
    ERROR_TABLE.ACP_ERROR = { retryable: true, action: "x" };
  }, TypeError);
  assert.throws(() => {
    ERROR_TABLE.ACP_ERROR.retryable = true;
  }, TypeError);
});

test("createBridgeError fills retryable and action from the table", () => {
  const error = createBridgeError("WRITE_LEASE_CONFLICT", "held", { checkout_root: "/repo" });
  assert.ok(error instanceof Error);
  assert.equal(error.code, "WRITE_LEASE_CONFLICT");
  assert.equal(error.message, "held");
  assert.deepEqual(error.details, { checkout_root: "/repo" });
  assert.equal(error.retryable, true);
  assert.equal(error.action, ERROR_TABLE.WRITE_LEASE_CONFLICT.action);
  assert.deepEqual(createBridgeError("ACP_ERROR", "x").details, {});
});

test("createBridgeError takes retryable and action from overrides, each on its own", () => {
  const both = createBridgeError("DAEMON_VERSION_MISMATCH", "m", {}, { retryable: true, action: "Wait." });
  assert.equal(both.retryable, true);
  assert.equal(both.action, "Wait.");
  const onlyAction = createBridgeError("INVALID_STATE", "m", {}, { action: "Start a new session." });
  assert.equal(onlyAction.retryable, false);
  assert.equal(onlyAction.action, "Start a new session.");
});

test("createBridgeError keeps an internal code and gives it the defaults of ACP_ERROR", () => {
  const error = createBridgeError("ACP_TIMEOUT", "session/new timed out", { method: "session/new" });
  assert.equal(error.code, "ACP_TIMEOUT");
  assert.equal(error.retryable, ERROR_TABLE.ACP_ERROR.retryable);
  assert.equal(error.action, ERROR_TABLE.ACP_ERROR.action);
});

test("serializeError returns the five wire fields", () => {
  const error = createBridgeError("SESSION_NOT_FOUND", "no such session", { session_id: "s1" });
  assert.deepEqual(serializeError(error), {
    code: "SESSION_NOT_FOUND",
    message: "no such session",
    details: { session_id: "s1" },
    retryable: false,
    action: ERROR_TABLE.SESSION_NOT_FOUND.action
  });
});

test("serializeError adds session_id only when it is given, and does not change the error", () => {
  const error = createBridgeError("QUOTA_EXHAUSTED", "empty", { group: "Gemini Models" });
  assert.deepEqual(serializeError(error, { sessionId: "s1" }).details, { group: "Gemini Models", session_id: "s1" });
  assert.deepEqual(serializeError(error).details, { group: "Gemini Models" });
  assert.deepEqual(error.details, { group: "Gemini Models" });
});

test("serializeError turns an unknown code into ACP_ERROR with the code as cause", () => {
  const error = createBridgeError("ACP_TIMEOUT", "session/new timed out", { method: "session/new", timeout_ms: 10 });
  assert.deepEqual(serializeError(error), {
    code: "ACP_ERROR",
    message: "session/new timed out",
    details: { method: "session/new", timeout_ms: 10, cause: "ACP_TIMEOUT" },
    retryable: false,
    action: ERROR_TABLE.ACP_ERROR.action
  });
  const inherited = Object.assign(new Error("x"), { code: "constructor" });
  assert.equal(serializeError(inherited).code, "ACP_ERROR");
  assert.equal(serializeError(inherited).details.cause, "constructor");
});

test("serializeError uses the text as cause when there is no code", () => {
  assert.deepEqual(serializeError(new TypeError("x is not a function")).details, { cause: "x is not a function" });
  assert.equal(serializeError("plain text").message, "plain text");
  assert.equal(serializeError("plain text").details.cause, "plain text");
  assert.equal(serializeError(undefined).code, "ACP_ERROR");
  assert.equal(serializeError(null).code, "ACP_ERROR");
});

test("serializeError fills retryable and action for an error made without createBridgeError", () => {
  const error = Object.assign(new Error("stopping"), { code: "DAEMON_STOPPING" });
  const wire = serializeError(error);
  assert.equal(wire.retryable, true);
  assert.equal(wire.action, ERROR_TABLE.DAEMON_STOPPING.action);
  assert.deepEqual(wire.details, {});
});

test("serializeError cuts the message and every string in details to 2,000 characters", () => {
  const long = "x".repeat(5_000);
  const wire = serializeError(
    createBridgeError("ACP_ERROR", long, { rpc_data: { lines: [long, "short"] }, rpc_code: -32000, flag: true, none: null })
  );
  assert.equal(wire.message.length, 2_000);
  assert.equal(wire.details.rpc_data.lines[0].length, 2_000);
  assert.equal(wire.details.rpc_data.lines[1], "short");
  assert.equal(wire.details.rpc_code, -32000);
  assert.equal(wire.details.flag, true);
  assert.equal(wire.details.none, null);
});

test("serializeError does not split a character when it cuts", () => {
  const wire = serializeError(createBridgeError("ACP_ERROR", `${"x".repeat(1_999)}\u{1F600}tail`));
  assert.equal(wire.message, "x".repeat(1_999));
});

test("deserializeError keeps what the daemon sent", () => {
  const wire = {
    code: "INVALID_STATE",
    message: "closed",
    details: { session_id: "s1", status: "closed" },
    retryable: true,
    action: "Start a new session."
  };
  const error = deserializeError(wire);
  assert.ok(error instanceof Error);
  assert.deepEqual(
    { code: error.code, message: error.message, details: error.details, retryable: error.retryable, action: error.action },
    wire
  );
  assert.deepEqual(serializeError(error), wire);
});

test("deserializeError fills in what an older daemon left out", () => {
  const error = deserializeError({ code: "SESSION_NOT_FOUND", message: "no" });
  assert.deepEqual(error.details, {});
  assert.equal(error.retryable, false);
  assert.equal(error.action, ERROR_TABLE.SESSION_NOT_FOUND.action);
});
