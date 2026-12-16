import type { Logger } from '../logging/logger';

const HOUR_MS = 3_600_000;

/**
 * Runs `purge` every `hours` hours; 0 starts no timer. The timer is unref'd so it never holds the process open, and a
 * tick that throws, or whose promise rejects, is logged at warn with `failureMessage` and never thrown, so the next tick
 * still runs (ADR 0050). Returns a stop function that is safe to call more than once.
 */
export function startPurgeTimer(hours: number, purge: () => void | Promise<void>, logger: Logger, failureMessage: string): () => void {
  if (hours <= 0) return () => undefined;
  const warn = (error: unknown) => logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, failureMessage);
  const timer = setInterval(() => {
    try {
      const done = purge();
      if (done instanceof Promise) done.catch(warn);
    } catch (error) {
      warn(error);
    }
  }, hours * HOUR_MS);
  timer.unref();
  return () => clearInterval(timer);
}
