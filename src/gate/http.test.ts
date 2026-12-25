import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GateRefusedError, type Gate } from '../ports/gate';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockGateInput } from './__mocks__/makeMockGateInput.mock';
import { createGateRouter, type GateRouterOptions } from './http';
import { SqliteGateStore } from './sqlite-gate-store';

const TOKEN = 'test-gate-approve-token-value';
const GATE_ID = 'defect-responder:DEF-1:abcd1234';
const GATE_PATH = `/gates/${encodeURIComponent(GATE_ID)}`;

let store: SqliteGateStore | undefined;

async function makeApp(overrides: Partial<GateRouterOptions> = {}) {
  store = new SqliteGateStore(':memory:', { now: () => new Date('2026-10-22T09:00:00.000Z') });
  await store.open(makeMockGateInput());
  const app = express();
  app.use(createGateRouter({ store, approveToken: TOKEN, logger: makeMockLogger(), ...overrides }));
  return app;
}

afterEach(() => {
  store?.close();
  store = undefined;
});

describe('createGateRouter', () => {
  it('should mount no routes when the approve token is unset', async () => {
    const app = await makeApp({ approveToken: undefined });

    const response = await request(app).post(`${GATE_PATH}/approve`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead');

    expect(response.status).toBe(404);
  });

  it('should answer 401 when the token is wrong', async () => {
    const app = await makeApp();

    const response = await request(app).get('/gates').set('Authorization', 'Bearer not-the-token');

    expect(response.status).toBe(401);
  });

  it('should list pending gates when the token is right', async () => {
    const app = await makeApp();

    const response = await request(app).get('/gates').set('Authorization', `Bearer ${TOKEN}`);

    expect(response.body.gates).toMatchObject([{ id: GATE_ID, state: 'open' }]);
  });

  it('should call back once with the rejected gate when every item is rejected', async () => {
    const onRejected = vi.fn(async (_gate: Gate) => undefined);
    const app = await makeApp({ onRejected });

    await request(app).post(`${GATE_PATH}/reject`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send({ reason: 'wrong fix' });

    expect(onRejected.mock.calls.map(([gate]) => [gate.id, gate.state])).toEqual([[GATE_ID, 'rejected']]);
  });

  it('should approve, confirm and call back when the one-click approve is used', async () => {
    const onConfirmed = vi.fn(async () => undefined);
    const app = await makeApp({ onConfirmed });

    const response = await request(app).post(`${GATE_PATH}/approve`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send({ reason: 'checked the cited runbook' });

    expect(response.body).toMatchObject({ state: 'confirmed', confirmedBy: 'river.lead' });
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it('should reject every item with the reason when the one-click reject is used', async () => {
    const app = await makeApp();

    const response = await request(app).post(`${GATE_PATH}/reject`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send({ reason: 'wrong service' });

    expect(response.body.state).toBe('rejected');
  });

  it('should refuse the confirm with 409 and leave the gate pending when beforeConfirm throws', async () => {
    const beforeConfirm = vi.fn(async (gateId: string) => {
      throw new GateRefusedError(gateId, 'count not answered');
    });
    const app = await makeApp({ beforeConfirm });

    const response = await request(app).post(`${GATE_PATH}/confirm`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead');

    expect(response.status).toBe(409);
    expect(await store?.get(GATE_ID)).toMatchObject({ state: 'open' });
  });

  it('should refuse the one-click approve and record no decision when beforeConfirm throws', async () => {
    const app = await makeApp({
      beforeConfirm: async (gateId) => {
        throw new GateRefusedError(gateId, 'count not answered');
      },
    });

    const response = await request(app).post(`${GATE_PATH}/approve`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send({});

    expect(response.status).toBe(409);
    expect(await store?.audit(GATE_ID)).toEqual([]);
  });

  it('should answer 400 when the approver header is an email address', async () => {
    const app = await makeApp();

    const response = await request(app).post(`${GATE_PATH}/approve`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river@example.test');

    expect(response.status).toBe(400);
  });

  it('should answer 409 when the gate is confirmed before every item is decided', async () => {
    const app = await makeApp();

    const response = await request(app).post(`${GATE_PATH}/confirm`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead');

    expect(response.status).toBe(409);
  });

  it('should answer 400 when a decision body has an unknown kind', async () => {
    const app = await makeApp();

    const response = await request(app).post(`${GATE_PATH}/decisions`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send({ kind: 'delete', itemId: 'proposal' });

    expect(response.status).toBe(400);
  });

  it('should return the audit trail when the audit route is read', async () => {
    const app = await makeApp();
    await request(app).post(`${GATE_PATH}/approve`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead');

    const response = await request(app).get(`${GATE_PATH}/audit`).set('Authorization', `Bearer ${TOKEN}`);

    expect(response.body.entries).toMatchObject([{ decision: 'approve', who: 'river.lead' }, { decision: 'confirm', who: 'river.lead' }]);
  });

  it('should answer 404 when the gate does not exist', async () => {
    const app = await makeApp();

    const response = await request(app).get('/gates/unknown-gate').set('Authorization', `Bearer ${TOKEN}`);

    expect(response.status).toBe(404);
  });
});
