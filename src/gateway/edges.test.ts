import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/env';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { RiskSignalStore } from '../risk/signal-store';
import { makeMockPipelineDeps } from '../workflows/__mocks__/makeMockPipelineDeps.mock';
import { RunRegistry } from '../workflows/run-registry';
import { wireEdges } from './edges';
import { JobQueue } from './job-queue';

const BASE = { WEBHOOK_SECRET: 'test-secret-0123456789', SQLITE_DB_PATH: ':memory:' };
const SIX_HOURS_MS = 21_600_000;

function wire(env: Record<string, string> = {}) {
  const logger = makeMockLogger();
  return wireEdges({ config: loadConfig({ ...BASE, ...env }), logger, models: { complete: vi.fn() }, pipelineDeps: makeMockPipelineDeps(), registry: new RunRegistry(), queue: new JobQueue(logger), events: { emit: vi.fn() } });
}

describe('wireEdges timed risk signal purge', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should purge risk signals at startup and on each tick when the gateway keeps running', () => {
    vi.useFakeTimers();
    const purge = vi.spyOn(RiskSignalStore.prototype, 'purgeOlderThan');
    const edges = wire();

    vi.advanceTimersByTime(SIX_HOURS_MS * 2);
    edges.close();

    expect(purge.mock.calls).toEqual([[30], [30], [30]]);
  });

  it('should stop the risk signal purge timer when the gateway shuts down', () => {
    vi.useFakeTimers();
    const purge = vi.spyOn(RiskSignalStore.prototype, 'purgeOlderThan');
    const edges = wire();

    edges.close();
    vi.advanceTimersByTime(SIX_HOURS_MS * 2);

    expect([vi.getTimerCount(), purge.mock.calls.length]).toEqual([0, 1]);
  });

  it('should purge risk signals at startup only when JOB_LEDGER_PURGE_HOURS is 0', () => {
    vi.useFakeTimers();
    const purge = vi.spyOn(RiskSignalStore.prototype, 'purgeOlderThan');
    const edges = wire({ JOB_LEDGER_PURGE_HOURS: '0' });

    vi.advanceTimersByTime(SIX_HOURS_MS * 2);
    edges.close();

    expect(purge.mock.calls.length).toBe(1);
  });
});
