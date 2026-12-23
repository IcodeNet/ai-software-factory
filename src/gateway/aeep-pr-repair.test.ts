import { describe, expect, it, vi } from 'vitest';
import {
  AEEP_PR_REPAIR_INTERVAL_MS, AeepNothingSentError, AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN, AEEP_PR_REPAIR_RUN_TIMEOUT_MS, AEEP_PR_UNRESOLVED_WINDOW_MS,
  ledgerStillAllowsClose, planAeepPrRepair, runAeepPrRepair, startAeepPrRepairJob,
  type AeepCloseClaimHandle, type AeepCloseClaims, type AeepRepairJobDeps, type AeepRepairJobView, type AeepRepairLedgerSnapshot, type AeepRepairPolicy,
  type AeepRepairPullRequest, type AeepRepairScheduler, type AeepRepairSink,
} from './aeep-pr-repair';
import { sinkContract } from './__mocks__/aeepSinkContract.mock';

const botId = 4242;
const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const now = 10_000_000;
const policy: AeepRepairPolicy = { repository: 'example/widgets', repositoryId: 77, baseBranch: 'main', gatewayAuthorId: botId, nowMs: now, reconciledKeys: new Set([keyA, keyB]) };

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
    expect(plan(ledgerOf(), [foreign(1)])).toEqual([{ kind: 'close', number: 1, reason: 'foreign-author', expectedHeadSha: 'c'.repeat(40), requireDraft: true, key: keyA }]);
  });

  it('should close all 10 foreign pull requests on a revoked head and close none on a bound one', () => {
    const foreigners = Array.from({ length: 10 }, (_, i) => foreign(100 + i));
    const revoked = plan(ledgerOf({ key: keyA, state: 'revoked' }), foreigners);
    expect(revoked.filter(a => a.kind === 'close' && a.reason === 'foreign-author')).toHaveLength(10);
    const actions = plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 5 }), ...foreigners]);
    expect(actions.filter(a => a.kind === 'close')).toEqual([]);
    expect(actions.filter(a => a.kind === 'flag' && a.reason === 'foreign-author-key-active')).toHaveLength(10);
    expect(actions.find(a => a.number === 5)).toEqual({ kind: 'leave', number: 5, reason: 'bound-genuine' });
  });

  it('should treat a forged login with the wrong id as foreign, and flag it when its key is bound to another number', () => {
    const forged = pr({ number: 3, author: { id: 1, type: 'Bot', login: 'widgets-gateway[bot]' } });
    expect(plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 99 }), [forged])).toEqual([{ kind: 'flag', number: 3, reason: 'foreign-author-key-active' }]);
    expect(plan(ledgerOf({ key: keyA, state: 'revoked' }), [forged])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
  });

  // A wrong `gatewayAuthorId` makes a genuine in-flight draft look foreign; it must never be closed for that.
  it('should flag, not close, a foreign-looking draft whose key is started, unresolved or bound', () => {
    const states: AeepRepairJobView[] = [
      { key: keyA, state: 'started', sinceMs: now - 1000 },
      { key: keyA, state: 'started', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS - 1 },
      { key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS - 1 },
      { key: keyA, state: 'bound', boundPullRequestNumber: 99 },
    ];
    for (const job of states) {
      expect(plan(ledgerOf(job), [foreign(4)])).toEqual([{ kind: 'flag', number: 4, reason: 'foreign-author-key-active' }]);
    }
    const wrongId = { ...policy, gatewayAuthorId: 1 };
    expect(plan(ledgerOf({ key: keyA, state: 'started', sinceMs: now - 1000 }), [pr({ number: 4 })], wrongId))
      .toEqual([{ kind: 'flag', number: 4, reason: 'foreign-author-key-active' }]);
  });

  it('should still close a foreign draft whose key is unknown, revoked or cancelled', () => {
    for (const l of [ledgerOf(), ledgerOf({ key: keyB, state: 'started', sinceMs: now - 1000 }),
      ledgerOf({ key: keyA, state: 'revoked' }), ledgerOf({ key: keyA, state: 'cancelled' })]) {
      expect(plan(l, [foreign(4)])[0]).toMatchObject({ kind: 'close', number: 4, reason: 'foreign-author', key: keyA });
    }
  });

  it('should treat the right id with type User as foreign', () => {
    const user = pr({ number: 3, author: { id: botId, type: 'User', login: 'widgets-gateway[bot]' } });
    expect(plan(ledgerOf(), [user])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
  });

  // Decision: only the gateway may use `aeep/` heads, so a foreign draft is closed whatever its base or repository.
  it('should close a foreign draft pull request on another base, by design', () => {
    const other = { ...foreign(4), base: { ref: 'release', repositoryId: 77, repository: 'example/widgets' } };
    expect(plan(ledgerOf(), [other])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
  });

  it('should flag, not close, a foreign pull request that is no longer a draft', () => {
    expect(plan(ledgerOf(), [{ ...foreign(4), draft: false }])).toEqual([{ kind: 'flag', number: 4, reason: 'not-a-draft' }]);
  });

  it('should flag a foreign pull request whose key is ambiguous in the ledger', () => {
    const l = ledgerOf({ key: keyA, state: 'revoked' }, { key: keyA, state: 'cancelled' });
    expect(plan(l, [foreign(4)])).toEqual([{ kind: 'flag', number: 4, reason: 'ledger-ambiguous' }]);
  });
});

