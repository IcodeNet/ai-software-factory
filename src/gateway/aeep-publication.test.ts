import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AeepPublication } from './aeep-publication';
import { parseAeepDispatch } from './aeep-receipt';
import { SqliteJobLedger } from '../ledger/job-ledger';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const order = { schemaVersion: 1, taskId: 'pub-task', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });
const commit = 'b'.repeat(40);

describe('AEEP publication boundary', () => {
  it('binds exact inert receipt, job, canonical work order and commit to the current effect authority', async () => {
    const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
    try {
      const permits = vi.fn(async () => true);
      const publishAeepCreateOnly = vi.fn(async (_p: string, _key: string, _base: string, _head: string, guard: () => Promise<boolean>) =>
        await guard() ? 'observed' as const : 'denied' as const);
      const publication = new AeepPublication(ledger, { publishAeepCreateOnly }, { permits }, { repository: order.repository, workspacePath: '/fixture' });
      expect(await publication.publish(dispatch, 'job-1', commit)).toBe('denied');
      expect(publishAeepCreateOnly).not.toHaveBeenCalled();
      ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
      expect(await publication.publish(dispatch, 'foreign', commit)).toBe('denied');
      expect(await publication.publish(dispatch, 'job-1', commit)).toBe('observed');
      expect(permits).toHaveBeenCalledWith(dispatch, 'job-1', commit, undefined);
      expect(publishAeepCreateOnly).toHaveBeenCalledWith('/fixture', dispatch.key, order.baseSha, commit, expect.any(Function), undefined);
      permits.mockResolvedValueOnce(false);
      expect(await publication.publish(dispatch, 'job-1', commit)).toBe('denied');
    } finally { ledger.close(); }
  });
});
