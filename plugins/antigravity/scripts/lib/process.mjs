// SPDX-License-Identifier: MIT
//
// Process helpers: command runners, process table, descendant tracking, signals.
// agy runs every command in its own process group, so stopping agy's group
// misses them. The daemon records agy's descendants while a turn runs and stops
// those that are left when the child is gone (lib/lifecycle.mjs). The records
// are also saved, so that the next daemon can do it after a crash.

import { execFile, spawnSync } from "node:child_process";
import process from "node:process";

export function sleepSync(ms) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, duration);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run a command synchronously without a shell. Never throws on a non-zero exit. */
export function runCommand(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    timeout: options.timeoutMs,
    stdio: options.stdio ?? "pipe",
    shell: false,
    windowsHide: true
  });
  return {
    command,
    args,
    status: result.status ?? (result.signal ? 1 : null),
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

/** Like runCommand, without blocking the event loop. Never rejects. */
export function runCommandAsync(command, args = [], options = {}) {
  return new Promise((resolve) => {
    const finish = (failure, stdout = "", stderr = "") => {
      const result = { command, args, status: null, signal: failure?.signal ?? null, stdout, stderr, error: null };
      if (failure === null) {
        result.status = 0;
      } else if (Number.isInteger(failure.code)) {
        result.status = failure.code;
      } else if (failure.code == null && failure.signal) {
        result.status = 1;
        // execFile reports a timeout only as `killed: true` with `code: null`
        if (failure.killed) {
          result.error = Object.assign(new Error(`${command} did not finish within ${options.timeoutMs} ms`), { code: "ETIMEDOUT" });
        }
      } else {
        result.error = failure;
      }
      resolve(result);
    };
    try {
      const child = execFile(
        command,
        args,
        {
          cwd: options.cwd,
          env: options.env,
          encoding: "utf8",
          maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
          timeout: options.timeoutMs,
          killSignal: "SIGKILL",
          shell: false,
          windowsHide: true
        },
        finish
      );
      child.stdin?.on("error", () => {
        // the command may exit without reading its input (EPIPE)
      });
      child.stdin?.end(options.input);
    } catch (error) {
      finish(error);
    }
  });
}

export function formatCommandFailure(result) {
  const head = `${result.command} ${result.args.join(" ")}`.trim();
  const how = result.error ? result.error.message : result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
  const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(0, 5).join("\n");
  return detail ? `${head}: ${how}: ${detail}` : `${head}: ${how}`;
}

/**
 * Snapshot the process table: [{ pid, ppid, pgid, start, command }].
 * `start` is `ps`'s lstart string; with the pid it identifies a process
 * across pid reuse.
 */
// `ps -o lstart` is localized and depends on TZ; the daemon and its
// clients must print it the same way, or start times stop matching.
const PS_ENV = () => ({ ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" });

function ps(args) {
  return runCommand("ps", args, { timeoutMs: 5000, env: PS_ENV() });
}

export function listProcesses() {
  const result = ps(["-A", "-o", "pid=,ppid=,pgid=,lstart=,command="]);
  if (result.error || result.status !== 0) return [];
  const rows = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      start: match[4].replace(/\s+/g, " "),
      command: match[5] ?? ""
    });
  }
  return rows;
}