describe('AEEP repair plan: a bound pull request is never closed', () => {
  it('should flag a bound pull request that looks foreign because the configured bot id is wrong', () => {
    const wrongId = { ...policy, gatewayAuthorId: 1 };
    const l = ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 });
    expect(plan(l, [pr({ number: 5 })], wrongId)).toEqual([{ kind: 'flag', number: 5, reason: 'foreign-author-key-active' }]);
  });

  it('should flag as bound-elsewhere a foreign pull request on a revoked key when another key binds its number', () => {
    const l = ledgerOf({ key: keyA, state: 'revoked' }, { key: keyB, state: 'bound', boundPullRequestNumber: 5 });
    expect(plan(l, [foreign(5)])).toEqual([{ kind: 'flag', number: 5, reason: 'bound-elsewhere' }]);
  });

  it('should flag a bound pull request whose author is genuinely not the bot', () => {
    const l = ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 });
    const person = pr({ number: 5, author: { id: 9, type: 'User', login: 'someone' } });
    expect(plan(l, [person])).toEqual([{ kind: 'flag', number: 5, reason: 'foreign-author-key-active' }]);
  });

  it('should flag, not close, a bound pull request whose head names a different revoked key', () => {
    const l = ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }, { key: keyB, state: 'revoked' });
    expect(plan(l, [pr({ number: 5 }, keyB)])).toEqual([{ kind: 'flag', number: 5, reason: 'bound-elsewhere' }]);
  });

  it('should flag, not close, a bound pull request whose head names a different unresolved key past the window', () => {
    const l = ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 },
      { key: keyB, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS - 1 });
    expect(plan(l, [pr({ number: 5 }, keyB)])).toEqual([{ kind: 'flag', number: 5, reason: 'bound-elsewhere' }]);
  });

  it('should count a number bound by a revoked job as bound', () => {
    const l = ledgerOf({ key: keyA, state: 'revoked', boundPullRequestNumber: 5 }, { key: keyB, state: 'revoked' });
    expect(plan(l, [pr({ number: 5 }, keyB)])).toEqual([{ kind: 'flag', number: 5, reason: 'bound-elsewhere' }]);
  });
});

describe('AEEP repair plan: guards on times, commits and malformed items', () => {
  it('should flag an unresolved key whose time is 0, negative, not finite or in the future', () => {
    for (const sinceMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, now + 1])
      expect(plan(ledgerOf({ key: keyA, state: 'unresolved', sinceMs }), [pr({ number: 8 })])).toEqual([{ kind: 'flag', number: 8, reason: 'unresolved-time-unknown' }]);
  });

  it('should flag a close whose head commit is not 40 or 64 hex characters', () => {
    for (const headSha of ['', 'c'.repeat(39), 'c'.repeat(41), 'C'.repeat(40), 'g'.repeat(40), 'c'.repeat(40) + '\n'])
      expect(plan(ledgerOf(), [{ ...foreign(1), headSha }])).toEqual([{ kind: 'flag', number: 1, reason: 'invalid-head-sha' }]);
  });

  it('should accept a 64-character head commit', () => {
    expect(plan(ledgerOf(), [{ ...foreign(1), headSha: 'd'.repeat(64) }])[0]).toMatchObject({ kind: 'close' });
  });

  it('should flag one malformed pull request and still plan the others', () => {
    const broken = { ...foreign(2), head: null } as unknown as AeepRepairPullRequest;
    const result = planAeepPrRepair(ledgerOf(), [foreign(1), broken, null as unknown as AeepRepairPullRequest, foreign(3)], policy);
    expect(result.actions.map(a => a.kind + ':' + a.number)).toEqual(['close:1', 'flag:2', 'close:3']);
    expect(result.actions[1]).toMatchObject({ reason: 'malformed-pull-request' });
    expect(result.unnumberedMalformed).toBe(1);
  });
});

describe('AEEP repair plan: head shape', () => {
  const headed = (ref: string) => pr({ number: 30, head: { ref, repositoryId: 77, repository: 'example/widgets' } });
  const ledger = ledgerOf({ key: keyA, state: 'revoked' });
  const unrecognised = [{ kind: 'flag', number: 30, reason: 'unrecognised-head' }];

  it('should flag an aeep head with extra characters after, before or around the key', () => {
    for (const ref of ['aeep/' + keyA + 'x', 'aeep/' + keyA + '/more', 'aeep/x' + keyA, 'aeep/aeep/' + keyA, 'aeep/' + keyA + '\n'])
      expect(plan(ledger, [headed(ref)])).toEqual(unrecognised);
  });

  it('should flag an upper-case key', () => {
    expect(plan(ledger, [headed('aeep/' + keyA.toUpperCase())])).toEqual(unrecognised);
  });

  it('should leave an AEEP/ head in another case, which is a different branch name', () => {
    expect(plan(ledger, [headed('AEEP/' + keyA)])).toEqual([{ kind: 'leave', number: 30, reason: 'not-aeep-head' }]);
  });

  it('should close a foreign draft on a head that is not a key, with no key to re-check', () => {
    const odd = { ...foreign(31), head: { ref: 'aeep/not-a-key', repositoryId: 77, repository: 'example/widgets' } };
    expect(plan(ledgerOf(), [odd])[0]).toMatchObject({ kind: 'close', reason: 'foreign-author' });
    expect((plan(ledgerOf(), [odd])[0] as { key?: string }).key).toBeUndefined();
  });
});

