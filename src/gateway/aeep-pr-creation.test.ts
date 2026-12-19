import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AeepPrCreation } from './aeep-pr-creation';
import { parseAeepDispatch } from './aeep-receipt';
import { SqliteJobLedger } from '../ledger/job-ledger';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const order = { schemaVersion: 1, taskId: 'attempt-task', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });
const commit = 'b'.repeat(40);

function fixture() {
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const permitsCreation = vi.fn(async () => true);
  const createOnce = vi.fn(async () => {});
  return { ledger, permitsCreation, createOnce, creation: new AeepPrCreation(ledger, { permitsCreation }, { createOnce }) };
}

describe('AEEP one-shot PR effect orchestration', () => {
  it('should reserve before invoking once and never infer success from the effect return', async () => {
    const { ledger, createOnce, creation } = fixture();
    try {
      expect(await creation.attempt(dispatch, 'foreign', commit)).toBe('denied');
      expect(createOnce).not.toHaveBeenCalled();
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(await creation.attempt(dispatch, 'job-1', 'c'.repeat(40))).toBe('conflict');
      expect(createOnce).toHaveBeenCalledTimes(1);
      expect(ledger.statusAeepDispatch('job-1')).toMatchObject({ state: 'quarantined' });
    } finally { ledger.close(); }
  });

  it('should refuse another attempt after authority is revoked after reservation', async () => {
    const { ledger, permitsCreation, createOnce, creation } = fixture();
    try {
      permitsCreation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(createOnce).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should not invoke the receiver when reconciliation binds the PR during the final authority check', async () => {
    const { ledger, permitsCreation, createOnce, creation } = fixture();
    try {
      permitsCreation.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
        expect(ledger.bindAeepPullRequest({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256,
          jobId: 'job-1', repository: order.repository, baseSha: order.baseSha, headSha: commit, pullRequestNumber: 12 })).toBe('bound');
        return true;
      });
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('already-bound');
      expect(createOnce).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should leave a failed request unresolved and never retry it', async () => {
    const { ledger, createOnce, creation } = fixture();
    try {
      createOnce.mockRejectedValueOnce(new Error('transport interrupted'));
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(createOnce).toHaveBeenCalledTimes(1);
    } finally { ledger.close(); }
  });
});

it('does not reserve after cancellation arrives between initial grant and reservation', async () => {
  const { ledger, permitsCreation, createOnce, creation } = fixture();
  try {
    const controller = new AbortController();
    permitsCreation.mockImplementationOnce(() => {
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return Promise.resolve(true);
    });
    expect(await creation.attempt(dispatch, 'job-1', commit, controller.signal)).toBe('denied');
    expect(createOnce).not.toHaveBeenCalled();
    expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
    expect(createOnce).toHaveBeenCalledTimes(1);
  } finally { ledger.close(); }
});

it('does not invoke the effect after cancellation arrives between final grant and invocation', async () => {
  const { ledger, permitsCreation, createOnce, creation } = fixture();
  try {
    const controller = new AbortController();
    permitsCreation.mockResolvedValueOnce(true).mockImplementationOnce(() => {
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return Promise.resolve(true);
    });
    expect(await creation.attempt(dispatch, 'job-1', commit, controller.signal)).toBe('unresolved');
    expect(createOnce).not.toHaveBeenCalled();
    expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
    expect(createOnce).not.toHaveBeenCalled();
  } finally { ledger.close(); }
});
