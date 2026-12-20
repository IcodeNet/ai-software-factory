import { createHash } from 'node:crypto';
import { AeepPrBinding } from '../../gateway/aeep-pr-binding';
import { parseAeepDispatch } from '../../gateway/aeep-receipt';
import { SqliteJobLedger } from '../../ledger/job-ledger';
import { describe, expect, it, vi } from 'vitest';
import { createGitHubAeepPrObserver } from './github-aeep-pr-observer';
import type { CommandRunner } from '../../lib/run-command';

const settings = { repository: 'example/widgets', repositoryId: 123, gatewayAuthorId: 9001, baseBranch: 'main', trustedDirectory: '/trusted',
  token: 'fixture-only', timeoutMs: 1000 };
const branch = 'aeep/' + 'a'.repeat(64);
const ref = 'refs/heads/' + branch;
const pr = { number: 12, user: { id: 9001, type: 'Bot' }, base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 123, full_name: 'example/widgets' } },
  head: { ref: branch, sha: 'c'.repeat(40), repo: { id: 123, full_name: 'example/widgets' } } };
const response = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });

describe('Pinned provider PR observer', () => {
  it('should read all PR states using the exact provider, repository, branch and isolated credentials', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    const observer = createGitHubAeepPrObserver(settings, runner, { PATH: '/bin', HOME: '/trusted', GH_TOKEN: 'ambient' });
    expect(await observer.observe(settings.repository, ref)).toEqual({ repository: 'example/widgets', headRepository: 'example/widgets',
      headRef: ref, baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40), number: 12 });
    expect(runner).toHaveBeenCalledWith('gh', ['api', '--hostname', 'github.com', '--method', 'GET',
      'repos/example/widgets/pulls?state=all&per_page=2&head=example%3Aaeep%2F' + 'a'.repeat(64)],
      { cwd: '/trusted', timeoutMs: 1000, env: { PATH: '/bin', HOME: '/trusted', GH_TOKEN: 'fixture-only',
        GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
  });

  it('should deny replacement repositories, forks, changed base, foreign refs, ambiguous and absent observations', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    const observer = createGitHubAeepPrObserver(settings, runner);
    expect(await observer.observe('other/widgets', ref)).toBeUndefined();
    expect(await observer.observe(settings.repository, 'refs/heads/main')).toBeUndefined();
    expect(runner).not.toHaveBeenCalled();
    runner.mockResolvedValueOnce(response([{ ...pr, base: { ...pr.base, repo: { id: 456, full_name: 'example/widgets' } } }]));
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    runner.mockResolvedValueOnce(response([{ ...pr, head: { ...pr.head, repo: { id: 456, full_name: 'example/widgets' } } }]));
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    runner.mockResolvedValueOnce(response([{ ...pr, base: { ...pr.base, ref: 'other' } }]));
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    runner.mockResolvedValueOnce(response([{ ...pr, head: { ...pr.head, ref: 'other' } }]));
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    runner.mockResolvedValueOnce(response([pr, { ...pr, number: 13 }]));
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    runner.mockResolvedValueOnce(response([]));
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    runner.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'error' });
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
  });

  it('should accept only a pull request authored by the gateway App identity', async () => {
    const runner = vi.fn<CommandRunner>();
    const observer = createGitHubAeepPrObserver(settings, runner);
    for (const user of [{ id: 9002, type: 'Bot' }, { id: 9001, type: 'User' }, undefined]) {
      runner.mockResolvedValueOnce(response([{ ...pr, user }]));
      expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    }
    runner.mockResolvedValueOnce(response([pr]));
    expect(await observer.observe(settings.repository, ref)).toMatchObject({ number: 12 });
    expect(() => createGitHubAeepPrObserver({ ...settings, gatewayAuthorId: 0 }, runner)).toThrow('Invalid PR observation configuration');
  });

  it('should refuse late or malformed observations and fail closed for absent credentials', async () => {
    const controller = new AbortController();
    const runner = vi.fn<CommandRunner>().mockImplementationOnce(async () => { controller.abort(); return response([pr]); });
    const observer = createGitHubAeepPrObserver(settings, runner);
    expect(await observer.observe(settings.repository, ref, controller.signal)).toBeUndefined();
    runner.mockResolvedValueOnce({ exitCode: 0, stdout: 'malformed', stderr: '' });
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    expect(() => createGitHubAeepPrObserver({ ...settings, token: '' }, runner)).toThrow('Invalid PR observation configuration');
  });
});

it('should reconcile an exact provider observation into the durable inert reservation', async () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const order = { schemaVersion: 1, taskId: 'provider-task', repository: settings.repository, baseSha: pr.base.sha,
    workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
  const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
    payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });
  const runner = vi.fn<CommandRunner>().mockResolvedValue(response([{ ...pr, head: { ...pr.head, ref: 'aeep/' + dispatch.key } }]));
  const observer = createGitHubAeepPrObserver(settings, runner);
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  try {
    ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const permitsRead = vi.fn(async () => true);
    const binding = new AeepPrBinding(ledger, { permitsRead }, observer);
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('bound');
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('existing');
    expect(ledger.statusAeepDispatch('job-1')).toMatchObject({ state: 'quarantined' });
    expect(permitsRead).toHaveBeenCalledTimes(4);
  } finally { ledger.close(); }
});

it('should leave the job unbound when the observed pull request is not the gateway\'s, then bind the genuine one', async () => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const order = { schemaVersion: 1, taskId: 'provider-task', repository: settings.repository, baseSha: pr.base.sha,
    workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
  const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
    payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });
  const genuine = { ...pr, head: { ...pr.head, ref: 'aeep/' + dispatch.key } };
  const rejected = [
    { ...genuine, user: { id: 4242, type: 'User' } },
    { ...genuine, head: { ...genuine.head, ref: 'aeep/' + 'f'.repeat(64) } },
    { ...genuine, head: { ...genuine.head, repo: { id: 999, full_name: 'fork/widgets' } } },
    { ...genuine, base: { ...genuine.base, repo: { id: 999, full_name: 'other/widgets' } } },
  ];
  const runner = vi.fn<CommandRunner>();
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  try {
    ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const binding = new AeepPrBinding(ledger, { permitsRead: async () => true }, createGitHubAeepPrObserver(settings, runner));
    for (const observed of rejected) {
      runner.mockResolvedValueOnce(response([observed]));
      expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('unresolved');
    }
    runner.mockResolvedValueOnce(response([genuine]));
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('bound');
  } finally { ledger.close(); }
});
