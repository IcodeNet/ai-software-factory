import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PinnedControllerVerifier, TrustedReceiptAuthority, type ReceiptGrantSource } from './aeep-trusted-authority';
import { AeepReceiptReceiver, parseAeepDispatch } from './aeep-receipt';
import { SqliteJobLedger } from '../ledger/job-ledger';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const order = { schemaVersion: 1, taskId: 'task-1', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
const dispatch = parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: sha(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } });

function fixture() {
  let now = 1000, elapsed = 0;
  const clock = () => now;
  const credential = randomBytes(32).toString('base64url');
  const config = { subject: 'controller-1', workerId: 'worker-1', expiresAt: 2000, credentialDigest: sha(credential) };
  const verifier = new PinnedControllerVerifier(config, clock);
  const grants = { reservation: vi.fn<ReceiptGrantSource['reservation']>().mockResolvedValue(true),
    read: vi.fn<ReceiptGrantSource['read']>().mockResolvedValue(false) };
  const authority = new TrustedReceiptAuthority(verifier, grants, clock, 100, () => elapsed);
  const signal = new AbortController().signal;
  return { credential, config, verifier, grants, authority, signal, setTime: (t: number) => { now = t; }, setElapsed: (t: number) => { elapsed = t; } };
}

describe('trusted inert receipt authority', () => {
  it('authenticates a pinned digest without returning credentials; denies invalid or expired input', async () => {
    const f = fixture();
    expect(await f.verifier.verify(f.credential)).toEqual({ subject: 'controller-1', workerId: 'worker-1', expiresAt: 2000 });
    expect(await f.authority.authenticate(randomBytes(32).toString('base64url'), f.signal)).toBeUndefined();
    expect(await f.authority.authenticate('short', f.signal)).toBeUndefined();
    f.setTime(2000);
    expect(await f.authority.authenticate(f.credential, f.signal)).toBeUndefined();
  });

  it('denies forged proofs and mismatched worker before consulting grants', async () => {
    const f = fixture();
    const proof = (await f.authority.authenticate(f.credential, f.signal))!;
    expect(await f.authority.permitsReservation({}, dispatch)).toBe(false);
    expect(await f.authority.permitsReservation(proof, { ...dispatch, lease: { ...dispatch.lease, workerId: 'foreign' } })).toBe(false);
    expect(f.grants.reservation).not.toHaveBeenCalled();
    const other = fixture();
    expect(await other.authority.permitsReservation(proof, dispatch)).toBe(false);
  });

  it('consults current authoritative grant on every attempt with exact request and separate read scope', async () => {
    const f = fixture();
    const proof = (await f.authority.authenticate(f.credential, f.signal))!;
    expect(await f.authority.permitsReservation(proof, dispatch)).toBe(true);
    expect(f.grants.reservation).toHaveBeenCalledWith({ subject: 'controller-1', workerId: 'worker-1', expiresAt: 1100 }, dispatch, undefined);
    f.grants.reservation.mockResolvedValueOnce(false);
    expect(await f.authority.permitsReservation(proof, dispatch)).toBe(false);
    expect(await f.authority.permitsRead(proof, { kind: 'lookup', value: dispatch.key })).toBe(false);
    f.grants.read.mockResolvedValueOnce(true);
    expect(await f.authority.permitsRead(proof, { kind: 'lookup', value: dispatch.key })).toBe(true);
    expect(f.grants.read).toHaveBeenCalledTimes(2);
  });

  it('denies late grant, cancellation, and unavailable authority', async () => {
    const f = fixture();
    const proof = (await f.authority.authenticate(f.credential, f.signal))!;
    f.grants.reservation.mockImplementationOnce(async () => { f.setTime(1100); return true; });
    expect(await f.authority.permitsReservation(proof, dispatch)).toBe(false);
    const fresh = (await f.authority.authenticate(f.credential, f.signal))!;
    const controller = new AbortController();
    f.grants.reservation.mockImplementationOnce(async () => { controller.abort(); return true; });
    expect(await f.authority.permitsReservation(fresh, dispatch, controller.signal)).toBe(false);
    const another = (await f.authority.authenticate(f.credential, f.signal))!;
    f.grants.reservation.mockRejectedValueOnce(new Error('offline'));
    expect(await f.authority.permitsReservation(another, dispatch)).toBe(false);
  });

  it('latches expiry and clock rollback; a monotonic deadline cannot be extended by wall time', async () => {
    const f = fixture();
    const proof = (await f.authority.authenticate(f.credential, f.signal))!;
    f.setElapsed(100);
    expect(await f.authority.permitsReservation(proof, dispatch)).toBe(false);
    f.setElapsed(50);
    expect(await f.authority.permitsReservation(proof, dispatch)).toBe(false);
    const fresh = (await f.authority.authenticate(f.credential, f.signal))!;
    f.setTime(999);
    expect(await f.authority.permitsReservation(fresh, dispatch)).toBe(false);
    f.setTime(1000);
    expect(await f.authority.permitsReservation(fresh, dispatch)).toBe(false);
    expect(f.grants.reservation).not.toHaveBeenCalled();
    f.setTime(2000);
    expect(await f.authority.authenticate(f.credential, f.signal)).toBeUndefined();
    f.setTime(1500);
    expect(await f.authority.authenticate(f.credential, f.signal)).toBeUndefined();
  });

  it('caps the monotonic deadline at the shorter underlying identity lifetime', async () => {
    let wall = 1000, elapsed = 0;
    const grants = { reservation: vi.fn<ReceiptGrantSource['reservation']>().mockResolvedValue(true),
      read: vi.fn<ReceiptGrantSource['read']>().mockResolvedValue(false) };
    const verifier = { verify: async () => ({ subject: 'controller-1', workerId: 'worker-1', expiresAt: 1010 }) };
    const authority = new TrustedReceiptAuthority(verifier, grants, () => wall, 100, () => elapsed);
    const proof = (await authority.authenticate('fixture', new AbortController().signal))!;
    wall = 1005; elapsed = 20;
    expect(await authority.permitsReservation(proof, dispatch)).toBe(false);
    expect(grants.reservation).not.toHaveBeenCalled();
  });

  it('composes the real inert ledger; a denied current grant never reserves and a read grant is separate', async () => {
    const f = fixture();
    const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
    try {
      const receiver = new AeepReceiptReceiver(ledger, f.authority);
      const proof = (await f.authority.authenticate(f.credential, f.signal))!;
      f.grants.reservation.mockResolvedValueOnce(false);
      expect(await receiver.reserve(proof, dispatch)).toEqual({ kind: 'denied' });
      expect(ledger.lookupAeepDispatch(dispatch.key)).toBeUndefined();
      expect((await receiver.reserve(proof, dispatch)).kind).toBe('reserved');
      expect(ledger.claim('job-1')).toBe(false);
      expect(await receiver.read(proof, 'lookup', dispatch.key)).toEqual({ kind: 'denied' });
      f.grants.read.mockResolvedValueOnce(true);
      expect((await receiver.read(proof, 'lookup', dispatch.key)).kind).toBe('observed');
    } finally { ledger.close(); }
  });
});
