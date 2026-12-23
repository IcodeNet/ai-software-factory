import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HEAD_SHA, REPO, makeDispatch } from './__mocks__/makeMockAeepWiring.mock';
import type { AeepPrReconcileResult } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';
import { CHECK_EVERY_MS } from '../scan/wire';
import { AEEP_CLOSE_CLAIM_RETENTION_MS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN, AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS, AEEP_PR_UNRESOLVED_WINDOW_MS, type AeepRepairJobView } from './aeep-pr-repair';
import { AEEP_REVOCATION_MAX_SKEW_MS } from './aeep-pr-gateway';
import { createAeepRepairReconciler, createLedgerCloseClaims, createLedgerHousekeeping, createLedgerRepairReader, createTickScheduler, wireAeepRepair } from './aeep-pr-repair-wiring';
import type { RemoteBranchPort } from '../ports/vcs';
import { HOLD_END_MS, HOLD_HEAD, HOLD_JOB, makeHeldLedger } from './__mocks__/makeMockAeepHold.mock';
import { AEEP_SETTLEMENT_QUIET_MS, type AeepSettlementObserver } from './aeep-settlement';

/** A ledger stand-in that lists the given jobs and grants every claim, so a test can reach the close. */
function grantingLedger(jobs: AeepRepairJobView[] = []) {
  return { listAeepRepairJobs: () => jobs,
    claimAeepClose: vi.fn((key: string, pullRequestNumber: number) => ({ kind: 'claimed' as const, claim: { key, pullRequestNumber, generation: 1 } })),
    beginAeepClose: vi.fn(() => true), completeAeepCloseClaim: vi.fn(() => true), releaseAeepCloseClaim: vi.fn(() => true), markAeepCloseUnconfirmed: vi.fn(() => true) };
}

