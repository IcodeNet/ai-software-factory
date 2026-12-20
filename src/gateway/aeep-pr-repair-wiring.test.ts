import { describe, expect, it, vi } from 'vitest';
import { HEAD_SHA, REPO, makeDispatch } from './__mocks__/makeMockAeepWiring.mock';
import type { AeepPrReconcileResult } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';
import { CHECK_EVERY_MS } from '../scan/wire';
import { AEEP_PR_REPAIR_INTERVAL_MS } from './aeep-pr-repair';
import { createAeepRepairReconciler, createLedgerRepairReader, createTickScheduler, wireAeepRepair } from './aeep-pr-repair-wiring';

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

describe('AEEP repair ledger reader', () => {
  it('should report an unreadable ledger as unavailable, not empty', async () => {
    const reader = createLedgerRepairReader({ listAeepRepairJobs: () => { throw new Error('locked'); } });
    expect(await reader.read()).toEqual({ ok: false });
    expect(await createLedgerRepairReader({ listAeepRepairJobs: () => [] }).read()).toEqual({ ok: true, jobs: [] });
  });
});

describe('AEEP repair reconciler', () => {
  const now = 100 * 60 * 1000;
  const dispatch = makeDispatch();
  const other = makeDispatch('other-task');
  const target = (d = dispatch) => ({ dispatch: d, jobId: 'j', headSha: HEAD_SHA });
  const unresolved = (d = dispatch) => ({ key: d.key, state: 'unresolved' as const, sinceMs: now - 11 * 60 * 1000 });
  const ledgerWith = (...jobs: ReturnType<typeof unresolved>[]) => ({ listAeepRepairJobs: () => jobs });
  const make = (results: Record<string, AeepPrReconcileResult | 'throw'>, targets = [target()], ledger = ledgerWith(unresolved())) =>
    createAeepRepairReconciler({ pending: async () => targets, reconcile: async t => {
      const result = results[parseAeepDispatch(t.dispatch).key] ?? 'unresolved';
      if (result === 'throw') throw new Error('x');
      return result;
    } }, ledger, () => now);

  it('should confirm when every look completed a read, whether or not it bound', async () => {
    for (const result of ['bound', 'existing', 'conflict', 'missing', 'unresolved'] as const)
      expect(await make({ [dispatch.key]: result }).reconcile()).toBe(true);
  });

  it('should not confirm when a look could not read, was denied, threw or answered something unknown', async () => {
    expect(await make({ [dispatch.key]: 'unreadable' }).reconcile()).toBe(false);
    expect(await make({ [dispatch.key]: 'denied' }).reconcile()).toBe(false);
    expect(await make({ [dispatch.key]: 'throw' }).reconcile()).toBe(false);
    expect(await make({ [dispatch.key]: 'surprise' as unknown as 'bound' }).reconcile()).toBe(false);
  });

  it('should still look at every target after one could not be read', async () => {
    const reconcile = vi.fn(async (t: { dispatch: unknown }) => (parseAeepDispatch(t.dispatch).key === dispatch.key ? 'unreadable' as const : 'bound' as const));
    const reconciler = createAeepRepairReconciler({ pending: async () => [target(), target(other)], reconcile }, ledgerWith(), () => now);
    expect(await reconciler.reconcile()).toBe(false);
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it('should not confirm when the list of pending targets is empty but a key is unresolved past the window', async () => {
    expect(await make({}, []).reconcile()).toBe(false);
  });

  it('should confirm an empty list when no key is unresolved past the window', async () => {
    expect(await make({}, [], ledgerWith()).reconcile()).toBe(true);
    expect(await make({}, [], { listAeepRepairJobs: () => [{ ...unresolved(), sinceMs: now - 60_000 }] }).reconcile()).toBe(true);
  });

  it('should not confirm when an unresolved key past the window is missing from the pending list', async () => {
    expect(await make({}, [target()], ledgerWith(unresolved(), unresolved(other))).reconcile()).toBe(false);
    expect(await make({}, [target(), target(other)], ledgerWith(unresolved(), unresolved(other))).reconcile()).toBe(true);
  });

  it('should not confirm when the ledger cannot be read or the pending list cannot be produced', async () => {
    expect(await make({}, [target()], { listAeepRepairJobs: () => { throw new Error('locked'); } }).reconcile()).toBe(false);
    expect(await createAeepRepairReconciler({ pending: async () => { throw new Error('x'); }, reconcile: async () => 'bound' }, ledgerWith(), () => now).reconcile()).toBe(false);
  });

  it('should not confirm a target whose dispatch cannot be parsed', async () => {
    expect(await make({}, [{ dispatch: { nonsense: true } as unknown as ReturnType<typeof makeDispatch>, jobId: 'j', headSha: HEAD_SHA }], ledgerWith()).reconcile()).toBe(false);
  });
});

describe('AEEP repair wiring switch and logging', () => {
  const sink = { close: vi.fn(async () => 'skipped-changed' as const), reopen: async () => true, flag: async () => undefined };
  const base = { ledger: { listAeepRepairJobs: () => [] }, sink, reconcileSource: { pending: async () => [], reconcile: async () => 'bound' as const },
    policy: { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 }, tickEveryMs: CHECK_EVERY_MS };

  it('should register nothing and run nothing when the switch is off', async () => {
    const list = vi.fn(async () => []);
    const wired = wireAeepRepair({ ...base, enabled: false, pullRequests: { listOpenAeepPullRequests: list }, logger: { warn: vi.fn() } });
    await wired.tick();
    expect(list).not.toHaveBeenCalled();
    expect(() => wireAeepRepair({ ...base, enabled: false, tickEveryMs: 1, pullRequests: { listOpenAeepPullRequests: list }, logger: { warn: vi.fn() } })).not.toThrow();
  });

  it('should run the job on the tick when the switch is on', async () => {
    const list = vi.fn(async () => []);
    const wired = wireAeepRepair({ ...base, enabled: true, pullRequests: { listOpenAeepPullRequests: list }, logger: { warn: vi.fn() } });
    await wired.tick();
    expect(list).toHaveBeenCalledTimes(1);
    wired.stop();
  });

  it('should log a failed listing and pass the result on', async () => {
    const warn = vi.fn();
    const onResult = vi.fn();
    const wired = wireAeepRepair({ ...base, enabled: true, pullRequests: { listOpenAeepPullRequests: async () => { throw new Error('too many'); } }, logger: { warn }, onResult });
    await wired.tick();
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'AEEP repair could not list pull requests, so it did nothing this run');
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'listing-failed' }));
    wired.stop();
  });

  it('should log pull requests the run could not finish', async () => {
    const warn = vi.fn();
    const stray = { number: 4, state: 'open', draft: true, headSha: 'c'.repeat(40), author: { id: 1, type: 'User', login: 'x' },
      base: { ref: 'main', repositoryId: 123, repository: REPO }, head: { ref: 'aeep/' + 'a'.repeat(64), repositoryId: 123, repository: REPO } };
    const wired = wireAeepRepair({ ...base, enabled: true, pullRequests: { listOpenAeepPullRequests: async () => [stray] },
      sink: { ...sink, close: async () => { throw new Error('x'); } }, logger: { warn } });
    await wired.tick();
    expect(warn).toHaveBeenCalledWith({ failed: [4] }, 'AEEP repair could not finish some pull requests');
    wired.stop();
  });
});
