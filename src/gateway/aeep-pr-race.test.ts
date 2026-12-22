import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitHubAeepPrEffect } from '../adapters/vcs/github-aeep-pr-effect';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { createGitHubAeepRepair } from '../adapters/vcs/github-aeep-pr-repair';
import { BASE_SHA, HEAD_SHA, REPO, makeDispatch, makeFakeHost } from './__mocks__/makeMockAeepWiring.mock';
import { AeepPrBinding, type AeepPrObserver } from './aeep-pr-binding';
import { createAeepPrReconciliationHost } from './aeep-pr-reconciliation-host';
import { AeepPrGateway, type GatewayClock } from './aeep-pr-gateway';
import { parseAeepDispatch } from './aeep-receipt';
import { createLedgerCloseClaims, createLedgerRepairReader, wireAeepRepair, type AeepReconcileSource } from './aeep-pr-repair-wiring';
import { AEEP_PR_REPAIR_RUN_TIMEOUT_MS, AEEP_PR_UNRESOLVED_WINDOW_MS, AeepNothingSentError, runAeepPrRepair, type AeepRepairPullRequest, type AeepRepairSink } from './aeep-pr-repair';

/** Adversarial races from issue #47, run against the real gateway, the real ledger file and the GitHub effect over a fake host. */
const settings = { repository: REPO, repositoryId: 123, baseBranch: 'main', trustedDirectory: '/trusted', token: 'fixture-only', timeoutMs: 1000 };
const repairSettings = { ...settings, gatewayAuthorId: 9001, flagGuideUrl: 'https://docs.example.test/aeep-pr-repair-job' };
const policy = { repository: REPO, repositoryId: 123, baseBranch: 'main', gatewayAuthorId: 9001 };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function open(file: string) { return new SqliteJobLedger(file, { newId: () => 'job-1' }); }