describe('AEEP close claim over the ledger', () => {
  const handle = { key: 'a'.repeat(64), pullRequestNumber: 12, generation: 4 };

  it('should pass the 10-minute window, the run-timeout lease and the job clock to the ledger', async () => {
    const ledger = grantingLedger();
    const claims = createLedgerCloseClaims(ledger, () => 777);
    await claims.claim(handle.key, 12);
    expect(ledger.claimAeepClose).toHaveBeenCalledWith(handle.key, 12, 777, AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
    expect(AEEP_PR_UNRESOLVED_WINDOW_MS).toBe(600_000);
    await expect(claims.begin(handle)).resolves.toBe(true);
    expect(ledger.beginAeepClose).toHaveBeenCalledWith(handle, 777, AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
  });

  it('should answer a confirmation with the ledger answer, so a voided claim is false', async () => {
    const ledger = grantingLedger();
    ledger.beginAeepClose.mockReturnValue(false);
    await expect(createLedgerCloseClaims(ledger, () => 1).begin(handle)).resolves.toBe(false);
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

  it('should throw when the pending list cannot be read or is not a list, so the run counts the reconcile step as failed', async () => {
    await expect(createAeepRepairReconciler({ pending: async () => { throw new Error('order store down'); }, reconcile: async () => 'bound' }).reconcile()).rejects.toThrow('order store down');
    await expect(createAeepRepairReconciler({ pending: async () => ({}) as never, reconcile: async () => 'bound' }).reconcile()).rejects.toThrow('not a list');
  });

  it('should return an empty set when the pending list is empty, and for a dispatch that cannot be parsed', async () => {
    expect((await make({}, []).reconcile()).size).toBe(0);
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

describe('AEEP repair wiring: housekeeping and stray branches', () => {
  const sink = { close: vi.fn(async () => 'skipped-changed' as const), reopen: async () => true, flag: async () => undefined };
  const reconcileSource = { pending: async () => [], reconcile: async () => 'bound' as const };
  const policy = { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 };
  const key = 'a'.repeat(64);

  it('should keep nonces for twice the message-age limit and claims for 7 days, bounded per run, on the job clock', () => {
    const ledger = { pruneAeepRevocationNonces: vi.fn(() => 4), pruneAeepCloseClaims: vi.fn(() => 5) };
    const h = createLedgerHousekeeping(ledger);
    expect(h.pruneRevocationNonces(9_000_000)).toBe(4);
    expect(h.pruneCloseClaims(9_000_000)).toBe(5);
    expect(ledger.pruneAeepRevocationNonces).toHaveBeenCalledWith(9_000_000, 2 * AEEP_REVOCATION_MAX_SKEW_MS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN);
    expect(ledger.pruneAeepCloseClaims).toHaveBeenCalledWith(9_000_000, AEEP_CLOSE_CLAIM_RETENTION_MS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN);
    expect(AEEP_CLOSE_CLAIM_RETENTION_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('should prune on each tick with the injected clock, and not when the ledger cannot prune', async () => {
    const pruneNonces = vi.fn(() => 0);
    const prune = { pruneAeepRevocationNonces: pruneNonces, pruneAeepCloseClaims: vi.fn(() => 0) };
    const wired = wireAeepRepair({ enabled: true, ledger: { ...grantingLedger(), ...prune }, sink, reconcileSource, policy, tickEveryMs: CHECK_EVERY_MS,
      pullRequests: { listOpenAeepPullRequests: async () => [] }, nowMs: () => 4_242, logger: { warn: vi.fn() } });
    await wired.tick();
    expect(pruneNonces).toHaveBeenCalledWith(4_242, expect.any(Number), expect.any(Number));
    expect(prune.pruneAeepCloseClaims).toHaveBeenCalledWith(4_242, expect.any(Number), expect.any(Number));
    wired.stop();
    const onResult = vi.fn();
    const bare = wireAeepRepair({ enabled: true, ledger: grantingLedger(), sink, reconcileSource, policy, tickEveryMs: CHECK_EVERY_MS,
      pullRequests: { listOpenAeepPullRequests: async () => [] }, logger: { warn: vi.fn() }, onResult });
    await bare.tick();
    expect(onResult.mock.calls[0]?.[0].pruned).toBeUndefined();
    bare.stop();
  });

  it('should delete a stray branch on the tick, asking the order source for the approved head', async () => {
    const sha = 'd'.repeat(40);
    const port: RemoteBranchPort = { listBranches: vi.fn(async () => [{ name: `aeep/${key}`, headSha: sha }]), readBranchPushes: vi.fn(),
      deleteBranch: vi.fn(async () => 'deleted' as const) } as unknown as RemoteBranchPort;
    const info = vi.fn();
    const ledger = { ...grantingLedger([{ key, state: 'revoked', sinceMs: 1_000 }]) };
    const approvedHeadSha = vi.fn(async () => sha);
    const wired = wireAeepRepair({ enabled: true, ledger, sink, reconcileSource, policy, tickEveryMs: CHECK_EVERY_MS, branches: port, approvedHeadSha,
      pullRequests: { listOpenAeepPullRequests: async () => [] }, nowMs: () => 1_000 + 30 * 60_000, logger: { warn: vi.fn(), info } });
    await wired.tick();
    expect(approvedHeadSha).toHaveBeenCalledWith(key);
    expect(port.deleteBranch).toHaveBeenCalledWith({ name: `aeep/${key}`, expectedHeadSha: sha });
    expect(info).toHaveBeenCalledWith({ deleted: [`aeep/${key}`], deletedHeads: [{ name: `aeep/${key}`, headSha: sha }] }, 'AEEP repair removed stray branches');
    wired.stop();
  });

  it('should delete no branch, and still log the run, when the pending read throws (reconcile step failed)', async () => {
    const sha = 'd'.repeat(40);
    const port = { listBranches: vi.fn(async () => [{ name: `aeep/${key}`, headSha: sha }]), readBranchPushes: vi.fn(), deleteBranch: vi.fn(async () => 'deleted' as const) } as unknown as RemoteBranchPort;
    const warn = vi.fn();
    const onResult = vi.fn();
    const down = { pending: async () => { throw new Error('order store down'); }, reconcile: async () => 'bound' as const };
    const wired = wireAeepRepair({ enabled: true, ledger: grantingLedger([{ key, state: 'revoked', sinceMs: 1_000 }]), sink, reconcileSource: down, policy, tickEveryMs: CHECK_EVERY_MS,
      branches: port, approvedHeadSha: async () => sha, pullRequests: { listOpenAeepPullRequests: async () => [] }, nowMs: () => 1_000 + 30 * 60_000, logger: { warn }, onResult });
    await wired.tick();
    expect(port.deleteBranch).not.toHaveBeenCalled();
    expect(onResult.mock.calls[0]?.[0].branches.flagged).toEqual([{ name: `aeep/${key}`, reason: 'reconcile-not-confirmed' }]);
    wired.stop();
  });

  it('should delete no branch when no port is wired', async () => {
    const wired = wireAeepRepair({ enabled: true, ledger: grantingLedger([{ key, state: 'revoked', sinceMs: 1_000 }]), sink, reconcileSource, policy, tickEveryMs: CHECK_EVERY_MS,
      pullRequests: { listOpenAeepPullRequests: async () => [] }, nowMs: () => 1_000 + 30 * 60_000, logger: { warn: vi.fn() } });
    await expect(wired.tick()).resolves.toBeUndefined();
    wired.stop();
  });

  it('should log what a person must look at, with the meaning, and what failed', async () => {
    const warn = vi.fn();
    const port = { listBranches: async () => [{ name: 'aeep/odd', headSha: 'x' }, { name: `aeep/${key}`, headSha: 'd'.repeat(40) }], readBranchPushes: vi.fn(),
      deleteBranch: vi.fn(async () => { throw new Error('lost'); }) } as unknown as RemoteBranchPort;
    const wired = wireAeepRepair({ enabled: true, ledger: grantingLedger([{ key, state: 'revoked', sinceMs: 1_000 }]), sink, reconcileSource, policy, tickEveryMs: CHECK_EVERY_MS,
      branches: port, approvedHeadSha: async () => 'd'.repeat(40), pullRequests: { listOpenAeepPullRequests: async () => [] }, nowMs: () => 1_000 + 30 * 60_000, logger: { warn } });
    await wired.tick();
    expect(warn).toHaveBeenCalledWith({ branches: [expect.objectContaining({ name: 'aeep/odd', reason: 'unrecognised-branch', meaning: expect.stringContaining('shape') })] },
      'AEEP repair needs a person to look at some branches');
    expect(warn).toHaveBeenCalledWith({ failed: [`aeep/${key}`] }, 'AEEP repair could not remove some branches');
    wired.stop();
  });

  it('should log a failed branch listing', async () => {
    const warn = vi.fn();
    const port = { listBranches: async () => { throw new Error('too many'); }, readBranchPushes: vi.fn(), deleteBranch: vi.fn() } as unknown as RemoteBranchPort;
    const wired = wireAeepRepair({ enabled: true, ledger: grantingLedger(), sink, reconcileSource, policy, tickEveryMs: CHECK_EVERY_MS, branches: port,
      pullRequests: { listOpenAeepPullRequests: async () => [] }, logger: { warn } });
    await wired.tick();
    expect(warn).toHaveBeenCalledWith({}, 'AEEP repair could not list branches, so it removed none this run');
    wired.stop();
  });
});

describe('AEEP repair wiring: the closing record settles a reassignment hold (issue #105)', () => {
  const AFTER = HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS;
  const wire = (ledger: ReturnType<typeof makeHeldLedger>['ledger'], key: string, extra: { settlementObserver?: AeepSettlementObserver }, draft = true) => {
    const stray = { number: 7, state: 'open', draft, headSha: HOLD_HEAD, author: { id: 9001, type: 'Bot', login: 'widgets-gateway[bot]' },
      base: { ref: 'main', repositoryId: 123, repository: REPO }, head: { ref: `aeep/${key}`, repositoryId: 123, repository: REPO } };
    const close = vi.fn(async () => 'closed' as const);
    const flag = vi.fn(async () => undefined);
    const wired = wireAeepRepair({ enabled: true, ledger, sink: { close, reopen: async () => true, flag },
      reconcileSource: { pending: async () => [], reconcile: async () => 'unresolved' as const }, pullRequests: { listOpenAeepPullRequests: async () => [stray] },
      policy: { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 }, tickEveryMs: CHECK_EVERY_MS,
      nowMs: () => AFTER + 1_000, logger: { warn: vi.fn() }, ...extra });
    return { wired, close, flag };
  };

  it('should close the stray of a revoked key, record it, read the whole head and report closed-by-repair on the status read', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      const listForSettlement = vi.fn(async () => [{ number: 7, open: false }]);
      const { wired, close } = wire(ledger, dispatch.key, { settlementObserver: { listForSettlement } });
      await wired.tick();
      wired.stop();
      expect(close).toHaveBeenCalledTimes(1);
      expect(listForSettlement).toHaveBeenCalledWith(REPO, `refs/heads/aeep/${dispatch.key}`);
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'closed-by-repair', evidence: 'observer', evidenceAtMs: AFTER + 1_000, settledAtMs: AFTER + 1_000 });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('closed-by-repair');
    } finally { ledger.close(); }
  });

  it('should keep the hold when there is no settlement read, or when it shows the pull request open again', async () => {
    const without = makeHeldLedger();
    const reopened = makeHeldLedger();
    try {
      const a = wire(without.ledger, without.dispatch.key, {});
      await a.wired.tick();
      a.wired.stop();
      const b = wire(reopened.ledger, reopened.dispatch.key, { settlementObserver: { listForSettlement: async () => [{ number: 7, open: true }] } });
      await b.wired.tick();
      b.wired.stop();
      expect(a.close).toHaveBeenCalledTimes(1);
      expect(without.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
      expect(reopened.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { without.ledger.close(); reopened.ledger.close(); }
  });

  it('should bring the hold back when the job lists a pull request settled as closed-by-repair open again, even though it closes it again', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, AFTER, AFTER + 1);
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 7, open: false }] }, AFTER + 2, AEEP_SETTLEMENT_QUIET_MS);
      const { wired, close } = wire(ledger, dispatch.key, { settlementObserver: { listForSettlement: async () => [{ number: 7, open: false }] } });
      await wired.tick();
      wired.stop();
      expect(close).toHaveBeenCalledTimes(1);
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      expect(ledger.readAeepSettlement(dispatch.key)?.contradiction).toEqual({ source: 'repair-listing', seenAtMs: AFTER + 1_000 });
    } finally { ledger.close(); }
  });

  it('should bring the hold back when the reopened pull request is no longer a draft, so the job only flags it', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, AFTER, AFTER + 1);
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 7, open: false }] }, AFTER + 2, AEEP_SETTLEMENT_QUIET_MS);
      const { wired, close, flag } = wire(ledger, dispatch.key, {}, false);
      await wired.tick();
      wired.stop();
      expect(close).not.toHaveBeenCalled();
      expect(flag).toHaveBeenCalledWith(7, 'not-a-draft');
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
    } finally { ledger.close(); }
  });

  it('should bring the hold back over two full repair runs when a reopen lands between the settlement read and its commit', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aeep-two-runs-'));
    const file = path.join(dir, 'ledger.db');
    const { ledger, dispatch } = makeHeldLedger({ file });
    try {
      const stray = { number: 7, state: 'open', draft: true, headSha: HOLD_HEAD, author: { id: 9001, type: 'Bot', login: 'widgets-gateway[bot]' },
        base: { ref: 'main', repositoryId: 123, repository: REPO }, head: { ref: `aeep/${dispatch.key}`, repositoryId: 123, repository: REPO } };
      let now = AFTER + 1_000;
      const close = vi.fn(async () => 'closed' as const);
      // Each settlement read answers "closed": in the first run the reopen lands just after that answer, before the settlement is written.
      const listForSettlement = vi.fn(async () => [{ number: 7, open: false }]);
      const wired = wireAeepRepair({ enabled: true, ledger, sink: { close, reopen: async () => true, flag: vi.fn(async () => undefined) },
        reconcileSource: { pending: async () => [], reconcile: async () => 'unresolved' as const }, pullRequests: { listOpenAeepPullRequests: async () => [stray] },
        policy: { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 }, tickEveryMs: CHECK_EVERY_MS,
        nowMs: () => now, logger: { warn: vi.fn() }, settlementObserver: { listForSettlement } });
      // Run 1: the job lists the stray open, closes it, records the close, reads the head as closed and settles.
      await wired.tick();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('closed-by-repair');
      // Run 2, one tick later: the reopened pull request is listed open before anything is closed, so the hold comes back,
      // and the job closes it again. The second close is kept as a later close and does not settle the hold a second time.
      now += CHECK_EVERY_MS;
      await wired.tick();
      wired.stop();
      expect(close).toHaveBeenCalledTimes(2);
      expect(listForSettlement).toHaveBeenCalledTimes(2);
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      const read = ledger.readAeepSettlement(dispatch.key);
      expect(read).toMatchObject({ outcome: 'closed-by-repair', evidenceAtMs: AFTER + 1_000, contradiction: { source: 'repair-listing', seenAtMs: AFTER + 1_000 + CHECK_EVERY_MS } });
      ledger.close();
      const raw = new Database(file, { readonly: true });
      try {
        expect(raw.prepare<[], { closed_at_ms: number }>('SELECT closed_at_ms FROM aeep_repair_close').all()).toEqual([{ closed_at_ms: AFTER + 1_000 }]);
        expect(raw.prepare<[], { closed_at_ms: number }>('SELECT closed_at_ms FROM aeep_repair_reclose ORDER BY id').all()).toEqual([{ closed_at_ms: AFTER + 1_000 + CHECK_EVERY_MS }]);
      } finally { raw.close(); }
    } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('AEEP repair wiring: the settlement sweep for a hold the repair job did not close (ADR 0144)', () => {
  const AFTER = HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS;
  const policy = { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 };
  const wire = (ledger: ReturnType<typeof makeHeldLedger>['ledger'], extra: { settlementObserver?: AeepSettlementObserver; enabled?: boolean }) =>
    wireAeepRepair({ enabled: extra.enabled ?? true, ledger, sink: { close: vi.fn(async () => 'closed' as const), reopen: async () => true, flag: vi.fn(async () => undefined) },
      reconcileSource: { pending: async () => [], reconcile: async () => 'unresolved' as const }, pullRequests: { listOpenAeepPullRequests: async () => [] },
      policy, tickEveryMs: CHECK_EVERY_MS, nowMs: () => AFTER + 1_000, logger: { warn: vi.fn() },
      ...(extra.settlementObserver === undefined ? {} : { settlementObserver: extra.settlementObserver }) });

  it('should settle a held key with no pull request on its head as did-not-land on the tick', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      const listForSettlement = vi.fn(async () => []);
      const wired = wire(ledger, { settlementObserver: { listForSettlement } });
      await wired.tick();
      wired.stop();
      expect(listForSettlement).toHaveBeenCalledWith(REPO, `refs/heads/aeep/${dispatch.key}`, expect.any(AbortSignal));
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('did-not-land');
    } finally { ledger.close(); }
  });

  it('should read nothing and keep the hold with the switch off, without a settlement read, or after stop', async () => {
    const { ledger } = makeHeldLedger();
    try {
      const listForSettlement = vi.fn(async () => []);
      const off = wire(ledger, { settlementObserver: { listForSettlement }, enabled: false });
      await off.tick();
      const withoutRead = wire(ledger, {});
      await withoutRead.tick();
      withoutRead.stop();
      const stopped = wire(ledger, { settlementObserver: { listForSettlement } });
      stopped.stop();
      await stopped.tick();
      expect(listForSettlement).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });
});
