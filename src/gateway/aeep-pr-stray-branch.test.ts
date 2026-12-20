import { describe, expect, it, vi } from 'vitest';
import {
  AEEP_BRANCH_FLAG_MEANINGS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN, AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN, AEEP_PR_UNRESOLVED_WINDOW_MS,
  AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN, AEEP_STRAY_BRANCH_WINDOW_MS, ledgerStillAllowsBranchDelete, planAeepStrayBranches, runAeepPrRepair,
  type AeepBranchAction, type AeepBranchEvidence, type AeepRepairJobDeps, type AeepRepairJobView, type AeepRepairLedgerSnapshot, type AeepRepairPolicy,
  type AeepRepairPullRequest, type AeepRepairSink,
} from './aeep-pr-repair';
import { AEEP_STRAY_PR_WINDOW_MS } from './aeep-pr-gateway';
import type { BranchPushRecord, RemoteBranch, RemoteBranchPort } from '../ports/vcs';

const botId = 4242;
const keyA = 'a'.repeat(64);
const keyB = 'b'.repeat(64);
const keyC = 'c'.repeat(64);
const now = 100_000_000;
const old = now - AEEP_STRAY_BRANCH_WINDOW_MS;
const head = 'd'.repeat(40);
const policy: AeepRepairPolicy = { repository: 'example/widgets', repositoryId: 77, baseBranch: 'main', gatewayAuthorId: botId, nowMs: now,
  reconciledKeys: new Set([keyA, keyB, keyC]), reconcileSucceeded: true };
const byGateway: BranchPushRecord = { complete: true, actors: [{ id: botId, type: 'Bot' }], latestSha: head };
const viaPushes = new Map<string, AeepBranchEvidence>([[`aeep/${keyA}`, { pushes: byGateway }]]);
const ledgerOf = (...jobs: AeepRepairJobView[]): AeepRepairLedgerSnapshot => ({ ok: true, jobs });
const branch = (key = keyA, headSha = head): RemoteBranch => ({ name: `aeep/${key}`, headSha });
const revoked = (key = keyA, sinceMs = old): AeepRepairJobView => ({ key, state: 'revoked', sinceMs });

interface PlanOver { ledger?: AeepRepairLedgerSnapshot; prs?: AeepRepairPullRequest[]; branches?: RemoteBranch[]; policy?: Partial<AeepRepairPolicy>;
  evidence?: Map<string, AeepBranchEvidence>; budget?: number }
function plan(over: PlanOver = {}): AeepBranchAction[] {
  return planAeepStrayBranches({ ledger: over.ledger ?? ledgerOf(revoked()), pullRequests: over.prs ?? [], branches: over.branches ?? [branch()],
    policy: { ...policy, ...over.policy }, evidence: over.evidence ?? viaPushes, budget: over.budget ?? 25 });
}
const first = (over: PlanOver = {}): AeepBranchAction => plan(over)[0] as AeepBranchAction;
const openPr = (ref: string, over: Partial<AeepRepairPullRequest> = {}): AeepRepairPullRequest => ({ number: 5, state: 'open', draft: true, headSha: head,
  author: { id: botId, type: 'Bot', login: 'gw[bot]' }, base: { ref: 'main', repositoryId: 77, repository: 'example/widgets' },
  head: { ref, repositoryId: 77, repository: 'example/widgets' }, ...over });

describe('stray branch window', () => {
  it('should be the in-flight window plus one run, the same 25 minutes as a stray pull request', () => {
    expect(AEEP_STRAY_BRANCH_WINDOW_MS).toBe(AEEP_PR_UNRESOLVED_WINDOW_MS + AEEP_PR_REPAIR_INTERVAL_MS);
    expect(AEEP_STRAY_BRANCH_WINDOW_MS).toBe(AEEP_STRAY_PR_WINDOW_MS);
    expect(AEEP_STRAY_BRANCH_WINDOW_MS).toBe(25 * 60 * 1000);
  });
});

