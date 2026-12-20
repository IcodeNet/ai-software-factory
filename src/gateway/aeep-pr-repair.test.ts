import { describe, expect, it, vi } from 'vitest';
import {
  AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN, AEEP_PR_UNRESOLVED_WINDOW_MS,
  planAeepPrRepair, runAeepPrRepair, startAeepPrRepairJob,
  type AeepRepairJobDeps, type AeepRepairJobView, type AeepRepairLedgerSnapshot, type AeepRepairPolicy,
  type AeepRepairPullRequest, type AeepRepairScheduler, type AeepRepairSink,
} from './aeep-pr-repair';

const botId = 4242;
const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const now = 10_000_000;
const policy: AeepRepairPolicy = { repository: 'example/widgets', repositoryId: 77, baseBranch: 'main', gatewayAuthorId: botId, nowMs: now };

function pr(over: Partial<AeepRepairPullRequest> & { number: number }, key = keyA): AeepRepairPullRequest {
  return { state: 'open', draft: true, headSha: 'c'.repeat(40), author: { id: botId, type: 'Bot', login: 'widgets-gateway[bot]' },
    base: { ref: 'main', repositoryId: 77, repository: 'example/widgets' },
    head: { ref: 'aeep/' + key, repositoryId: 77, repository: 'example/widgets' }, ...over };
}
const foreign = (number: number, key = keyA) => pr({ number, author: { id: 9, type: 'User', login: 'stranger' } }, key);
const ledgerOf = (...jobs: AeepRepairJobView[]): AeepRepairLedgerSnapshot => ({ ok: true, jobs });
const plan = (l: AeepRepairLedgerSnapshot, prs: AeepRepairPullRequest[], p = policy) => planAeepPrRepair(l, prs, p).actions;

describe('AEEP repair interval', () => {
  it('should run every 15 minutes and treat 10 minutes as the unresolved window', () => {
    expect(AEEP_PR_REPAIR_INTERVAL_MS).toBe(900_000);
    expect(AEEP_PR_UNRESOLVED_WINDOW_MS).toBe(600_000);
  });
});

describe('AEEP repair plan: foreign authors', () => {
  it('should close a pull request on an aeep head authored by someone else', () => {
    expect(plan(ledgerOf(), [foreign(1)])).toEqual([{ kind: 'close', number: 1, reason: 'foreign-author', expectedHeadSha: 'c'.repeat(40), requireDraft: false }]);
  });

  it('should close all 10 foreign pull requests on one head and leave the bound genuine one', () => {
    const foreigners = Array.from({ length: 10 }, (_, i) => foreign(100 + i));
    const actions = plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 5 }), ...foreigners]);
    expect(actions.filter(a => a.kind === 'close' && a.reason === 'foreign-author')).toHaveLength(10);
    expect(actions.find(a => a.number === 5)).toEqual({ kind: 'leave', number: 5, reason: 'bound-genuine' });
  });

  it('should treat a forged login with the wrong id as foreign', () => {
    const forged = pr({ number: 3, author: { id: 1, type: 'Bot', login: 'widgets-gateway[bot]' } });
    expect(plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 3 }), [forged])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
  });

  it('should treat the right id with type User as foreign', () => {
    const user = pr({ number: 3, author: { id: botId, type: 'User', login: 'widgets-gateway[bot]' } });
    expect(plan(ledgerOf(), [user])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
  });

  it('should close a foreign pull request on another base', () => {
    const other = { ...foreign(4), base: { ref: 'release', repositoryId: 77, repository: 'example/widgets' } };
    expect(plan(ledgerOf(), [other])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
  });
});

