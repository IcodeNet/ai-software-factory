import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { createAeepReceiptHost } from './aeep-receipt-host';
import type { Dispatch, ReceiptSelector } from './aeep-receipt';
import { PinnedControllerVerifier, type ControllerIdentity, type ReceiptGrantSource } from './aeep-trusted-authority';

const token = 'a'.repeat(48);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const order = { schemaVersion: 1, taskId: 'host-task', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
const dispatch = { key: digest(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: digest(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 } };
const receipt = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', state: 'quarantined' };
const auth = 'Bearer ' + token;
function fixture(timeoutMs = 5000) {
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  const identity: ControllerIdentity = { subject: 'controller-1', workerId: 'worker-1', expiresAt: Date.now() + 60_000 };
  const verifier = new PinnedControllerVerifier({ ...identity, credentialDigest: digest(token) });
  const grants: ReceiptGrantSource = {
    reservation: vi.fn(async (scope: ControllerIdentity, input: Dispatch) => scope.subject === identity.subject && input.key === dispatch.key && input.payloadSha256 === dispatch.payloadSha256),
    read: vi.fn(async (scope: ControllerIdentity, selector: ReceiptSelector) => scope.subject === identity.subject &&
      (selector.kind === 'lookup' ? selector.value === dispatch.key : selector.value === receipt.jobId)),
  };
  const app = express();
  app.use('/aeep/v1', createAeepReceiptHost({ ledger, verifier, grants, timeoutMs, maxPendingOperations: 1 }));
  return { ledger, grants, app, verifier };
}

describe('AEEP explicitly composed receipt host', () => {
  it('rejects invalid admission and deadline limits before exposing a router', () => {
    const { ledger, grants, verifier } = fixture();
    try {
      for (const limits of [{ maxPendingOperations: 0, timeoutMs: 1000 }, { maxPendingOperations: 65, timeoutMs: 1000 },
        { maxPendingOperations: 1, timeoutMs: 0 }, { maxPendingOperations: 1, timeoutMs: 30_001 }]) {
        expect(() => createAeepReceiptHost({ ledger, grants, verifier, ...limits })).toThrow('Invalid receipt host limits');
      }
    } finally { ledger.close(); }
  });

  it('authenticates, checks current scoped grants, reserves and reads through the actual ledger without activating a job', async () => {
    const { ledger, grants, app } = fixture();
    try {
      await request(app).post('/aeep/v1/reserve').send({ ...dispatch, proof: 'fake' }).expect(401);
      await request(app).post('/aeep/v1/reserve').set('Authorization', 'Bearer ' + 'b'.repeat(48)).send(dispatch).expect(401);
      expect(grants.reservation).not.toHaveBeenCalled();
      await request(app).post('/aeep/v1/reserve').set('Authorization', auth).send(dispatch).expect(201, { kind: 'reserved', receipt });
      await request(app).post('/aeep/v1/reserve').set('Authorization', auth).send(dispatch).expect(200, { kind: 'existing', receipt });
      await request(app).get('/aeep/v1/lookup/' + dispatch.key).set('Authorization', auth).expect(200, { kind: 'observed', receipt });
      await request(app).get('/aeep/v1/status/foreign').set('Authorization', auth).expect(403);
      vi.mocked(grants.read).mockResolvedValueOnce(false);
      await request(app).get('/aeep/v1/status/job-1').set('Authorization', auth).expect(403);
      expect(ledger.claim('job-1')).toBe(false);
      expect(ledger.recover()).toEqual({ requeued: [], abandoned: [] });
      await request(app).post('/aeep/v1/create').set('Authorization', auth).send(dispatch).expect(404);
    } finally { ledger.close(); }
  });

  it('keeps exhausted capacity closed after a timed-out grant until that underlying operation settles', async () => {
    const { ledger, grants, app } = fixture(200);
    let settle!: (value: boolean) => void;
    try {
      vi.mocked(grants.reservation).mockImplementationOnce(() => new Promise<boolean>(r => { settle = r; }));
      await request(app).post('/aeep/v1/reserve').set('Authorization', auth).send(dispatch).expect(503);
      await request(app).post('/aeep/v1/reserve').set('Authorization', auth).send(dispatch).expect(503);
      expect(grants.reservation).toHaveBeenCalledTimes(1);
      expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
      settle(true);
      await new Promise<void>(r => setImmediate(r));
      expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
      await request(app).post('/aeep/v1/reserve').set('Authorization', auth).send(dispatch).expect(201);
    } finally { if (settle) settle(false); ledger.close(); }
  });
});

