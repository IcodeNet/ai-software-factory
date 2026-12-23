import { createHash } from 'node:crypto';
import { AeepPrBinding } from '../../gateway/aeep-pr-binding';
import { parseAeepDispatch } from '../../gateway/aeep-receipt';
import { SqliteJobLedger } from '../../ledger/job-ledger';
import { describe, expect, it, vi } from 'vitest';
import { createGitHubAeepPrObserver, createGitHubAeepSettlementObserver } from './github-aeep-pr-observer';
import type { CommandRunner } from '../../lib/run-command';

const settings = { repository: 'example/widgets', repositoryId: 123, gatewayAuthorId: 9001, baseBranch: 'main', trustedDirectory: '/trusted',
  token: 'fixture-only', timeoutMs: 1000 };
const branch = 'aeep/' + 'a'.repeat(64);
const ref = 'refs/heads/' + branch;
const pr = { number: 12, state: 'open', user: { id: 9001, type: 'Bot' }, base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 123, full_name: 'example/widgets' } },
  head: { ref: branch, sha: 'c'.repeat(40), repo: { id: 123, full_name: 'example/widgets' } } };
const response = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });

describe('Pinned provider PR observer', () => {
  it('should read open pull requests on the approved base using the exact provider, repository, branch and isolated credentials', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    const observer = createGitHubAeepPrObserver(settings, runner, { PATH: '/bin', HOME: '/trusted', GH_TOKEN: 'ambient' });
    expect(await observer.observe(settings.repository, ref)).toEqual({ repository: 'example/widgets', headRepository: 'example/widgets',
      headRef: ref, baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40), number: 12 });
    expect(runner).toHaveBeenCalledWith('gh', ['api', '--hostname', 'github.com', '--method', 'GET',
      'repos/example/widgets/pulls?state=open&base=main&per_page=10&head=example%3Aaeep%2F' + 'a'.repeat(64)],
      { cwd: '/trusted', timeoutMs: 1000, env: { PATH: '/bin', HOME: '/trusted', GH_TOKEN: 'fixture-only',
        GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } });
  });

  it('should deny replacement repositories, forks, changed base, foreign refs, ambiguous and absent observations', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    const observer = createGitHubAeepPrObserver(settings, runner);
    expect(await observer.observe('other/widgets', ref)).toBe('unreadable');
    expect(await observer.observe(settings.repository, 'refs/heads/main')).toBe('unreadable');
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
    expect(await observer.observe(settings.repository, ref)).toBe('unreadable');
  });

  it.each([
    ['another bot account', { id: 9002, type: 'Bot' }],
    ['a user with the gateway id', { id: 9001, type: 'User' }],
    ['a lower-case bot type', { id: 9001, type: 'bot' }],
    ['no author', undefined],
    ['a null author', null],
    ['a string id', { id: '9001', type: 'Bot' }],
  ])('should not bind a pull request authored by %s', async (_name, user) => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([{ ...pr, user }]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBeUndefined();
  });

  it('should bind a pull request authored by the gateway App identity', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toMatchObject({ number: 12 });
  });

  it.each([
    ['a zero', 0], ['a negative number', -1], ['a fraction', 9001.5], ['not a number', Number.NaN],
    ['undefined', undefined], ['null', null], ['a string', '9001'],
  ])('should refuse a gateway author id that is %s', (_name, gatewayAuthorId) => {
    expect(() => createGitHubAeepPrObserver({ ...settings, gatewayAuthorId: gatewayAuthorId as never }, vi.fn<CommandRunner>()))
      .toThrow('Invalid PR observation configuration');
  });

  it.each([
    ['a suffix after the key', ref + '-x'],
    ['an upper-case key', 'refs/heads/aeep/' + 'A'.repeat(64)],
    ['a short key', 'refs/heads/aeep/' + 'a'.repeat(63)],
  ])('should not look up a head with %s', async (_name, head) => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, head)).toBe('unreadable');
    expect(runner).not.toHaveBeenCalled();
  });

  it('should ignore a closed duplicate and a pull request by another author, and bind the one open gateway pull request', async () => {
    const closedDuplicate = { ...pr, number: 11, state: 'closed' };
    const foreign = { ...pr, number: 13, user: { id: 4242, type: 'User' } };
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([closedDuplicate, pr, foreign]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toMatchObject({ number: 12 });
  });

  it('should fail closed when the page is full, even if the genuine pull request is on it', async () => {
    const others = Array.from({ length: 9 }, (_v, i) => ({ ...pr, number: 100 + i, user: { id: 4242, type: 'User' } }));
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([...others, pr]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBe('unreadable');
    runner.mockResolvedValueOnce(response([...others.slice(1), pr]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toMatchObject({ number: 12 });
  });

  it('should fail closed when the response is not a list', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response({ message: 'Not Found' }));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBe('unreadable');
  });

  it.each([
    ['a null head repository (deleted fork)', { head: { ...pr.head, repo: null } }],
    ['a missing base', { base: undefined }],
    ['a short head commit', { head: { ...pr.head, sha: 'abc' } }],
  ])('should ignore a foreign pull request with %s and still bind the genuine one', async (_name, broken) => {
    const foreign = { ...pr, number: 13, user: { id: 4242, type: 'User' }, ...broken };
    const closed = { ...pr, number: 14, state: 'closed', ...broken };
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([foreign, closed, 'junk', null, pr]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toMatchObject({ number: 12 });
  });

  it.each([
    ['a null head repository', { head: { ...pr.head, repo: null } }],
    ['a missing head', { head: undefined }],
    ['a short base commit', { base: { ...pr.base, sha: 'abc' } }],
  ])('should never bind a gateway pull request with %s', async (_name, broken) => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([{ ...pr, ...broken }]));
    // The one gateway pull request cannot be read in full, so nothing can be said: unreadable, never "found nothing".
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBe('unreadable');
    runner.mockResolvedValueOnce(response([{ ...pr, ...broken }, { ...pr, number: 15 }]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBeUndefined();
  });

  it('should tell a read that found nothing from a read that could not be made', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([pr, { ...pr, number: 14 }]))
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'credential expired' }).mockRejectedValueOnce(new Error('timeout'));
    const observer = createGitHubAeepPrObserver(settings, runner);
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    expect(await observer.observe(settings.repository, ref)).toBeUndefined();
    expect(await observer.observe(settings.repository, ref)).toBe('unreadable');
    expect(await observer.observe(settings.repository, ref)).toBe('unreadable');
  });

  it('should not bind a pull request that is closed', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([{ ...pr, state: 'closed' }]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBeUndefined();
  });

  it('should stay unresolved when the gateway has two open pull requests for one head', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue(response([pr, { ...pr, number: 14 }]));
    expect(await createGitHubAeepPrObserver(settings, runner).observe(settings.repository, ref)).toBeUndefined();
  });

  it('should refuse late or malformed observations and fail closed for absent credentials', async () => {
    const controller = new AbortController();
    const runner = vi.fn<CommandRunner>().mockImplementationOnce(async () => { controller.abort(); return response([pr]); });
    const observer = createGitHubAeepPrObserver(settings, runner);
    expect(await observer.observe(settings.repository, ref, controller.signal)).toBe('unreadable');
    runner.mockResolvedValueOnce({ exitCode: 0, stdout: 'malformed', stderr: '' });
    expect(await observer.observe(settings.repository, ref)).toBe('unreadable');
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
  const runner = vi.fn<CommandRunner>();
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  try {
    ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const binding = new AeepPrBinding(ledger, { permitsRead: async () => true }, createGitHubAeepPrObserver(settings, runner));
    runner.mockResolvedValueOnce(response([{ ...genuine, user: { id: 4242, type: 'User' } }]));
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('unresolved');
    runner.mockResolvedValueOnce(response([{ ...genuine, head: { ...genuine.head, ref: 'aeep/' + 'f'.repeat(64) } }]));
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('unresolved');
    runner.mockResolvedValueOnce(response([{ ...genuine, head: { ...genuine.head, repo: { id: 999, full_name: 'fork/widgets' } } }]));
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('unresolved');
    runner.mockResolvedValueOnce(response([{ ...genuine, base: { ...genuine.base, repo: { id: 999, full_name: 'other/widgets' } } }]));
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('unresolved');
    runner.mockResolvedValueOnce(response([genuine]));
    expect(await binding.reconcile(dispatch, 'job-1', pr.head.sha)).toBe('bound');
  } finally { ledger.close(); }
});