describe('AEEP repair plan: reconcile precondition', () => {
  const unresolvedPast = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS });

  it('should close an unresolved key past the window only when a reconcile succeeded', () => {
    expect(plan(unresolvedPast, [pr({ number: 8 })])[0]).toMatchObject({ kind: 'close', reason: 'unresolved-after-window' });
    expect(plan(unresolvedPast, [pr({ number: 8 })], { ...policy, reconciledKeys: new Set() })).toEqual([{ kind: 'flag', number: 8, reason: 'reconcile-not-confirmed' }]);
    const { reconciledKeys: _omit, ...noReconcile } = policy;
    expect(plan(unresolvedPast, [pr({ number: 8 })], noReconcile)).toEqual([{ kind: 'flag', number: 8, reason: 'reconcile-not-confirmed' }]);
  });

  it('should not need a reconcile for the other closes', () => {
    expect(plan(ledgerOf({ key: keyA, state: 'revoked' }), [pr({ number: 7 })], { ...policy, reconciledKeys: new Set() })[0]).toMatchObject({ kind: 'close' });
  });

  it('should flag a key the reconciler did not look at even when another key was looked at', () => {
    expect(plan(unresolvedPast, [pr({ number: 8 })], { ...policy, reconciledKeys: new Set([keyB]) })).toEqual([{ kind: 'flag', number: 8, reason: 'reconcile-not-confirmed' }]);
  });

  // `sinceMs` is the ORIGINAL start of the effect and is kept when the key turns unresolved.
  it('should close at minute 15 a key started at minute 0 and unresolved at minute 10', () => {
    const minute = 60_000;
    const startedAt = 1_000_000;
    const l = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: startedAt });
    const at = (m: number) => ({ ...policy, nowMs: startedAt + m * minute });
    expect(plan(l, [pr({ number: 8 })], at(9))[0]).toMatchObject({ kind: 'leave', reason: 'unresolved-within-window' });
    expect(plan(l, [pr({ number: 8 })], at(15))[0]).toMatchObject({ kind: 'close', reason: 'unresolved-after-window' });
    expect(plan(l, [pr({ number: 8 })], { ...at(15), reconciledKeys: new Set() })[0]).toMatchObject({ kind: 'flag', reason: 'reconcile-not-confirmed' });
  });
});

describe('AEEP repair plan: gateway pull requests', () => {
  it('should close a duplicate for a key bound to another pull request', () => {
    const actions = plan(ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }), [pr({ number: 5 }), pr({ number: 6 })]);
    expect(actions).toEqual([{ kind: 'leave', number: 5, reason: 'bound-genuine' },
      { kind: 'close', number: 6, reason: 'duplicate-of-bound', expectedHeadSha: 'c'.repeat(40), requireDraft: true,
        key: keyA, keyState: 'bound', keyBoundTo: 5 }]);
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
  const reopen = vi.fn(async () => true);
  return { close, flag, reopen, sink: { close, flag, reopen, ...over } as AeepRepairSink };
}

/** A recording claim store. `claim` grants generation 1 unless told otherwise; every call is logged in order. */
function fakeClaims(over: Partial<AeepCloseClaims> = {}) {
  const calls: string[] = [];
  const handle: AeepCloseClaimHandle = { key: keyA, pullRequestNumber: 0, generation: 1 };
  const store: AeepCloseClaims = {
    claim: async (key, pullRequestNumber) => { calls.push('claim'); return { kind: 'claimed', claim: { ...handle, key, pullRequestNumber } }; },
    begin: async () => { calls.push('begin'); return true; },
    complete: async () => { calls.push('complete'); },
    release: async () => { calls.push('release'); },
    markUnconfirmed: async () => { calls.push('unconfirmed'); },
    ...over,
  };
  return { calls, store };
}
function deps(over: Partial<AeepRepairJobDeps> & { sink: AeepRepairSink }, prs: AeepRepairPullRequest[], ledger: () => Promise<AeepRepairLedgerSnapshot>): AeepRepairJobDeps {
  return { ledger: { read: ledger }, pullRequests: { listOpenAeepPullRequests: async () => prs },
    policy: { repository: policy.repository, repositoryId: 77, baseBranch: 'main', gatewayAuthorId: botId }, nowMs: () => now, ...over };
}

describe('AEEP repair run', () => {
  it('should close foreign and duplicate pull requests through the sink', async () => {
    const { sink, close } = fakeSink();
    const d = deps({ sink }, [pr({ number: 5 }), pr({ number: 6 }), foreign(7, keyB)], async () => ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }));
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

  it('should run the reconcile before listing and reading the ledger, and close an unresolved key only after it succeeds', async () => {
    const order: string[] = [];
    const { sink, close, flag } = fakeSink();
    const l = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS });
    const d = deps({ sink, closeClaims: fakeClaims().store, reconcile: { reconcile: async () => { order.push('reconcile'); return new Set([keyA]); } },
      pullRequests: { listOpenAeepPullRequests: async () => { order.push('list'); return [pr({ number: 8 })]; } } }, [],
    async () => { order.push('ledger'); return l; });
    const r = await runAeepPrRepair(d);
    expect(order.slice(0, 3)).toEqual(['reconcile', 'list', 'ledger']);
    expect(r).toMatchObject({ reconciled: true, closed: [8] });
    expect(close).toHaveBeenCalledTimes(1);
    expect(flag).not.toHaveBeenCalled();
  });

  it('should flag, not close, an unresolved key when the reconcile is missing, false or throws', async () => {
    const l = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS });
    const variants: Array<AeepRepairJobDeps['reconcile']> = [undefined, { reconcile: async () => new Set<string>() }, { reconcile: async () => false as unknown as Set<string> }, { reconcile: async () => { throw new Error('x'); } }];
    for (const reconcile of variants) {
      const { sink, close, flag } = fakeSink();
      const r = await runAeepPrRepair(deps({ sink, reconcile }, [pr({ number: 8 })], async () => l));
      expect(r.reconciled).toBe(false);
      expect(close).not.toHaveBeenCalled();
      expect(flag).toHaveBeenCalledWith(8, 'reconcile-not-confirmed');
    }
  });
});

