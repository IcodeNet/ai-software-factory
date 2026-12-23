import { describe, expect, it } from 'vitest';
import { AeepPrGateway, type GatewayClock } from '../../gateway/aeep-pr-gateway';
import { SqliteJobLedger, type AeepPrIntent } from '../../ledger/job-ledger';
import type { CommandRunner } from '../../lib/run-command';
import { BASE_SHA, HEAD_SHA, REPO, makeDispatch, makeFakeHost } from '../../gateway/__mocks__/makeMockAeepWiring.mock';
import { AEEP_EFFECT_MAX_CALL_TIMEOUT_MS, aeepPrMarker, createGitHubAeepPrEffect } from './github-aeep-pr-effect';
import { AEEP_SETTLEMENT_QUIET_MS } from '../../gateway/aeep-settlement';

const settings = { repository: REPO, repositoryId: 123, baseBranch: 'main', trustedDirectory: '/trusted', token: 'fixture-only', timeoutMs: 1000 };
const dispatch = makeDispatch();
const intent: AeepPrIntent = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', repository: REPO, baseSha: BASE_SHA, headSha: HEAD_SHA };
const signal = new AbortController().signal;

async function runAll(effect: ReturnType<typeof createGitHubAeepPrEffect>, i = intent) {
  for (const step of effect.steps) await effect.call(step, dispatch, i, signal);
}

