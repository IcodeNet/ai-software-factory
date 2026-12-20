import { describe, expect, it, vi } from 'vitest';
import { CHECK_EVERY_MS } from '../scan/wire';
import { AEEP_PR_REPAIR_INTERVAL_MS } from './aeep-pr-repair';
import { createAeepRepairReconciler, createLedgerRepairReader, createTickScheduler } from './aeep-pr-repair-wiring';

describe('AEEP repair shared tick', () => {
  it('should use the existing 15-minute tick, not a timer of its own', () => {
    expect(CHECK_EVERY_MS).toBe(AEEP_PR_REPAIR_INTERVAL_MS);
  });

  it('should run every registered task on a tick and stop running a stopped one', async () => {
    const { scheduler, tick } = createTickScheduler(CHECK_EVERY_MS);
    const task = vi.fn(async () => undefined);
    const handle = scheduler.every(CHECK_EVERY_MS, task);
    await tick();
    handle.stop();
    await tick();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('should not let one failing task stop the tick', async () => {
    const { scheduler, tick } = createTickScheduler(CHECK_EVERY_MS);
    scheduler.every(CHECK_EVERY_MS, async () => { throw new Error('x'); });
    await expect(tick()).resolves.toBeUndefined();
  });
});

describe('AEEP repair ledger reader and reconciler', () => {
  it('should report an unreadable ledger as unavailable, not empty', async () => {
    const reader = createLedgerRepairReader({ listAeepRepairJobs: () => { throw new Error('locked'); } });
    expect(await reader.read()).toEqual({ ok: false });
    expect(await createLedgerRepairReader({ listAeepRepairJobs: () => [] }).read()).toEqual({ ok: true, jobs: [] });
  });

  it('should confirm reconcile only when every target was looked at', async () => {
    const target = { dispatch: {}, jobId: 'j', headSha: 'a'.repeat(40) };
    const make = (result: 'bound' | 'denied' | 'unresolved' | 'throw') => createAeepRepairReconciler({ pending: async () => [target],
      reconcile: async () => { if (result === 'throw') throw new Error('x'); return result; } });
    expect(await make('bound').reconcile()).toBe(true);
    expect(await make('unresolved').reconcile()).toBe(true);
    expect(await make('denied').reconcile()).toBe(false);
    expect(await make('throw').reconcile()).toBe(false);
    expect(await createAeepRepairReconciler({ pending: async () => { throw new Error('x'); }, reconcile: async () => 'bound' }).reconcile()).toBe(false);
  });
});