describe('AEEP repair run: a key that crosses the window after the observer ran', () => {
  it('should leave the pull request open and flag it when the clock passes 10 minutes between the reconcile and the plan, with an empty pending list', async () => {
    const startedAt = 5_000_000;
    const l = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: startedAt });
    const clock = [startedAt + AEEP_PR_UNRESOLVED_WINDOW_MS - 1_000, startedAt + AEEP_PR_UNRESOLVED_WINDOW_MS + 1_000];
    let reads = 0;
    const { sink, close, flag } = fakeSink();
    const d = deps({ sink, reconcile: { reconcile: async () => { reads = 1; return new Set<string>(); } }, nowMs: () => clock[reads] ?? 0 },
      [pr({ number: 12 })], async () => l);
    const r = await runAeepPrRepair(d);
    expect(close).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(12, 'reconcile-not-confirmed');
    expect(r).toMatchObject({ closed: [], flagged: [12] });
  });

  it('should flag a key that turns unresolved after the observer ran, and close one the observer did look at', async () => {
    const l = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS }, { key: keyB, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS });
    const { sink, close, flag } = fakeSink();
    const r = await runAeepPrRepair(deps({ sink, closeClaims: fakeClaims().store, reconcile: { reconcile: async () => new Set([keyA]) } }, [pr({ number: 8 }), pr({ number: 9 }, keyB)], async () => l));
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ number: 8 }));
    expect(flag).toHaveBeenCalledWith(9, 'reconcile-not-confirmed');
    expect(r).toMatchObject({ closed: [8], flagged: [9] });
  });
});