describe('stray branch plan: when it deletes', () => {
  it('should delete a branch whose key is revoked, old enough, reconciled and pushed by the gateway, with no open pull request', () => {
    expect(first()).toEqual({ kind: 'delete', name: `aeep/${keyA}`, key: keyA, expectedHeadSha: head, keyState: 'revoked' });
  });

  it('should delete for a cancelled key, and for an unresolved key the observer looked at', () => {
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'cancelled', sinceMs: old }) }).kind).toBe('delete');
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'unresolved', sinceMs: old }) }).kind).toBe('delete');
  });

  it('should delete when the head is the commit the order approved, with no push record at all', () => {
    const approved = new Map([[`aeep/${keyA}`, { approvedHeadSha: head.toUpperCase().toLowerCase() }]]);
    expect(first({ evidence: approved }).kind).toBe('delete');
  });

  it('should plan several branches in name order', () => {
    const ev = new Map(['a', 'b', 'c'].map(c => [`aeep/${c.repeat(64)}`, { pushes: byGateway }] as const));
    const actions = plan({ ledger: ledgerOf(revoked(keyA), revoked(keyB), revoked(keyC)), branches: [branch(keyC), branch(keyA), branch(keyB)], evidence: ev });
    expect(actions.map(a => a.name)).toEqual([`aeep/${keyA}`, `aeep/${keyB}`, `aeep/${keyC}`]);
  });
});

describe('stray branch plan: guard on open pull requests', () => {
  it('should leave a branch that is the head of an open pull request', () => {
    expect(first({ prs: [openPr(`aeep/${keyA}`)] })).toEqual({ kind: 'leave', name: `aeep/${keyA}`, reason: 'has-open-pull-request' });
  });

  it('should leave it even when the pull request is by someone else, a different base, or unreadable', () => {
    for (const pr of [openPr(`aeep/${keyA}`, { author: { id: 1, type: 'User', login: 'x' } }), openPr(`aeep/${keyA}`, { base: { ref: 'dev', repositoryId: 77, repository: 'example/widgets' } }),
      openPr(`aeep/${keyA}`, { malformed: true })]) {
      expect(first({ prs: [pr] }).kind).toBe('leave');
    }
  });

  it('should leave a branch that is the base of an open pull request, whatever its head', () => {
    const stacked = openPr(`aeep/${keyB}`, { base: { ref: `aeep/${keyA}`, repositoryId: 77, repository: 'example/widgets' } });
    expect(first({ prs: [stacked] })).toEqual({ kind: 'leave', name: `aeep/${keyA}`, reason: 'is-base-of-open-pull-request' });
    expect(first({ prs: [{ ...stacked, base: null } as unknown as AeepRepairPullRequest] }).kind).toBe('delete');
  });

  it('should leave a branch whose key has an unconfirmed or closing close claim', () => {
    expect(first({ ledger: ledgerOf({ ...revoked(), closeClaimOpen: true }) })).toEqual({ kind: 'leave', name: `aeep/${keyA}`, reason: 'close-claim-open' });
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'unresolved', sinceMs: old, closeClaimOpen: true }) }).kind).toBe('leave');
  });

  it('should still delete one branch when the open pull request is on another branch, and survive a null head', () => {
    expect(first({ prs: [openPr(`aeep/${keyB}`)] }).kind).toBe('delete');
    expect(first({ prs: [{ ...openPr('x'), head: null } as unknown as AeepRepairPullRequest] }).kind).toBe('delete');
  });
});

describe('stray branch plan: guard on the ledger', () => {
  it('should flag, not delete, when the ledger cannot be read', () => {
    expect(first({ ledger: { ok: false } })).toEqual({ kind: 'flag', name: `aeep/${keyA}`, reason: 'ledger-unavailable' });
  });

  it('should flag a key the ledger does not know, and an ambiguous one', () => {
    expect(first({ ledger: ledgerOf() })).toMatchObject({ kind: 'flag', reason: 'unknown-key' });
    expect(first({ ledger: ledgerOf(revoked(), { ...revoked(), sinceMs: old - 1 }) })).toMatchObject({ kind: 'flag', reason: 'ledger-ambiguous' });
  });

  it('should leave a bound key, and a revoked key that still carries a bound number', () => {
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5, sinceMs: old }) })).toMatchObject({ kind: 'leave', reason: 'bound-genuine' });
    expect(first({ ledger: ledgerOf({ ...revoked(), boundPullRequestNumber: 5 }) })).toMatchObject({ kind: 'leave', reason: 'bound-genuine' });
  });

  it('should leave a bound key even when the ledger holds no pull request number for it', () => {
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'bound', sinceMs: old }) })).toMatchObject({ kind: 'leave', reason: 'bound-genuine' });
  });

  it('should leave a started key inside the window and flag it past the window', () => {
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'started', sinceMs: now - 1000 }) })).toMatchObject({ kind: 'leave', reason: 'in-flight-window' });
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'started', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS }) })).toMatchObject({ kind: 'flag', reason: 'started-past-window' });
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'started', sinceMs: now - AEEP_PR_UNRESOLVED_WINDOW_MS + 1 }) })).toMatchObject({ kind: 'leave' });
  });

  it('should flag a state it does not know', () => {
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'weird' as never, sinceMs: old }) }).kind).toBe('flag');
  });
});

