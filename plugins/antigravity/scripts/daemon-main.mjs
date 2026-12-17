#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Entry point of the detached daemon (`<DARWIN_USER_TEMP_DIR>/agy-bridge-<uid>/daemon.sock`).
// Ignores SIGHUP so terminal/host exit never kills it; performs graceful inode-verified
// socket cleanup on SIGINT/SIGTERM.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { createDaemon } from "./lib/daemon.mjs";

export async function runDaemonMain({ env = process.env } = {}) {
  // Ignore SIGHUP so detached daemon survives parent terminal / harness exit
  const onSighup = () => {};
  process.on("SIGHUP", onSighup);

  // Treat EPIPE on stdout/stderr safely
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});

  let shuttingDown = false;

  const cleanupSignals = () => {
    process.off("SIGHUP", onSighup);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };

  const daemon = createDaemon({
    env,
    ...(env.AGY_BRIDGE_VERSION_OVERRIDE
      ? { bridgeVersion: env.AGY_BRIDGE_VERSION_OVERRIDE }
      : {}),
    // Setting exitCode is not enough: an `agy` command that still runs would keep this process alive.
    // And when the socket path belongs to another daemon, a normal exit would remove its socket.
    onStopped: () => process.exit(0)
  });

  const handleSignal = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    daemon.stop({ reason: sig }).catch((err) => {
      try {
        process.stderr.write(`antigravity-daemon stop error (${sig}): ${err?.message ?? String(err)}\n`);
      } catch {
        // ignore
      }
      cleanupSignals();
    });
  };

  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    await daemon.start();
  } catch (err) {
    cleanupSignals();
    try {
      process.stderr.write(`antigravity-daemon startup failed: ${err?.message ?? String(err)}\n`);
    } catch {
      // ignore
    }
    process.exitCode = 1;
  }

  return daemon;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(import.meta.filename) === fs.realpathSync.native(process.argv[1]);
  } catch {
    return path.resolve(import.meta.filename) === path.resolve(process.argv[1]);
  }
}

if (isDirectRun()) {
  runDaemonMain();
}
