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
 * constant. The bucket starts full, so a burst of up to `limit` calls passes at once, and it refills evenly over a
 * minute. The clock is injected so a test never waits.
 */
export function createRateLimiter(limit: number, now: () => number = Date.now): RateLimiter {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`The rate limit must be a whole number of at least 1; got ${limit}.`);
  let tokens = limit;
  let last = now();
  return {
    limit,
    take() {
      const current = now();
      tokens = Math.min(limit, tokens + (Math.max(0, current - last) * limit) / WINDOW_MS);
      last = current;
      if (tokens >= 1) {
        tokens -= 1;
        return { allowed: true };
      }
      return { allowed: false, retryAfterMs: Math.ceil(((1 - tokens) * WINDOW_MS) / limit) };
    },
  };
}
