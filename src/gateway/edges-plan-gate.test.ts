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
import { processTicket } from './pipeline';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { agentCalls, makeMockPlanDeps, MOCK_PLAN_JSON } from '../workflows/__mocks__/makeMockPlanDeps.mock';
import type { PipelineDeps } from '../workflows/ticket-to-pr';
import { SqliteJobLedger } from '../ledger/job-ledger';

const TOKEN = 'test-gate-approve-token-value';
const GATE_PATH = `/gates/${encodeURIComponent('ticket-to-pr:PROJ-1:abcd1234')}`;

let edges: EdgeWiring | undefined;
let queue: JobQueue | undefined;
let logger = makeMockLogger();

async function planGateApp(ledger?: SqliteJobLedger, pipelineDeps: PipelineDeps = makeMockPipelineDeps(), openOne = true) {
  logger = makeMockLogger();
  queue = new JobQueue(logger, ledger === undefined ? {} : { ledger });
  edges = wireEdges({ config: loadConfig({ WEBHOOK_SECRET: 'test-secret-0123456789', SQLITE_DB_PATH: ':memory:', GATE_APPROVE_TOKEN: TOKEN }), logger, models: { complete: vi.fn() }, pipelineDeps, registry: new RunRegistry(), queue, events: { emit: vi.fn() }, ...(ledger === undefined ? {} : { planJobs: ledger }) });
  if (openOne) await edges.gates.open(makeMockPlanGateInput());
  const app = express();
  app.use(edges.gateRouter);
  return app;
}

/** The wiring the test just built. */
const wired = (): EdgeWiring => {
  if (edges === undefined) throw new Error('wire the edges first');
  return edges;
};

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

  it('should write one resume job to the ledger before it runs when the plan is approved, even after a second confirm', async () => {
    const ledger = new SqliteJobLedger(':memory:');
    const app = await planGateApp(ledger);

    const first = await post(app, '/approve', {});
    const second = await post(app, '/approve', {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    await queue?.whenIdle();

    const rows = ledger.list({ limit: 10 }).jobs.map((job) => [job.key, job.source]);
    ledger.close();
    expect([first.status, second.status, rows]).toEqual([200, 409, [['plan-resume:ticket-to-pr:PROJ-1:abcd1234', 'plan-resume']]]);
  });

  it('should take a webhook ticket through its plan, the gate and the approve to a pull request', async () => {
    const ledger = new SqliteJobLedger(':memory:');
    const deps = makeMockPlanDeps([MOCK_PLAN_JSON]);
    const app = await planGateApp(ledger, deps, false);
    const paused = await processTicket(makeMockWorkItem(), deps, { gate: { store: wired().gates, expiryHours: 48 } });
    const gateId = paused.status === 'awaiting_review' ? paused.gateId : '';

    const approved = await request(app).post(`/gates/${encodeURIComponent(gateId)}/approve`).set('Authorization', `Bearer ${TOKEN}`).set('x-gate-approver', 'river.lead').send({});
    await new Promise((resolve) => setTimeout(resolve, 20));
    await queue?.whenIdle();

    const resumed = ledger.list({ limit: 10 }).jobs.find((job) => job.key === `plan-resume:${gateId}`);
    ledger.close();
    expect([approved.status, agentCalls(deps, 'implement').length, resumed?.state, resumed?.result]).toEqual([200, 1, 'done', 'pull request https://git.example.test/org/repo/pull/1']);
  });

  it('should log at error level when the resume cannot be queued at the confirm', async () => {
    const ledger = new SqliteJobLedger(':memory:');
    const app = await planGateApp(ledger);
    const error = vi.spyOn(logger, 'error');
    await queue?.close(10);

    const approved = await post(app, '/approve', {});
    await new Promise((resolve) => setTimeout(resolve, 20));

    const rows = ledger.list({ limit: 10 }).jobs.length;
    ledger.close();
    expect([approved.status, rows, error.mock.calls]).toEqual([200, 0, [[{ gateId: 'ticket-to-pr:PROJ-1:abcd1234', ticketId: 'PROJ-1' }, 'plan resume not queued (shutting down or the job ledger write failed); it is queued again at the next start']]]);
  });

  it('should end the ticket row as finished when a person rejects the plan', async () => {
    const ledger = new SqliteJobLedger(':memory:');
    ledger.recordFinished('PROJ-1', { source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item', item: makeMockWorkItem(), origin: 'webhook' } }, 'done', 'waiting for a person to review the plan at gate ticket-to-pr:PROJ-1:abcd1234');
    const app = await planGateApp(ledger);

    const rejected = await post(app, '/reject', { reason: 'wrong approach' });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const result = ledger.list({ limit: 1 }).jobs[0]?.result;
    ledger.close();
    expect([rejected.status, result]).toEqual([200, 'plan rejected at gate ticket-to-pr:PROJ-1:abcd1234 with no change requests left; the run ended with no branch and a person must take the ticket on']);
  });

  it('should read the round from the stored resume point and ignore a revision count sent in the request', async () => {
    const ledger = new SqliteJobLedger(':memory:');
    const app = await planGateApp(ledger, makeMockPipelineDeps(), false);
    const input = makeMockPlanGateInput();
    await wired().gates.open(input, { resume: { workflowId: 'ticket-to-pr', stepId: 'plan', event: { id: 'PROJ-1', kind: 'ticket', source: 'work-item', receivedAt: '2026-12-25T09:00:00.000Z', title: 'Add greet helper', body: '', links: [], fingerprint: 'work-item:PROJ-1', correlationId: 'PROJ-1', hops: 0, revision: 0, redacted: true }, previous: {}, workItem: makeMockWorkItem(), plan: { revision: 1, maxRevisions: 1, maxAttempts: 1 } } });

    const rejected = await post(app, '/reject', { reason: 'still wrong', revision: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const rows = ledger.list({ limit: 10 }).jobs.map((job) => job.key);
    ledger.close();
    expect([rejected.status, rows]).toEqual([200, []]);
  });
});