describe('AEEP repair plan: gateway pull requests', () => {
  it('should close a duplicate for a key bound to another pull request', () => {
    const actions = plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 5 }), pr({ number: 6 })]);
    expect(actions).toEqual([{ kind: 'leave', number: 5, reason: 'bound-genuine' },
      { kind: 'close', number: 6, reason: 'duplicate-of-bound', expectedHeadSha: 'c'.repeat(40), requireDraft: true }]);
  });

  it('should leave a reopened genuine pull request that is still bound', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 5 })])).toEqual([{ kind: 'leave', number: 5, reason: 'bound-genuine' }]);
  });

  it('should flag, not close, a bound pull request that a person marked ready', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 5, draft: false })])).toEqual([{ kind: 'flag', number: 5, reason: 'not-a-draft' }]);
  });

  it('should flag, not close, a ready duplicate', () => {
    const actions = plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 6, draft: false })]);
    expect(actions).toEqual([{ kind: 'flag', number: 6, reason: 'not-a-draft' }]);
  });

  it('should close a pull request whose key was revoked or cancelled', () => {
    for (const state of ['revoked', 'cancelled'] as const)
      expect(plan(ledgerOf({ key: keyA, state }), [pr({ number: 7 })])[0]).toMatchObject({ kind: 'close', reason: 'revoked-or-cancelled' });
  });

  it('should flag the bound pull request when its key is also revoked', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'revoked', boundPullRequestNumber: 7 }), [pr({ number: 7 })])).toEqual([{ kind: 'flag', number: 7, reason: 'bound-but-revoked' }]);
  });

  it('should leave an unresolved key inside the window and close it after the window', () => {
    const inside = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS + 1 });
    const after = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS });
    expect(plan(inside, [pr({ number: 8 })])[0]).toEqual({ kind: 'leave', number: 8, reason: 'unresolved-within-window' });
    expect(plan(after, [pr({ number: 8 })])[0]).toMatchObject({ kind: 'close', reason: 'unresolved-after-window' });
  });

  it('should flag an unresolved key with no usable time or a time in the future', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'unresolved' }), [pr({ number: 8 })])[0]).toEqual({ kind: 'flag', number: 8, reason: 'unresolved-time-unknown' });
    expect(plan(ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now + 1 }), [pr({ number: 8 })])[0]).toEqual({ kind: 'flag', number: 8, reason: 'unresolved-time-unknown' });
  });

  it('should leave a started effect inside the window and flag it past the window', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'started', sinceMs: now - 1000 }), [pr({ number: 9 })])[0]).toEqual({ kind: 'leave', number: 9, reason: 'in-flight-window' });
    expect(plan(ledgerOf({ key: keyA, state: 'started', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS }), [pr({ number: 9 })])[0]).toEqual({ kind: 'flag', number: 9, reason: 'started-past-window' });
  });

  it('should flag a gateway pull request on another base without closing it', () => {
    const other = pr({ number: 10, base: { ref: 'release', repositoryId: 77, repository: 'example/widgets' } });
    expect(plan(ledgerOf({ key: keyA, state: 'revoked' }), [other])).toEqual([{ kind: 'flag', number: 10, reason: 'outside-pinned-scope' }]);
  });

  it('should flag a gateway pull request from another repository id', () => {
    const other = pr({ number: 10, head: { ref: 'aeep/' + keyA, repositoryId: 78, repository: 'example/widgets' } });
    expect(plan(ledgerOf({ key: keyA, state: 'revoked' }), [other])[0]).toMatchObject({ kind: 'flag', reason: 'outside-pinned-scope' });
  });

  it('should flag a gateway pull request with a malformed head', () => {
    const odd = pr({ number: 11, head: { ref: 'aeep/not-a-key', repositoryId: 77, repository: 'example/widgets' } });
    expect(plan(ledgerOf(), [odd])).toEqual([{ kind: 'flag', number: 11, reason: 'unrecognised-head' }]);
  });

  it('should flag a gateway pull request for a key the ledger does not know (empty ledger)', () => {
    expect(plan(ledgerOf(), [pr({ number: 12 })])).toEqual([{ kind: 'flag', number: 12, reason: 'unknown-key' }]);
  });

  it('should flag when the ledger holds two different entries for one key', () => {
    const l = ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 1 }, { key: keyA, state: 'revoked' });
    expect(plan(l, [pr({ number: 13 })])).toEqual([{ kind: 'flag', number: 13, reason: 'ledger-ambiguous' }]);
  });

  it('should flag a bound key with no usable pull request number', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'bound' }), [pr({ number: 14 })])).toEqual([{ kind: 'flag', number: 14, reason: 'bound-number-missing' }]);
  });

  it('should flag an unknown ledger state', () => {
    const l = ledgerOf({ key: keyA, state: 'mystery' as AeepRepairJobView['state'] });
    expect(plan(l, [pr({ number: 15 })])).toEqual([{ kind: 'flag', number: 15, reason: 'unknown-state' }]);
  });

  it('should leave closed pull requests and heads outside aeep', () => {
    const closed = pr({ number: 16, state: 'closed' });
    const other = { ...foreign(17), head: { ref: 'feature/x', repositoryId: 77, repository: 'example/widgets' } };
    expect(plan(ledgerOf(), [closed, other])).toEqual([{ kind: 'leave', number: 16, reason: 'not-open' }, { kind: 'leave', number: 17, reason: 'not-aeep-head' }]);
  });

  it('should flag a pull request number listed twice and close neither copy', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'revoked' }), [pr({ number: 18 }), foreign(18)])).toEqual([{ kind: 'flag', number: 18, reason: 'inconsistent-listing' }]);
  });

  it('should keep keys apart', () => {
    const l = ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }, { key: keyB, state: 'revoked' });
    const actions = plan(l, [pr({ number: 5 }), pr({ number: 20 }, keyB)]);
    expect(actions.map(a => a.kind + ':' + a.number)).toEqual(['leave:5', 'close:20']);
  });

  it('should cap closes per run and flag the rest', () => {
    const many = Array.from({ length: AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN + 3 }, (_, i) => foreign(i + 1));
    const actions = plan(ledgerOf(), many);
    expect(actions.filter(a => a.kind === 'close')).toHaveLength(25);
    expect(actions.filter(a => a.kind === 'flag' && a.reason === 'close-cap-exceeded')).toHaveLength(3);
  });
});

