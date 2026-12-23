import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { AEEP_OPERATOR_HEADER, createAeepRecoveryRouter } from './aeep-recovery-http';
import { AeepSettlementCore } from './aeep-settlement';
import { AeepReceiptReceiver } from './aeep-receipt';
import { AEEP_PR_UNRESOLVED_WINDOW_MS } from './aeep-pr-repair';
import { HOLD_END_MS, HOLD_JOB, makeHeldLedger } from './__mocks__/makeMockAeepHold.mock';

const TOKEN = 'test-operator-token-0001';
const ROUTE = `/aeep/v1/operator/holds/${HOLD_JOB}/clear`;
const AT = HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS;

function setup(operatorToken: string | undefined, opts: Parameters<typeof makeHeldLedger>[0] = {}) {
  const held = makeHeldLedger(opts);
  const logger = { info: vi.fn(), warn: vi.fn() };
  const settlement = new AeepSettlementCore(held.ledger, undefined, () => AT);
  const app = express().use(createAeepRecoveryRouter({ operatorToken, settlement, logger, nowMs: () => AT }));
  return { ...held, logger, app };
}

describe('AEEP operator recovery route: authentication fails closed', () => {
  it.each([undefined, '', 'too-short'])('should answer nothing when the operator token is %j', async (operatorToken) => {
    const { app, ledger } = setup(operatorToken);
    try {
      await request(app).post(ROUTE).set('authorization', `Bearer ${operatorToken ?? 'x'}`).set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'checked' }).expect(404);
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse a missing, malformed or wrong token with 401, log the refusal and change nothing', async () => {
    const { app, ledger, logger } = setup(TOKEN);
    try {
      await request(app).post(ROUTE).set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'checked' }).expect(401, { kind: 'unauthenticated' });
      await request(app).post(ROUTE).set('authorization', TOKEN).set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'checked' }).expect(401);
      await request(app).post(ROUTE).set('authorization', `Bearer ${TOKEN}x`).set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'checked' }).expect(401);
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(logger.warn).toHaveBeenCalledWith({ jobId: HOLD_JOB }, 'AEEP hold clearance refused: missing or wrong operator token');
      expect(logger.info).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should log no path text from an unauthenticated caller when the job id is not a job id', async () => {
    const { app, ledger, logger } = setup(TOKEN);
    try {
      await request(app).post('/aeep/v1/operator/holds/%3Cscript%3E%20hello/clear').set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'checked' }).expect(401);
      expect(logger.warn).toHaveBeenCalledWith({ jobIdMalformed: true }, 'AEEP hold clearance refused: missing or wrong operator token');
    } finally { ledger.close(); }
  });

  it('should refuse a missing or malformed operator handle and a missing, empty or extra-field reason', async () => {
    const { app, ledger } = setup(TOKEN);
    try {
      const post = () => request(app).post(ROUTE).set('authorization', `Bearer ${TOKEN}`);
      await post().send({ reason: 'checked' }).expect(400, { kind: 'invalid', field: AEEP_OPERATOR_HEADER });
      await post().set(AEEP_OPERATOR_HEADER, 'amy@example.com').send({ reason: 'checked' }).expect(400);
      await post().set(AEEP_OPERATOR_HEADER, 'ops-amy').send({}).expect(400, { kind: 'invalid', field: 'reason' });
      await post().set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: '   ' }).expect(400);
      await post().set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'x', extra: 1 }).expect(400);
      await post().set(AEEP_OPERATOR_HEADER, 'ops-amy').set('content-type', 'application/json').send('{not json').expect(400, { kind: 'invalid' });
      expect(ledger.readAeepSettlement(ledger.statusAeepDispatch(HOLD_JOB)?.dispatchKey ?? '')).toBeUndefined();
    } finally { ledger.close(); }
  });
});

describe('AEEP operator recovery route: clearing', () => {
  it('should clear the hold, log who and when, store why, and report it on the status read', async () => {
    const { app, ledger, logger, dispatch } = setup(TOKEN);
    try {
      const res = await request(app).post(ROUTE).set('authorization', `Bearer ${TOKEN}`).set(AEEP_OPERATOR_HEADER, 'ops-amy')
        .send({ reason: 'the code host shows no branch and no pull request' }).expect(200);
      expect(res.body).toEqual({ kind: 'cleared', dispatchKey: dispatch.key, clearedAtMs: AT });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(logger.info).toHaveBeenCalledWith({ jobId: HOLD_JOB, operator: 'ops-amy', at: AT, dispatchKey: dispatch.key }, 'AEEP reassignment hold cleared by an operator; the reason is in the ledger');
      expect(JSON.stringify(logger.info.mock.calls)).not.toContain('no branch');
      expect(ledger.readAeepSettlement(dispatch.key)).toMatchObject({ operator: 'ops-amy', reason: 'the code host shows no branch and no pull request', settledAtMs: AT });
      const read = await new AeepReceiptReceiver(ledger, { permitsReservation: async () => true, permitsRead: async () => true }).read({}, 'status', HOLD_JOB);
      expect(read).toMatchObject({ kind: 'observed', receipt: { revokedEffect: 'cleared-by-operator' } });
    } finally { ledger.close(); }
  });

  it('should answer already-settled to a second clearance and keep the first record', async () => {
    const { app, ledger, dispatch } = setup(TOKEN);
    try {
      const post = (reason: string) => request(app).post(ROUTE).set('authorization', `Bearer ${TOKEN}`).set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason });
      await post('first').expect(200);
      await post('second').expect(200, { kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(ledger.readAeepSettlement(dispatch.key)?.reason).toBe('first');
    } finally { ledger.close(); }
  });

  it('should answer 404 for an unknown job, 409 for a refusal and 503 when the ledger fails', async () => {
    const { app, ledger, logger } = setup(TOKEN, { revoke: false });
    try {
      const post = (route: string) => request(app).post(route).set('authorization', `Bearer ${TOKEN}`).set(AEEP_OPERATOR_HEADER, 'ops-amy').send({ reason: 'checked' });
      await post('/aeep/v1/operator/holds/job-404/clear').expect(404, { kind: 'refused', reason: 'unknown-job' });
      await post(ROUTE).expect(409, { kind: 'refused', reason: 'not-revoked' });
      expect(logger.warn).toHaveBeenCalledWith({ jobId: HOLD_JOB, operator: 'ops-amy', at: AT, outcome: 'refused', refusal: 'not-revoked' }, 'AEEP hold clearance did not clear anything');
      vi.spyOn(ledger, 'clearAeepHold').mockImplementation(() => { throw new Error('database is locked'); });
      await post(ROUTE).expect(503, { kind: 'unavailable' });
    } finally { ledger.close(); }
  });
});