describe('AEEP repair run: the atomic close claim', () => {
  const stray = (): AeepRepairJobView => ({ key: keyA, state: 'unresolved', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS });
  const looked = { reconcile: async () => new Set([keyA]) };
  const run = (sink: AeepRepairSink, closeClaims: AeepCloseClaims | undefined, prs = [pr({ number: 8 })]) =>
    runAeepPrRepair(deps({ sink, closeClaims, reconcile: looked }, prs, async () => ledgerOf(stray())));

  it('should claim, confirm, close and complete, in that order, for an unresolved stray', async () => {
    const order: string[] = [];
    const { calls, store } = fakeClaims();
    const { sink } = fakeSink({ close: async () => { order.push('close'); return 'closed'; } });
    const r = await run(sink, { ...store, claim: async (k, n) => { order.push('claim'); return store.claim(k, n); }, begin: async c => { order.push('begin'); return store.begin(c); },
      complete: async c => { order.push('complete'); return store.complete(c); } });
    expect(order).toEqual(['claim', 'begin', 'close', 'complete']);
    expect(calls).toEqual(['claim', 'begin', 'complete']);
    expect(r.closed).toEqual([8]);
  });

  it('should claim the exact key and pull request number', async () => {
    const claim = vi.fn(async (key: string, pullRequestNumber: number) => ({ kind: 'claimed' as const, claim: { key, pullRequestNumber, generation: 3 } }));
    const { store } = fakeClaims({ claim });
    const confirm = vi.fn(async () => true);
    await run(fakeSink().sink, { ...store, claim, begin: confirm });
    expect(claim).toHaveBeenCalledWith(keyA, 8);
    expect(confirm).toHaveBeenCalledWith({ key: keyA, pullRequestNumber: 8, generation: 3 });
  });

  it('should not close, and count a skip, when no claim store is supplied', async () => {
    const { sink, close } = fakeSink();
    const r = await run(sink, undefined);
    expect(close).not.toHaveBeenCalled();
    expect(r).toMatchObject({ closed: [], skipped: [8], failed: [] });
  });

  it.each(['live-claim', 'within-window', 'bound', 'number-bound-elsewhere', 'in-flight', 'revoked', 'unknown-key'] as const)(
    'should not close, and count a skip, when the claim is refused as %s', async reason => {
      const { sink, close } = fakeSink();
      const { calls, store } = fakeClaims({ claim: async () => ({ kind: 'refused', reason }) });
      const r = await run(sink, store);
      expect(close).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(r).toMatchObject({ closed: [], skipped: [8], failed: [] });
    });

  it('should flag close-unconfirmed, and not close, when the claim is refused because an earlier close was unconfirmed', async () => {
    const { sink, close, flag } = fakeSink();
    const { store } = fakeClaims({ claim: async () => ({ kind: 'refused', reason: 'unconfirmed' }) });
    const r = await run(sink, store);
    expect(close).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(8, 'close-unconfirmed');
    expect(r).toMatchObject({ closed: [], flagged: [8] });
  });

  it('should not close, and fail that pull request alone, when taking the claim throws', async () => {
    const { sink, close } = fakeSink();
    const { store } = fakeClaims({ claim: async () => { throw new Error('db locked'); } });
    const r = await run(sink, store);
    expect(close).not.toHaveBeenCalled();
    expect(r).toMatchObject({ closed: [], failed: [8] });
  });

  it('should release the claim and not close when the confirmation says it is no longer held', async () => {
    const { sink, close } = fakeSink();
    const { calls, store } = fakeClaims({ begin: async () => false });
    const r = await run(sink, store);
    expect(close).not.toHaveBeenCalled();
    expect(calls).toEqual(['claim', 'release']);
    expect(r).toMatchObject({ closed: [], skipped: [8], failed: [] });
  });

  it('should release the claim and not close when the confirmation throws', async () => {
    const { sink, close } = fakeSink();
    const { calls, store } = fakeClaims({ begin: async () => { throw new Error('db locked'); } });
    const r = await run(sink, store);
    expect(close).not.toHaveBeenCalled();
    expect(calls).toEqual(['claim', 'release']);
    expect(r).toMatchObject({ closed: [], failed: [8] });
  });

  it('should release the claim when the provider refuses because the pull request changed', async () => {
    const { sink } = fakeSink({ close: async () => 'skipped-changed' });
    const { calls, store } = fakeClaims();
    const r = await run(sink, store);
    expect(calls).toEqual(['claim', 'begin', 'release']);
    expect(r).toMatchObject({ closed: [], skipped: [8] });
  });

  it('should mark the claim unconfirmed and flag, not release it, when the answer to the close is lost', async () => {
    const { sink, flag } = fakeSink({ close: async () => { throw new Error('answer lost'); } });
    const { calls, store } = fakeClaims();
    const r = await run(sink, store);
    expect(calls).toEqual(['claim', 'begin', 'unconfirmed']);
    expect(flag).toHaveBeenCalledWith(8, 'close-unconfirmed');
    expect(r).toMatchObject({ closed: [], failed: [8] });
  });

  it('should release the claim, and not mark it unconfirmed or flag, when the sink says nothing was sent', async () => {
    const { sink, flag } = fakeSink({ close: async () => { throw new AeepNothingSentError('the read failed'); } });
    const { calls, store } = fakeClaims();
    const r = await run(sink, store);
    expect(calls).toEqual(['claim', 'begin', 'release']);
    expect(flag).not.toHaveBeenCalled();
    expect(r).toMatchObject({ closed: [], flagged: [], failed: [8] });
  });

  it('should treat any other throw from the sink as a lost answer, even one that looks like a failed read', async () => {
    const { sink, flag } = fakeSink({ close: async () => { throw new TypeError('provider call failed'); } });
    const { calls, store } = fakeClaims();
    await run(sink, store);
    expect(calls).toEqual(['claim', 'begin', 'unconfirmed']);
    expect(flag).toHaveBeenCalledWith(8, 'close-unconfirmed');
  });

  it('should try a failing release write once more, and stop after the second failure', async () => {
    let attempts = 0;
    const { store } = fakeClaims({ release: async () => { attempts += 1; throw new Error('db locked'); } });
    const r = await run(fakeSink({ close: async () => 'skipped-changed' }).sink, store);
    expect(attempts).toBe(2);
    expect(r).toMatchObject({ closed: [], skipped: [8] });
  });

  it('should try a failing unconfirmed write once more, and stop after the second failure', async () => {
    let attempts = 0;
    const { store } = fakeClaims({ markUnconfirmed: async () => { attempts += 1; throw new Error('db locked'); } });
    const { sink, flag } = fakeSink({ close: async () => { throw new Error('answer lost'); } });
    const r = await run(sink, store);
    expect(attempts).toBe(2);
    expect(flag).toHaveBeenCalledWith(8, 'close-unconfirmed');
    expect(r).toMatchObject({ failed: [8] });
  });

  it('should settle the claim when the first settling write fails and the second works', async () => {
    let tries = 0;
    const { calls, store } = fakeClaims({ markUnconfirmed: async () => { tries += 1; if (tries === 1) throw new Error('db locked'); calls.push('unconfirmed'); } });
    const { sink } = fakeSink({ close: async () => { throw new Error('answer lost'); } });
    await run(sink, store);
    expect(tries).toBe(2);
    expect(calls).toEqual(['claim', 'begin', 'unconfirmed']);
  });

  it('should not let a failing completion turn a made close into a failure', async () => {
    const { sink } = fakeSink();
    const { store } = fakeClaims({ complete: async () => { throw new Error('db locked'); } });
    const r = await run(sink, store);
    expect(r).toMatchObject({ closed: [8], failed: [] });
  });

  it('should release the claim and stop, with no close, when the run is aborted after the claim', async () => {
    const { sink, close } = fakeSink();
    const signal = { aborted: false };
    const { calls, store } = fakeClaims({ claim: async (key, pullRequestNumber) => { signal.aborted = true; return { kind: 'claimed', claim: { key, pullRequestNumber, generation: 1 } }; } });
    const r = await runAeepPrRepair(deps({ sink, closeClaims: { ...store, release: async () => { calls.push('release'); } }, reconcile: looked }, [pr({ number: 8 })], async () => ledgerOf(stray())), signal);
    expect(close).not.toHaveBeenCalled();
    expect(calls).toEqual(['release']);
    expect(r.closed).toEqual([]);
  });

  it('should not ask for a claim for closes that are not for an unresolved key', async () => {
    const { sink } = fakeSink();
    const claim = vi.fn(async () => ({ kind: 'refused' as const, reason: 'bound' as const }));
    const r = await runAeepPrRepair(deps({ sink, closeClaims: { ...fakeClaims().store, claim } }, [foreign(1), pr({ number: 7 }, keyB)], async () => ledgerOf({ key: keyB, state: 'revoked' })));
    expect(claim).not.toHaveBeenCalled();
    expect(r.closed).toEqual([1, 7]);
  });

  it('should claim once per pull request when two strays sit on one unresolved key', async () => {
    const { sink, close } = fakeSink();
    const { calls, store } = fakeClaims();
    const r = await run(sink, store, [pr({ number: 8 }), pr({ number: 9 })]);
    expect(close).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(['claim', 'begin', 'complete', 'claim', 'begin', 'complete']);
    expect(r.closed).toEqual([8, 9]);
  });
});