describe('stray branch plan: guard on age', () => {
  it('should leave a key younger than the stray window and delete it at exactly the window', () => {
    expect(first({ ledger: ledgerOf(revoked(keyA, old + 1)) })).toMatchObject({ kind: 'leave', reason: 'within-stray-window' });
    expect(first({ ledger: ledgerOf(revoked(keyA, old)) }).kind).toBe('delete');
    expect(first({ ledger: ledgerOf(revoked(keyA, old - 1)) }).kind).toBe('delete');
  });

  it('should apply the window to an unresolved key too', () => {
    expect(first({ ledger: ledgerOf({ key: keyA, state: 'unresolved', sinceMs: old + 1 }) })).toMatchObject({ kind: 'leave' });
  });

  it('should flag a key with no usable start time, never delete', () => {
    for (const sinceMs of [undefined, 0, -5, Number.NaN, now + 1]) {
      expect(first({ ledger: ledgerOf({ key: keyA, state: 'revoked', ...(sinceMs === undefined ? {} : { sinceMs }) }) })).toMatchObject({ kind: 'flag', reason: 'unresolved-time-unknown' });
    }
  });
});

describe('stray branch plan: guard on the reconcile pass', () => {
  it('should flag, not delete, when the reconcile pass did not succeed', () => {
    for (const reconcileSucceeded of [false, undefined]) {
      expect(first({ policy: { reconcileSucceeded } })).toMatchObject({ kind: 'flag', reason: 'reconcile-not-confirmed' });
    }
  });

  it('should flag an unresolved key the observer did not look at, but not a revoked one', () => {
    const unresolved = ledgerOf({ key: keyA, state: 'unresolved', sinceMs: old });
    expect(first({ ledger: unresolved, policy: { reconciledKeys: new Set() } })).toMatchObject({ kind: 'flag', reason: 'reconcile-not-confirmed' });
    expect(first({ ledger: unresolved, policy: { reconciledKeys: undefined } })).toMatchObject({ kind: 'flag', reason: 'reconcile-not-confirmed' });
    expect(first({ policy: { reconciledKeys: new Set() } }).kind).toBe('delete');
  });
});

describe('stray branch plan: guard on the name', () => {
  it('should flag any name that is not exactly aeep/ and a 64-character lower-case key', () => {
    for (const name of ['aeep/foo', `AEEP/${keyA}`, `aeep/${keyA}x`, `aeep/${'A'.repeat(64)}`, `aeep/${keyA.slice(1)}`, `feature/${keyA}`, 'develop', `aeep/${keyA}/extra`, '']) {
      expect(first({ branches: [{ name, headSha: head }], evidence: new Map([[name, { pushes: byGateway }]]) })).toEqual({ kind: 'flag', name, reason: 'unrecognised-branch' });
    }
  });

  it('should never plan the base branch, even if it were named like a gateway branch', () => {
    expect(first({ policy: { baseBranch: `aeep/${keyA}` } })).toEqual({ kind: 'flag', name: `aeep/${keyA}`, reason: 'protected-branch' });
    expect(first({ branches: [{ name: 'main', headSha: head }] })).toMatchObject({ kind: 'flag', reason: 'protected-branch' });
  });
});

