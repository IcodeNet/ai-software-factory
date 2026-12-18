import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { AeepReceiptReceiver, type AeepReceiptAuthority, type Dispatch, type ReceiptSelector } from './aeep-receipt';
import { createAeepReceiptRouter } from './aeep-receipt-http';

const order = {
  schemaVersion: 1, taskId: 'task-1', repository: 'example/widgets', baseSha: 'a'.repeat(40),
  workflow: 'ticket-to-pr', item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' },
};
const digest = (x: string) => createHash('sha256').update(x).digest('hex');
const dispatch = {
  key: digest(JSON.stringify(['aeep-dispatch-v1', order.taskId, 1])),
  payloadSha256: digest(JSON.stringify(order)), order, lease: { taskId: order.taskId, workerId: 'worker-1', fence: 1 },
};
const ledgers: SqliteJobLedger[] = [];
function fixture(timeoutMs = 5000) {
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledgers.push(ledger);
  const authority: AeepReceiptAuthority<string> = {
    permitsReservation: vi.fn(async (proof: string, x: Dispatch) => proof === 'controller' && x.lease.fence === 1),
    permitsRead: vi.fn(async (proof: string, x: ReceiptSelector) => proof === 'controller' && x.value.length > 0),
  };
  const authenticate = vi.fn(async (token: string, _signal: AbortSignal): Promise<string | undefined> => token === 'fixture-controller' ? 'controller' : undefined);
  const app = express();
  app.use('/aeep/v1', createAeepReceiptRouter({ receiver: new AeepReceiptReceiver(ledger, authority), authenticate, timeoutMs }));
  return { app, ledger, authority, authenticate };
}
afterEach(() => { for (const ledger of ledgers.splice(0)) ledger.close(); });
const bearer = 'Bearer fixture-controller';

describe('explicit inert AEEP receipt HTTP router', () => {
  it('rejects request-body identity and invalid/missing transport credentials before storage', async () => {
    const { app, ledger, authenticate } = fixture();
    await request(app).post('/aeep/v1/reserve').send({ ...dispatch, proof: 'controller' }).expect(401, { kind: 'unauthenticated' });
    await request(app).post('/aeep/v1/reserve').set('Authorization', 'Bearer wrong').send(dispatch).expect(401, { kind: 'unauthenticated' });
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
  });
  it('reserves and reads the exact inert identity, rejects conflicting digest and returns no-store', async () => {
    const { app, ledger, authority } = fixture();
    const receipt = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', state: 'quarantined' };
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).send(dispatch).expect('Cache-Control', 'no-store').expect(201, { kind: 'reserved', receipt });
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).send(dispatch).expect(200, { kind: 'existing', receipt });
    const changed = { ...order, item: { ...order.item, title: 'Changed' } };
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).send({ ...dispatch, order: changed, payloadSha256: digest(JSON.stringify(changed)) }).expect(409, { kind: 'conflict' });
    await request(app).get('/aeep/v1/lookup/' + dispatch.key).set('Authorization', bearer).expect(200, { kind: 'observed', receipt });
    await request(app).get('/aeep/v1/status/job-1').set('Authorization', bearer).expect(200, { kind: 'observed', receipt });
    await request(app).get('/aeep/v1/status/missing').set('Authorization', bearer).expect(404, { kind: 'not-found' });
    vi.mocked(authority.permitsRead).mockResolvedValueOnce(false);
    await request(app).get('/aeep/v1/status/job-1').set('Authorization', bearer).expect(403, { kind: 'denied' });
    expect(ledger.claim('job-1')).toBe(false);
  });
  it('bounds async auth and prevents a late authenticated request from reserving', async () => {
    const { app, ledger, authenticate } = fixture(10);
    let resolve!: (value: string) => void;
    authenticate.mockImplementationOnce(() => new Promise<string>(r => { resolve = r; }));
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).send(dispatch).expect(503, { kind: 'unavailable' });
    resolve('controller'); await new Promise<void>(r => setImmediate(r));
    expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
  });
  it('cancels a disconnected HTTP request before delayed authority can reserve', async () => {
    const { app, ledger, authority } = fixture();
    let allow!: (value: boolean) => void;
    let markStarted!: () => void;
    let markAborted!: () => void;
    const started = new Promise<void>(r => { markStarted = r; });
    const aborted = new Promise<void>(r => { markAborted = r; });
    vi.mocked(authority.permitsReservation).mockImplementationOnce((_proof, _dispatch, signal) => {
      signal?.addEventListener('abort', markAborted, { once: true });
      return new Promise<boolean>(r => { allow = r; markStarted(); });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server unavailable');
    const data = JSON.stringify(dispatch);
    const client = httpRequest({ hostname: '127.0.0.1', port: address.port, path: '/aeep/v1/reserve', method: 'POST',
      headers: { Authorization: bearer, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } });
    client.on('error', () => {}); // expected local connection reset
    try {
      client.end(data);
      await started;
      client.destroy();
      await aborted;
      allow(true);
      await new Promise<void>(r => setImmediate(r));
      expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
    } finally {
      client.destroy();
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it('aborts a late authority approval and returns generic parser/unavailable errors', async () => {
    const { app, ledger, authority } = fixture(10);
    let resolve!: (value: boolean) => void;
    vi.mocked(authority.permitsReservation).mockImplementationOnce(() => new Promise<boolean>(r => { resolve = r; }));
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).send(dispatch).expect(503, { kind: 'unavailable' });
    resolve(true); await new Promise<void>(r => setImmediate(r));
    expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(0);
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).set('Content-Type', 'application/json').send('{bad-private-text').expect(400, { kind: 'invalid' });
    await request(app).post('/aeep/v1/reserve').set('Authorization', bearer).send({ large: 'x'.repeat(270000) }).expect(413, { kind: 'invalid' });
  });
});