describe('AEEP repair run: abort checks', () => {
  it('should stop before any close when the abort arrives during the fresh ledger read', async () => {
    const { sink, close } = fakeSink();
    const signal = { aborted: false };
    let reads = 0;
    const ledger = async () => { if (++reads === 2) signal.aborted = true; return ledgerOf({ key: keyA, state: 'revoked' }); };
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], ledger), signal);
    expect(reads).toBe(2);
    expect(r.plan.actions[0]).toMatchObject({ kind: 'close', number: 7 });
    expect(close).not.toHaveBeenCalled();
    expect(r).toMatchObject({ closed: [], skipped: [], failed: [] });
  });

  it('should take no flag or close once aborted at the top of the loop', async () => {
    const { sink, close, flag } = fakeSink();
    const signal = { aborted: false };
    // The first flag aborts the run; the second flag and the close that follow must not be made.
    flag.mockImplementation(async () => { signal.aborted = true; });
    const prs = [pr({ number: 1, draft: false }), pr({ number: 2, draft: false }), pr({ number: 3 })];
    const r = await runAeepPrRepair(deps({ sink }, prs, async () => ledgerOf({ key: keyA, state: 'revoked' })), signal);
    expect(flag).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(r.flagged).toEqual([1]);
  });

  it('should take no action at all when already aborted before the loop', async () => {
    const { sink, close, flag } = fakeSink();
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 1, draft: false }), pr({ number: 3 })], async () => ledgerOf({ key: keyA, state: 'revoked' })), { aborted: true });
    expect(close).not.toHaveBeenCalled();
    expect(flag).not.toHaveBeenCalled();
    expect(r).toMatchObject({ closed: [], flagged: [], skipped: [], failed: [] });
  });
});

describe('AEEP repair run: close-time ledger re-check', () => {
  it('should refuse and make no provider call when the observer binds the pull request after planning', async () => {
    const { sink, close } = fakeSink();
    let reads = 0;
    const ledger = async () => {
      reads += 1;
      return reads === 1 ? ledgerOf({ key: keyA, state: 'revoked' }) : ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 7 });
    };
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], ledger));
    expect(r.plan.actions[0]).toMatchObject({ kind: 'close', number: 7 });
    expect(r.skipped).toEqual([7]);
    expect(r.closed).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });

  it('should refuse when the pull request number becomes bound to a different key', async () => {
    const { sink, close } = fakeSink();
    let reads = 0;
    const ledger = async () => (++reads === 1 ? ledgerOf() : ledgerOf({ key: keyB, state: 'bound', boundPullRequestNumber: 1 }));
    const r = await runAeepPrRepair(deps({ sink }, [foreign(1)], ledger));
    expect(r.skipped).toEqual([1]);
    expect(close).not.toHaveBeenCalled();
  });

  it('should refuse when the key is bound to a pull request and the planned duplicate is the new bound one', async () => {
    const { sink, close } = fakeSink();
    let reads = 0;
    const ledger = async () => ++reads === 1
      ? ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }) : ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 6 });
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 5 }), pr({ number: 6 })], ledger));
    expect(r.skipped).toEqual([6]);
    expect(close).not.toHaveBeenCalled();
  });

  it('should refuse when the re-read fails, throws or finds the key ambiguous', async () => {
    for (const second of [async () => ({ ok: false }) as AeepRepairLedgerSnapshot, async (): Promise<AeepRepairLedgerSnapshot> => { throw new Error('locked'); },
      async () => ledgerOf({ key: keyA, state: 'revoked' }, { key: keyA, state: 'cancelled' })]) {
      const { sink, close } = fakeSink();
      let reads = 0;
      const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => ++reads === 1 ? ledgerOf({ key: keyA, state: 'revoked' }) : second()));
      expect(r.skipped).toEqual([7]);
      expect(close).not.toHaveBeenCalled();
    }
  });

  it('should refuse when the key was absent at plan time and now holds two differing entries', async () => {
    const { sink, close } = fakeSink();
    let reads = 0;
    const ledger = async () => ++reads === 1 ? ledgerOf() : ledgerOf({ key: keyA, state: 'revoked' }, { key: keyA, state: 'cancelled' });
    const r = await runAeepPrRepair(deps({ sink }, [foreign(1)], ledger));
    expect(r.plan.actions[0]).toMatchObject({ kind: 'close', number: 1, key: keyA, keyState: undefined });
    expect(r.skipped).toEqual([1]);
    expect(close).not.toHaveBeenCalled();
  });

  it('should close when the ledger is unchanged at close time', async () => {
    const { sink, close } = fakeSink();
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => ledgerOf({ key: keyA, state: 'revoked' })));
    expect(r.closed).toEqual([7]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('should judge the recheck by the plan, with a function that can be called alone', () => {
    const action = { kind: 'close', number: 7, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true, key: keyA, keyState: 'revoked' } as const;
    expect(ledgerStillAllowsClose(action, ledgerOf({ key: keyA, state: 'revoked' }))).toBe(true);
    expect(ledgerStillAllowsClose(action, ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 7 }))).toBe(false);
    expect(ledgerStillAllowsClose(action, ledgerOf({ key: keyA, state: 'revoked' }, { key: keyB, state: 'cancelled', boundPullRequestNumber: 7 }))).toBe(false);
    expect(ledgerStillAllowsClose(action, { ok: false })).toBe(false);
    expect(ledgerStillAllowsClose(action, ledgerOf({ key: keyA, state: 'started', sinceMs: 5 }))).toBe(false);
    expect(ledgerStillAllowsClose(action, ledgerOf({ key: keyA, state: 'cancelled' }))).toBe(false);
    expect(ledgerStillAllowsClose(action, ledgerOf())).toBe(false);
    // Key absent at plan time: still allowed while absent, refused when two differing entries appear.
    const absent = { ...action, keyState: undefined, keyBoundTo: undefined };
    expect(ledgerStillAllowsClose(absent, ledgerOf())).toBe(true);
    expect(ledgerStillAllowsClose(absent, ledgerOf({ key: keyA, state: 'revoked' }, { key: keyA, state: 'cancelled' }))).toBe(false);
  });
});

