export type RateDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

interface Bucket {
  tokens: number;
  refilledAtMs: number;
}

/**
 * One token bucket per key (a source id). It holds a minute's worth of requests and refills evenly, so a short
 * burst passes and a flood is cut to the per-minute rate. In memory only: the gateway runs as one replica.
 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly refillPerMs: number;

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!(Number.isInteger(perMinute) && perMinute > 0)) throw new RangeError('perMinute must be a positive whole number');
    this.refillPerMs = perMinute / 60_000;
  }

  take(key: string): RateDecision {
    const at = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.perMinute, refilledAtMs: at };
    const tokens = Math.min(this.perMinute, bucket.tokens + (at - bucket.refilledAtMs) * this.refillPerMs);
    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, refilledAtMs: at });
      return { allowed: true };
    }
    this.buckets.set(key, { tokens, refilledAtMs: at });
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / this.refillPerMs / 1000)) };
  }
}
