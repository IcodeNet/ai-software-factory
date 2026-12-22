import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { EnqueueResult } from './job-queue';
import { createScanRouter } from './scan-router';

const TOKEN = 'scan-test-token-0123456789';
const WRONG_TOKEN = 'test-wrong-scan-token-value';
const BODY = { project: 'acme-widgets', from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z' };

function makeApp({ token, result }: { token: string | undefined; result: EnqueueResult } = { token: TOKEN, result: 'accepted' }) {
  const submitEvent = vi.fn(() => result);
  const app = express();
  app.use(createScanRouter({ token, projects: ['acme-widgets'], submitEvent, now: () => new Date('2026-10-28T09:00:00Z') }));
  return { app, submitEvent };
}

describe('createScanRouter', () => {
  it('should mount no route when the token is unset', async () => {
    const { app } = makeApp({ token: undefined, result: 'accepted' });

    const response = await request(app).post('/risk/scans').set('Authorization', `Bearer ${TOKEN}`).send(BODY);

    expect(response.status).toBe(404);
  });

  it('should answer 401 and queue nothing when the token is wrong', async () => {
    const { app, submitEvent } = makeApp();

    const response = await request(app).post('/risk/scans').set('Authorization', `Bearer ${WRONG_TOKEN}`).send(BODY);

    expect(response.status).toBe(401);
    expect(submitEvent).not.toHaveBeenCalled();
  });

  it('should answer 401 when the token is missing', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/risk/scans').send(BODY);

    expect(response.status).toBe(401);
  });

  it('should answer 400 when the project is not on the allow-list', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/risk/scans').set('Authorization', `Bearer ${TOKEN}`).send({ ...BODY, project: 'other' });

    expect(response.body).toEqual({ error: 'project is not on the RISK_PROJECTS allow-list' });
  });

  it('should answer 400 when a time is not ISO-8601', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/risk/scans').set('Authorization', `Bearer ${TOKEN}`).send({ ...BODY, to: 'tomorrow' });

    expect(response.body).toEqual({ error: 'from and to must be ISO-8601 times' });
  });

  it('should queue the scan and answer 202 when the request is valid', async () => {
    const { app, submitEvent } = makeApp();

    const response = await request(app).post('/risk/scans').set('Authorization', `Bearer ${TOKEN}`).send(BODY);

    expect(response.status).toBe(202);
    expect(response.body.status).toBe('queued');
    expect(submitEvent).toHaveBeenCalledTimes(1);
  });

  it('should answer 503 when the queue is closed', async () => {
    const { app } = makeApp({ token: TOKEN, result: 'closed' });

    const response = await request(app).post('/risk/scans').set('Authorization', `Bearer ${TOKEN}`).send(BODY);

    expect(response.status).toBe(503);
  });
});
