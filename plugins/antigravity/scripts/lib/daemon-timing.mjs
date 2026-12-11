// SPDX-License-Identifier: MIT
//
// Time limits of the daemon: waiting for a promise with a limit, and a countdown
// that can stand still.

const MAX_TIMER_MS = 2 ** 31 - 1;

/** A timer for a limit of any length that does not keep the process alive. */
export function startLimitTimer(ms, onExpire) {
  const timer = setTimeout(onExpire, Math.min(Math.max(0, ms), MAX_TIMER_MS));
  timer.unref();
  return timer;
}

/** Wait for `promise`, at most `ms`. Resolves with whether it settled in time; never rejects. */
export async function settlesWithin(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  const settled = Promise.resolve(promise).then(() => true, () => true);
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A limit that counts only between `run` and `pause`. `onExpire` is called when it is used up. */
export function createCountdown(limitMs, onExpire) {
  let limit = limitMs;
  let used = 0;
  let runsSince = null;
  let timer = null;

  const usedMs = () => used + (runsSince === null ? 0 : Date.now() - runsSince);
  const remainingMs = () => Math.max(0, limit - usedMs());

  function pause() {
    used = usedMs();
    runsSince = null;
    clearTimeout(timer);
  }

  function run() {
    if (runsSince !== null) return;
    runsSince = Date.now();
    timer = startLimitTimer(remainingMs(), onExpire);
  }

  return {
    run,
    pause,
    remainingMs,
    /** Replace the limit. What was used so far still counts. */
    setLimit(ms) {
      const isRunning = runsSince !== null;
      pause();
      limit = ms;
      if (isRunning) run();
    }
  };
}
