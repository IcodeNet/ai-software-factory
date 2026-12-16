import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { RunRegistry } from '../workflows/run-registry';
import { JobQueue } from './job-queue';
import { createStopRouter } from './stop-router';

const TOKEN = 'stop-test-token-0123456789';
const RUN_ID = 'ticket-to-pr:PROJ-1:abcd1234';
const PATH = `/control/runs/${encodeURIComponent(RUN_ID)}/stop`;

function makeApp(overrides: { token?: string | undefined; steers?: { recordSteer: (runId: string, who: string, noteChars: number) => void } } = { token: TOKEN }) {
  const registry = new RunRegistry();
  const handle = registry.register(RUN_ID);
  const app = express();
  app.use(createStopRouter({ registry, token: overrides.token, logger: makeMockLogger(), steers: overrides.steers }));
  return { app, handle };
}

const asAnn = { Authorization: `Bearer ${TOKEN}`, 'x-gate-approver': 'ann' };

describe('createStopRouter', () => {
  it('should mount no route when the token is unset', async () => {
    const { app } = makeApp({ token: undefined });

    const response = await request(app).post(PATH).set(asAnn).send({ mode: 'drain' });

    expect(response.status).toBe(404);
  });

  it('should answer 401 when the token is missing', async () => {
    const { app, handle } = makeApp();

    const response = await request(app).post(PATH).set('x-gate-approver', 'ann').send({ mode: 'force' });

    expect(response.status).toBe(401);
    expect(handle.requested()).toBeUndefined();
  });

  it('should answer 401 when the token is wrong', async () => {
    const { app, handle } = makeApp();

    const response = await request(app).post(PATH).set({ Authorization: 'Bearer wrong-wrong-wrong-wrong', 'x-gate-approver': 'ann' }).send({ mode: 'force' });

    expect(response.status).toBe(401);
    expect(handle.requested()).toBeUndefined();
  });

  it('should answer 400 when the approver handle is missing', async () => {
    const { app, handle } = makeApp();

    const response = await request(app).post(PATH).set('Authorization', `Bearer ${TOKEN}`).send({ mode: 'drain' });

    expect(response.status).toBe(400);
    expect(handle.requested()).toBeUndefined();
  });

  it('should answer 400 when the approver handle looks like an email address', async () => {
    const { app } = makeApp();

    const response = await request(app).post(PATH).set({ Authorization: `Bearer ${TOKEN}`, 'x-gate-approver': 'ann@example.com' }).send({ mode: 'drain' });

    expect(response.status).toBe(400);
  });

  it('should answer 400 when the mode is not drain or force', async () => {
    const { app } = makeApp();

    const response = await request(app).post(PATH).set(asAnn).send({ mode: 'kill' });

    expect(response.status).toBe(400);
  });

  it('should answer 400 when the body has an extra field', async () => {
    const { app } = makeApp();

    const response = await request(app).post(PATH).set(asAnn).send({ mode: 'drain', extra: 1 });

    expect(response.status).toBe(400);
  });

  it('should answer 404 when no live run has that id', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/control/runs/ticket-to-pr:OTHER:00000000/stop').set(asAnn).send({ mode: 'drain' });

    expect(response.status).toBe(404);
  });

  it('should answer 202 and record the stop under the handle when a drain is accepted', async () => {
    const { app, handle } = makeApp();

    const response = await request(app).post(PATH).set(asAnn).send({ mode: 'drain' });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'stopping', runId: RUN_ID, mode: 'drain' });
    expect(handle.requested()).toEqual({ mode: 'drain', who: 'ann' });
  });

  it('should abort the force signal when a force is accepted', async () => {
    const { app, handle } = makeApp();

    await request(app).post(PATH).set(asAnn).send({ mode: 'force' });

    expect(handle.forceSignal.aborted).toBe(true);
  });
});

const STEER = `/control/runs/${encodeURIComponent(RUN_ID)}/steer`;

