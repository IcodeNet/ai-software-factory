import { describe, expect, it } from 'vitest';
import { DEFAULT_TOOL_CALLS_PER_MINUTE, createRateLimiter } from './rate-limit';

/** A clock a test moves by hand, in milliseconds. */
const makeClock = (start = 1_000_000) => {
  let time = start;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
};

describe('createRateLimiter', () => {
  it('should allow a burst of exactly the limit and refuse the next call', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(3, clock.now);

    const outcomes = [limiter.take(), limiter.take(), limiter.take(), limiter.take()].map((decision) => decision.allowed);

    expect(outcomes).toEqual([true, true, true, false]);
  });

  it('should say how long to wait for the next call when the bucket is empty', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(60, clock.now);
    for (let i = 0; i < 60; i += 1) limiter.take();

    expect(limiter.take()).toEqual({ allowed: false, retryAfterMs: 1000 });
  });

  it('should shorten the wait as time passes', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(60, clock.now);
    for (let i = 0; i < 60; i += 1) limiter.take();
    clock.advance(400);

    expect(limiter.take()).toEqual({ allowed: false, retryAfterMs: 600 });
  });

  it('should allow a call again once a refill interval has passed', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(60, clock.now);
    for (let i = 0; i < 60; i += 1) limiter.take();
    clock.advance(1000);

    expect([limiter.take().allowed, limiter.take().allowed]).toEqual([true, false]);
  });

  it('should not store more than the limit however long the server was idle', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(2, clock.now);
    clock.advance(24 * 60 * 60 * 1000);

    expect([limiter.take().allowed, limiter.take().allowed, limiter.take().allowed]).toEqual([true, true, false]);
  });

  it('should not refill the same interval twice when the clock steps back and returns', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(2, clock.now);
    limiter.take();
    limiter.take();
    clock.advance(-60_000);
    const stepBack = limiter.take().allowed;
    clock.advance(60_000);
    const returned = limiter.take().allowed;
    clock.advance(30_000);

    expect([stepBack, returned, limiter.take().allowed, limiter.take().allowed]).toEqual([false, false, true, false]);
  });

  it('should allow the call at 1000 ms after a drain with calls every 100 ms (no floating-point drift)', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(60, clock.now);
    for (let i = 0; i < 60; i += 1) limiter.take();
    const outcomes: boolean[] = [];
    for (let i = 0; i < 10; i += 1) {
      clock.advance(100);
      outcomes.push(limiter.take().allowed);
    }

    expect(outcomes).toEqual([false, false, false, false, false, false, false, false, false, true]);
  });

  it('should round the wait up to the next millisecond', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(7, clock.now);
    for (let i = 0; i < 7; i += 1) limiter.take();

    expect(limiter.take()).toEqual({ allowed: false, retryAfterMs: 8572 });
  });

  it('should refill a whole bucket in one minute', () => {
    const clock = makeClock();
    const limiter = createRateLimiter(5, clock.now);
    for (let i = 0; i < 5; i += 1) limiter.take();
    clock.advance(60_000);

    expect(Array.from({ length: 6 }, () => limiter.take().allowed)).toEqual([true, true, true, true, true, false]);
  });

  it.each([0, -1, 1.5, Number.NaN])('should refuse a limit of %s', (limit) => {
    expect(() => createRateLimiter(limit)).toThrow(RangeError);
  });

  it('should default to 60 calls a minute', () => {
    expect(DEFAULT_TOOL_CALLS_PER_MINUTE).toBe(60);
  });
});
