// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";

import { createLineSplitter, toJsonLine } from "../plugins/antigravity/scripts/lib/ndjson.mjs";

function collect(chunks, { end = true } = {}) {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  for (const chunk of chunks) splitter.push(chunk);
  if (end) splitter.end();
  return lines;
}

test("splits on \\n only: U+2028, U+2029 and a lone \\r stay inside the line", () => {
  const text = "a b c\rd";
  assert.deepEqual(collect([`${text}\nnext\n`]), [text, "next"]);
});

test("a line may arrive in many chunks, and one chunk may hold many lines", () => {
  assert.deepEqual(collect(["on", "e\ntw", "o\nthree\nfo", "ur\n"]), ["one", "two", "three", "four"]);
});

test("empty lines and a trailing \\r are passed on unchanged", () => {
  assert.deepEqual(collect(["\n{}\r\n\n"]), ["", "{}\r", ""]);
});

test("a character split over two buffers survives", () => {
  const bytes = Buffer.from("შ🙂\n", "utf8");
  const chunks = [...bytes].map((byte) => Buffer.from([byte]));
  assert.deepEqual(collect(chunks), ["შ🙂"]);
});

test("end passes on a non-empty rest once, and later calls do nothing", () => {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  splitter.push("done\nrest");
  assert.deepEqual(lines, ["done"]);
  splitter.end();
  splitter.end();
  splitter.push("more\n");
  assert.deepEqual(lines, ["done", "rest"]);

  assert.deepEqual(collect(["complete\n"]), ["complete"]);
});

test("a 20 MB line in 64 KB chunks is joined without rescanning it for every chunk", () => {
  const chunk = Buffer.alloc(64 * 1024, "x");
  const count = 320;
  const started = process.hrtime.bigint();
  const lines = collect([...Array(count).fill(chunk), Buffer.from("\n")]);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, count * chunk.length);
  assert.ok(elapsedMs < 2000, `took ${elapsedMs} ms`);
});

test("toJsonLine escapes U+2028 and U+2029 and ends with exactly one \\n", () => {
  const value = { text: "a b c\nd" };
  const line = toJsonLine(value);
  assert.equal(line, '{"text":"a\\u2028b\\u2029c\\nd"}\n');
  assert.deepEqual(JSON.parse(line), value);
});

test("toJsonLine throws a TypeError for a value without a JSON form", () => {
  assert.throws(() => toJsonLine(undefined), TypeError);
  assert.throws(() => toJsonLine(() => {}), TypeError);
  assert.throws(() => toJsonLine({ n: 1n }), TypeError);
  assert.equal(toJsonLine(null), "null\n");
});
