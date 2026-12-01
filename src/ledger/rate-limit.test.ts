import { describe, expect, it } from 'vitest';
import { TokenBucketLimiter } from './rate-limit';

describe('TokenBucketLimiter', () => {
  it('should allow a burst up to the per-minute limit when the bucket is full', () => {
    const limiter = new TokenBucketLimiter(2, () => 0);

    expect([limiter.take('jira'), limiter.take('jira')]).toEqual([{ allowed: true }, { allowed: true }]);
  });

  it('should refuse with a retry-after when the bucket is empty', () => {
    const limiter = new TokenBucketLimiter(2, () => 0);
    limiter.take('jira');
    limiter.take('jira');

    expect(limiter.take('jira')).toEqual({ allowed: false, retryAfterSeconds: 30 });
  });

  it('should allow again when enough time has passed to refill one token', () => {
    const clock = { now: 0 };
    const limiter = new TokenBucketLimiter(2, () => clock.now);
    limiter.take('jira');
    limiter.take('jira');
    clock.now = 30_000;

    expect(limiter.take('jira')).toEqual({ allowed: true });
  });

  it('should keep a separate bucket per key when one source is exhausted', () => {
    const limiter = new TokenBucketLimiter(1, () => 0);
    limiter.take('jira');

    expect(limiter.take('sentry')).toEqual({ allowed: true });
  });

  it('should throw when the limit is not a positive whole number', () => {
    expect(() => new TokenBucketLimiter(0)).toThrow(RangeError);
  });
});