describe('stray branch plan: guard on who made the head', () => {
  it('should flag a head that is not a full commit id', () => {
    for (const headSha of ['', 'abc', 'D'.repeat(40), 'g'.repeat(40), 'd'.repeat(41)]) {
      expect(first({ branches: [branch(keyA, headSha)] })).toMatchObject({ kind: 'flag', reason: 'invalid-head-sha' });
    }
    expect(first({ branches: [{ name: `aeep/${keyA}`, headSha: undefined as unknown as string }] })).toMatchObject({ reason: 'invalid-head-sha' });
  });

  it('should ask for evidence when there is none, and not delete', () => {
    expect(first({ evidence: new Map() })).toMatchObject({ kind: 'flag', reason: 'head-evidence-missing' });
    expect(first({ evidence: new Map([[`aeep/${keyA}`, {}]]) })).toMatchObject({ reason: 'head-evidence-missing' });
  });

  it('should ask for the push record when the approved commit differs from the head', () => {
    expect(first({ evidence: new Map([[`aeep/${keyA}`, { approvedHeadSha: 'e'.repeat(40) }]]) })).toMatchObject({ reason: 'head-evidence-missing' });
  });

  it('should delete when the approved commit differs but every push was by the gateway', () => {
    expect(first({ evidence: new Map([[`aeep/${keyA}`, { approvedHeadSha: 'e'.repeat(40), pushes: byGateway }]]) }).kind).toBe('delete');
  });

  it.each([
    ['another account id', { ...byGateway, actors: [{ id: 7, type: 'Bot' }] }],
    ['the right id but a User type', { ...byGateway, actors: [{ id: botId, type: 'User' }] }],
    ['one push by the gateway and one by someone else', { ...byGateway, actors: [{ id: botId, type: 'Bot' }, { id: 7, type: 'User' }] }],
    ['a record that may be cut short', { ...byGateway, complete: false }],
    ['no recorded pushes', { ...byGateway, actors: [] }],
    ['a last push that left a different commit', { ...byGateway, latestSha: 'e'.repeat(40) }],
    ['a last push with an invalid commit', { ...byGateway, latestSha: '' }],
  ])('should flag, not delete, for %s', (_name, pushes) => {
    expect(first({ evidence: new Map([[`aeep/${keyA}`, { pushes: pushes as BranchPushRecord }]]) })).toMatchObject({ kind: 'flag', reason: 'head-not-pushed-by-gateway' });
  });

  it('should not accept an approved commit that differs only by being invalid', () => {
    expect(first({ evidence: new Map([[`aeep/${keyA}`, { approvedHeadSha: '' }]]) })).toMatchObject({ reason: 'head-evidence-missing' });
  });
});

describe('stray branch plan: the per-run limit', () => {
  const three = (): PlanOver => ({ ledger: ledgerOf(revoked(keyA), revoked(keyB), revoked(keyC)), branches: [branch(keyA), branch(keyB), branch(keyC)],
    evidence: new Map([keyA, keyB, keyC].map(k => [`aeep/${k}`, { pushes: byGateway }] as const)) });

  it('should flag the deletes beyond the budget and keep the first ones', () => {
    expect(plan({ ...three(), budget: 2 }).map(a => (a.kind === 'flag' ? a.reason : a.kind))).toEqual(['delete', 'delete', 'delete-cap-exceeded']);
  });

  it('should delete nothing with a budget of 0 or less', () => {
    for (const budget of [0, -3]) expect(plan({ ...three(), budget }).every(a => a.kind === 'flag' && a.reason === 'delete-cap-exceeded')).toBe(true);
  });

  it('should not count a leave or a flag against the budget', () => {
    const l = { ledger: ledgerOf(revoked(keyA, now - 10), revoked(keyB)), branches: [branch(keyA), branch(keyB)], evidence: three().evidence };
    expect(plan({ ...l, budget: 1 }).map(a => a.kind)).toEqual(['leave', 'delete']);
  });
});

describe('stray branch delete-time ledger check: close claim', () => {
  it('should refuse the delete when a close claim has become unconfirmed or closing since the plan', () => {
    const action = { kind: 'delete', name: `aeep/${keyA}`, key: keyA, expectedHeadSha: head, keyState: 'revoked' } as const;
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf(revoked()))).toBe(true);
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf({ ...revoked(), closeClaimOpen: true }))).toBe(false);
  });
});

describe('stray branch delete-time ledger check', () => {
  const action = { kind: 'delete', name: `aeep/${keyA}`, key: keyA, expectedHeadSha: head, keyState: 'revoked' } as const;
  it('should allow only an unchanged, unbound key', () => {
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf(revoked()))).toBe(true);
    expect(ledgerStillAllowsBranchDelete(action, { ok: false })).toBe(false);
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf())).toBe(false);
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 5 }))).toBe(false);
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf({ ...revoked(), boundPullRequestNumber: 5 }))).toBe(false);
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf({ key: keyA, state: 'unresolved', sinceMs: old }))).toBe(false);
    expect(ledgerStillAllowsBranchDelete(action, ledgerOf(revoked(), { ...revoked(), sinceMs: 1 }))).toBe(false);
  });
});

