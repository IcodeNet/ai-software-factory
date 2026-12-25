import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockApprover } from '../gate/__mocks__/makeMockGateInput.mock';
import { makeMockPlanGateInput } from '../gate/__mocks__/makeMockPlanGateInput.mock';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { isAwaitingReviewJob } from '../gateway/job-result';
import { processTicket } from '../gateway/pipeline';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { planResumeRecord, workItemRecord } from '../ledger/wire';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { agentCalls, makeMockPlanDeps, MOCK_PLAN_JSON } from './__mocks__/makeMockPlanDeps.mock';
import { planInFlight, planResumeKey, resumePlan } from './plan-resume';
import type { PipelineDeps } from './ticket-to-pr';

let gates: SqliteGateStore | undefined;
let jobs: SqliteJobLedger | undefined;

afterEach(() => {
  gates?.close();
  jobs?.close();
  gates = undefined;
  jobs = undefined;
});

/** A webhook ticket that planned and now waits at its gate, as the gateway leaves it. */
async function pausedTicket(deps: PipelineDeps = makeMockPlanDeps([MOCK_PLAN_JSON])): Promise<{ store: SqliteGateStore; deps: PipelineDeps; gateId: string }> {
  const store = new SqliteGateStore(':memory:');
  gates = store;
  const outcome = await processTicket(makeMockWorkItem(), deps, { gate: { store, expiryHours: 48 } });
  return { store, deps, gateId: outcome.status === 'awaiting_review' ? outcome.gateId : '' };
}

const implementPrompt = (deps: PipelineDeps): string => agentCalls(deps, 'implement')[0]?.taskInstruction ?? '';

describe('resumePlan', () => {
  it('should run the ticket on from implement to a pull request when a person approves its plan', async () => {
    const { store, deps, gateId } = await pausedTicket();
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());

    const outcome = await resumePlan(gateId, { gates: store, pipeline: deps });

    expect(outcome).toEqual({ status: 'pr_created', ticketId: 'PROJ-1', attempts: 1, pullRequest: 'https://git.example.test/org/repo/pull/1' });
    expect(vi.mocked(deps.launchAgent).mock.calls.map(([request]) => request.role)).toEqual(['plan', 'implement']);
    expect(implementPrompt(deps)).toContain('1. Add greet() and mail [redacted] (files: src/greet.ts)');
    expect(vi.mocked(deps.openPullRequest ?? vi.fn()).mock.calls[0]?.[0].body).toContain(`This run resumed after a person approved its plan at gate ${gateId}.`);
  });

  it('should resume once when the same confirmed gate is resumed twice', async () => {
    const { store, deps, gateId } = await pausedTicket();
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());

    await resumePlan(gateId, { gates: store, pipeline: deps });
    const second = await resumePlan(gateId, { gates: store, pipeline: deps });

    expect([second, agentCalls(deps, 'implement').length]).toEqual([{ status: 'not_resumed', gateId, reason: 'the plan was already resumed' }, 1]);
  });

  it('should put the edited plan in the implement prompt when a person edits it and confirms', async () => {
    const { store, deps, gateId } = await pausedTicket();
    await store.decide(gateId, makeMockApprover(), { kind: 'edit', itemId: 'plan', payload: { steps: [{ summary: 'Add greet() with a test', files: ['src/greet.ts', 'src/greet.test.ts'] }], risks: [] }, reason: 'add a test' });
    await store.confirm(gateId, makeMockApprover());

    await resumePlan(gateId, { gates: store, pipeline: deps });

    expect(implementPrompt(deps)).toContain('1. Add greet() with a test (files: src/greet.ts, src/greet.test.ts)');
  });

  it('should run again under the same key when a restart finds the claim already taken', async () => {
    const { store, deps, gateId } = await pausedTicket();
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    await store.claimResume(gateId);

    const outcome = await resumePlan(gateId, { gates: store, pipeline: deps }, true);

    expect(outcome.status).toBe('pr_created');
  });

  it('should not resume a gate no one confirmed', async () => {
    const { store, deps, gateId } = await pausedTicket();

    const outcome = await resumePlan(gateId, { gates: store, pipeline: deps }, true);

    expect([outcome, agentCalls(deps, 'implement').length]).toEqual([{ status: 'not_resumed', gateId, reason: 'the gate is open' }, 0]);
  });

  it('should refuse a confirmed plan that is not a valid work plan and write no code', async () => {
    const store = new SqliteGateStore(':memory:');
    gates = store;
    const deps = makeMockPlanDeps([]);
    const input = makeMockPlanGateInput();
    await store.open<unknown>({ ...input, items: [{ id: 'plan', type: 'work-plan', payload: { steps: 'just do it', risks: [] }, hash: '', origin: 'workflow' }] }, { resume: { workflowId: 'ticket-to-pr', stepId: 'plan', event: { id: 'PROJ-1', kind: 'ticket', source: 'work-item', receivedAt: '2026-12-25T09:00:00.000Z', title: 'Add greet helper', body: '', links: [], fingerprint: 'work-item:PROJ-1', correlationId: 'PROJ-1', hops: 0, revision: 0, redacted: true }, previous: {}, workItem: makeMockWorkItem() } });
    await store.decide(input.id, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(input.id, makeMockApprover());

    const outcome = await resumePlan(input.id, { gates: store, pipeline: deps });

    expect([outcome.status === 'blocked' ? outcome.reason : outcome.status, agentCalls(deps, 'implement').length]).toEqual(['stopped at the plan step: the confirmed plan is not a valid work plan (a JSON object listing the steps, each with a summary and the files it touches, and the risks); no branch was created', 0]);
  });

  it('should move the ticket row off waiting for plan review to the pull request once the resume ends', async () => {
    const { store, deps, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    jobs.recordFinished('PROJ-1', workItemRecord(makeMockWorkItem(), 'webhook'), 'done', `waiting for a person to review the plan at gate ${gateId}`);
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());

    await resumePlan(gateId, { gates: store, pipeline: deps, jobs });

    const [row] = jobs.list({ limit: 1 }).jobs;
    expect([row?.result, isAwaitingReviewJob({ state: row?.state ?? '', result: row?.result })]).toEqual(['pull request https://git.example.test/org/repo/pull/1', false]);
  });
});

