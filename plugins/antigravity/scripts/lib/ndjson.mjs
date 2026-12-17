// SPDX-License-Identifier: MIT
//
// Newline-delimited JSON for every stream of the bridge (ACP, MCP, daemon socket).
// Only "\n" ends a line. node:readline also ends one at U+2028, U+2029 and a
// lone "\r", which JSON strings may contain.

import { StringDecoder } from "node:string_decoder";

/** Call `onLine(text)` for each text before a "\n"; `end()` passes on a non-empty rest. */
export function createLineSplitter(onLine) {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  let ended = false;
  return {
    push(chunk) {
      if (ended) return;
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      let start = 0;
      let newline = text.indexOf("\n");
      while (newline !== -1) {
        const line = rest + text.slice(start, newline);
        rest = "";
        start = newline + 1;
        onLine(line);
        newline = text.indexOf("\n", start);
      }
      rest += text.slice(start);
    },
    end() {
      if (ended) return;
      ended = true;
      const line = rest + decoder.end();
      rest = "";
      if (line) onLine(line);
    }
  };
}

/** One JSON line. U+2028 and U+2029 are escaped, so a peer that reads with node:readline gets one line too. */
export function toJsonLine(value) {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("The value has no JSON form.");
  return `${json.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")}\n`;
}
