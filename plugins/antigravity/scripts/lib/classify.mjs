// SPDX-License-Identifier: MIT
//
// Run status classifier (design "Run status", ledger E8, E14, E24, E25).
// Pure: reads only the RunModel built by agy.mjs plus the worker's own records.
//
// Rule order, first match wins:
//
//   worker stop record? ──yes──► reason stop | session-end ─────────────► 1 cancelled
//          │                     reason timeout ─────────────────────────► 2 timed-out
//          no
//          ▼
//   finished_reason print_timeout (or agy's stderr print-timeout line) ──► 2 timed-out
//          │ no
//          ▼
//   worker abort before the prompt, no result event, non-zero exit,
//   killed by a signal, status != SUCCESS, finished_reason error|interrupted,
//   read-only breach (guard.compareFingerprints: agy wrote or ran a command)
//                                                          ──any──────────► 3 failed
//          │ none
//          ▼
//   empty response AND at least one denial (any run kind) ───────────────► 4 blocked
//          │ no
//          ▼
//   a denial that counts ──────────────────────────────────────────────► 5 partial
//     review/critique/import: denials of command, url, mcp, write go to
//       policyBlocked and do not count (E14 narrowed by E25); read/other count
//     delegate (read-only or write): every denial counts
//          │ none
//          ▼
//   ──────────────────────────────────────────────────────────────────────► 6 completed
//
// Denials are collected for every status so the result can always list them.
// `denials` holds the denials that count toward the status; `policyBlocked`
// holds the expected read-only policy denials of review/critique/import runs.
// The two lists are disjoint. Rule 4 looks at both.
// A read-only breach is a rule 3 failure; when rules 1-2 decide first, the
// breach reasons are still added to their reasons.

/** @typedef {'read'|'write'|'command'|'url'|'mcp'|'other'} StepKind */
/** @typedef {{ source: 'step'|'denied_actions'|'stderr', action: StepKind, target: string|null, message: string|null }} Denial */

const STEP_KINDS = new Set(["read", "write", "command", "url", "mcp", "other"]);

// Actions the read-only profile denies on purpose (E14/E25).
const READ_ONLY_POLICY_ACTIONS = new Set(["command", "url", "mcp", "write"]);

// Run kinds whose expected policy denials do not count (E25).
const POLICY_EXEMPT_KINDS = new Set(["review", "critique", "import"]);

export const BREACH_REASON = "read-only breach: agy changed files during a read-only run";

/**
 * Map an agy permission action name (or a StepKind) to a StepKind.
 * @param {string|null|undefined} action
 * @returns {StepKind}
 */
export function actionKind(action) {
  const a = String(action ?? "").trim().toLowerCase();
  switch (a) {
    case "write_file":
      return "write";
    case "read_file":
      return "read";
    case "command":
    case "unsandboxed":
      return "command";
    case "read_url":
    case "execute_url":
      return "url";
    case "mcp":
      return "mcp";
    default:
      return STEP_KINDS.has(a) ? /** @type {StepKind} */ (a) : "other";
  }
}

function stepTarget(step) {
  if (step.denial && step.denial.target != null) return step.denial.target;
  return step.path ?? step.command ?? step.url ?? null;
}

/**
 * Collect every denial in the run model without double counting.
 * A `denied_actions` entry consumes one denied step of the same action; it is
 * listed only when no unconsumed denied step covers it.
 * @param {object|null} model RunModel
 * @returns {Denial[]}
 */
export function collectDenials(model) {
  if (!model) return [];
  /** @type {Denial[]} */
  const out = [];
  const steps = Array.isArray(model.steps) ? model.steps : [];
  const unconsumed = new Map(); // action -> count of denied steps not yet matched

  for (const step of steps) {
    if (!step || !step.denied) continue;
    const action = step.denial ? actionKind(step.denial.action) : actionKind(step.kind);
    out.push({
      source: "step",
      action,
      target: stepTarget(step),
      message: (step.denial && step.denial.message) || step.error || null,
    });
    unconsumed.set(action, (unconsumed.get(action) ?? 0) + 1);
  }

  const deniedActions = Array.isArray(model.deniedActions) ? model.deniedActions : [];
  for (const entry of deniedActions) {
    if (!entry) continue;
    const action = actionKind(entry.action);
    const left = unconsumed.get(action) ?? 0;
    if (left > 0) {
      unconsumed.set(action, left - 1);
      continue;
    }
    const name = entry.displayName ? ` (${entry.displayName})` : "";
    out.push({
      source: "denied_actions",
      action,
      target: null,
      message: `agy denied a ${String(entry.action ?? "unknown")} action${name}`,
    });
  }

  // agy's stderr notice for an auto-denied permission with no output (spike P6).
  // Only used when nothing else recorded the denial, so it is never counted twice.
  const stderr = model.stderr ?? {};
  if (stderr.noOutputDenied && out.length === 0) {
    const lines = Array.isArray(stderr.errorLines) ? stderr.errorLines : [];
    const line = lines.find((l) => /permission/i.test(l)) ?? null;
    const m = line && /required the "([^"]+)" permission/.exec(line);
    out.push({
      source: "stderr",
      action: m ? actionKind(m[1]) : "other",
      target: null,
      message: line ?? "agy reported that a permission was auto-denied and produced no output",
    });
  }

  return out;
}

