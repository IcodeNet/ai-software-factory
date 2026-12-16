import type { Logger } from '../logging/logger';

const HOUR_MS = 3_600_000;

/**
 * Runs `purge` every `hours` hours; 0 starts no timer. The timer is unref'd so it never holds the process open, and a
 * tick that throws is logged at warn with `failureMessage` and never thrown, so the next tick still runs (ADR 0050).
 * Returns a stop function that is safe to call more than once.
 */
export function startPurgeTimer(hours: number, purge: () => void, logger: Logger, failureMessage: string): () => void {
  if (hours <= 0) return () => undefined;
  const timer = setInterval(() => {
    try {
      purge();
    } catch (error) {
      logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, failureMessage);
    }
  }, hours * HOUR_MS);
  timer.unref();
  return () => clearInterval(timer);
}