describe('every branch flag has a plain-English meaning', () => {
  it('should explain each reason', () => {
    for (const text of Object.values(AEEP_BRANCH_FLAG_MEANINGS)) expect(text.length).toBeGreaterThan(30);
    expect(Object.keys(AEEP_BRANCH_FLAG_MEANINGS)).toHaveLength(12);
  });
});

// ---- the run ----

function fakeSink() {
  const close = vi.fn(async (): Promise<'closed' | 'skipped-changed'> => 'closed');
  const sink: AeepRepairSink = { close, flag: vi.fn(async () => undefined), reopen: vi.fn(async () => true) };
  return { close, sink };
}

function fakePort(branches: RemoteBranch[] = [branch()], over: Partial<RemoteBranchPort> = {}) {
  const listBranches = vi.fn(async () => branches);
  const readBranchPushes = vi.fn(async () => byGateway);
  const deleteBranch = vi.fn(async (): Promise<'deleted' | 'skipped-changed'> => 'deleted');
  return { listBranches, readBranchPushes, deleteBranch, port: { listBranches, readBranchPushes, deleteBranch, ...over } as RemoteBranchPort };
}

function runDeps(over: Partial<AeepRepairJobDeps>, ledger: () => Promise<AeepRepairLedgerSnapshot> = async () => ledgerOf(revoked()), prs: AeepRepairPullRequest[] = []): AeepRepairJobDeps {
  return { ledger: { read: ledger }, pullRequests: { listOpenAeepPullRequests: async () => prs }, sink: fakeSink().sink,
    reconcile: { reconcile: async () => new Set<string>() },
    policy: { repository: 'example/widgets', repositoryId: 77, baseBranch: 'main', gatewayAuthorId: botId }, nowMs: () => now, ...over };
}

