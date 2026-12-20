import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AeepPrCreation, blockedAeepPrEffectReceiver } from './aeep-pr-creation';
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
  return { ledger, permitsCreation, createOnce, creation: new AeepPrCreation(ledger, { permitsCreation }, { readiness: () => ({ ready: true }), createOnce }) };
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

  it('should stay unresolved and never invoke the receiver when the reservation is fenced', async () => {
    const { ledger, permitsCreation, createOnce } = fixture();
    try {
      // The second guard is made to pass (an attempt that reads as pending), so only the `fenced` check can stop the call.
      const fencedLedger = { lookupAeepDispatch: (key: string) => ledger.lookupAeepDispatch(key),
        reserveAeepPrAttempt: () => 'fenced' as const, isAeepPrAttemptPending: () => true };
      const creation = new AeepPrCreation(fencedLedger, { permitsCreation }, { readiness: () => ({ ready: true }), createOnce });
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(createOnce).not.toHaveBeenCalled();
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

describe('AEEP pull-request effect adversarial cases', () => {
  it('should report blocked and leave the ledger untouched while the gateway is not built', async () => {
    const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
    try {
      ledger.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
      const permitsCreation = vi.fn(async () => true);
      const creation = new AeepPrCreation(ledger, { permitsCreation }, blockedAeepPrEffectReceiver);
      expect(creation.readiness()).toEqual({ ready: false, reason: 'gateway-not-built' });
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('blocked');
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('blocked');
      expect(permitsCreation).not.toHaveBeenCalled();
      expect(ledger.isAeepPrAttemptPending({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1',
        repository: order.repository, baseSha: order.baseSha, headSha: commit })).toBe(false);
    } finally { ledger.close(); }
  });

  it.each([
    ['readiness throws', () => { throw new Error('probe failed'); }],
    ['ready is a truthy string', () => ({ ready: 'no' })],
  ])('should treat a faulty receiver as blocked and never call it (%s)', async (_name, readiness) => {
    const { ledger, permitsCreation, createOnce } = fixture();
    try {
      const creation = new AeepPrCreation(ledger, { permitsCreation }, { readiness: readiness as never, createOnce });
      expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('blocked');
      expect(permitsCreation).not.toHaveBeenCalled();
      expect(createOnce).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should refuse the blocked receiver if it is called directly', async () => {
    await expect(blockedAeepPrEffectReceiver.createOnce(dispatch, { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', repository: order.repository, baseSha: order.baseSha, headSha: commit })).rejects.toThrow('gateway-not-built');
  });

  it('should stay unresolved and send nothing after a restart that reopens the same ledger file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aeep-restart-'));
    const file = path.join(dir, 'ledger.db');
    try {
      const first = new SqliteJobLedger(file, { newId: () => 'job-1' });
      first.reserveAeepDispatch({ taskId: order.taskId, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
      const sent = vi.fn(async () => {});
      expect(await new AeepPrCreation(first, { permitsCreation: async () => true }, { readiness: () => ({ ready: true }), createOnce: sent })
        .attempt(dispatch, 'job-1', commit)).toBe('unresolved');
      expect(sent).toHaveBeenCalledTimes(1);
      first.close();
      const second = new SqliteJobLedger(file);
      try {
        const afterRestart = vi.fn(async () => {});
        const creation = new AeepPrCreation(second, { permitsCreation: async () => true }, { readiness: () => ({ ready: true }), createOnce: afterRestart });
        expect(await creation.attempt(dispatch, 'job-1', commit)).toBe('unresolved');
        expect(afterRestart).not.toHaveBeenCalled();
      } finally { second.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('should leave a dispatch whose digest does not match its work order unresolved, before any call', async () => {
    const { ledger, permitsCreation, createOnce, creation } = fixture();
    try {
      expect(await creation.attempt({ ...dispatch, payloadSha256: sha('another order') }, 'job-1', commit)).toBe('unresolved');
      expect(permitsCreation).not.toHaveBeenCalled();
      expect(createOnce).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should deny a self-consistent order whose digest differs from the one stored for the key', async () => {
    const { ledger, permitsCreation, createOnce, creation } = fixture();
    try {
      const changed = { ...order, item: { ...order.item, title: 'A different title' } };
      const forged = parseAeepDispatch({ key: dispatch.key, payloadSha256: sha(JSON.stringify(changed)), order: changed, lease: dispatch.lease });
      expect(forged.payloadSha256).not.toBe(dispatch.payloadSha256);
      expect(await creation.attempt(forged, 'job-1', commit)).toBe('denied');
      expect(permitsCreation).not.toHaveBeenCalled();
      expect(createOnce).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });
});