function rig(opts: Parameters<typeof makeFakeHost>[0] = {}, host = makeFakeHost(opts)) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aeep-race-'));
  dirs.push(dir);
  const file = path.join(dir, 'ledger.db');
  const dispatch = makeDispatch();
  const ledger = open(file);
  ledger.reserveAeepDispatch({ taskId: 'wire-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const authority = { permitsCreation: vi.fn(async () => true) };
  const gatewayFor = (l: SqliteJobLedger, a = authority) => new AeepPrGateway(l, a, createGitHubAeepPrEffect(settings, host.runner));
  const posts = () => host.calls.filter(c => c.method === 'POST').length;
  return { file, dispatch, ledger, host, authority, gatewayFor, gateway: gatewayFor(ledger), posts };
}

const observerOf = (host: ReturnType<typeof makeFakeHost>, dispatchKey: string): AeepPrObserver => ({
  observe: async () => {
    const pull = host.state.pull as { number: number; head: { sha: string }; base: { sha: string } } | undefined;
    return pull === undefined ? undefined : { repository: REPO, headRepository: REPO, headRef: 'refs/heads/aeep/' + dispatchKey,
      baseSha: pull.base.sha, headSha: pull.head.sha, number: pull.number };
  },
});

describe('AEEP adversarial races', () => {
  it('should make no provider call when the fence is revoked after the authority check and before the first call', async () => {
    const r = rig();
    let checks = 0;
    const authority = { permitsCreation: vi.fn(async () => { checks += 1; if (checks === 2) r.ledger.revokeAeepFence('wire-task', 1, 'n-1', Date.now()); return true; }) };
    const result = await r.gatewayFor(r.ledger, authority).attempt(r.dispatch, 'job-1', HEAD_SHA);
    expect(result).toEqual({ outcome: 'unresolved', reason: 'revoked-before-call', callsMade: 0 });
    expect(r.host.runner).not.toHaveBeenCalled();
    r.ledger.close();
  });

  it('should stop after the branch when the fence is revoked between calls, leaving no pull request', async () => {
    const r = rig();
    let checks = 0;
    const authority = { permitsCreation: vi.fn(async () => { checks += 1; if (checks === 4) r.ledger.revokeAeepFence('wire-task', 1, 'n-1', Date.now()); return true; }) };
    const result = await r.gatewayFor(r.ledger, authority).attempt(r.dispatch, 'job-1', HEAD_SHA);
    expect(result).toMatchObject({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 2 });
    expect(r.host.state.refs.size).toBe(1);
    expect(r.host.state.pull).toBeUndefined();
    r.ledger.close();
  });

  it('should open exactly one pull request when the same dispatch is attempted concurrently, even from two connections', async () => {
    const r = rig();
    const second = open(r.file);
    const results = await Promise.all([r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA), r.gatewayFor(second).attempt(r.dispatch, 'job-1', HEAD_SHA),
      r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA)]);
    expect(results.filter(x => x.callsMade > 0)).toHaveLength(1);
    expect(results.every(x => x.outcome === 'unresolved')).toBe(true);
    expect(r.posts()).toBe(2);
    second.close();
    r.ledger.close();
  });

  it('should send nothing when the base moved since the order, and record the attempt as unresolved', async () => {
    const r = rig({ baseSha: 'f'.repeat(40) });
    expect(await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', reason: 'call-failed' });
    expect(r.posts()).toBe(0);
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toMatchObject({ endReason: 'failed' });
    r.ledger.close();
  });

  it('should not bind a pull request whose head is not the approved head commit', async () => {
    const r = rig();
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    (r.host.state.pull as { head: { sha: string } }).head.sha = 'd'.repeat(40);
    const binding = new AeepPrBinding(r.ledger, { permitsRead: async () => true }, observerOf(r.host, r.dispatch.key));
    expect(await binding.reconcile(r.dispatch, 'job-1', HEAD_SHA)).toBe('unresolved');
    expect(r.ledger.statusAeepDispatch('job-1')?.pullRequestNumber).toBeUndefined();
    r.ledger.close();
  });

  it('should make no second attempt after a lost acknowledgement, and let the observer bind the pull request that landed', async () => {
    const r = rig({ loseAckOn: 'pull' });
    expect(await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', reason: 'call-failed', callsMade: 3 });
    expect(await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', callsMade: 0 });
    expect(r.posts()).toBe(2);
    const binding = new AeepPrBinding(r.ledger, { permitsRead: async () => true }, observerOf(r.host, r.dispatch.key));
    expect(await binding.reconcile(r.dispatch, 'job-1', HEAD_SHA)).toBe('bound');
    expect(r.ledger.statusAeepDispatch('job-1')?.pullRequestNumber).toBe(12);
    r.ledger.close();
  });

  it('should make no call after a restart that left the attempt started, and keep its start time', async () => {
    const r = rig();
    const intent = { dispatchKey: r.dispatch.key, payloadSha256: r.dispatch.payloadSha256, jobId: 'job-1', repository: REPO, baseSha: BASE_SHA, headSha: HEAD_SHA };
    expect(r.ledger.startAeepPrEffect(intent, 'wire-task', 1, 5_000)).toBe('started');
    r.ledger.close();
    const reopened = open(r.file);
    expect(await r.gatewayFor(reopened).attempt(r.dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', callsMade: 0 });
    expect(r.host.runner).not.toHaveBeenCalled();
    expect(reopened.listAeepRepairJobs()).toEqual([{ key: r.dispatch.key, state: 'started', sinceMs: 5_000 }]);
    reopened.close();
  });

  it('should deny a dispatch whose payload digest differs from the reserved one', async () => {
    const r = rig();
    const order = { ...r.dispatch.order, item: { ...r.dispatch.order.item, title: 'Changed' } };
    const tampered = parseAeepDispatch({ key: r.dispatch.key, payloadSha256: createHash('sha256').update(JSON.stringify(order)).digest('hex'), order, lease: r.dispatch.lease });
    expect(await r.gateway.attempt(tampered, 'job-1', HEAD_SHA)).toEqual({ outcome: 'denied', reason: 'not-reserved', callsMade: 0 });
    expect(r.host.runner).not.toHaveBeenCalled();
    r.ledger.close();
  });

  it('should record nothing and send nothing when the authority has expired', async () => {
    const r = rig();
    const expired = { permitsCreation: vi.fn(async () => false) };
    expect(await r.gatewayFor(r.ledger, expired).attempt(r.dispatch, 'job-1', HEAD_SHA)).toEqual({ outcome: 'denied', reason: 'authority-refused', callsMade: 0 });
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toBeUndefined();
    expect(r.host.runner).not.toHaveBeenCalled();
    r.ledger.close();
  });

  it('should stop at the next call when the authority expires part-way', async () => {
    const r = rig();
    let checks = 0;
    const authority = { permitsCreation: vi.fn(async () => { checks += 1; return checks < 3; }) };
    expect(await r.gatewayFor(r.ledger, authority).attempt(r.dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', reason: 'authority-refused', callsMade: 1 });
    expect(r.host.state.pull).toBeUndefined();
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toMatchObject({ endReason: 'authority-lost' });
    r.ledger.close();
  });

  it('should leave one pull request at most when a slow reply lands after the deadline, and make no second attempt', async () => {
    const r = rig({ slowOn: 'pull' });
    const timers: Array<() => void> = [];
    let now = 1_000;
    const clock: GatewayClock = { nowMs: () => now, after: (_ms, fire) => { timers.push(fire); return () => {}; } };
    const pending = new AeepPrGateway(r.ledger, r.authority, createGitHubAeepPrEffect(settings, r.host.runner), clock).attempt(r.dispatch, 'job-1', HEAD_SHA);
    await r.host.held;
    now += AEEP_PR_UNRESOLVED_WINDOW_MS;
    timers[0]?.();
    expect(await pending).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 3 });
    r.host.release();
    await vi.waitFor(() => expect(r.host.state.pullsOpened).toBe(1));
    expect(await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', callsMade: 0 });
    expect(r.posts()).toBe(2);
    const binding = new AeepPrBinding(r.ledger, { permitsRead: async () => true }, observerOf(r.host, r.dispatch.key));
    expect(await binding.reconcile(r.dispatch, 'job-1', HEAD_SHA)).toBe('bound');
    r.ledger.close();
  });

  it('should have the effect adapter report an error, leaving one pull request, when the code host refuses a second pull request for the same head and base', async () => {
    const r = rig();
    const effect = createGitHubAeepPrEffect(settings, r.host.runner);
    const intent = { dispatchKey: r.dispatch.key, payloadSha256: r.dispatch.payloadSha256, jobId: 'job-1', repository: REPO, baseSha: BASE_SHA, headSha: HEAD_SHA };
    const signal = new AbortController().signal;
    await effect.call('push-ref', r.dispatch, intent, signal);
    await effect.call('open-pull-request', r.dispatch, intent, signal);
    await expect(effect.call('open-pull-request', r.dispatch, intent, signal)).rejects.toThrow('provider call failed');
    expect(r.host.state.pullsOpened).toBe(1);
    r.ledger.close();
  });

  it('should leave one pull request when two gateways on separate ledgers race, because the head branch name comes from the key', async () => {
    const r = rig();
    const other = rig({}, r.host);
    const results = await Promise.all([r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA), other.gateway.attempt(other.dispatch, 'job-1', HEAD_SHA)]);
    expect(results.map(x => x.callsMade).sort()).toEqual([2, 4]);
    expect(results.every(x => x.outcome === 'unresolved')).toBe(true);
    expect(r.host.state.pullsOpened).toBe(1);
    other.ledger.close();
    r.ledger.close();
  });
});

describe('AEEP repair job end to end (fake host, shared tick)', () => {
  it('should reconcile first, leave the bound pull request and close a stray draft after the window', async () => {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const start = r.ledger.readAeepEffect(r.dispatch.key)?.startedAtMs ?? 0;
    const { source, sink } = createGitHubAeepRepair(repairSettings, r.host.runner);
    const order: string[] = [];
    const results: unknown[] = [];
    const binding = new AeepPrBinding(r.ledger, { permitsRead: async () => true }, observerOf(r.host, r.dispatch.key));
    const reconcileSource: AeepReconcileSource = {
      pending: async () => [{ dispatch: r.dispatch, jobId: 'job-1', headSha: HEAD_SHA }],
      reconcile: async t => { order.push('reconcile'); return binding.reconcile(t.dispatch, t.jobId, t.headSha); } };
    const wired = wireAeepRepair({ enabled: true, ledger: r.ledger, pullRequests: { listOpenAeepPullRequests: async () => { order.push('list'); return source.listOpenAeepPullRequests(); } },
      sink, reconcileSource, policy, tickEveryMs: 15 * 60 * 1000, logger: { warn: vi.fn() },
      nowMs: () => start + 16 * 60 * 1000, onResult: res => results.push(res) });
    await wired.tick();
    expect(order.slice(0, 2)).toEqual(['reconcile', 'list']);
    expect(results).toEqual([expect.objectContaining({ outcome: 'completed', reconciled: true, closed: [], plan: expect.objectContaining({ actions: [{ kind: 'leave', number: 12, reason: 'bound-genuine' }] }) })]);
    expect(r.host.state.pull).toMatchObject({ state: 'open' });
    expect(r.ledger.statusAeepDispatch('job-1')?.pullRequestNumber).toBe(12);
    wired.stop();
    r.ledger.close();
  });

  /** The real binding over a read that completed and found nothing matching: the observer returns `undefined`, not `unreadable`. */
  const sawNothing = (r: ReturnType<typeof rig>): AeepReconcileSource => {
    const binding = new AeepPrBinding(r.ledger, { permitsRead: async () => true }, { observe: async () => undefined });
    return { pending: async () => [{ dispatch: r.dispatch, jobId: 'job-1', headSha: HEAD_SHA }], reconcile: t => binding.reconcile(t.dispatch, t.jobId, t.headSha) };
  };

  /** Runs one tick sixteen minutes after the lost acknowledgement and returns what the job did. */
  async function tickOnce(r: ReturnType<typeof rig>, reconcileSource: AeepReconcileSource) {
    const start = r.ledger.readAeepEffect(r.dispatch.key)?.startedAtMs ?? 0;
    const { source, sink } = createGitHubAeepRepair(repairSettings, r.host.runner);
    const results: Array<{ closed: number[]; plan: { actions: unknown[] } }> = [];
    const wired = wireAeepRepair({ enabled: true, ledger: r.ledger, pullRequests: source, sink, reconcileSource, policy, tickEveryMs: 15 * 60 * 1000,
      logger: { warn: vi.fn() }, nowMs: () => start + 16 * 60 * 1000, onResult: res => results.push(res) });
    await wired.tick();
    wired.stop();
    return results;
  }
  const patches = (r: ReturnType<typeof rig>) => r.host.calls.filter(c => c.method === 'PATCH').length;

  it('should close a stray draft left unresolved past the window when the observer completed a read and found nothing, and only once', async () => {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const start = r.ledger.readAeepEffect(r.dispatch.key)?.startedAtMs ?? 0;
    const { source, sink } = createGitHubAeepRepair(repairSettings, r.host.runner);
    const results: Array<{ closed: number[] }> = [];
    const wired = wireAeepRepair({ enabled: true, ledger: r.ledger, pullRequests: source, sink, reconcileSource: sawNothing(r), policy, tickEveryMs: 15 * 60 * 1000,
      logger: { warn: vi.fn() }, nowMs: () => start + 16 * 60 * 1000, onResult: res => results.push(res) });
    await wired.tick();
    expect(results[0]?.closed).toEqual([12]);
    expect(patches(r)).toBe(1);
    await wired.tick();
    expect(patches(r)).toBe(1);
    wired.stop();
    r.ledger.close();
  });

  it('should close nothing, and flag, when the real reconciliation host cannot read the code host', async () => {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const failing = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'credential expired' }));
    const reconciliation = createAeepPrReconciliationHost({ ledger: r.ledger, authority: { permitsRead: async () => true },
      provider: { ...settings, gatewayAuthorId: 9001 }, runner: failing, dispatch: r.dispatch, jobId: 'job-1', headSha: HEAD_SHA, timeoutMs: 1000 });
    const results = await tickOnce(r, { pending: async () => [{ dispatch: r.dispatch, jobId: 'job-1', headSha: HEAD_SHA }], reconcile: () => reconciliation.reconcile() });
    expect(failing).toHaveBeenCalled();
    expect(results[0]?.closed).toEqual([]);
    expect(results[0]?.plan.actions).toEqual([{ kind: 'flag', number: 12, reason: 'reconcile-not-confirmed' }]);
    expect(patches(r)).toBe(0);
    expect(r.host.state.pull).toMatchObject({ state: 'open' });
    expect(r.host.comments).toHaveLength(1);
    r.ledger.close();
  });

  it('should close nothing when the host has lost its list of pending dispatches', async () => {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const results = await tickOnce(r, { pending: async () => [], reconcile: async () => 'unresolved' });
    expect(results[0]?.plan.actions).toEqual([{ kind: 'flag', number: 12, reason: 'reconcile-not-confirmed' }]);
    expect(patches(r)).toBe(0);
    expect(r.host.state.pull).toMatchObject({ state: 'open' });
    r.ledger.close();
  });

  it('should close nothing when the pending list covers another dispatch but not this key', async () => {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const elsewhere = { dispatch: makeDispatch('other-task', 2), jobId: 'job-2', headSha: HEAD_SHA };
    const results = await tickOnce(r, { pending: async () => [elsewhere], reconcile: async () => 'unresolved' });
    expect(results[0]?.plan.actions).toEqual([{ kind: 'flag', number: 12, reason: 'reconcile-not-confirmed' }]);
    expect(patches(r)).toBe(0);
    r.ledger.close();
  });

  it('should not close an unresolved draft before the 10-minute window ends', async () => {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const start = r.ledger.readAeepEffect(r.dispatch.key)?.startedAtMs ?? 0;
    const { source, sink } = createGitHubAeepRepair(repairSettings, r.host.runner);
    const wired = wireAeepRepair({ enabled: true, ledger: r.ledger, pullRequests: source, sink, reconcileSource: sawNothing(r), policy, tickEveryMs: 15 * 60 * 1000,
      logger: { warn: vi.fn() }, nowMs: () => start + 9 * 60 * 1000 });
    await wired.tick();
    expect(r.host.calls.some(c => c.method === 'PATCH')).toBe(false);
    wired.stop();
    r.ledger.close();
  });

  it('should reject a repair interval that is not the shared tick', () => {
    const r = rig();
    expect(() => wireAeepRepair({ enabled: true, ledger: r.ledger, pullRequests: { listOpenAeepPullRequests: async () => [] },
      sink: { close: async () => 'skipped-changed', reopen: async () => true, flag: async () => undefined },
      reconcileSource: { pending: async () => [], reconcile: async () => 'bound' }, policy, tickEveryMs: 60_000, logger: { warn: vi.fn() } })).toThrow('shared tick');
    r.ledger.close();
  });
});

describe('AEEP close claim races (real file ledger, two connections)', () => {
  const MIN = 60_000;
  const stray = (key: string): AeepRepairPullRequest => ({ number: 12, state: 'open', draft: true, headSha: HEAD_SHA,
    author: { id: 9001, type: 'Bot', login: 'gateway[bot]' }, base: { ref: 'main', repositoryId: 123, repository: REPO },
    head: { ref: 'aeep/' + key, repositoryId: 123, repository: REPO } });

  /** An unresolved key, past the window at `start + 16 minutes`, with a ledger connection for each of two repair runs. */
  async function twoRuns() {
    const r = rig({ loseAckOn: 'pull' });
    await r.gateway.attempt(r.dispatch, 'job-1', HEAD_SHA);
    const start = r.ledger.readAeepEffect(r.dispatch.key)?.startedAtMs ?? 0;
    const second = open(r.file);
    let clock = start + 16 * MIN;
    const looked = { reconcile: async () => new Set([r.dispatch.key]) };
    const runWith = (ledger: SqliteJobLedger, sink: AeepRepairSink) => runAeepPrRepair({ ledger: createLedgerRepairReader(ledger), closeClaims: createLedgerCloseClaims(ledger, () => clock),
      pullRequests: { listOpenAeepPullRequests: async () => [stray(r.dispatch.key)] }, sink, reconcile: looked, policy, nowMs: () => clock });
    const done = () => { r.ledger.close(); second.close(); };
    return { r, second, start, runWith, setClock: (ms: number) => { clock = ms; }, done };
  }

  it('should let exactly one of two concurrent repair runs close the pull request', async () => {
    const t = await twoRuns();
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Every close waits at the gate, so the first holder is still holding when the second run reaches its claim.
    const close = vi.fn(async () => { await gate; return 'closed' as const; });
    const sink: AeepRepairSink = { close, reopen: async () => true, flag: async () => undefined };
    const a = t.runWith(t.r.ledger, sink);
    const b = t.runWith(t.second, sink);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    const lost = await b;
    expect(lost).toMatchObject({ closed: [], skipped: [12] });
    release();
    expect((await a).closed).toEqual([12]);
    expect(close).toHaveBeenCalledTimes(1);
    t.done();
  });

  it('should not close when the observer binds the key before the claim', async () => {
    const t = await twoRuns();
    expect(t.r.ledger.bindAeepPullRequest({ dispatchKey: t.r.dispatch.key, payloadSha256: t.r.dispatch.payloadSha256, jobId: 'job-1', repository: REPO,
      baseSha: BASE_SHA, headSha: HEAD_SHA, pullRequestNumber: 12 })).toBe('bound');
    const close = vi.fn(async () => 'closed' as const);
    const r = await t.runWith(t.second, { close, reopen: async () => true, flag: async () => undefined });
    expect(close).not.toHaveBeenCalled();
    expect(r.closed).toEqual([]);
    t.done();
  });

  it('should not close when the observer binds the key after the claim and before the close', async () => {
    const t = await twoRuns();
    const close = vi.fn(async () => 'closed' as const);
    const store = createLedgerCloseClaims(t.second, () => t.start + 16 * MIN);
    const bindAfterClaim = { ...store, claim: async (key: string, number: number) => {
      const granted = await store.claim(key, number);
      // The bind lands in the other connection, between the claim and the confirmation.
      expect(t.r.ledger.bindAeepPullRequest({ dispatchKey: t.r.dispatch.key, payloadSha256: t.r.dispatch.payloadSha256, jobId: 'job-1', repository: REPO,
        baseSha: BASE_SHA, headSha: HEAD_SHA, pullRequestNumber: 12 })).toBe('bound');
      return granted;
    } };
    const result = await runAeepPrRepair({ ledger: createLedgerRepairReader(t.second), closeClaims: bindAfterClaim,
      pullRequests: { listOpenAeepPullRequests: async () => [stray(t.r.dispatch.key)] }, sink: { close, reopen: async () => true, flag: async () => undefined },
      reconcile: { reconcile: async () => new Set([t.r.dispatch.key]) }, policy, nowMs: () => t.start + 16 * MIN });
    expect(close).not.toHaveBeenCalled();
    expect(result).toMatchObject({ closed: [] });
    expect(t.r.ledger.readAeepCloseClaim(t.r.dispatch.key, 12)).toMatchObject({ state: 'voided' });
    expect(t.r.ledger.statusAeepDispatch('job-1')?.pullRequestNumber).toBe(12);
    t.done();
  });

  it('should keep a claim across a crash between the claim and the close, then let a later run close once the lease ends', async () => {
    const t = await twoRuns();
    // The first run takes the claim and the process dies before the close: nothing completes, releases or marks it.
    const crashed = await createLedgerCloseClaims(t.r.ledger, () => t.start + 16 * MIN).claim(t.r.dispatch.key, 12);
    expect(crashed.kind).toBe('claimed');
    t.r.ledger.close();
    const restarted = open(t.r.file);
    const close = vi.fn(async () => 'closed' as const);
    const sink: AeepRepairSink = { close, reopen: async () => true, flag: async () => undefined };
    const early = await runAeepPrRepair({ ledger: createLedgerRepairReader(restarted), closeClaims: createLedgerCloseClaims(restarted, () => t.start + 16 * MIN + 1_000),
      pullRequests: { listOpenAeepPullRequests: async () => [stray(t.r.dispatch.key)] }, sink, reconcile: { reconcile: async () => new Set([t.r.dispatch.key]) }, policy, nowMs: () => t.start + 16 * MIN + 1_000 });
    expect(close).not.toHaveBeenCalled();
    expect(early).toMatchObject({ closed: [], skipped: [12] });
    const later = t.start + 16 * MIN + AEEP_PR_REPAIR_RUN_TIMEOUT_MS;
    const takeover = await runAeepPrRepair({ ledger: createLedgerRepairReader(restarted), closeClaims: createLedgerCloseClaims(restarted, () => later),
      pullRequests: { listOpenAeepPullRequests: async () => [stray(t.r.dispatch.key)] }, sink, reconcile: { reconcile: async () => new Set([t.r.dispatch.key]) }, policy, nowMs: () => later });
    expect(takeover.closed).toEqual([12]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(restarted.readAeepCloseClaim(t.r.dispatch.key, 12)).toMatchObject({ generation: 2, state: 'completed' });
    restarted.close();
    t.second.close();
  });

  it('should try again at the next run, with no flag, when the first run failed before the close request was sent', async () => {
    const t = await twoRuns();
    const flag = vi.fn(async () => undefined);
    const unsent: AeepRepairSink = { close: async () => { throw new AeepNothingSentError('the read failed'); }, reopen: async () => true, flag };
    expect(await t.runWith(t.r.ledger, unsent)).toMatchObject({ closed: [], failed: [12], flagged: [] });
    expect(t.r.ledger.readAeepCloseClaim(t.r.dispatch.key, 12)).toMatchObject({ state: 'released' });
    const close = vi.fn(async () => 'closed' as const);
    const again = await t.runWith(t.second, { close, reopen: async () => true, flag });
    expect(close).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ closed: [12] });
    expect(flag).not.toHaveBeenCalled();
    t.done();
  });

  it('should leave the claim closing, never taken over, when the run stops after the close request was sent and nothing could be written', async () => {
    const t = await twoRuns();
    const flag = vi.fn(async () => undefined);
    const store = createLedgerCloseClaims(t.r.ledger, () => t.start + 16 * MIN);
    const broken = { ...store, markUnconfirmed: async () => { throw new Error('db locked'); }, release: async () => { throw new Error('db locked'); } };
    const lost: AeepRepairSink = { close: async () => { throw new Error('answer lost'); }, reopen: async () => true, flag };
    await runAeepPrRepair({ ledger: createLedgerRepairReader(t.r.ledger), closeClaims: broken,
      pullRequests: { listOpenAeepPullRequests: async () => [stray(t.r.dispatch.key)] }, sink: lost,
      reconcile: { reconcile: async () => new Set([t.r.dispatch.key]) }, policy, nowMs: () => t.start + 16 * MIN });
    expect(t.r.ledger.readAeepCloseClaim(t.r.dispatch.key, 12)).toMatchObject({ state: 'closing' });
    // A long time later another run still does not close it again.
    const close = vi.fn(async () => 'closed' as const);
    const later = await runAeepPrRepair({ ledger: createLedgerRepairReader(t.second), closeClaims: createLedgerCloseClaims(t.second, () => t.start + 600 * MIN),
      pullRequests: { listOpenAeepPullRequests: async () => [stray(t.r.dispatch.key)] }, sink: { close, reopen: async () => true, flag },
      reconcile: { reconcile: async () => new Set([t.r.dispatch.key]) }, policy, nowMs: () => t.start + 600 * MIN });
    expect(close).not.toHaveBeenCalled();
    expect(later).toMatchObject({ closed: [], flagged: [12] });
    expect(flag).toHaveBeenCalledWith(12, 'close-unconfirmed');
    t.done();
  });

  it('should keep an unconfirmed close blocked, and flag it again, instead of closing a second time', async () => {
    const t = await twoRuns();
    const flag = vi.fn(async () => undefined);
    const lost: AeepRepairSink = { close: async () => { throw new Error('answer lost'); }, reopen: async () => true, flag };
    expect(await t.runWith(t.r.ledger, lost)).toMatchObject({ failed: [12] });
    const close = vi.fn(async () => 'closed' as const);
    const again = await t.runWith(t.second, { close, reopen: async () => true, flag });
    expect(close).not.toHaveBeenCalled();
    expect(again).toMatchObject({ closed: [], flagged: [12] });
    expect(flag).toHaveBeenCalledWith(12, 'close-unconfirmed');
    t.done();
  });
});