describe('Pinned provider settlement read (issue #105)', () => {
  const pinned = response({ id: 123, full_name: 'example/widgets' });
  /** A code host that answers the repository read with `repo` and the pull-request list with `list`. */
  const host = (list: Awaited<ReturnType<CommandRunner>>, repo: Awaited<ReturnType<CommandRunner>> = pinned) =>
    vi.fn<CommandRunner>(async (_cmd, args) => (args.at(-1) === 'repos/example/widgets' ? repo : list));

  it('should read the pinned repository, then list every pull request on the exact head in any state, by any author, with isolated credentials', async () => {
    const runner = host(response([pr, { ...pr, number: 13, state: 'closed', user: { id: 7, type: 'User' } }]));
    const observer = createGitHubAeepSettlementObserver(settings, runner, { PATH: '/bin', HOME: '/trusted', GH_TOKEN: 'ambient' });
    expect(await observer.listForSettlement(settings.repository, ref)).toEqual([{ number: 12, open: true }, { number: 13, open: false }]);
    const options = { cwd: '/trusted', timeoutMs: 1000, env: { PATH: '/bin', HOME: '/trusted', GH_TOKEN: 'fixture-only',
      GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' } };
    expect(runner).toHaveBeenNthCalledWith(1, 'gh', ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/example/widgets'], options);
    expect(runner).toHaveBeenNthCalledWith(2, 'gh', ['api', '--hostname', 'github.com', '--method', 'GET',
      'repos/example/widgets/pulls?state=all&per_page=10&head=example%3Aaeep%2F' + 'a'.repeat(64)], options);
  });

  it('should answer an empty list only when the pinned repository read back before and after the code host listed none', async () => {
    const runner = host(response([]));
    expect(await createGitHubAeepSettlementObserver(settings, runner).listForSettlement(settings.repository, ref)).toEqual([]);
    expect(runner.mock.calls.map(call => call[1].at(-1))).toEqual(['repos/example/widgets',
      'repos/example/widgets/pulls?state=all&per_page=10&head=example%3Aaeep%2F' + 'a'.repeat(64), 'repos/example/widgets']);
  });

  it('should be unreadable when the repository changed between the repository read and an empty list', async () => {
    const transferred = vi.fn<CommandRunner>().mockResolvedValueOnce(pinned).mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response({ id: 123, full_name: 'new-owner/widgets' }));
    expect(await createGitHubAeepSettlementObserver(settings, transferred).listForSettlement(settings.repository, ref)).toBe('unreadable');
    const failed = vi.fn<CommandRunner>().mockResolvedValueOnce(pinned).mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'Not Found' });
    expect(await createGitHubAeepSettlementObserver(settings, failed).listForSettlement(settings.repository, ref)).toBe('unreadable');
  });

  it('should not read the repository again after a list that is not empty', async () => {
    const runner = host(response([{ ...pr, state: 'closed' }]));
    expect(await createGitHubAeepSettlementObserver(settings, runner).listForSettlement(settings.repository, ref)).toEqual([{ number: 12, open: false }]);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('should be unreadable, and never an empty list, when the repository reads back with another id', async () => {
    const runner = host(response([]), response({ id: 456, full_name: 'example/widgets' }));
    expect(await createGitHubAeepSettlementObserver(settings, runner).listForSettlement(settings.repository, ref)).toBe('unreadable');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('should be unreadable when the repository was renamed or transferred, so the old path redirects to another full name', async () => {
    const renamed = host(response([]), response({ id: 123, full_name: 'new-owner/widgets' }));
    expect(await createGitHubAeepSettlementObserver(settings, renamed).listForSettlement(settings.repository, ref)).toBe('unreadable');
    const recased = host(response([]), response({ id: 123, full_name: 'Example/widgets' }));
    expect(await createGitHubAeepSettlementObserver(settings, recased).listForSettlement(settings.repository, ref)).toBe('unreadable');
    expect(renamed).toHaveBeenCalledTimes(1);
  });

  it('should be unreadable when the repository read fails or does not parse', async () => {
    const failed = host(response([]), { exitCode: 1, stdout: '', stderr: 'Not Found' });
    expect(await createGitHubAeepSettlementObserver(settings, failed).listForSettlement(settings.repository, ref)).toBe('unreadable');
    const partial = host(response([]), response({ id: 123 }));
    expect(await createGitHubAeepSettlementObserver(settings, partial).listForSettlement(settings.repository, ref)).toBe('unreadable');
  });

  it('should be unreadable when the repository read exits with an error, even with a matching body', async () => {
    const runner = host(response([]), { exitCode: 1, stdout: JSON.stringify({ id: 123, full_name: 'example/widgets' }), stderr: 'error' });
    expect(await createGitHubAeepSettlementObserver(settings, runner).listForSettlement(settings.repository, ref)).toBe('unreadable');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('should be unreadable when the repository read answers more than a million characters, even with a matching body', async () => {
    const runner = host(response([]), { exitCode: 0, stdout: JSON.stringify({ id: 123, full_name: 'example/widgets' }) + ' '.repeat(1_000_000), stderr: '' });
    expect(await createGitHubAeepSettlementObserver(settings, runner).listForSettlement(settings.repository, ref)).toBe('unreadable');
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('should be unreadable when a listed pull request targets another repository', async () => {
    const runner = host(response([{ ...pr, state: 'closed', base: { ...pr.base, repo: { id: 999, full_name: 'other/widgets' } } }]));
    expect(await createGitHubAeepSettlementObserver(settings, runner).listForSettlement(settings.repository, ref)).toBe('unreadable');
    const sameIdOtherName = host(response([{ ...pr, state: 'closed', base: { ...pr.base, repo: { id: 123, full_name: 'other/widgets' } } }]));
    expect(await createGitHubAeepSettlementObserver(settings, sameIdOtherName).listForSettlement(settings.repository, ref)).toBe('unreadable');
  });

  it('should be unreadable for another repository or ref, a failed call, a full page, bad JSON or an entry that does not parse', async () => {
    const list = vi.fn<CommandRunner>().mockResolvedValue(response([pr]));
    const runner = vi.fn<CommandRunner>(async (cmd, args, options) => (args.at(-1) === 'repos/example/widgets' ? pinned : list(cmd, args, options)));
    const observer = createGitHubAeepSettlementObserver(settings, runner);
    expect(await observer.listForSettlement('other/widgets', ref)).toBe('unreadable');
    expect(await observer.listForSettlement(settings.repository, 'refs/heads/main')).toBe('unreadable');
    expect(runner).not.toHaveBeenCalled();
    list.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'error' });
    expect(await observer.listForSettlement(settings.repository, ref)).toBe('unreadable');
    list.mockResolvedValueOnce(response(Array.from({ length: 10 }, (_, i) => ({ ...pr, number: i + 1 }))));
    expect(await observer.listForSettlement(settings.repository, ref)).toBe('unreadable');
    list.mockResolvedValueOnce({ exitCode: 0, stdout: 'not json', stderr: '' });
    expect(await observer.listForSettlement(settings.repository, ref)).toBe('unreadable');
    list.mockResolvedValueOnce(response([{ ...pr, state: 'merged' }]));
    expect(await observer.listForSettlement(settings.repository, ref)).toBe('unreadable');
    list.mockRejectedValueOnce(new Error('timeout'));
    expect(await observer.listForSettlement(settings.repository, ref)).toBe('unreadable');
  });

  it('should refuse the same invalid configuration as the observer', () => {
    expect(() => createGitHubAeepSettlementObserver({ ...settings, token: ' ' }, vi.fn<CommandRunner>())).toThrow('Invalid PR observation configuration');
  });
});
