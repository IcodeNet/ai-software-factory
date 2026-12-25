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
import { endPlanWait, planResumeKey, planStanding, reconcilePlans, resumeFinishedIn, resumePlan, writeBackAfterResume } from './plan-resume';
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
async function pausedTicket(deps: PipelineDeps = makeMockPlanDeps([MOCK_PLAN_JSON]), item = makeMockWorkItem()): Promise<{ store: SqliteGateStore; deps: PipelineDeps; gateId: string }> {
  const store = new SqliteGateStore(':memory:');
  gates = store;
  const outcome = await processTicket(item, deps, { gate: { store, expiryHours: 48 } });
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

describe('resumePlan after a crash', () => {
  it('should keep the leftover worktree and stop with a clear reason when a recovered resume finds it', async () => {
    const { store, deps, gateId } = await pausedTicket();
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    await store.claimResume(gateId);

    const outcome = await resumePlan(gateId, { gates: store, pipeline: deps, repoPath: '/repo', exists: () => true }, true);

    expect([outcome.status === 'blocked' ? outcome.reason : outcome.status, vi.mocked(deps.workspace.create).mock.calls.length, vi.mocked(deps.workspace.remove).mock.calls.filter(([where]) => where === '/repo/.worktrees/proj-1').length]).toEqual(["stopped at the implement step: the worktree of the interrupted run is still at /repo/.worktrees/proj-1, so it was kept as it is and the run did not start again. Fix: look at its changes and keep what you need, then git -C '/repo' worktree remove --force '/repo/.worktrees/proj-1'; sending the ticket again then plans afresh and waits for a new approval", 0, 0]);
  });

  it('should end the ticket row as failed and pass the error on when the resumed run throws', async () => {
    const { store, deps, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    jobs.recordFinished('PROJ-1', workItemRecord(makeMockWorkItem(), 'webhook'), 'done', `waiting for a person to review the plan at gate ${gateId}`);
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    const broken = { ...deps, workspace: { ...deps.workspace, create: vi.fn(async () => Promise.reject(new Error('disk full'))) } };

    await expect(resumePlan(gateId, { gates: store, pipeline: broken, jobs })).rejects.toThrow('disk full');

    expect([jobs.list({ limit: 1 }).jobs[0]?.state, jobs.list({ limit: 1 }).jobs[0]?.result]).toEqual(['failed', 'the resumed run failed: disk full']);
  });
});

describe('a ticket sent again while its plan is in flight', () => {
  it('should reuse the open gate and not plan again when the same webhook job runs again', async () => {
    const { store, deps, gateId } = await pausedTicket();

    const again = await processTicket(makeMockWorkItem(), deps, { gate: { store, expiryHours: 48 } });

    expect([again, agentCalls(deps, 'plan').length, (await store.listPending()).length]).toEqual([{ status: 'awaiting_review', ticketId: 'PROJ-1', gateId }, 1, 1]);
  });

  it('should wait at a confirmed gate whose resume has not finished instead of planning again', async () => {
    const { store, deps, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());

    const again = await processTicket(makeMockWorkItem(), deps, { gate: { store, expiryHours: 48, resumeFinished: resumeFinishedIn({ gates: store, jobs }) } });

    expect([again, agentCalls(deps, 'plan').length]).toEqual([{ status: 'awaiting_review', ticketId: 'PROJ-1', gateId }, 1]);
  });

  it('should plan afresh at a confirmed gate whose claim was taken and whose resume row was purged', async () => {
    const { store, deps, gateId } = await pausedTicket(makeMockPlanDeps([MOCK_PLAN_JSON, MOCK_PLAN_JSON]));
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    await store.claimResume(gateId);

    const again = await processTicket(makeMockWorkItem(), deps, { gate: { store, expiryHours: 48, resumeFinished: resumeFinishedIn({ gates: store, jobs }) } });

    expect([again.status, again.status === 'awaiting_review' && again.gateId !== gateId, agentCalls(deps, 'plan').length]).toEqual(['awaiting_review', true, 2]);
  });

  it('should end the run with no branch when the plan is rejected before the run pauses', async () => {
    const store = new SqliteGateStore(':memory:');
    gates = store;
    const notify = { id: 'fake', send: vi.fn(async () => {
      const [open] = await store.listPending();
      await store.decide(open?.id ?? '', makeMockApprover(), { kind: 'reject', itemId: 'plan', reason: 'wrong approach' });
      return { provider: 'fake', delivered: true };
    }) };

    const outcome = await processTicket(makeMockWorkItem(), makeMockPlanDeps([MOCK_PLAN_JSON]), { gate: { store, expiryHours: 48, notify } });

    expect(outcome.status === 'blocked' ? outcome.reason : outcome.status).toMatch(/^stopped at the plan step: the plan was rejected at gate ticket-to-pr:PROJ-1:[0-9a-f]{8} before the run paused; no branch was created$/);
  });

  it('should count as in flight when its plan gate is open', async () => {
    const { store } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');

    await expect(planStanding('PROJ-1', { gates: store, jobs })).resolves.toEqual({ state: 'waiting' });
  });

  it('should name the missing resume instead of dropping the ticket when its gate is confirmed and no resume job was written', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());

    await expect(planStanding('PROJ-1', { gates: store, jobs })).resolves.toEqual({ state: 'resume_missing', gateId });
  });

  it('should not count as in flight, and not as a missing resume, when the claim was taken and the resume row was purged', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    await store.claimResume(gateId);

    await expect(planStanding('PROJ-1', { gates: store, jobs })).resolves.toEqual({ state: 'none' });
  });

  it('should count as in flight when the resume job for its gate is queued', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    jobs.record(planResumeKey(gateId), planResumeRecord(gateId, 'PROJ-1'));

    await expect(planStanding('PROJ-1', { gates: store, jobs })).resolves.toEqual({ state: 'waiting' });
  });

  it('should not count as in flight once the resume job finished', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    jobs.recordFinished(planResumeKey(gateId), planResumeRecord(gateId, 'PROJ-1'), 'done', 'pull request https://git.example.test/org/repo/pull/1');

    await expect(planStanding('PROJ-1', { gates: store, jobs })).resolves.toEqual({ state: 'none' });
  });

  it('should not count as in flight when the ticket never planned', async () => {
    gates = new SqliteGateStore(':memory:');
    jobs = new SqliteJobLedger(':memory:');

    await expect(planStanding('PROJ-1', { gates, jobs })).resolves.toEqual({ state: 'none' });
  });
});