describe('stray branch run', () => {
  it('should delete a stray branch through the port with its listed head, after the reconcile step', async () => {
    const f = fakePort();
    const order: string[] = [];
    const r = await runAeepPrRepair(runDeps({ branches: f.port, reconcile: { reconcile: async () => { order.push('reconcile'); return new Set(); } } }));
    f.deleteBranch.mockImplementation(async () => { order.push('delete'); return 'deleted'; });
    expect(f.listBranches).toHaveBeenCalledWith('aeep/');
    expect(f.deleteBranch).toHaveBeenCalledWith({ name: `aeep/${keyA}`, expectedHeadSha: head });
    expect(r.branches).toEqual({ listingFailed: false, deleted: [`aeep/${keyA}`], deletedHeads: [{ name: `aeep/${keyA}`, headSha: head }], skipped: [], failed: [], flagged: [] });
    expect(order[0]).toBe('reconcile');
  });

  it('should not touch branches when no branch port is given', async () => {
    const r = await runAeepPrRepair(runDeps({}));
    expect(r.branches).toBeUndefined();
  });

  it('should delete nothing, and flag, when the reconcile step throws or returns something that is not a set', async () => {
    for (const reconcile of [{ reconcile: async () => { throw new Error('down'); } }, { reconcile: async () => ['x'] as unknown as ReadonlySet<string> }]) {
      const f = fakePort();
      const r = await runAeepPrRepair(runDeps({ branches: f.port, reconcile }));
      expect(f.deleteBranch).not.toHaveBeenCalled();
      expect(r.branches?.flagged).toEqual([{ name: `aeep/${keyA}`, reason: 'reconcile-not-confirmed' }]);
    }
  });

  it('should delete nothing when no reconciler is configured', async () => {
    const f = fakePort();
    const d = runDeps({ branches: f.port });
    delete d.reconcile;
    await runAeepPrRepair(d);
    expect(f.deleteBranch).not.toHaveBeenCalled();
  });

  it('should delete when the reconcile step succeeded with an empty set and the key is revoked', async () => {
    const f = fakePort();
    await runAeepPrRepair(runDeps({ branches: f.port }));
    expect(f.deleteBranch).toHaveBeenCalledTimes(1);
  });

  it('should list no branches when the pull request listing failed', async () => {
    const f = fakePort();
    const d = runDeps({ branches: f.port });
    d.pullRequests = { listOpenAeepPullRequests: async () => { throw new Error('boom'); } };
    const r = await runAeepPrRepair(d);
    expect(r.outcome).toBe('listing-failed');
    expect(f.listBranches).not.toHaveBeenCalled();
  });

  it('should report a failed branch listing and delete nothing', async () => {
    const f = fakePort([], { listBranches: async () => { throw new Error('too many'); } });
    const r = await runAeepPrRepair(runDeps({ branches: f.port }));
    expect(r.branches).toMatchObject({ listingFailed: true, deleted: [] });
    expect(r.outcome).toBe('completed');
    const g = fakePort([], { listBranches: async () => 'nope' as never });
    expect((await runAeepPrRepair(runDeps({ branches: g.port }))).branches?.listingFailed).toBe(true);
  });

  it('should leave a branch that has an open pull request, even one the job is closing this run', async () => {
    const f = fakePort();
    const { sink, close } = fakeSink();
    const r = await runAeepPrRepair(runDeps({ branches: f.port, sink }, async () => ledgerOf(revoked()), [openPr(`aeep/${keyA}`)]));
    expect(close).toHaveBeenCalledTimes(1);
    expect(f.deleteBranch).not.toHaveBeenCalled();
    expect(r.branches?.deleted).toEqual([]);
    expect(r.branches?.flagged).toEqual([]);
  });

  it('should read the ledger again before each delete and skip when the key changed or is bound', async () => {
    for (const second of [ledgerOf({ key: keyA, state: 'bound', boundPullRequestNumber: 9 }), { ok: false } as AeepRepairLedgerSnapshot, ledgerOf()]) {
      const f = fakePort();
      let reads = 0;
      const r = await runAeepPrRepair(runDeps({ branches: f.port }, async () => (++reads <= 2 ? ledgerOf(revoked()) : second)));
      expect(f.deleteBranch).not.toHaveBeenCalled();
      expect(r.branches?.skipped).toEqual([`aeep/${keyA}`]);
    }
  });

  it('should count a refusal by the code host as skipped, and a throw as failed, and go on to the next branch', async () => {
    const f = fakePort([branch(keyA), branch(keyB), branch(keyC)]);
    const ledger = ledgerOf(revoked(keyA), revoked(keyB), revoked(keyC));
    f.deleteBranch.mockResolvedValueOnce('skipped-changed').mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce('deleted');
    const r = await runAeepPrRepair(runDeps({ branches: f.port }, async () => ledger));
    expect(r.branches).toMatchObject({ skipped: [`aeep/${keyA}`], failed: [`aeep/${keyB}`], deleted: [`aeep/${keyC}`] });
  });

  it('should treat a ledger that throws as unavailable and delete nothing', async () => {
    const f = fakePort();
    const r = await runAeepPrRepair(runDeps({ branches: f.port }, async () => { throw new Error('locked'); }));
    expect(f.deleteBranch).not.toHaveBeenCalled();
    expect(r.branches?.flagged).toEqual([{ name: `aeep/${keyA}`, reason: 'ledger-unavailable' }]);
  });

  it('should make no branch call once the run is told to stop', async () => {
    const f = fakePort();
    await runAeepPrRepair(runDeps({ branches: f.port }), { aborted: true });
    expect(f.listBranches).not.toHaveBeenCalled();
    const g = fakePort([branch(keyA), branch(keyB)]);
    const signal = { aborted: false };
    g.deleteBranch.mockImplementation(async () => { signal.aborted = true; return 'deleted'; });
    let reads = 0;
    const r = await runAeepPrRepair(runDeps({ branches: g.port }, async () => { reads += 1; return ledgerOf(revoked(keyA), revoked(keyB)); }), signal);
    const readsAtStop = reads;
    expect(readsAtStop).toBe(3); // the listing read, the branch plan read and one delete-time read, and none for the second branch
    expect(g.deleteBranch).toHaveBeenCalledTimes(1);
    expect(r.branches?.deleted).toHaveLength(1);
  });

  it('should stop between the ledger read and the delete when told to stop', async () => {
    const f = fakePort();
    const signal = { aborted: false };
    let reads = 0;
    await runAeepPrRepair(runDeps({ branches: f.port }, async () => { reads += 1; if (reads === 3) signal.aborted = true; return ledgerOf(revoked()); }), signal);
    expect(f.deleteBranch).not.toHaveBeenCalled();
  });
});

