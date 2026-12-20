/** How many tool calls the factory MCP server answers per minute when `MCP_TOOL_CALLS_PER_MINUTE` is not set. */
export const DEFAULT_TOOL_CALLS_PER_MINUTE = 60;

const WINDOW_MS = 60_000;

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

export interface RateLimiter {
  /** Spends one call if the bucket has one, otherwise says how long until it will. */
  take(): RateLimitDecision;
  readonly limit: number;
}

/**
 * A token bucket for the whole server process. It holds two numbers however many calls arrive, so memory stays
 * constant. The bucket starts full, so a burst of up to `limit` calls passes at once, and it then refills evenly, so
 * the average is `limit` a minute. The clock is injected so a test never waits.
 *
 * Credit is counted in whole units (one call costs `WINDOW_MS` units, and each millisecond earns `limit` units), so
 * repeated small refills add no rounding error: a bucket drained at 60 a minute allows a call exactly 1000 ms later.
 */
export function createRateLimiter(limit: number, now: () => number = Date.now): RateLimiter {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`The rate limit must be a whole number of at least 1; got ${limit}.`);
  const capacity = limit * WINDOW_MS;
  let credit = capacity;
  let last = now();
  return {
    limit,
    take() {
      const current = now();
      credit = Math.min(capacity, credit + Math.max(0, current - last) * limit);
      // Never move the reference back, so a clock that steps back and returns does not refill the same interval twice.
      last = Math.max(last, current);
      if (credit >= WINDOW_MS) {
        credit -= WINDOW_MS;
        return { allowed: true };
      }
      return { allowed: false, retryAfterMs: Math.ceil((WINDOW_MS - credit) / limit) };
    },
  };
}