describe('reconcilePlans', () => {
  it('should queue the resume of a confirmed plan that has no resume job, once, and leave one that has', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'plan' });
    await store.confirm(gateId, makeMockApprover());
    const enqueue = vi.fn((key: string) => jobs?.record(planResumeKey(key), planResumeRecord(key, 'PROJ-1')));

    const first = await reconcilePlans({ gates: store, jobs }, enqueue);
    const second = await reconcilePlans({ gates: store, jobs }, enqueue);

    expect([first, second, enqueue.mock.calls]).toEqual([1, 0, [[gateId, 'PROJ-1']]]);
  });
});

describe('reconcilePlans for ended gates', () => {
  it('should end the waiting row of a plan gate that was rejected before its row was updated', async () => {
    const { store, gateId } = await pausedTicket();
    jobs = new SqliteJobLedger(':memory:');
    jobs.recordFinished('PROJ-1', workItemRecord(makeMockWorkItem(), 'webhook'), 'done', `waiting for a person to review the plan at gate ${gateId}`);
    await store.decide(gateId, makeMockApprover(), { kind: 'reject', itemId: 'plan', reason: 'wrong approach' });

    await reconcilePlans({ gates: store, jobs }, vi.fn());

    expect(jobs.list({ limit: 1 }).jobs[0]?.result).toBe(`plan rejected at gate ${gateId}; the run ended with no branch`);
  });
});