describe('AEEP repair after the close', () => {
  const stray = (): AeepRepairJobView => ({ key: keyA, state: 'revoked' });

  it('should reopen and not count a close when the number is bound after the close', async () => {
    const { sink, close, reopen } = fakeSink();
    let reads = 0;
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => {
      reads += 1;
      return reads <= 2 ? ledgerOf(stray()) : ledgerOf({ key: keyB, state: 'bound', boundPullRequestNumber: 7 });
    }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(reopen).toHaveBeenCalledWith(7);
    expect(r).toMatchObject({ closed: [], skipped: [7], failed: [] });
  });

  it('should flag for a person and report a failure when the reopen after the close fails', async () => {
    const { sink, flag } = fakeSink({ reopen: async () => false });
    let reads = 0;
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => {
      reads += 1;
      return reads <= 2 ? ledgerOf(stray()) : ledgerOf({ key: keyB, state: 'bound', boundPullRequestNumber: 7 });
    }));
    expect(flag).toHaveBeenCalledWith(7, 'reopen-failed');
    expect(r).toMatchObject({ closed: [], failed: [7] });
  });

  it('should treat a throwing reopen as a failed reopen', async () => {
    const { sink, flag } = fakeSink({ reopen: async () => { throw new Error('x'); } });
    let reads = 0;
    await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => {
      reads += 1;
      return reads <= 2 ? ledgerOf(stray()) : ledgerOf({ key: keyB, state: 'bound', boundPullRequestNumber: 7 });
    }));
    expect(flag).toHaveBeenCalledWith(7, 'reopen-failed');
  });

  it('should flag, not record a clean close, and not reopen when the ledger cannot be read after the close', async () => {
    const { sink, reopen, flag } = fakeSink();
    let reads = 0;
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => { reads += 1; if (reads > 2) throw new Error('locked'); return ledgerOf(stray()); }));
    expect(reopen).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(7, 'close-unconfirmed');
    expect(r).toMatchObject({ closed: [], failed: [7] });
  });

  it('should flag, not record a clean close, when the answer to the close request is lost', async () => {
    const { sink, flag } = fakeSink({ close: async () => { throw new Error('answer lost'); } });
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => ledgerOf(stray())));
    expect(flag).toHaveBeenCalledWith(7, 'close-unconfirmed');
    expect(r).toMatchObject({ closed: [], failed: [7] });
  });

  it('should not reopen when the number is still unbound after the close', async () => {
    const { sink, reopen } = fakeSink();
    const r = await runAeepPrRepair(deps({ sink }, [pr({ number: 7 })], async () => ledgerOf(stray())));
    expect(reopen).not.toHaveBeenCalled();
    expect(r.closed).toEqual([7]);
  });

  it('should flag a malformed listed entry and never close it', async () => {
    const { sink, close, flag } = fakeSink();
    const malformed = { ...pr({ number: 9 }), malformed: true as const };
    const r = await runAeepPrRepair(deps({ sink }, [malformed], async () => ledgerOf({ key: keyA, state: 'revoked' })));
    expect(close).not.toHaveBeenCalled();
    expect(flag).toHaveBeenCalledWith(9, 'malformed-pull-request');
    expect(r.flagged).toEqual([9]);
  });
});

describe('AEEP repair sink contract (reference sink)', () => {
  sinkContract(state => ({
    flag: async () => undefined,
    reopen: async () => true,
    close: async req => (req.expectedHeadSha !== '' && state.open && state.headSha === req.expectedHeadSha && (!req.requireDraft || state.draft) ? 'closed' : 'skipped-changed'),
  }));
});

