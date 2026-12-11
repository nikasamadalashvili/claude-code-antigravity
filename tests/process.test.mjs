// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { after, test } from "node:test";

import { listProcesses, runCommand, runCommandAsync } from "../plugins/antigravity/scripts/lib/process.mjs";
import { makeTempDir, rmrf, waitFor } from "./helpers.mjs";

const tempDir = makeTempDir("agy-test-process-");
after(() => rmrf(tempDir));

const node = (source, options) => runCommandAsync(process.execPath, ["-e", source], options);

test("runCommandAsync returns the same result as runCommand for success and for a non-zero exit", async () => {
  for (const source of [
    "process.stdout.write('out'); process.stderr.write('err')",
    "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3"
  ]) {
    const result = await node(source);
    assert.deepEqual(result, runCommand(process.execPath, ["-e", source]));
    assert.equal(result.error, null);
  }
});

test("runCommandAsync passes cwd, env and input, and closes stdin without input", async () => {
  const echo = "process.stdin.on('data', (d) => process.stdout.write(d)).on('end', () => process.stdout.write(`|${process.cwd()}|${process.env.PROBE}`))";
  const env = { ...process.env, PROBE: "yes" };
  assert.equal((await node(echo, { cwd: tempDir, env, input: "hello" })).stdout, `hello|${tempDir}|yes`);
  assert.equal((await node(echo, { cwd: tempDir, env })).stdout, `|${tempDir}|yes`);
});

test("runCommandAsync does not go through a shell", async () => {
  const result = await runCommandAsync("/bin/echo", ["$HOME; echo two"]);
  assert.equal(result.stdout, "$HOME; echo two\n");
});

test("runCommandAsync reports a command that cannot start and never rejects", async () => {
  const missing = await runCommandAsync("agy-test-no-such-command", ["--version"]);
  assert.equal(missing.error.code, "ENOENT");
  assert.equal(missing.status, null);

  const plainFile = path.join(tempDir, "not-executable");
  fs.writeFileSync(plainFile, "#!/bin/sh\n", { mode: 0o644 });
  assert.equal((await runCommandAsync(plainFile)).error.code, "EACCES");

  const badArgument = await runCommandAsync("/bin/echo", ["a\0b"]);
  assert.ok(badArgument.error instanceof Error);
  assert.equal(badArgument.status, null);
});

test("runCommandAsync kills the command after timeoutMs and reports ETIMEDOUT", async () => {
  const started = Date.now();
  const result = await node("process.on('SIGTERM', () => {}); process.stdout.write('partial'); setInterval(() => {}, 1000)", { timeoutMs: 600 });
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.error.code, "ETIMEDOUT");
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.stdout, "partial");
});

test("runCommandAsync leaves the event loop free while the command runs", async () => {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 10);
  await node("setTimeout(() => {}, 300)");
  clearInterval(timer);
  assert.ok(ticks >= 5, `only ${ticks} ticks`);
});

test("runCommandAsync survives a command that exits without reading its input", async () => {
  const result = await runCommandAsync("/usr/bin/true", [], { input: "x".repeat(4 * 1024 * 1024) });
  assert.equal(result.status, 0);
  assert.equal(result.error, null);
});

test("runCommandAsync stops a command that writes more than maxBuffer", async () => {
  const result = await node("process.stdout.write('x'.repeat(5000)); setInterval(() => {}, 1000)", { maxBuffer: 1000 });
  assert.ok(result.error);
  assert.notEqual(result.error.code, "ETIMEDOUT");
});

test("listProcesses gives the command without the spaces that ps puts before it", async (t) => {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const row = await waitFor(() => listProcesses().find(({ pid, command }) => pid === child.pid && command.includes("sleep")), "sleep in the process table");
  assert.equal(row.command, "sleep 60");
});