describe('endPlanWait', () => {
  it('should end the ticket row as finished and not delivered when its plan gate is rejected', async () => {
    jobs = new SqliteJobLedger(':memory:');
    const gate = { id: 'ticket-to-pr:PROJ-1:abcd1234', workflowId: 'ticket-to-pr', stepId: 'plan', correlationId: 'PROJ-1' };
    jobs.recordFinished('PROJ-1', workItemRecord(makeMockWorkItem(), 'webhook'), 'done', `waiting for a person to review the plan at gate ${gate.id}`);

    endPlanWait(jobs, gate, 'rejected');

    const [row] = jobs.list({ limit: 1 }).jobs;
    expect([row?.state, row?.result, isAwaitingReviewJob({ state: row?.state ?? '', result: row?.result })]).toEqual(['done', 'plan rejected at gate ticket-to-pr:PROJ-1:abcd1234; the run ended with no branch', false]);
  });

  it('should end the ticket row when the store expires its plan gate on a later read', async () => {
    jobs = new SqliteJobLedger(':memory:');
    const ledger = jobs;
    let now = new Date('2026-12-25T09:00:00.000Z');
    const store = new SqliteGateStore(':memory:', { now: () => now, onExpired: (gate) => endPlanWait(ledger, gate, 'expired') });
    gates = store;
    await store.open(makeMockPlanGateInput());
    ledger.recordFinished('PROJ-1', workItemRecord(makeMockWorkItem(), 'webhook'), 'done', 'waiting for a person to review the plan at gate ticket-to-pr:PROJ-1:abcd1234');
    now = new Date('2026-12-27T09:00:00.000Z');

    await store.listPending();
    await new Promise((resolve) => setImmediate(resolve));

    expect(ledger.list({ limit: 1 }).jobs[0]?.result).toBe('plan expired at gate ticket-to-pr:PROJ-1:abcd1234; the run ended with no branch');
  });

  it('should leave a gate of another workflow alone', () => {
    jobs = new SqliteJobLedger(':memory:');
    jobs.recordFinished('DEF-1', workItemRecord(makeMockWorkItem({ id: 'DEF-1' }), 'webhook'), 'done', 'waiting for a person to review the plan at gate defect-responder:DEF-1:abcd1234');

    endPlanWait(jobs, { id: 'defect-responder:DEF-1:abcd1234', workflowId: 'defect-responder', stepId: 'gate', correlationId: 'DEF-1' }, 'rejected');

    expect(jobs.list({ limit: 1 }).jobs[0]?.result).toBe('waiting for a person to review the plan at gate defect-responder:DEF-1:abcd1234');
  });
});

describe('writeBackAfterResume', () => {
  it('should post the resumed run result for the stored ticket with its tracker address', async () => {
    const item = makeMockWorkItem({ origin: 'https://acme-widgets.tracker.example/browse/PROJ-1' });
    const { store, gateId } = await pausedTicket(makeMockPlanDeps([MOCK_PLAN_JSON]), item);
    const writeBack = vi.fn(async () => undefined);
    const outcome = { status: 'pr_created' as const, ticketId: 'PROJ-1', attempts: 1, pullRequest: 'https://git.example.test/org/repo/pull/1' };

    await writeBackAfterResume(gateId, outcome, store, writeBack);

    expect(writeBack).toHaveBeenCalledWith(item, outcome);
  });

  it('should post nothing when the resume did not run', async () => {
    const writeBack = vi.fn(async () => undefined);

    await writeBackAfterResume('ticket-to-pr:PROJ-1:abcd1234', { status: 'not_resumed', gateId: 'ticket-to-pr:PROJ-1:abcd1234', reason: 'the plan was already resumed' }, { resumePoint: vi.fn() }, writeBack);

    expect(writeBack).not.toHaveBeenCalled();
  });
});