describe('AEEP repair scheduling', () => {
  function fakeScheduler() {
    let tick: () => Promise<void> = async () => undefined;
    const stop = vi.fn();
    const every = vi.fn((_ms: number, task: () => Promise<void>) => { tick = task; return { stop }; });
    const timers: Array<{ ms: number; fire: () => void; cancelled: boolean }> = [];
    const after = vi.fn((ms: number, fire: () => void) => { const t = { ms, fire, cancelled: false }; timers.push(t); return { cancel: () => { t.cancelled = true; } }; });
    return { every, stop, timers, tick: () => tick(), scheduler: { every, after } as AeepRepairScheduler };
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

  it('should abandon a run that never settles after the timeout, and let the next tick run', async () => {
    const s = fakeScheduler();
    const never = new Promise<AeepRepairLedgerSnapshot>(() => undefined);
    const read = vi.fn().mockReturnValueOnce(never).mockResolvedValue(ledgerOf());
    const onTimeout = vi.fn();
    const onResult = vi.fn();
    startAeepPrRepairJob(s.scheduler, deps({ sink: fakeSink().sink }, [], read), onResult, onTimeout);
    const first = s.tick();
    await Promise.resolve();
    await s.tick(); // still running: no-op
    expect(read).toHaveBeenCalledTimes(1);
    expect(s.timers[0]?.ms).toBe(AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
    s.timers[0]?.fire(); // the fake clock reaches the timeout
    await first;
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
    await s.tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it('should stop an abandoned run from taking further actions', async () => {
    const s = fakeScheduler();
    let release: () => void = () => undefined;
    const gate = new Promise<void>(r => { release = r; });
    const { sink, close } = fakeSink();
    const d = deps({ sink }, [foreign(1), foreign(2)], async () => ledgerOf());
    d.reconcile = { reconcile: async () => { await gate; return new Set<string>(); } };
    startAeepPrRepairJob(s.scheduler, d);
    const first = s.tick();
    await Promise.resolve();
    s.timers[0]?.fire();
    await first;
    release();
    await new Promise(r => setTimeout(r, 0));
    expect(close).not.toHaveBeenCalled();
  });

  it('should cancel the timer when a run settles in time', async () => {
    const s = fakeScheduler();
    startAeepPrRepairJob(s.scheduler, deps({ sink: fakeSink().sink }, [], async () => ledgerOf()));
    await s.tick();
    expect(s.timers[0]?.cancelled).toBe(true);
  });
});

describe('AEEP repair run: the closing record for a revoked key (issue #105)', () => {
  const revoked = async () => ledgerOf({ key: keyA, state: 'revoked' });

  it('should record a confirmed revoked close with the time taken before the listing', async () => {
    const { sink } = fakeSink();
    const record = vi.fn(async () => undefined);
    let t = now;
    const d = deps({ sink, closeRecords: { record }, nowMs: () => t, pullRequests: { listOpenAeepPullRequests: async () => { t += 5_000; return [pr({ number: 7 })]; } } }, [], revoked);
    expect((await runAeepPrRepair(d)).closed).toEqual([7]);
    expect(record).toHaveBeenCalledWith(keyA, 7, now);
  });

  it('should record only the pull request it closed when another is open on the same head, and leave the key to the full listing', async () => {
    const { sink } = fakeSink();
    const record = vi.fn(async () => undefined);
    await runAeepPrRepair(deps({ sink, closeRecords: { record } }, [pr({ number: 7 }), foreign(8)], revoked));
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(keyA, 7, now);
  });

  it('should not record a close for another reason, a skipped close or a close that was reopened', async () => {
    const record = vi.fn(async () => undefined);
    await runAeepPrRepair(deps({ sink: fakeSink().sink, closeRecords: { record } }, [foreign(1, keyB)], async () => ledgerOf()));
    await runAeepPrRepair(deps({ sink: fakeSink({ close: async () => 'skipped-changed' }).sink, closeRecords: { record } }, [pr({ number: 7 })], revoked));
    let reads = 0;
    const boundAfter = async () => (++reads >= 3 ? ledgerOf({ key: keyA, state: 'revoked', boundPullRequestNumber: 7 }) : ledgerOf({ key: keyA, state: 'revoked' }));
    await runAeepPrRepair(deps({ sink: fakeSink().sink, closeRecords: { record } }, [pr({ number: 7 })], boundAfter));
    expect(record).not.toHaveBeenCalled();
  });

  it('should report every open pull request on the head of a revoked key in the pinned repository before it closes or flags any', async () => {
    const calls: string[] = [];
    const sink = fakeSink({ close: async ({ number }) => { calls.push(`close ${number}`); return 'closed'; }, flag: async (number) => { calls.push(`flag ${number}`); } }).sink;
    const observeOpen = vi.fn(async (key: string, number: number, listedAtMs: number) => { calls.push(`observe ${number} ${key === keyA ? 'A' : 'B'} ${listedAtMs - now}`); });
    const fork = pr({ number: 9, head: { ref: 'aeep/' + keyA, repositoryId: 78, repository: 'stranger/widgets' } });
    await runAeepPrRepair(deps({ sink, closeRecords: { record: async () => undefined, observeOpen } },
      [pr({ number: 7 }), pr({ number: 8, draft: false }), fork, pr({ number: 10 }, keyB), pr({ number: 11, state: 'closed' })],
      async () => ledgerOf({ key: keyA, state: 'revoked' }, { key: keyB, state: 'unresolved', sinceMs: now - 1 })));
    expect(calls).toEqual(['observe 7 A 0', 'observe 8 A 0', 'close 7', 'flag 8', 'flag 9']);
  });

  it('should not close a pull request whose open listing could not be reported, so a re-close never hides a reopen', async () => {
    const { sink, close } = fakeSink();
    const observeOpen = vi.fn(async () => { throw new Error('database is locked'); });
    const r = await runAeepPrRepair(deps({ sink, closeRecords: { record: async () => undefined, observeOpen } }, [pr({ number: 7 })], revoked));
    expect(close).not.toHaveBeenCalled();
    expect(r.failed).toEqual([7]);
  });

  it('should not record a close made by a run that was told to stop, because a newer run may already have listed the head', async () => {
    const signal = { aborted: false };
    const record = vi.fn(async () => undefined);
    const sink = fakeSink({ close: async () => { signal.aborted = true; return 'closed'; } }).sink;
    const r = await runAeepPrRepair(deps({ sink, closeRecords: { record } }, [pr({ number: 7 })], revoked), signal);
    expect(r.closed).toEqual([7]);
    expect(record).not.toHaveBeenCalled();
  });

  it('should still count the close when the record cannot be written', async () => {
    const record = vi.fn(async () => { throw new Error('database is locked'); });
    const r = await runAeepPrRepair(deps({ sink: fakeSink().sink, closeRecords: { record } }, [pr({ number: 7 })], revoked));
    expect(r.closed).toEqual([7]);
    expect(r.failed).toEqual([]);
  });
});
