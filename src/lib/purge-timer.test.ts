import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { startPurgeTimer } from './purge-timer';

const TWO_HOURS_MS = 7_200_000;

describe('startPurgeTimer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should run the purge once per interval when hours is above 0', () => {
    vi.useFakeTimers();
    const purge = vi.fn();
    const stop = startPurgeTimer(2, purge, makeMockLogger(), 'timed purge failed');

    vi.advanceTimersByTime(TWO_HOURS_MS * 3);

    expect(purge).toHaveBeenCalledTimes(3);
    stop();
  });

  it('should start no timer when hours is 0', () => {
    vi.useFakeTimers();

    startPurgeTimer(0, vi.fn(), makeMockLogger(), 'timed purge failed');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('should stop running the purge when it is stopped', () => {
    vi.useFakeTimers();
    const purge = vi.fn();
    const stop = startPurgeTimer(2, purge, makeMockLogger(), 'timed purge failed');

    stop();
    vi.advanceTimersByTime(TWO_HOURS_MS * 2);

    expect([vi.getTimerCount(), purge.mock.calls.length]).toEqual([0, 0]);
  });

  it('should log a failed tick at warn and run the next tick when the purge throws', () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const purge = vi.fn(() => {
      throw new Error('database is locked');
    });
    const stop = startPurgeTimer(2, purge, logger, 'timed purge failed');

    vi.advanceTimersByTime(TWO_HOURS_MS * 2);

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed purge failed');
    expect(purge).toHaveBeenCalledTimes(2);
    stop();
  });

  it('should log a failed tick at warn when the purge returns a promise that rejects', async () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const stop = startPurgeTimer(2, () => Promise.reject(new Error('code host did not answer')), logger, 'timed report failed');

    await vi.advanceTimersByTimeAsync(TWO_HOURS_MS);

    expect(warn).toHaveBeenCalledWith({ reason: 'code host did not answer' }, 'timed report failed');
    stop();
  });
});
