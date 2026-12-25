import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/env';
import { makeMockPlanGateInput } from '../gate/__mocks__/makeMockPlanGateInput.mock';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockPipelineDeps } from '../workflows/__mocks__/makeMockPipelineDeps.mock';
import { RunRegistry } from '../workflows/run-registry';
import { wireEdges, type EdgeWiring } from './edges';
import { JobQueue } from './job-queue';

const TOKEN = 'test-gate-approve-token-value';
const GATE_PATH = `/gates/${encodeURIComponent('ticket-to-pr:PROJ-1:abcd1234')}`;

let edges: EdgeWiring | undefined;

async function planGateApp() {
  const logger = makeMockLogger();
  edges = wireEdges({ config: loadConfig({ WEBHOOK_SECRET: 'test-secret-0123456789', SQLITE_DB_PATH: ':memory:', GATE_APPROVE_TOKEN: TOKEN }), logger, models: { complete: vi.fn() }, pipelineDeps: makeMockPipelineDeps(), registry: new RunRegistry(), queue: new JobQueue(logger), events: { emit: vi.fn() } });
  await edges.gates.open(makeMockPlanGateInput());
  const app = express();
  app.use(edges.gateRouter);
  return app;
}

const post = (app: express.Express, route: string, body: object) => request(app).post(`${GATE_PATH}${route}`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send(body);

afterEach(() => {
  edges?.close();
  edges = undefined;
});

describe('the work-plan gate', () => {
  it('should refuse the confirm with 409 when an edited plan is not a valid work plan', async () => {
    const app = await planGateApp();
    await post(app, '/decisions', { kind: 'edit', itemId: 'plan', payload: { steps: 'just do it' }, reason: 'shorter' });

    const response = await post(app, '/confirm', {});

    expect([response.status, response.body.error]).toEqual([409, 'gate ticket-to-pr:PROJ-1:abcd1234 refused: the plan in item plan is not a valid work plan (a JSON object listing the steps, each with a summary and the files it touches, and the risks); edit it again before confirming']);
  });

  it('should confirm a valid edited plan with the email address in it masked', async () => {
    const app = await planGateApp();
    await post(app, '/decisions', { kind: 'edit', itemId: 'plan', payload: { steps: [{ summary: 'Add greet() and mail ada@example.test', files: ['src/greet.ts'] }], risks: [] }, reason: 'name the reviewer' });

    const response = await post(app, '/confirm', {});

    expect([response.status, response.body.state, response.body.items[0].payload.steps[0].summary]).toEqual([200, 'confirmed', 'Add greet() and mail [redacted]']);
  });

  it('should refuse an add with 409 when the gate holds a work plan', async () => {
    const app = await planGateApp();

    const response = await post(app, '/decisions', { kind: 'add', payload: { steps: [], risks: [] }, reason: 'a second plan' });

    expect(response.status).toBe(409);
  });
});