/** Every process descended from rootPid (breadth first), from a process table. */
export function descendantsOf(rootPid, table = listProcesses()) {
  const children = new Map();
  for (const row of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const out = [];
  const queue = [rootPid];
  const seen = new Set([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift();
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/** Start time of one pid (lstart, C locale, UTC), or null when it is gone or ps failed. */
export function processStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const result = ps(["-p", String(pid), "-o", "lstart="]);
  if (result.error || result.status !== 0) return null;
  const text = result.stdout.trim().replace(/\s+/g, " ");
  return text || null;
}

/**
 * Liveness with evidence: "dead" only when the kernel says the pid is gone,
 * ps shows a zombie, or ps shows a different start time (pid reused).
 * A ps failure or timeout is "unknown", never "dead".
 */
export function processState(pid, start = null) {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return "dead";
    if (error?.code !== "EPERM") return "unknown";
  }
  const result = ps(["-p", String(pid), "-o", "stat=,lstart="]);
  if (result.error) return "unknown";
  const text = result.stdout.trim();
  if (result.status !== 0 && !text) {
    // ps exits 1 with no output for a pid that vanished between kill() and ps
    try {
      process.kill(pid, 0);
      return "unknown";
    } catch (error) {
      return error?.code === "ESRCH" ? "dead" : "unknown";
    }
  }
  const match = /^(\S+)\s+(.+)$/.exec(text);
  if (!match) return "unknown";
  if (/^Z/.test(match[1])) return "dead";
  if (start == null) return "alive";
  return match[2].replace(/\s+/g, " ") === start ? "alive" : "dead";
}

/** True unless there is evidence the process is gone (see processState). */
export function processAlive(pid, start = null) {
  return processState(pid, start) !== "dead";
}

/** Send a signal to a process group; returns false when the group is gone. */
export function signalGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

export function signalProcess(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Records agy's descendant tree while agy runs (about once a second) so
 * survivors can be stopped after agy exits (seen once: agy's own timeout left
 * a command running with parent PID 1). `onGrow(rows)` runs each time a new
 * process is recorded; an error in it never stops the tracker.
 */
export class DescendantTracker {
  constructor(rootPid, { intervalMs = 1000, list = listProcesses, onGrow = null } = {}) {
    this.rootPid = rootPid;
    this.intervalMs = intervalMs;
    this.list = list;
    this.onGrow = onGrow;
    this.seen = new Map();
    this.timer = null;
  }

  poll() {
    const table = this.list();
    let grew = false;
    for (const row of descendantsOf(this.rootPid, table)) {
      const key = `${row.pid}@${row.start}`;
      if (!this.seen.has(key)) {
        this.seen.set(key, row);
        grew = true;
      }
    }
    if (grew && this.onGrow) {
      try {
        this.onGrow(this.recorded);
      } catch {
        // saving the records is best effort; the in-memory sweep still works
      }
    }
    return this.seen.size;
  }

  start() {
    this.poll();
    this.timer = setInterval(() => {
      try {
        this.poll();
      } catch {
        // a failed ps must not end the daemon
      }
    }, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get recorded() {
    return [...this.seen.values()];
  }

  /**
   * Kill every recorded descendant still alive with a matching start time, and
   * its process group. Returns how many processes were stopped.
   */
  sweep({ graceMs = 1000 } = {}) {
    return sweepRecorded(this.recorded, { graceMs, list: this.list });
  }
}

/**
 * Stop recorded processes ({ pid, pgid, start }) that are still alive with the
 * same start time (pid reuse is never signalled), each with its current
 * process group, except the caller's own group. SIGTERM, up to graceMs, then
 * SIGKILL. Returns { stopped, pids }.
 */
export function sweepRecorded(rows, { graceMs = 1000, list = listProcesses } = {}) {
  const unique = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && Number.isInteger(row.pid) && row.pid > 1 && typeof row.start === "string" && row.start) unique.set(`${row.pid}@${row.start}`, row);
  }
  const wanted = [...unique.values()];
  if (wanted.length === 0) return { stopped: 0, pids: [] };
  const matchIn = (table) =>
    wanted
      .map((row) => table.find((r) => r.pid === row.pid && r.start === row.start))
      .filter(Boolean);
  const alive = matchIn(list());
  if (alive.length === 0) return { stopped: 0, pids: [] };
  const ownGroup = getOwnProcessGroup();
  // the group a process is in now: a recorded pgid may since have been reused
  const groupOk = (pgid) => Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid && pgid !== ownGroup;
  for (const pgid of new Set(alive.map((row) => row.pgid))) if (groupOk(pgid)) signalGroup(pgid, "SIGTERM");
  for (const row of alive) if (row.pid !== process.pid) signalProcess(row.pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  let remaining = alive;
  while (Date.now() < deadline) {
    remaining = matchIn(list());
    if (remaining.length === 0) break;
    sleepSync(50);
  }
  for (const row of remaining) {
    if (groupOk(row.pgid)) signalGroup(row.pgid, "SIGKILL");
    if (row.pid !== process.pid) signalProcess(row.pid, "SIGKILL");
  }
  return { stopped: alive.length, pids: alive.map((row) => row.pid) };
}

let ownGroupCache = null;
export function getOwnProcessGroup() {
  if (ownGroupCache != null) return ownGroupCache;
  const row = listProcesses().find((r) => r.pid === process.pid);
  ownGroupCache = row ? row.pgid : process.pid;
  return ownGroupCache;
}

/**
 * Stop sequence for agy: SIGTERM to its process group, wait up to
 * graceMs for the child to exit, then SIGKILL the group.
 * `exited` is a promise that resolves when the child process has exited.
 */
export async function terminateGroup(pgid, exited, { graceMs = 5000 } = {}) {
  signalGroup(pgid, "SIGTERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    sleep(graceMs).then(() => true)
  ]);
  if (timedOut) signalGroup(pgid, "SIGKILL");
  return { killed: timedOut };
}
