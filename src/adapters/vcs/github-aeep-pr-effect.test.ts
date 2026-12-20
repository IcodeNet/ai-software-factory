import { describe, expect, it } from 'vitest';
import type { AeepPrIntent } from '../../ledger/job-ledger';
import { BASE_SHA, HEAD_SHA, REPO, makeDispatch, makeFakeHost } from '../../gateway/__mocks__/makeMockAeepWiring.mock';
import { aeepPrMarker, createGitHubAeepPrEffect } from './github-aeep-pr-effect';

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
