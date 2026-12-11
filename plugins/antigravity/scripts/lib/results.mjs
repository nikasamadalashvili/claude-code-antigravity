// SPDX-License-Identifier: MIT
//
// Cuts a result of the daemon to a size that the caller gets whole: Claude Code
// moves larger results to a file (docs/contracts.md §5.1).

export const MAX_RESULT_BYTES = 45_000;

const TEXT_LIMITS = [2_000, 200];
const COMMAND_LISTS = ["session_allows", "background_commands", "stopped_commands"];
const LISTS_WITH_TEXT = ["pending_requests", "denied_actions", ...COMMAND_LISTS];
// The caller sends these back in `reply`, so they must stay as they are.
const ID_KEYS = new Set(["request_id", "tool_call_id", "option_id", "id", "other_field"]);
const RAW_REQUEST_FIELDS = ["raw_payload", "raw_input", "diff_content", "locations"];

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** How many items, from the first on, fit into `room` more bytes of an empty JSON array. */
function countFitting(items, room) {
  let used = -1; // there is no comma before the first item
  let count = 0;
  for (const item of items) {
    used += jsonBytes(item) + 1;
    if (used > room) break;
    count += 1;
  }
  return count;
}

const splitsCharacter = (text, index) =>
  /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(index));

function shortenText(text, limit) {
  if (text.length <= limit) return text;
  const note = (count) => `… [${count} characters cut]`;
  let end = limit - note(text.length).length;
  if (splitsCharacter(text, end)) end -= 1;
  return text.slice(0, end) + note(text.length - end);
}

function shortenStrings(value, limit) {
  if (typeof value === "string") return shortenText(value, limit);
  if (Array.isArray(value)) return value.map((item) => shortenStrings(item, limit));
  if (value !== null && typeof value === "object" && value.too_large !== true) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, ID_KEYS.has(key) ? item : shortenStrings(item, limit)])
    );
  }
  return value;
}

/** Replace raw fields of pending requests by null, the largest first, until `missing` bytes are saved. */
function dropRawFields(requests, missing) {
  const fitted = requests.map((request) => ({ ...request }));
  const fields = fitted
    .flatMap((request) => RAW_REQUEST_FIELDS.map((key) => ({ request, key, saved: jsonBytes(request[key] ?? null) - 4 })))
    .filter(({ saved }) => saved > 0)
    .sort((a, b) => b.saved - a.saved);
  for (const { request, key, saved } of fields) {
    if (missing <= 0) break;
    request[key] = null;
    missing -= saved;
  }
  return fitted;
}

/** What stays of a request that does not fit even alone: enough to decline, deny or cancel it. */
const tooLargeRequest = ({ request_id, kind, message, title }) => ({
  request_id,
  kind,
  message: shortenText(message ?? title ?? "", TEXT_LIMITS[0]),
  too_large: true
});

/** The longest end of `text` that adds at most `room` bytes to a JSON string. */
function endOfText(text, room) {
  const endFrom = (start) => text.slice(splitsCharacter(text, start) ? start + 1 : start);
  // every UTF-16 unit takes at least one byte, so a longer end cannot fit
  let low = Math.max(0, text.length - Math.max(0, room));
  let high = text.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (jsonBytes(endFrom(middle)) - 2 <= room) high = middle;
    else low = middle + 1;
  }
  return endFrom(low);
}

/** A copy of `result` that is cut as far as needed, or as far as possible. */
function cut(result, maxBytes) {
  const fitted = { ...result, truncated: true };
  if (fitted.session) fitted.session = { ...fitted.session, truncated: true };
  const turn = fitted.session ?? fitted;
  const room = () => maxBytes - jsonBytes(fitted);
  const keepFirst = (target, key, atLeast = 0) => {
    const items = target[key];
    target[key] = [];
    target[key] = items.slice(0, Math.max(atLeast, countFitting(items, room())));
  };
  const keepLast = (target, key) => {
    const items = target[key];
    target[key] = [];
    target[key] = items.slice(items.length - countFitting(items.toReversed(), room()));
  };

  if (turn.events) keepLast(turn, "events");
  if (room() >= 0) return fitted;

  for (const target of new Set([fitted, turn])) {
    for (const key of ["warnings", "error"]) {
      if (target[key]) target[key] = shortenStrings(target[key], TEXT_LIMITS[0]);
    }
  }
  const lists = LISTS_WITH_TEXT.filter((key) => turn[key]).map((key) => [key, turn[key]]);
  for (const limit of TEXT_LIMITS) {
    for (const [key, items] of lists) turn[key] = shortenStrings(items, limit);
    if (room() >= 0) return fitted;
  }

  if (turn.pending_requests) turn.pending_requests = dropRawFields(turn.pending_requests, -room());

  for (const key of COMMAND_LISTS) if (turn[key] && room() < 0) keepLast(turn, key);

  if (turn.response_text && room() < 0) {
    const { response_text: text } = turn;
    turn.response_text = "";
    turn.response_text = endOfText(text, room());
  }

  if (turn.denied_actions && room() < 0) keepFirst(turn, "denied_actions");

  if (turn.pending_requests?.length > 1 && room() < 0) {
    // it is already set when the daemon has cut this result and the client cuts it again
    turn.pending_total ??= turn.pending_requests.length;
    keepFirst(turn, "pending_requests", 1);
  }

  if (fitted.matching_skills && room() < 0) keepFirst(fitted, "matching_skills");
  return fitted;
}

/**
 * Return `result` if its JSON form has at most `maxBytes` bytes, else a copy
 * with `truncated: true`, cut in this order and only as far as needed:
 *   1. the oldest events
 *   2. long strings in warnings, error, requests, denials and commands
 *   3. the raw fields of pending requests
 *   4. the oldest session allows and commands
 *   5. the start of response_text
 *   6. the last denials, then the last pending requests (`pending_total` counts all)
 * In a `status` result this applies to its session, and the last matching_skills
 * go after that. At least one open request always stays: if it does not fit even
 * alone, `{ request_id, kind, message, too_large: true }` takes its place.
 */
export function fitResult(result, maxBytes = MAX_RESULT_BYTES) {
  if (jsonBytes(result) <= maxBytes) return result;
  const fitted = cut(result, maxBytes);
  const turn = result.session ?? result;
  if (jsonBytes(fitted) <= maxBytes || !turn.pending_requests?.length) return fitted;

  const [first, ...others] = turn.pending_requests;
  const replaced = {
    ...turn,
    pending_requests: [tooLargeRequest(first), ...others],
    pending_total: turn.pending_total ?? others.length + 1
  };
  return cut(result.session ? { ...result, session: replaced } : replaced, maxBytes);
}