describe('createStopRouter steer', () => {
  it('should queue a masked note for the run when the caller is allowed', async () => {
    const { app, handle } = makeApp();

    const response = await request(app).post(STEER).set(asAnn).send({ note: 'Use the existing money helper. token=abcdef123456' });

    expect(response.status).toBe(202);
    expect(handle.takeSteering()).toEqual([{ who: 'ann', text: 'Use the existing money helper. [redacted]' }]);
  });

  it('should hand each note out only once', async () => {
    const { app, handle } = makeApp();
    await request(app).post(STEER).set(asAnn).send({ note: 'Keep the public API' });

    handle.takeSteering();

    expect(handle.takeSteering()).toEqual([]);
  });

  it('should answer 401 and queue nothing when the token is wrong', async () => {
    const { app, handle } = makeApp();

    const response = await request(app).post(STEER).set({ ...asAnn, Authorization: 'Bearer wrong' }).send({ note: 'x' });

    expect(response.status).toBe(401);
    expect(handle.takeSteering()).toEqual([]);
  });

  it('should answer 400 when the note is empty or has extra fields', async () => {
    const { app } = makeApp();

    const empty = await request(app).post(STEER).set(asAnn).send({ note: '   ' });
    const extra = await request(app).post(STEER).set(asAnn).send({ note: 'ok', mode: 'force' });

    expect([empty.status, extra.status]).toEqual([400, 400]);
  });

  it('should answer 429 when five notes are already waiting', async () => {
    const { app } = makeApp();
    for (const note of ['1', '2', '3', '4', '5']) await request(app).post(STEER).set(asAnn).send({ note });

    const response = await request(app).post(STEER).set(asAnn).send({ note: '6' });

    expect(response.status).toBe(429);
  });

  it('should store who sent the note and its length, not its text, when the note is queued', async () => {
    const stored: Array<[string, string, number]> = [];
    const { app } = makeApp({ token: TOKEN, steers: { recordSteer: (...args) => void stored.push(args) } });

    await request(app).post(STEER).set(asAnn).send({ note: '  Keep the public API  ' });

    expect(stored).toEqual([[RUN_ID, 'ann', 19]]);
  });

  it('should still queue the note when storing it fails', async () => {
    const { app, handle } = makeApp({ token: TOKEN, steers: { recordSteer: () => { throw new Error('disk full'); } } });

    const response = await request(app).post(STEER).set(asAnn).send({ note: 'Keep the public API' });

    expect([response.status, handle.takeSteering().length]).toEqual([202, 1]);
  });

  it('should store nothing when the run is not live', async () => {
    const stored: string[] = [];
    const { app } = makeApp({ token: TOKEN, steers: { recordSteer: (runId) => void stored.push(runId) } });

    await request(app).post('/control/runs/ticket-to-pr%3APROJ-9%3Aabcd1234/steer').set(asAnn).send({ note: 'x' });

    expect(stored).toEqual([]);
  });

  it('should answer 404 when the run is not live', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/control/runs/ticket-to-pr%3APROJ-9%3Aabcd1234/steer').set(asAnn).send({ note: 'x' });

    expect(response.status).toBe(404);
  });
});

describe('createStopRouter queue', () => {
  function queueApp() {
    const queue = new JobQueue(makeMockLogger());
    const app = express();
    app.use(createStopRouter({ registry: new RunRegistry(), queue, token: TOKEN, logger: makeMockLogger() }));
    return { app, queue };
  }

  it('should pause the queue under the caller handle and resume it', async () => {
    const { app, queue } = queueApp();

    const paused = await request(app).post('/control/queue/pause').set(asAnn);
    const pausedBy = queue.paused;
    const resumed = await request(app).post('/control/queue/resume').set(asAnn);

    expect([paused.status, paused.body, pausedBy, resumed.body, queue.paused]).toEqual([200, { paused: 'ann', waiting: 0 }, 'ann', { paused: null, waiting: 0 }, undefined]);
  });

  it('should answer 401 and leave the queue running when the token is wrong', async () => {
    const { app, queue } = queueApp();

    const response = await request(app).post('/control/queue/pause').set({ ...asAnn, Authorization: 'Bearer wrong' });

    expect([response.status, queue.paused]).toEqual([401, undefined]);
  });

  it('should mount no queue route when no queue is given', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/control/queue/pause').set(asAnn);

    expect(response.status).toBe(404);
  });
});
