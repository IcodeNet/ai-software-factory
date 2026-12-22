import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AeepPrBinding, type ObservedPullRequest } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';
import { SqliteJobLedger } from '../ledger/job-ledger';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const order = { schemaVersion: 1, taskId: 'pr-task', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });
const commit = 'b'.repeat(40);
const remote: ObservedPullRequest = { repository: order.repository, headRepository: order.repository,
  headRef: 'refs/heads/aeep/' + dispatch.key, baseSha: order.baseSha, headSha: commit, number: 12 };

function fixture() {
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const permitsRead = vi.fn(async () => true);
  const observe = vi.fn(async (): Promise<ObservedPullRequest | undefined | 'unreadable'> => remote);
  return { ledger, permitsRead, observe, binding: new AeepPrBinding(ledger, { permitsRead }, { observe }) };
}

describe('AEEP read-only exact PR reconciliation', () => {
  it('should bind a verified PR and repeat idempotently without changing the inert receipt', async () => {
    const { ledger, permitsRead, observe, binding } = fixture();
    try {
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('bound');
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('existing');
      expect(observe).toHaveBeenCalledWith(order.repository, remote.headRef, undefined);
      expect(permitsRead).toHaveBeenCalledWith(dispatch, 'job-1', commit, undefined);
      expect(ledger.statusAeepDispatch('job-1')).toMatchObject({ state: 'quarantined' });
    } finally { ledger.close(); }
  });

  it('should reject a foreign receipt and revoked or cancelled read authority', async () => {
    const { ledger, permitsRead, observe, binding } = fixture();
    try {
      expect(await binding.reconcile(dispatch, 'foreign', commit)).toBe('denied');
      expect(observe).not.toHaveBeenCalled();
      permitsRead.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('denied');
      const controller = new AbortController();
      observe.mockImplementationOnce(async () => { controller.abort(); return remote; });
      expect(await binding.reconcile(dispatch, 'job-1', commit, controller.signal)).toBe('denied');
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('bound');
    } finally { ledger.close(); }
  });

  it('should report unreadable, not unresolved, when the observer could not read or threw, and bind nothing', async () => {
    const { ledger, observe, binding } = fixture();
    try {
      observe.mockResolvedValueOnce('unreadable');
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unreadable');
      observe.mockRejectedValueOnce(new Error('network'));
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unreadable');
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('bound');
    } finally { ledger.close(); }
  });

  it('should leave missing or mismatched provider observations unresolved without binding', async () => {
    const { ledger, observe, binding } = fixture();
    try {
      observe.mockResolvedValueOnce(undefined);
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unresolved');
      observe.mockResolvedValueOnce({ ...remote, headRepository: 'example/fork' });
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unresolved');
      observe.mockResolvedValueOnce({ ...remote, baseSha: 'c'.repeat(40) });
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unresolved');
      observe.mockResolvedValueOnce({ ...remote, headSha: 'c'.repeat(40) });
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unresolved');
      observe.mockResolvedValueOnce({ ...remote, headRef: 'refs/heads/foreign' });
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(await binding.reconcile(dispatch, 'job-1', commit)).toBe('bound');
    } finally { ledger.close(); }
  });
});
