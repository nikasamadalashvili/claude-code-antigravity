// SPDX-License-Identifier: MIT
//
// Text output for the bridge. Every command also has --json.

const SEVERITY = { critical: 0, high: 1, medium: 2, low: 3 };

const STATUS_LABEL = {
  completed: "completed",
  partial: "PARTIAL: agy finished, but some actions were denied",
  blocked: "BLOCKED: agy produced no answer because actions were denied",
  failed: "FAILED",
  "timed-out": "TIMED OUT",
  cancelled: "cancelled",
  queued: "queued",
  running: "running"
};

const KIND_LABEL = { review: "review", critique: "critique", delegate: "delegate", import: "import" };

export function kindLabel(record) {
  if (record.kind === "delegate") return record.write ? "delegate (write)" : "delegate (read-only)";
  return KIND_LABEL[record.kind] ?? record.kind;
}

export function stopCommand(bridgePath, runId) {
  return `node "${bridgePath}" stop ${runId}`;
}

/** E18: the first line of every run-starting command. */
export function renderStartLine(bridgePath, runId) {
  return `Run ${runId} started. Stop it with: ${stopCommand(bridgePath, runId)}`;
}

function formatTokens(usage) {
  if (!usage) return "unknown";
  return `${usage.totalTokens.toLocaleString("en-US")} total (${usage.inputTokens.toLocaleString("en-US")} in, ${usage.outputTokens.toLocaleString("en-US")} out)`;
}

function durationText(record) {
  const start = Date.parse(record.startedAt ?? record.createdAt);
  const end = record.finishedAt ? Date.parse(record.finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

function denialLine(denial) {
  const target = denial.target ? ` ${denial.target}` : "";
  return `- ${denial.action}${target}${denial.message ? `: ${denial.message.split("\n")[0]}` : ""}`;
}

/** Parse agy's structured review answer (print mode passes --json-schema). */
const isReview = (data) => Boolean(data) && typeof data === "object" && Array.isArray(data.findings) && typeof data.verdict === "string";

/** Top-level JSON objects in a text, in order (string-aware brace matching). */
function jsonObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = depth > 0;
    else if (c === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (c === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) out.push(text.slice(start, i + 1));
    }
  }
  return out;
}

/**
 * agy's review answer. With --json-schema, agy returns the schema object in
 * result.structured_output (measured, 1.5.25); the streamed text may hold the
 * same JSON once or twice, possibly fenced.
 */
export function parseReview(response, structuredOutput = null) {
  if (isReview(structuredOutput)) return { ok: true, data: structuredOutput };
  const text = String(response ?? "").trim();
  if (!text) return { ok: false, error: "empty response" };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = [fenced?.[1], text, ...jsonObjects(text)].filter(Boolean);
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const data = JSON.parse(candidate);
      if (isReview(data)) return { ok: true, data };
      lastError = "review output did not match the schema";
    } catch (error) {
      lastError ??= `review output was not JSON (${error.message})`;
    }
  }
  return { ok: false, error: lastError ?? "review output was not JSON" };
}

function renderReviewBody(response, structuredOutput) {
  const parsed = parseReview(response, structuredOutput);
  if (!parsed.ok) {
    return ["Warning: " + parsed.error + "; agy's raw answer follows.", "", String(response ?? "").trim() || "(empty)"];
  }
  const data = parsed.data;
  const lines = [`Verdict: ${data.verdict}`, ""];
  if (data.summary) lines.push(data.summary, "");
  const findings = [...data.findings].sort((a, b) => (SEVERITY[a.severity] ?? 9) - (SEVERITY[b.severity] ?? 9));
  if (findings.length === 0) lines.push("No material findings.");
  else {
    lines.push("Findings:");
    for (const f of findings) {
      const range = f.line_start ? `:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ""}` : "";
      lines.push(`- [${f.severity}] ${f.title} (${f.file}${range})`);
      if (f.body) lines.push(`  ${f.body}`);
      if (f.recommendation) lines.push(`  Recommendation: ${f.recommendation}`);
    }
  }
  if (Array.isArray(data.next_steps) && data.next_steps.length > 0) {
    lines.push("", "Next steps:", ...data.next_steps.map((s) => `- ${s}`));
  }
  return lines;
}

