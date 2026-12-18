import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { AeepReceiptReceiver, parseAeepDispatch, type AeepReceiptAuthority, type Dispatch, type ReceiptSelector } from './aeep-receipt';

const order = {
  schemaVersion: 1, taskId: 'task-1', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' },
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const request = (fence = 1, item = order.item) => ({
  key: digest(JSON.stringify(['aeep-dispatch-v1', order.taskId, fence])),
  payloadSha256: digest(JSON.stringify({ ...order, item })),
  order: { ...order, item }, lease: { taskId: order.taskId, workerId: 'worker-1', fence },
});
const open: SqliteJobLedger[] = [];
function fixture() {
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  open.push(ledger);
  const authority: AeepReceiptAuthority<string> = {
    permitsReservation: vi.fn(async (proof: string, x: Dispatch) => proof === 'controller' && x.lease.fence === 1),
    permitsRead: vi.fn(async (proof: string, x: ReceiptSelector) => proof === 'controller' && x.value.length > 0),
  };
  return { ledger, authority, receiver: new AeepReceiptReceiver(ledger, authority) };
}
afterEach(() => { for (const ledger of open.splice(0)) ledger.close(); });

describe('AEEP receipt receiver (offline, inert)', () => {
  it('reconstructs the version-one AEEP wire hash and freezes the authority input', () => {
    const input = request();
    expect(parseAeepDispatch({ ...input, order: { ...input.order, baseSha: 'A'.repeat(40) } })).toEqual(input);
    const parsed = parseAeepDispatch(input);
    expect(Object.isFrozen(parsed.order.item) && Object.isFrozen(parsed.lease)).toBe(true);
    expect(() => parseAeepDispatch({ ...input, payloadSha256: 'b'.repeat(64) })).toThrow();
    expect(() => parseAeepDispatch({ ...input, lease: { ...input.lease, taskId: 'different' } })).toThrow();
    expect(() => parseAeepDispatch({ ...input, order: { ...input.order, item: { ...input.order.item, origin: 'https://user:pass@example.test' } } })).toThrow();
  });

  it('requires trusted controller authority and current fence before ledger mutation', async () => {
    const { ledger, receiver } = fixture();
    expect(await receiver.reserve('other', request())).toEqual({ kind: 'denied' });
    expect(await receiver.reserve('controller', request(2))).toEqual({ kind: 'denied' });
    expect(await receiver.reserve('controller', { ...request(), key: 'f'.repeat(64) })).toEqual({ kind: 'invalid' });
    expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
  });

  it('binds duplicate reservations and permits scoped receipt reads without execution', async () => {
    const { ledger, receiver } = fixture();
    const x = request();
    const receipt = { dispatchKey: x.key, payloadSha256: x.payloadSha256, jobId: 'job-1', state: 'quarantined' };
    expect(await receiver.reserve('controller', x)).toEqual({ kind: 'reserved', receipt });
    expect(await receiver.reserve('controller', x)).toEqual({ kind: 'existing', receipt });
    expect(await receiver.reserve('controller', request(1, { ...order.item, title: 'Different' }))).toEqual({ kind: 'conflict' });
    expect(await receiver.read('controller', 'lookup', x.key)).toEqual({ kind: 'observed', receipt });
    expect(await receiver.read('other', 'status', 'job-1')).toEqual({ kind: 'denied' });
    expect(await receiver.read('controller', 'status', 'job-1')).toEqual({ kind: 'observed', receipt });
    expect(await receiver.read('controller', 'status', 'missing')).toEqual({ kind: 'not-found' });
    expect(ledger.claim('job-1')).toBe(false);
  });

  it('fails closed on unavailable authority and cancellation during attestation', async () => {
    const { ledger, authority, receiver } = fixture();
    vi.mocked(authority.permitsReservation).mockRejectedValueOnce(new Error('private upstream text'));
    expect(await receiver.reserve('controller', request())).toEqual({ kind: 'unavailable' });
    const abort = new AbortController();
    vi.mocked(authority.permitsReservation).mockImplementationOnce(async () => { abort.abort(); return true; });
    expect(await receiver.reserve('controller', request(), abort.signal)).toEqual({ kind: 'denied' });
    expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
  });
});