describe('GitHub AEEP pull-request effect', () => {
  it('should create the branch aeep/<key> on the approved head, open a draft on the approved base and read it back', async () => {
    const host = makeFakeHost();
    await runAll(createGitHubAeepPrEffect(settings, host.runner, { PATH: '/bin' }));
    const create = host.calls.find(c => c.endpoint.endsWith('/git/refs'));
    expect(create?.fields).toEqual(['-f', 'ref=refs/heads/aeep/' + dispatch.key, '-f', 'sha=' + HEAD_SHA]);
    const open = host.calls.find(c => c.endpoint.endsWith('/pulls'));
    expect(open?.fields).toContain('draft=true');
    expect(open?.fields).toContain('head=aeep/' + dispatch.key);
    expect(open?.fields).toContain('base=main');
    expect(open?.fields.find(f => f.startsWith('body='))).toContain(aeepPrMarker(intent));
    expect(aeepPrMarker(intent)).toContain(dispatch.payloadSha256);
    expect(aeepPrMarker(intent)).toContain('job=job-1');
    expect(host.state.pull).toMatchObject({ draft: true });
  });

  it('should fail closed on a mismatched digest, repository, job id or commit and send nothing', async () => {
    for (const bad of [
      { ...intent, payloadSha256: 'c'.repeat(64) }, { ...intent, repository: 'other/widgets' }, { ...intent, jobId: 'job 1; rm' },
      { ...intent, baseSha: 'd'.repeat(40) }, { ...intent, headSha: BASE_SHA }, { ...intent, dispatchKey: 'e'.repeat(64) },
    ]) {
      const host = makeFakeHost();
      await expect(createGitHubAeepPrEffect(settings, host.runner).call('push-ref', dispatch, bad, signal)).rejects.toThrow();
      expect(host.runner).not.toHaveBeenCalled();
    }
  });

  it('should refuse to branch when the base moved since the order', async () => {
    const host = makeFakeHost({ baseSha: 'f'.repeat(40) });
    await expect(runAll(createGitHubAeepPrEffect(settings, host.runner))).rejects.toThrow('base moved');
    expect(host.calls.some(c => c.endpoint.endsWith('/git/refs'))).toBe(false);
  });

  it('should never move an existing branch and never retry', async () => {
    const host = makeFakeHost();
    host.state.refs.set('refs/heads/aeep/' + dispatch.key, 'c'.repeat(40));
    await expect(runAll(createGitHubAeepPrEffect(settings, host.runner))).rejects.toThrow();
    expect(host.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  });

  it('should throw when the provider call fails, the pull request is not a draft or the read-back finds none', async () => {
    await expect(runAll(createGitHubAeepPrEffect(settings, makeFakeHost({ failOn: 'pull' }).runner))).rejects.toThrow();
    await expect(createGitHubAeepPrEffect(settings, makeFakeHost().runner).call('read-back', dispatch, intent, signal)).rejects.toThrow('exactly one');
    const host = makeFakeHost();
    const effect = createGitHubAeepPrEffect(settings, host.runner);
    await effect.call('push-ref', dispatch, intent, signal);
    await effect.call('open-pull-request', dispatch, intent, signal);
    (host.state.pull as { draft: boolean }).draft = false;
    await expect(effect.call('read-back', dispatch, intent, signal)).rejects.toThrow('read-back');
  });

  it('should refuse a cancelled call and invalid settings', async () => {
    const host = makeFakeHost();
    const aborted = new AbortController();
    aborted.abort();
    await expect(createGitHubAeepPrEffect(settings, host.runner).call('push-ref', dispatch, intent, aborted.signal)).rejects.toThrow('cancelled');
    expect(() => createGitHubAeepPrEffect({ ...settings, trustedDirectory: 'relative' }, host.runner)).toThrow('Invalid PR effect configuration');
    expect(() => createGitHubAeepPrEffect({ ...settings, token: ' ' }, host.runner)).toThrow();
  });
});

describe('GitHub AEEP pull-request effect, guards on the answers', () => {
  async function openDraft() {
    const host = makeFakeHost();
    const effect = createGitHubAeepPrEffect(settings, host.runner);
    await effect.call('read-base', dispatch, intent, signal);
    await effect.call('push-ref', dispatch, intent, signal);
    await effect.call('open-pull-request', dispatch, intent, signal);
    return { host, effect, pull: host.state.pull as Record<string, any> };
  }

  it.each([
    ['the head commit', (p: Record<string, any>) => { p.head.sha = 'c'.repeat(40); }],
    ['the body marker', (p: Record<string, any>) => { p.body = 'no marker here'; }],
    ['the base branch', (p: Record<string, any>) => { p.base.ref = 'release'; }],
    ['the base repository id', (p: Record<string, any>) => { p.base.repo.id = 999; }],
    ['the head repository id', (p: Record<string, any>) => { p.head.repo.id = 999; }],
    ['the base repository name', (p: Record<string, any>) => { p.base.repo.full_name = 'other/widgets'; }],
    ['the head repository name', (p: Record<string, any>) => { p.head.repo.full_name = 'other/widgets'; }],
    ['the head branch', (p: Record<string, any>) => { p.head.ref = 'aeep/other'; }],
    ['the open state', (p: Record<string, any>) => { p.state = 'closed'; }],
    ['the draft flag', (p: Record<string, any>) => { p.draft = false; }],
  ])('should fail the read-back when %s is wrong', async (_name, change) => {
    const { effect, pull } = await openDraft();
    change(pull);
    await expect(effect.call('read-back', dispatch, intent, signal)).rejects.toThrow(/read-back does not match|expected exactly one open pull request/);
  });

  it('should fail when the opened pull request does not match', async () => {
    const host = makeFakeHost();
    const runner: CommandRunner = async (cmd, args, options) => {
      const response = await host.runner(cmd, args, options);
      return args.includes('--method') && args[args.indexOf('--method') + 1] === 'POST' && args.some(a => a.endsWith('/pulls'))
        ? { ...response, stdout: JSON.stringify({ ...JSON.parse(response.stdout), body: 'no marker here' }) } : response;
    };
    const effect = createGitHubAeepPrEffect(settings, runner);
    await effect.call('push-ref', dispatch, intent, signal);
    await expect(effect.call('open-pull-request', dispatch, intent, signal)).rejects.toThrow('opened pull request does not match');
  });

  it('should throw when the created branch is not at the approved head', async () => {
    const host = makeFakeHost();
    const runner: CommandRunner = async (cmd, args, options) => {
      const response = await host.runner(cmd, args, options);
      return args.some(a => a.endsWith('/git/refs'))
        ? { ...response, stdout: JSON.stringify({ ref: 'refs/heads/aeep/' + dispatch.key, object: { sha: 'c'.repeat(40) } }) } : response;
    };
    await expect(createGitHubAeepPrEffect(settings, runner).call('push-ref', dispatch, intent, signal)).rejects.toThrow('branch not at the approved head');
    const other = makeFakeHost();
    const wrongRef: CommandRunner = async (cmd, args, options) => {
      const response = await other.runner(cmd, args, options);
      return args.some(a => a.endsWith('/git/refs'))
        ? { ...response, stdout: JSON.stringify({ ref: 'refs/heads/aeep/other', object: { sha: HEAD_SHA } }) } : response;
    };
    await expect(createGitHubAeepPrEffect(settings, wrongRef).call('push-ref', dispatch, intent, signal)).rejects.toThrow('branch not at the approved head');
  });

  it('should check the cancel signal again immediately before each request that changes anything', async () => {
    for (const step of ['push-ref', 'open-pull-request'] as const) {
      const host = makeFakeHost();
      // The first read of `aborted` is the check at the start of the call; the second is the one before the request.
      let reads = 0;
      const lateCancel = { get aborted() { reads += 1; return reads > 1; } } as AbortSignal;
      await expect(createGitHubAeepPrEffect(settings, host.runner).call(step, dispatch, intent, lateCancel)).rejects.toThrow('cancelled');
      expect(host.calls.filter(c => c.method === 'POST')).toHaveLength(0);
    }
  });

  it('should read the base as a step of its own and send no request that changes anything there', async () => {
    const host = makeFakeHost();
    const effect = createGitHubAeepPrEffect(settings, host.runner);
    expect(effect.steps).toEqual(['read-base', 'push-ref', 'open-pull-request', 'read-back']);
    await effect.call('read-base', dispatch, intent, signal);
    expect(host.calls.map(c => c.method)).toEqual(['GET']);
  });

  it('should explain in the pull request what it is and link to the gateway page', async () => {
    const { host } = await openDraft();
    const fields = host.calls.find(c => c.endpoint.endsWith('/pulls') && c.method === 'POST')?.fields ?? [];
    expect(fields.find(f => f.startsWith('title='))).toBe('title=Draft pull request opened by the AEEP gateway (job job-1)');
    expect(fields.find(f => f.startsWith('body='))).toContain('docs/architecture/aeep-pr-gateway.md');
    expect(fields.find(f => f.startsWith('body='))).not.toContain('cannot merge without');
  });
});

describe('GitHub AEEP pull-request effect behind the gateway, a stop during the base read', () => {
  const clock = { now: 1_000_000 };
  const gatewayClock: GatewayClock = { nowMs: () => clock.now, after: () => () => {} };

  function setup(during: (ledger: SqliteJobLedger, controller: AbortController) => void) {
    clock.now = 1_000_000;
    const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
    ledger.reserveAeepDispatch({ taskId: 'wire-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const host = makeFakeHost();
    const controller = new AbortController();
    const runner: CommandRunner = async (cmd, args, options) => {
      const response = await host.runner(cmd, args, options);
      if (args.some(a => a.includes('/git/ref/heads/'))) during(ledger, controller);
      return response;
    };
    const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, createGitHubAeepPrEffect(settings, runner), gatewayClock);
    return { ledger, host, controller, gateway };
  }
  // Waits a turn of the event loop, so a call that a late step sends after the gateway has stopped waiting is still seen.
  const created = async (host: ReturnType<typeof makeFakeHost>) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return host.calls.some(c => c.method === 'POST');
  };

  it('should create no branch when the request is cancelled during the base read', async () => {
    const { ledger, host, controller, gateway } = setup((_l, c) => c.abort());
    const result = await gateway.attempt(dispatch, 'job-1', HEAD_SHA, controller.signal);
    expect(result).toMatchObject({ outcome: 'unresolved', reason: 'cancelled' });
    expect(await created(host)).toBe(false);
    ledger.close();
  });

  it('should create no branch when a revocation is acknowledged during the base read', async () => {
    const { ledger, host, gateway } = setup((l) => { l.revokeAeepFence('wire-task', 1, 'nonce-1', clock.now); });
    const result = await gateway.attempt(dispatch, 'job-1', HEAD_SHA);
    expect(result).toMatchObject({ outcome: 'unresolved', reason: 'revoked-between-calls' });
    expect(await created(host)).toBe(false);
    ledger.close();
  });

  it('should create no branch when the deadline passes during the base read', async () => {
    const { ledger, host, gateway } = setup(() => { clock.now += 11 * 60 * 1000; });
    const result = await gateway.attempt(dispatch, 'job-1', HEAD_SHA);
    expect(result).toMatchObject({ outcome: 'unresolved', reason: 'deadline' });
    expect(await created(host)).toBe(false);
    ledger.close();
  });

  it('should still open the draft when nothing stops it', async () => {
    const { ledger, host, gateway } = setup(() => {});
    expect(await gateway.attempt(dispatch, 'job-1', HEAD_SHA)).toMatchObject({ outcome: 'unresolved', reason: 'calls-finished', callsMade: 4 });
    expect(host.state.pull).toMatchObject({ draft: true });
    ledger.close();
  });
});


describe('GitHub AEEP effect: the call time limit and the settlement quiet period', () => {
  it('should allow each call at most 30 seconds, and refuse a longer time limit', () => {
    expect(AEEP_EFFECT_MAX_CALL_TIMEOUT_MS).toBe(30_000);
    expect(() => createGitHubAeepPrEffect({ ...settings, timeoutMs: 30_001 }, async () => ({ exitCode: 0, stdout: '', stderr: '' }))).toThrow('Invalid PR effect configuration');
  });

  it('should keep the quiet period well above the longest a started call can outlive the deadline', () => {
    expect(AEEP_SETTLEMENT_QUIET_MS).toBe(600_000);
    expect(AEEP_SETTLEMENT_QUIET_MS).toBeGreaterThanOrEqual(10 * AEEP_EFFECT_MAX_CALL_TIMEOUT_MS);
  });
});