/** The full result of a finished run (foreground output and `show`). */
export function renderRunResult(record, { bridgePath } = {}) {
  const r = record.result ?? {};
  const status = record.status;
  const lines = [];
  lines.push(`# Antigravity ${kindLabel(record)}: ${STATUS_LABEL[status] ?? status}`);
  lines.push("");
  lines.push(`Run: ${record.id}  |  ${durationText(record)}  |  tokens: ${formatTokens(r.usage)}`);
  if (record.meta?.target) lines.push(`Target: ${record.meta.target}`);

  if (r.readOnly?.breach) {
    lines.push("", "!!! READ-ONLY BREACH: agy changed files during a read-only run !!!");
    for (const reason of r.readOnly.breachReasons ?? []) lines.push(`- ${reason}`);
  }

  if (r.reasons?.length) lines.push("", "Why:", ...r.reasons.map((x) => `- ${x}`));

  const response = String(r.response ?? "");
  lines.push("");
  if (record.kind === "review" && status !== "failed" && status !== "cancelled") {
    lines.push(...renderReviewBody(response, r.structuredOutput));
  } else if (response.trim()) {
    lines.push(response.trimEnd());
  } else {
    lines.push("(agy returned no answer)");
  }
  if (record.meta?.truncatedNote) lines.push("", record.meta.truncatedNote);

  if (r.denials?.length) lines.push("", "Denied actions:", ...r.denials.map(denialLine));
  if (r.policyBlocked?.length) lines.push("", "Blocked by read-only policy (expected, does not change the status):", ...r.policyBlocked.map(denialLine));

  if (r.readOnly) {
    if (r.readOnly.outsideWrites?.length) lines.push("", "agy wrote outside the workspace:", ...r.readOnly.outsideWrites.map((p) => `- ${p}`));
    if (r.readOnly.unknownCause?.length) {
      lines.push("", "Tree changed during run, cause unknown (often you or Claude editing at the same time):", ...r.readOnly.unknownCause.slice(0, 20).map((p) => `- ${p}`));
    }
    if (r.readOnly.notChecked?.length) lines.push("", "Not checked (large ignored directories):", ...r.readOnly.notChecked.map((p) => `- ${p}`));
  }

  if (record.write) {
    if (r.changedFiles?.length) lines.push("", "Files changed:", ...r.changedFiles.map((p) => `- ${p}`));
    else if (status !== "failed" || r.exit) lines.push("", "Files changed: none detected");
    if (r.restoreCommands?.length) lines.push("", "To undo agy's changes:", ...r.restoreCommands.map((c) => `  ${c}`));
  }

  const warnings = r.warnings ?? [];
  if (warnings.length) lines.push("", "Warnings:", ...warnings.map((w) => `- ${w}`));
  if (r.notes?.length) lines.push("", "Notes:", ...r.notes.map((n) => `- ${n}`));

  const conversationId = r.conversationId ?? record.conversationId;
  if (conversationId) {
    lines.push("", `Continue in agy: cd ${shellQuote(record.repoRoot)} && agy -r ${conversationId}`);
  }
  if (bridgePath && record.kind === "delegate" && conversationId) {
    lines.push(`Continue through the plugin: /antigravity:delegate --resume <next instruction>`);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderStillRunning(record, { bridgePath, waited }) {
  return [
    `Run ${record.id} is still ${record.status} (${record.phase ?? ""}) after waiting ${waited} s. It keeps running in the background.`,
    `Check it:  node "${bridgePath}" show ${record.id}`,
    `List runs: node "${bridgePath}" runs`,
    `Stop it:   ${stopCommand(bridgePath, record.id)}`
  ].join("\n") + "\n";
}

export function renderBackgroundStarted(record, { bridgePath }) {
  return [
    `Antigravity ${kindLabel(record)} is running in the background.`,
    `Check it:  node "${bridgePath}" show ${record.id}`,
    `List runs: node "${bridgePath}" runs`
  ].join("\n") + "\n";
}

export function renderRunsTable(records) {
  if (records.length === 0) return "No antigravity runs recorded for this repository.\n";
  const lines = ["| Run | Kind | Status | Phase | Duration | Started | Conversation |", "|---|---|---|---|---|---|---|"];
  for (const r of records) {
    lines.push(
      `| ${r.id} | ${kindLabel(r)} | ${r.status} | ${r.phase ?? ""} | ${durationText(r)} | ${String(r.createdAt ?? "").replace("T", " ").slice(0, 19)} | ${r.conversationId ?? ""} |`
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderCheck(report) {
  const lines = [`# Antigravity check: ${report.ready ? "READY" : "NOT READY"}`, ""];
  for (const item of report.items) {
    lines.push(`- [${item.ok ? "ok" : item.required ? "FAIL" : "warn"}] ${item.name}: ${item.detail}`);
  }
  if (report.warnings?.length) lines.push("", "Warnings:", ...report.warnings.map((w) => `- ${w}`));
  if (report.next?.length) lines.push("", "Next:", ...report.next.map((n) => `- ${n}`));
  return `${lines.join("\n")}\n`;
}

export function shellQuote(value) {
  const text = String(value);
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'"'"'`)}'`;
}