describe('AEEP repair plan: ledger read failure', () => {
  it('should produce no close action at all when the ledger is unavailable', () => {
    const prs = [foreign(1), foreign(2), pr({ number: 3 }), pr({ number: 4 }, keyB)];
    const result = planAeepPrRepair({ ok: false }, prs, policy);
    expect(result.ledgerAvailable).toBe(false);
    expect(result.actions.filter(a => a.kind === 'close')).toEqual([]);
    expect(result.actions.every(a => a.kind === 'flag' && a.reason === 'ledger-unavailable')).toBe(true);
  });
});

function fakeSink(over: Partial<AeepRepairSink> = {}) {
  const close = vi.fn(async (): Promise<'closed' | 'skipped-changed'> => 'closed');
  const flag = vi.fn(async () => undefined);
  return { close, flag, sink: { close, flag, ...over } as AeepRepairSink };
}
function deps(over: Partial<AeepRepairJobDeps> & { sink: AeepRepairSink }, prs: AeepRepairPullRequest[], ledger: () => Promise<AeepRepairLedgerSnapshot>): AeepRepairJobDeps {
  return { ledger: { read: ledger }, pullRequests: { listOpenAeepPullRequests: async () => prs },
    policy: { repository: policy.repository, repositoryId: 77, baseBranch: 'main', gatewayAuthorId: botId }, nowMs: () => now, ...over };
}

describe('AEEP repair run', () => {
  it('should close foreign and duplicate pull requests through the sink', async () => {
    const { sink, close } = fakeSink();
    const d = deps({ sink }, [pr({ number: 5 }), pr({ number: 6 }), foreign(7)], async () => ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }));
    const r = await runAeepPrRepair(d);
    expect(r.closed).toEqual([6, 7]);
    expect(close).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledWith({ number: 6, reason: 'duplicate-of-bound', expectedHeadSha: 'c'.repeat(40), requireDraft: true });
  });

  it('should make no close call when the ledger read throws', async () => {
    const { sink, close, flag } = fakeSink();
    const r = await runAeepPrRepair(deps({ sink }, [foreign(1), pr({ number: 2 })], async () => { throw new Error('db locked'); }));
    expect(close).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledTimes(2);
    expect(r.plan.ledgerAvailable).toBe(false);
  });

  it('should make no close call when the ledger reports a failed read', async () => {
    const { sink, close } = fakeSink();
    await runAeepPrRepair(deps({ sink }, [foreign(1)], async () => ({ ok: false })));
    expect(close).not.toHaveBeenCalled();
  });

  it('should do nothing when listing fails', async () => {
    const { sink, close, flag } = fakeSink();
    const d = deps({ sink, pullRequests: { listOpenAeepPullRequests: async () => { throw new Error('offline'); } } }, [], async () => ledgerOf());
    expect((await runAeepPrRepair(d)).outcome).toBe('listing-failed');
    expect(close).not.toHaveBeenCalled();
    expect(flag).not.toHaveBeenCalled();
  });

  it('should record a skipped close when the pull request changed, and carry on after a failed close', async () => {
    const close = vi.fn()
      .mockResolvedValueOnce('skipped-changed').mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('closed');
    const { sink } = fakeSink({ close });
    const r = await runAeepPrRepair(deps({ sink }, [foreign(1), foreign(2), foreign(3)], async () => ledgerOf()));
    expect(r).toMatchObject({ skipped: [1], failed: [2], closed: [3] });
  });

  it('should flag a ready pull request and not close it', async () => {
    const { sink, close, flag } = fakeSink();
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 5, draft: false })], async () => ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 })));
    expect(close).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(5, 'not-a-draft');
    expect(r.flagged).toEqual([5]);
  });
});

describe('AEEP repair scheduling', () => {
  function fakeScheduler() {
    let tick: () => Promise<void> = async () => undefined;
    const stop = vi.fn();
    const every = vi.fn((_ms: number, task: () => Promise<void>) => { tick = task; return { stop }; });
    return { every, stop, tick: () => tick(), scheduler: { every } as AeepRepairScheduler };
  }

  it('should register the job at the 15-minute interval', () => {
    const s = fakeScheduler();
    startAeepPrRepairJob(s.scheduler, deps({ sink: fakeSink().sink }, [], async () => ledgerOf()));
    expect(s.every).toHaveBeenCalledWith(900_000, expect.any(Function));
  });

  it('should skip a tick while the previous run is still going', async () => {
    const s = fakeScheduler();
    let release: () => void = () => undefined;
    const gate = new Promise<AeepRepairLedgerSnapshot>(r => { release = () => r(ledgerOf()); });
    const read = vi.fn(() => gate);
    startAeepPrRepairJob(s.scheduler, deps({ sink: fakeSink().sink }, [], read));
    const first = s.tick();
    await s.tick();
    release();
    await first;
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('should survive a run that throws and run again at the next tick', async () => {
    const s = fakeScheduler();
    const read = vi.fn(async () => ledgerOf());
    const d = deps({ sink: fakeSink().sink }, [], read);
    d.pullRequests = { listOpenAeepPullRequests: vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue([]) };
    startAeepPrRepairJob(s.scheduler, d);
    await s.tick();
    await s.tick();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
