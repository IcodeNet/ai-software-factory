import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAeepPrReconciliationHost } from './aeep-pr-reconciliation-host';
import { parseAeepDispatch } from './aeep-receipt';
import { SqliteJobLedger } from '../ledger/job-ledger';
import type { CommandRunner, RunResult } from '../lib/run-command';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const order = { schemaVersion: 1, taskId: 'host-pr', repository: 'example/widgets', baseSha: 'b'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });
const headSha = 'c'.repeat(40);
const provider = { repository: order.repository, repositoryId: 123, gatewayAuthorId: 9001, baseBranch: 'main', trustedDirectory: '/trusted',
  token: 'fixture-only', timeoutMs: 1000 };
const result = (id = 123, baseRef = 'main'): RunResult => ({ exitCode: 0, stderr: '', stdout: JSON.stringify([{
  number: 12, state: 'open', user: { id: 9001, type: 'Bot' }, base: { ref: baseRef, sha: order.baseSha, repo: { id, full_name: order.repository } },
  head: { ref: 'aeep/' + dispatch.key, sha: headSha, repo: { id, full_name: order.repository } } }]) });
function fixture(runner: CommandRunner, timeoutMs = 1000) {
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const permitsRead = vi.fn(async () => true);
  const options = { ledger, authority: { permitsRead }, provider, runner, dispatch, headSha, jobId: 'job-1', timeoutMs };
  return { ledger, permitsRead, options, host: createAeepPrReconciliationHost(options) };
}

it('composes the pinned observer and exact current read authority with the inert receipt', async () => {
  const runner = vi.fn<CommandRunner>().mockResolvedValue(result());
  const { ledger, host, permitsRead, options } = fixture(runner);
  try {
    expect(() => createAeepPrReconciliationHost({ ...options, provider: { ...provider, repository: 'other/widgets' } }))
      .toThrow('Invalid PR reconciliation host plan');
    expect(await host.reconcile()).toBe('bound');
    expect(await host.reconcile()).toBe('existing');
    expect(permitsRead).toHaveBeenCalledWith(dispatch, 'job-1', headSha, expect.any(AbortSignal));
    expect(ledger.statusAeepDispatch('job-1')).toMatchObject({ state: 'quarantined' });
  } finally { ledger.close(); }
});

it('preserves immutable repository ID and approved base checks and fails closed on authority denial', async () => {
  const runner = vi.fn<CommandRunner>().mockResolvedValueOnce(result(456)).mockResolvedValueOnce(result(123, 'other'))
    .mockResolvedValue(result());
  const { ledger, host, permitsRead } = fixture(runner);
  try {
    expect(await host.reconcile()).toBe('unresolved');
    expect(await host.reconcile()).toBe('unresolved');
    permitsRead.mockResolvedValueOnce(false);
    expect(await host.reconcile()).toBe('denied');
    expect(runner).toHaveBeenCalledTimes(2);
    expect(await host.reconcile()).toBe('bound');
  } finally { ledger.close(); }
});

it('returns on cancellation and retains admission until a non-cooperative provider read settles', async () => {
  let settle: (value: RunResult) => void = () => undefined;
  let entered: () => void = () => undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const runner = vi.fn<CommandRunner>().mockImplementationOnce(() => {
    entered();
    return new Promise<RunResult>(resolve => { settle = resolve; });
  }).mockResolvedValue(result());
  const { ledger, host } = fixture(runner);
  try {
    const controller = new AbortController();
    const first = host.reconcile(controller.signal);
    await started;
    controller.abort();
    expect(await first).toBe('unreadable');
    expect(await host.reconcile()).toBe('unreadable');
    expect(runner).toHaveBeenCalledTimes(1);
    settle(result());
    await new Promise(resolve => setImmediate(resolve));
    expect(await host.reconcile()).toBe('bound');
    expect(runner).toHaveBeenCalledTimes(2);
  } finally { settle(result()); ledger.close(); }
});

it('does not persist if cancellation arrives after final read authority resolves', async () => {
  const runner = vi.fn<CommandRunner>().mockResolvedValue(result());
  const { ledger, host, permitsRead } = fixture(runner);
  try {
    const controller = new AbortController();
    permitsRead.mockResolvedValueOnce(true).mockImplementationOnce(() => {
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return Promise.resolve(true);
    });
    expect(await host.reconcile(controller.signal)).toBe('unreadable');
    await new Promise(resolve => setImmediate(resolve));
    expect(await host.reconcile()).toBe('bound');
  } finally { ledger.close(); }
});

it('returns unreadable after the host deadline even if a provider read does not settle', async () => {
  let settle: (value: RunResult) => void = () => undefined;
  const runner = vi.fn<CommandRunner>().mockImplementationOnce(() => new Promise<RunResult>(resolve => { settle = resolve; }))
    .mockResolvedValue(result());
  const { ledger, host } = fixture(runner, 30);
  const keepAlive = setTimeout(() => undefined, 1000);
  try {
    expect(await host.reconcile()).toBe('unreadable');
    expect(await host.reconcile()).toBe('unreadable');
    // Admission remains occupied, even when the provider ignores timeout.
    expect(runner).toHaveBeenCalledTimes(1);
    settle(result());
    await new Promise(resolve => setImmediate(resolve));
    expect(await host.reconcile()).toBe('bound');
  } finally { clearTimeout(keepAlive); settle(result()); ledger.close(); }
});