describe('a ticket sent again while its plan is in flight', () => {
  it('should reuse the open gate and not plan again when the same webhook job runs again', async () => {
    const { store, deps, gateId } = await pausedTicket();

    const again = await processTicket(makeMockWorkItem(), deps, { gate: { store, expiryHours: 48 } });

    expect([again, agentCalls(deps, 'plan').length, (await store.listPending()).length]).toEqual([{ status: 'awaiting_review', ticketId: 'PROJ-1', gateId }, 1, 1]);
  });

  it('should count as in flight when its plan gate is open', async () => {
    const { store } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');

    await expect(planInFlight('PROJ-1', { gates: store, jobs })).resolves.toBe(true);
  });

  it('should count as in flight when its gate is confirmed and the resume job is not written yet', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());

    await expect(planInFlight('PROJ-1', { gates: store, jobs })).resolves.toBe(true);
  });

  it('should count as in flight when the resume job for its gate is queued', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    jobs.record(planResumeKey(gateId), planResumeRecord(gateId, 'PROJ-1'));

    await expect(planInFlight('PROJ-1', { gates: store, jobs })).resolves.toBe(true);
  });

  it('should not count as in flight once the resume job finished', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    jobs.recordFinished(planResumeKey(gateId), planResumeRecord(gateId, 'PROJ-1'), 'done', 'pull request https://git.example.test/org/repo/pull/1');

    await expect(planInFlight('PROJ-1', { gates: store, jobs })).resolves.toBe(false);
  });

  it('should not count as in flight when the ticket never planned', async () => {
    gates = new SqliteGateStore(':memory:');
    jobs = new SqliteJobLedger(':memory:');

    await expect(planInFlight('PROJ-1', { gates, jobs })).resolves.toBe(false);
  });
});