function unknownEventsWarning(model) {
  const u = model && model.unknownEvents;
  if (!u) return null;
  const types = Array.isArray(u.types) ? u.types : [];
  const n = types.length || Number(u.count) || 0;
  if (n <= 0) return null;
  const list = types.length ? `: ${types.join(", ")}` : "";
  return `agy sent ${n} event types this plugin does not know${list}`;
}

function failureReasons(model, abort, exit) {
  const reasons = [];
  if (abort) {
    reasons.push(`the worker stopped before sending the prompt (${abort.code}): ${abort.message}`);
  }
  if (!model) {
    if (!abort) reasons.push("no agy output was recorded");
    return reasons;
  }
  const result = model.result;
  if (!result) {
    if (!abort) reasons.push("agy ended without a result event");
  } else {
    if (result.status !== "SUCCESS") {
      const err = result.error ? `: ${result.error}` : "";
      reasons.push(`agy reported status ${result.status}${err}`);
    }
    if (result.finishedReason === "error" || result.finishedReason === "interrupted") {
      reasons.push(`agy finished with reason ${result.finishedReason}`);
    }
  }
  if (exit && exit.signal) {
    reasons.push(`agy was killed by signal ${exit.signal}`);
  } else if (exit && exit.code != null && exit.code !== 0) {
    reasons.push(`agy exited with code ${exit.code}`);
  }
  return reasons;
}

/**
 * Classify a finished run.
 * @param {{ model: object|null, kind: 'review'|'critique'|'import'|'delegate', write: boolean,
 *           stop: { reason: 'stop'|'session-end'|'timeout' }|null,
 *           abort: { code: string, message: string }|null,
 *           exit: { code: number|null, signal: string|null }|null,
 *           breach?: { reasons: string[] }|null }} input
 *   `breach`: the read-only guard found a breach (compareFingerprints `breachReasons`); null otherwise.
 * @returns {{ status: 'cancelled'|'timed-out'|'failed'|'blocked'|'partial'|'completed',
 *             reasons: string[], denials: Denial[], policyBlocked: Denial[], warnings: string[] }}
 */
export function classify({ model = null, kind, write = false, stop = null, abort = null, exit = null, breach = null } = {}) {
  const warnings = [];
  const unknown = unknownEventsWarning(model);
  if (unknown) warnings.push(unknown);
  if (model && model.parseErrors > 0) {
    warnings.push(`${model.parseErrors} lines of agy output could not be parsed`);
  }

  const all = collectDenials(model);
  const exempt = !write && POLICY_EXEMPT_KINDS.has(kind);
  const denials = [];
  const policyBlocked = [];
  for (const d of all) {
    if (exempt && READ_ONLY_POLICY_ACTIONS.has(d.action)) policyBlocked.push(d);
    else denials.push(d);
  }
  const breachReasons = breach ? [BREACH_REASON, ...(Array.isArray(breach.reasons) ? breach.reasons : [])] : [];
  const done = (status, reasons) => ({ status, reasons, denials, policyBlocked, warnings });
  // rules 1-2 decide first, but a breach is always listed
  const early = (status, reason) => done(status, [reason, ...breachReasons]);

  // Rules 1-2: the worker's own stop record decides first.
  if (stop) {
    if (stop.reason === "timeout") return early("timed-out", "the wall-clock limit expired and the worker stopped agy");
    if (stop.reason === "session-end") return early("cancelled", "the Claude Code session ended");
    if (stop.reason === "stop") return early("cancelled", "stopped with the stop command");
    return early("cancelled", `stopped by the worker (${String(stop.reason)})`);
  }
  const result = model ? model.result : null;
  if (result && result.finishedReason === "print_timeout") {
    return early("timed-out", "agy's print timeout fired (finished_reason print_timeout)");
  }
  if (model && model.stderr && model.stderr.printTimeout) {
    return early("timed-out", "agy reported a print timeout on stderr");
  }

  // Rule 3: failed (agy failures first, then a read-only breach).
  const failed = [...failureReasons(model, abort, exit), ...breachReasons];
  if (failed.length) return done("failed", failed);

  // Rule 4: blocked, every run kind.
  const response = typeof model.response === "string" ? model.response : "";
  if (response.trim() === "" && all.length > 0) {
    return done("blocked", [`agy returned no response and ${all.length} action(s) were denied`]);
  }

  // Rule 5: partial.
  if (denials.length > 0) {
    return done("partial", [`${denials.length} action(s) were denied`]);
  }

  // Rule 6.
  return done("completed", []);
}
