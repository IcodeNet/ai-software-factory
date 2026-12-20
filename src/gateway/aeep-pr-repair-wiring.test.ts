import { describe, expect, it, vi } from 'vitest';
import { HEAD_SHA, REPO, makeDispatch } from './__mocks__/makeMockAeepWiring.mock';
import type { AeepPrReconcileResult } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';
import { CHECK_EVERY_MS } from '../scan/wire';
import { AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS, AEEP_PR_UNRESOLVED_WINDOW_MS, type AeepRepairJobView } from './aeep-pr-repair';
import { createAeepRepairReconciler, createLedgerCloseClaims, createLedgerRepairReader, createTickScheduler, wireAeepRepair } from './aeep-pr-repair-wiring';

/** A ledger stand-in that lists the given jobs and grants every claim, so a test can reach the close. */
function grantingLedger(jobs: AeepRepairJobView[] = []) {
  return { listAeepRepairJobs: () => jobs,
    claimAeepClose: vi.fn((key: string, pullRequestNumber: number) => ({ kind: 'claimed' as const, claim: { key, pullRequestNumber, generation: 1 } })),
    confirmAeepCloseClaim: vi.fn(() => true), completeAeepCloseClaim: vi.fn(() => true), releaseAeepCloseClaim: vi.fn(() => true), markAeepCloseUnconfirmed: vi.fn(() => true) };
}

describe('AEEP close claim over the ledger', () => {
  const handle = { key: 'a'.repeat(64), pullRequestNumber: 12, generation: 4 };

  it('should pass the 10-minute window, the run-timeout lease and the job clock to the ledger', async () => {
    const ledger = grantingLedger();
    const claims = createLedgerCloseClaims(ledger, () => 777);
    await claims.claim(handle.key, 12);
    expect(ledger.claimAeepClose).toHaveBeenCalledWith(handle.key, 12, 777, AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
    expect(AEEP_PR_UNRESOLVED_WINDOW_MS).toBe(600_000);
    await expect(claims.confirm(handle)).resolves.toBe(true);
    expect(ledger.confirmAeepCloseClaim).toHaveBeenCalledWith(handle, 777, AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
  });

  it('should answer a confirmation with the ledger answer, so a voided claim is false', async () => {
    const ledger = grantingLedger();
    ledger.confirmAeepCloseClaim.mockReturnValue(false);
    await expect(createLedgerCloseClaims(ledger, () => 1).confirm(handle)).resolves.toBe(false);
  });

  it('should pass complete, release and unconfirmed to the matching ledger method with the clock', async () => {
    const ledger = grantingLedger();
    const claims = createLedgerCloseClaims(ledger, () => 55);
    await claims.complete(handle);
    await claims.release(handle);
    await claims.markUnconfirmed(handle);
    expect(ledger.completeAeepCloseClaim).toHaveBeenCalledWith(handle, 55);
    expect(ledger.releaseAeepCloseClaim).toHaveBeenCalledWith(handle, 55);
    expect(ledger.markAeepCloseUnconfirmed).toHaveBeenCalledWith(handle, 55);
  });

  it('should let a ledger error reach the job, which treats it as a failed item', async () => {
    const ledger = grantingLedger();
    ledger.claimAeepClose.mockImplementation(() => { throw new Error('db locked'); });
    await expect(createLedgerCloseClaims(ledger, () => 1).claim(handle.key, 12)).rejects.toThrow('db locked');
  });
});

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
  const dispatch = makeDispatch();
  const other = makeDispatch('other-task');
  const target = (d = dispatch) => ({ dispatch: d, jobId: 'j', headSha: HEAD_SHA });
  const make = (results: Record<string, AeepPrReconcileResult | 'throw'>, targets = [target()]) =>
    createAeepRepairReconciler({ pending: async () => targets, reconcile: async t => {
      const result = results[parseAeepDispatch(t.dispatch).key] ?? 'unresolved';
      if (result === 'throw') throw new Error('x');
      return result;
    } });

  it('should include a key whose look completed a read, whether or not it bound', async () => {
    for (const result of ['bound', 'existing', 'unresolved'] as const)
      expect([...await make({ [dispatch.key]: result }).reconcile()]).toEqual([dispatch.key]);
  });

  it('should leave out a key whose look could not read, was denied, threw or answered something unknown', async () => {
    for (const result of ['unreadable', 'denied', 'throw', 'surprise'] as const)
      expect((await make({ [dispatch.key]: result as AeepPrReconcileResult }).reconcile()).size).toBe(0);
  });

  it('should leave out a key whose look found the ledger inconsistent (conflict or missing)', async () => {
    expect((await make({ [dispatch.key]: 'conflict' }).reconcile()).size).toBe(0);
    expect((await make({ [dispatch.key]: 'missing' }).reconcile()).size).toBe(0);
  });

  it('should still look at every target after one could not be read, and keep the ones that completed', async () => {
    const reconcile = vi.fn(async (t: { dispatch: unknown }) => (parseAeepDispatch(t.dispatch).key === dispatch.key ? 'denied' as const : 'bound' as const));
    const looked = await createAeepRepairReconciler({ pending: async () => [target(), target(other)], reconcile }).reconcile();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect([...looked]).toEqual([other.key]);
  });

  it('should return an empty set when the pending list is empty or cannot be produced, and for a dispatch that cannot be parsed', async () => {
    expect((await make({}, []).reconcile()).size).toBe(0);
    expect((await createAeepRepairReconciler({ pending: async () => { throw new Error('x'); }, reconcile: async () => 'bound' }).reconcile()).size).toBe(0);
    expect((await make({}, [{ dispatch: { nonsense: true } as unknown as ReturnType<typeof makeDispatch>, jobId: 'j', headSha: HEAD_SHA }]).reconcile()).size).toBe(0);
  });
});