describe('stray branch run: evidence lookups', () => {
  it('should skip the push record when the order approved this head, and ask the order source by key', async () => {
    const f = fakePort();
    const approvedHeadSha = vi.fn(async () => head);
    await runAeepPrRepair(runDeps({ branches: f.port, approvedHeadSha }));
    expect(approvedHeadSha).toHaveBeenCalledWith(keyA);
    expect(f.readBranchPushes).not.toHaveBeenCalled();
    expect(f.deleteBranch).toHaveBeenCalledTimes(1);
  });

  it('should read the push record when the approved commit differs, is unknown or its lookup throws', async () => {
    for (const approvedHeadSha of [async () => 'e'.repeat(40), async () => undefined, async () => { throw new Error('no order'); }, undefined]) {
      const f = fakePort();
      await runAeepPrRepair(runDeps({ branches: f.port, ...(approvedHeadSha === undefined ? {} : { approvedHeadSha }) }));
      expect(f.readBranchPushes).toHaveBeenCalledWith(`aeep/${keyA}`);
      expect(f.deleteBranch).toHaveBeenCalledTimes(1);
    }
  });

  it('should flag, not delete, when the push record cannot be read or shows another pusher', async () => {
    const down = fakePort([branch()], { readBranchPushes: async () => { throw new Error('down'); } });
    expect((await runAeepPrRepair(runDeps({ branches: down.port }))).branches?.flagged).toEqual([{ name: `aeep/${keyA}`, reason: 'head-evidence-missing' }]);
    const other = fakePort([branch()], { readBranchPushes: async () => ({ ...byGateway, actors: [{ id: 1, type: 'User' }] }) });
    const r = await runAeepPrRepair(runDeps({ branches: other.port }));
    expect(r.branches?.flagged).toEqual([{ name: `aeep/${keyA}`, reason: 'head-not-pushed-by-gateway' }]);
    expect(down.deleteBranch).not.toHaveBeenCalled();
    expect(other.deleteBranch).not.toHaveBeenCalled();
  });

  it('should read push records for at most the lookup limit in one run', async () => {
    const keys = Array.from({ length: AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN + 5 }, (_, i) => i.toString(16).padStart(64, '0'));
    const f = fakePort(keys.map(k => branch(k)));
    const ledger = ledgerOf(...keys.map(k => revoked(k)));
    const r = await runAeepPrRepair(runDeps({ branches: f.port }, async () => ledger));
    expect(f.readBranchPushes).toHaveBeenCalledTimes(AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN);
    expect(r.branches?.flagged.filter(x => x.reason === 'head-evidence-missing')).toHaveLength(5);
  });

  it('should rotate the lookups so branches flagged run after run cannot starve the ones behind them', async () => {
    const total = AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN + 5;
    const keys = Array.from({ length: total }, (_, i) => i.toString(16).padStart(64, '0'));
    const ledger = ledgerOf(...keys.map(k => revoked(k)));
    const looked = new Set<string>();
    for (let slot = 0; slot < 6; slot += 1) {
      const f = fakePort(keys.map(k => branch(k)));
      f.readBranchPushes.mockImplementation(async () => ({ complete: true, actors: [{ id: 1, type: 'User' }], latestSha: head }));
      await runAeepPrRepair(runDeps({ branches: f.port, nowMs: () => now + slot * AEEP_PR_REPAIR_INTERVAL_MS }, async () => ledger));
      expect(f.readBranchPushes).toHaveBeenCalledTimes(AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN);
      for (const c of f.readBranchPushes.mock.calls) looked.add((c as unknown as [string])[0]);
    }
    expect(looked.size).toBe(total);
  });

  it('should make no lookup for a branch that fails an earlier guard', async () => {
    const f = fakePort();
    const approvedHeadSha = vi.fn(async () => head);
    await runAeepPrRepair(runDeps({ branches: f.port, approvedHeadSha }, async () => ledgerOf(revoked(keyA, now - 5))));
    expect(approvedHeadSha).not.toHaveBeenCalled();
    expect(f.readBranchPushes).not.toHaveBeenCalled();
  });
});

