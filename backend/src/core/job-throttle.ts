/**
 * Thrown by a job handler that hit a speed limit (ours or a downstream service's). The worker puts the job back
 * with this delay and does NOT count it as a failed attempt: being told "not yet" is not a failure.
 */
export class JobThrottledError extends Error {
  constructor(message: string, readonly waitMs: number) { super(message); this.name = 'JobThrottledError'; }
}

/** Delay until the current rate-limit window resets, plus jitter so held jobs do not all return at once. */
export const throttleDelayMs = (resetSec: number, jitterMs = 10_000) => Math.max(1, resetSec) * 1000 + Math.floor(Math.random() * jitterMs);
