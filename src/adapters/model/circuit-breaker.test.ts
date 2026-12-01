import { describe, expect, it, vi } from 'vitest';
import { ModelUnavailableError, type ModelPort } from '../../ports/model';
import { makeMockCircuitLogger as makeLogger } from './__mocks__/makeMockCircuitLogger.mock';
import { CircuitBreaker, withModelBreaker } from './circuit-breaker';

function makeClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms) => (current += ms) };
}

const healthy: ModelPort = { id: 'flaky', complete: async () => ({ text: 'ok', provider: 'flaky', model: 'm' }) };

describe('CircuitBreaker', () => {
  it('should stay closed when failures stay below the threshold', () => {
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 3, cooldownMs: 1000 }, makeLogger());

    breaker.recordFailure();
    breaker.recordFailure();

    expect(breaker.current).toBe('closed');
  });

  it('should open and refuse calls when consecutive failures reach the threshold', () => {
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 2, cooldownMs: 1000, now: makeClock().now }, makeLogger());

    breaker.recordFailure();
    breaker.recordFailure();

    expect(breaker.current).toBe('open');
    expect(breaker.tryAcquire()).toBe(false);
  });

  it('should reset the failure count when a call succeeds in between', () => {
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 2, cooldownMs: 1000 }, makeLogger());

    breaker.recordFailure();
    breaker.recordSuccess();
    breaker.recordFailure();

    expect(breaker.current).toBe('closed');
  });

  it('should let exactly one probe through when the cooldown has passed', () => {
    const clock = makeClock();
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 1, cooldownMs: 1000, now: clock.now }, makeLogger());
    breaker.recordFailure();
    clock.advance(1000);

    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.current).toBe('half_open');
    expect(breaker.tryAcquire()).toBe(false);
  });

  it('should close when the half-open probe succeeds', () => {
    const clock = makeClock();
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 1, cooldownMs: 1000, now: clock.now }, makeLogger());
    breaker.recordFailure();
    clock.advance(1000);
    breaker.tryAcquire();

    breaker.recordSuccess();

    expect(breaker.current).toBe('closed');
  });

  it('should reopen for a fresh cooldown when the half-open probe fails', () => {
    const clock = makeClock();
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 3, cooldownMs: 1000, now: clock.now }, makeLogger());
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordFailure();
    clock.advance(1000);
    breaker.tryAcquire();

    breaker.recordFailure();
    clock.advance(999);

    expect(breaker.current).toBe('open');
    expect(breaker.tryAcquire()).toBe(false);
  });

  it('should log each transition with the provider label and counts only when the state changes', () => {
    const logger = makeLogger();
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 1, cooldownMs: 5000, now: makeClock().now }, logger);

    breaker.recordFailure();

    expect(logger.warn).toHaveBeenCalledWith({ provider: 'model:low:flaky', from: 'closed', to: 'open', consecutiveFailures: 1, cooldownSeconds: 5 }, 'circuit breaker opened; provider skipped');
  });
});

describe('withModelBreaker', () => {
  it('should throw circuit open without calling the provider when the circuit is open', async () => {
    const complete = vi.fn(async () => {
      throw new ModelUnavailableError('flaky', 'HTTP 503');
    });
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 1, cooldownMs: 60_000, now: makeClock().now }, makeLogger());
    const port = withModelBreaker({ id: 'flaky', complete }, breaker);
    await expect(port.complete('hi', { tier: 'low' })).rejects.toThrow('HTTP 503');

    await expect(port.complete('hi', { tier: 'low' })).rejects.toThrow('model provider flaky unavailable: circuit open');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('should leave the count alone when the error is not a provider fault', async () => {
    const breaker = new CircuitBreaker('model:low:buggy', { failureThreshold: 1, cooldownMs: 60_000 }, makeLogger());
    const buggy: ModelPort = {
      id: 'buggy',
      complete: async () => {
        throw new TypeError('bug');
      },
    };

    await expect(withModelBreaker(buggy, breaker).complete('hi', { tier: 'low' })).rejects.toThrow('bug');
    expect(breaker.current).toBe('closed');
  });

  it('should pass the completion through when the provider answers', async () => {
    const breaker = new CircuitBreaker('model:low:flaky', { failureThreshold: 1, cooldownMs: 60_000 }, makeLogger());

    const completion = await withModelBreaker(healthy, breaker).complete('hi', { tier: 'low' });

    expect(completion).toEqual({ text: 'ok', provider: 'flaky', model: 'm' });
  });
});