describe('stray branch run: the shared per-run limit', () => {
  const fullKey = (i: number): string => i.toString(16).padStart(64, '0');
  const foreignPr = (i: number): AeepRepairPullRequest => openPr(`aeep/${fullKey(1000 + i)}`, { number: i + 1, author: { id: 9, type: 'User', login: 'stranger' } });

  it('should count closes against the limit, so a full run of closes leaves no room for a delete', async () => {
    const f = fakePort();
    const prs = Array.from({ length: AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN }, (_, i) => foreignPr(i));
    const r = await runAeepPrRepair(runDeps({ branches: f.port }, async () => ledgerOf(revoked()), prs));
    expect(r.closed).toHaveLength(AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN);
    expect(f.deleteBranch).not.toHaveBeenCalled();
    expect(r.branches?.flagged).toEqual([{ name: `aeep/${keyA}`, reason: 'delete-cap-exceeded' }]);
  });

  it('should use what is left of the limit for deletes', async () => {
    const keys = [keyA, keyB, keyC];
    const f = fakePort(keys.map(k => branch(k)));
    const prs = Array.from({ length: AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN - 2 }, (_, i) => foreignPr(i));
    const r = await runAeepPrRepair(runDeps({ branches: f.port }, async () => ledgerOf(...keys.map(k => revoked(k))), prs));
    expect(r.branches?.deleted).toHaveLength(2);
    expect(r.branches?.flagged).toEqual([{ name: `aeep/${keyC}`, reason: 'delete-cap-exceeded' }]);
  });

  it('should delete at most the limit when there are far more strays', async () => {
    const keys = Array.from({ length: AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN + 10 }, (_, i) => fullKey(i + 1));
    const f = fakePort(keys.map(k => branch(k)), { readBranchPushes: async () => byGateway });
    const r = await runAeepPrRepair(runDeps({ branches: f.port, approvedHeadSha: async () => head }, async () => ledgerOf(...keys.map(k => revoked(k)))));
    expect(f.deleteBranch).toHaveBeenCalledTimes(AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN);
    expect(r.branches?.flagged).toHaveLength(10);
  });
});

describe('housekeeping on the repair run', () => {
  const housekeeping = () => ({ pruneRevocationNonces: vi.fn(() => 3), pruneCloseClaims: vi.fn(() => 2) });

  it('should prune with the injected clock and report the counts', async () => {
    const h = housekeeping();
    const r = await runAeepPrRepair(runDeps({ housekeeping: h, nowMs: () => 123_456 }));
    expect(h.pruneRevocationNonces).toHaveBeenCalledWith(123_456);
    expect(h.pruneCloseClaims).toHaveBeenCalledWith(123_456);
    expect(r.pruned).toEqual({ revocationNonces: 3, closeClaims: 2 });
  });

  it('should leave the field out when no housekeeping is given', async () => {
    expect((await runAeepPrRepair(runDeps({}))).pruned).toBeUndefined();
  });

  it('should still run the repair when one pruning throws, and still do the other', async () => {
    const h = { pruneRevocationNonces: vi.fn((): number => { throw new Error('locked'); }), pruneCloseClaims: vi.fn(() => 4) };
    const f = fakePort();
    const r = await runAeepPrRepair(runDeps({ housekeeping: h, branches: f.port }));
    expect(r.pruned).toEqual({ revocationNonces: 0, closeClaims: 4 });
    expect(f.deleteBranch).toHaveBeenCalledTimes(1);
  });

  it('should report 0 for a count that is not a positive whole number', async () => {
    const h = { pruneRevocationNonces: () => Number.NaN, pruneCloseClaims: () => -1 };
    expect((await runAeepPrRepair(runDeps({ housekeeping: h }))).pruned).toEqual({ revocationNonces: 0, closeClaims: 0 });
  });

  it('should prune even when the pull request listing fails', async () => {
    const h = housekeeping();
    const d = runDeps({ housekeeping: h });
    d.pullRequests = { listOpenAeepPullRequests: async () => { throw new Error('boom'); } };
    const r = await runAeepPrRepair(d);
    expect(r.outcome).toBe('listing-failed');
    expect(r.pruned).toEqual({ revocationNonces: 3, closeClaims: 2 });
  });

  it('should bound each pruning', () => {
    expect(AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN).toBe(500);
  });
});