describe('AEEP repair wiring switch and logging', () => {
  const sink = { close: vi.fn(async () => 'skipped-changed' as const), reopen: async () => true, flag: async () => undefined };
  const base = { ledger: grantingLedger(), sink, reconcileSource: { pending: async () => [], reconcile: async () => 'bound' as const },
    policy: { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 }, tickEveryMs: CHECK_EVERY_MS };

  it('should register nothing and run nothing when the switch is off', async () => {
    const list = vi.fn(async () => []);
    const wired = wireAeepRepair({ ...base, enabled: false, pullRequests: { listOpenAeepPullRequests: list }, logger: { warn: vi.fn() } });
    await wired.tick();
    expect(list).not.toHaveBeenCalled();
    expect(() => wireAeepRepair({ ...base, enabled: false, tickEveryMs: 1, pullRequests: { listOpenAeepPullRequests: list }, logger: { warn: vi.fn() } })).not.toThrow();
  });

  it.each([[true, 1], ['true', 0], [1, 0], ['yes', 0], [{}, 0], [[], 0], [null, 0], [undefined, 0], [0, 0], ['', 0]])(
    'should register the job only for the boolean true, not for %j', async (enabled, listed) => {
      const list = vi.fn(async () => []);
      const wired = wireAeepRepair({ ...base, enabled: enabled as unknown as boolean, pullRequests: { listOpenAeepPullRequests: list }, logger: { warn: vi.fn() } });
      await wired.tick();
      expect(list).toHaveBeenCalledTimes(listed);
      wired.stop();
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

describe('AEEP repair wiring: a key that crosses the window after the observer ran', () => {
  const dispatch = makeDispatch();
  const startedAt = 7_000_000;
  const minute = 60_000;
  const genuine = { number: 12, state: 'open', draft: true, headSha: 'c'.repeat(40), author: { id: 9001, type: 'Bot', login: 'gateway[bot]' },
    base: { ref: 'main', repositoryId: 123, repository: REPO }, head: { ref: 'aeep/' + dispatch.key, repositoryId: 123, repository: REPO } };
  const run = async (pendingKeys: 'none' | 'looked') => {
    // The clock reads 9 minutes 59 seconds while the observer works and 10 minutes 1 second once it has finished.
    let observed = false;
    const nowMs = () => startedAt + (observed ? 10 * minute + 1_000 : 9 * minute + 59_000);
    const close = vi.fn(async () => 'closed' as const);
    const flag = vi.fn(async () => undefined);
    const wired = wireAeepRepair({ enabled: true, ledger: grantingLedger([{ key: dispatch.key, state: 'unresolved', sinceMs: startedAt }]),
      pullRequests: { listOpenAeepPullRequests: async () => [genuine] }, sink: { close, reopen: async () => true, flag }, nowMs,
      reconcileSource: { pending: async () => { observed = true; return pendingKeys === 'none' ? [] : [{ dispatch, jobId: 'j', headSha: HEAD_SHA }]; }, reconcile: async () => 'unresolved' },
      policy: { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 }, tickEveryMs: CHECK_EVERY_MS, logger: { warn: vi.fn() } });
    await wired.tick();
    wired.stop();
    return { close, flag };
  };

  it('should leave the pull request open and flag it when the pending list is empty', async () => {
    const { close, flag } = await run('none');
    expect(close).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(12, 'reconcile-not-confirmed');
  });

  it('should close it once the observer really did look at that key', async () => {
    const { close, flag } = await run('looked');
    expect(close).toHaveBeenCalledTimes(1);
    expect(flag).not.toHaveBeenCalled();
  });
});
