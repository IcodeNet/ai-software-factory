import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makeMockChattyAgentRunner } from '../adapters/agent/__mocks__/makeMockChattyAgentRunner.mock';
import { FAILING_RUN, PASSING_RUN } from '../gateway/__mocks__/makeMockEngineDeps.mock';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { makeMockHook } from '../hooks/__mocks__/makeMockHook.mock';
import { createProtectedPathsHook } from '../hooks/protected-paths';
import { HookRunner } from '../hooks/runner';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { loadPersonas, defaultPersonasDir } from '../personas/loader';
import { measureChangeRisk } from '../change-risk/measure';
import type { RunEventInput } from '../ports/run-event';
import type { PullRequestOpener } from '../vcs/pull-request';
import { makeMockPipelineDeps } from './__mocks__/makeMockPipelineDeps.mock';
import { tailRuntime } from '../gate/resume';
import type { Episode } from '../memory/sqlite-store';
import { makeMockWorkEvent } from './__mocks__/makeMockWorkEvent.mock';
import { limitAgent } from '../cost/limit';
import { runWorkflow } from './engine';
import type { WorkflowRuntime } from './types';
import { loadPrTemplate } from '../pr-templates/loader';
import { parseProvenanceBlock } from '../pr-templates/provenance';
import { createTicketToPrRuntime, evidenceSection, lessonsFromPrevious, pullRequestBody, runTicketToPr, stepIdleTimeouts, ticketToPrWorkflow, tierFromPrevious, workEventFromItem, workItemFromEvent, workItemFromStored } from './ticket-to-pr';

const INFRA_DIFF = 'diff --git a/infra/main.bicep b/infra/main.bicep\n@@ -0,0 +1 @@\n+x';
const BLOCK_ALL = async () => ({ action: 'block' as const, reason: 'frozen' });

function hooksOf(...hooks: Parameters<typeof makeMockHook>[0][]): HookRunner {
  return new HookRunner(
    hooks.map((hook) => makeMockHook(hook)),
    makeMockLogger(),
  );
}

describe('runTicketToPr', () => {
  it('should stop before triage and create no worktree when a beforeTriage hook blocks', async () => {
    const deps = makeMockPipelineDeps({ hooks: hooksOf({ id: 'freeze', points: ['beforeTriage'], run: BLOCK_ALL }) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'blocked', ticketId: 'PROJ-1', stepId: 'triage', reason: 'freeze: frozen', fault: expect.objectContaining({ code: 'HOOK_BLOCKED' }) });
    expect(deps.triage).not.toHaveBeenCalled();
    expect(deps.workspace.create).not.toHaveBeenCalled();
  });

  it('should keep the work on the quarantine branch and open no PR when a beforePullRequest hook blocks', async () => {
    const deps = makeMockPipelineDeps({ hooks: new HookRunner([createProtectedPathsHook(['infra/'])], makeMockLogger()) });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(INFRA_DIFF);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'blocked', ticketId: 'PROJ-1', stepId: 'dispatch', reason: 'protected-paths: diff touches protected paths: infra/main.bicep', fault: expect.objectContaining({ code: 'HOOK_BLOCKED' }), branch: 'quarantine/proj-1' });
    expect(deps.workspace.push).toHaveBeenCalledWith('/repo/.worktrees/proj-1', 'ai-factory/proj-1', 'quarantine/proj-1');
    expect(deps.openPullRequest).not.toHaveBeenCalled();
    expect(deps.workspace.remove).toHaveBeenCalledTimes(1);
  });

  it('should stop before the first agent run and keep the worktree contents when a beforeAgentRun hook blocks', async () => {
    const deps = makeMockPipelineDeps({ hooks: hooksOf({ id: 'prompt-check', points: ['beforeAgentRun'], failureMode: 'fail-closed', run: async () => Promise.reject(new Error('scanner down')) }) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'blocked', stepId: 'implement', reason: 'prompt-check: hook failed: scanner down', branch: 'quarantine/proj-1' });
    expect(deps.launchAgent).not.toHaveBeenCalled();
  });

  it('should still open the PR when a fail-open hook throws', async () => {
    const deps = makeMockPipelineDeps({ hooks: hooksOf({ id: 'metrics', run: async () => Promise.reject(new Error('metrics down')) }) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'pr_created', ticketId: 'PROJ-1', attempts: 1, pullRequest: 'https://git.example.test/org/repo/pull/1' });
  });

  it('should add hook notes to the PR body when a hook annotates', async () => {
    const deps = makeMockPipelineDeps({ hooks: hooksOf({ id: 'risky-paths', points: ['beforeReview'], run: async () => ({ action: 'annotate', note: 'touches auth code' }) }) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.openPullRequest).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('Hook notes:\n- [risky-paths] touches auth code') }));
  });

  it('should call each declared hook point in run order when a ticket passes first time', async () => {
    const hook = makeMockHook();
    const deps = makeMockPipelineDeps({ hooks: new HookRunner([hook], makeMockLogger()) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(hook.run).toHaveBeenNthCalledWith(1, expect.objectContaining({ point: 'beforeTriage' }), expect.any(AbortSignal));
    expect(hook.run).toHaveBeenNthCalledWith(2, expect.objectContaining({ point: 'afterTriage' }), expect.any(AbortSignal));
    expect(hook.run).toHaveBeenNthCalledWith(3, expect.objectContaining({ point: 'beforeAgentRun' }), expect.any(AbortSignal));
    expect(hook.run).toHaveBeenNthCalledWith(4, expect.objectContaining({ point: 'afterVerify' }), expect.any(AbortSignal));
    expect(hook.run).toHaveBeenNthCalledWith(5, expect.objectContaining({ point: 'beforeReview' }), expect.any(AbortSignal));
    expect(hook.run).toHaveBeenNthCalledWith(6, expect.objectContaining({ point: 'beforePullRequest' }), expect.any(AbortSignal));
    expect(hook.run).toHaveBeenNthCalledWith(7, expect.objectContaining({ point: 'afterOutcome', outcome: 'completed' }), expect.any(AbortSignal));
  });

  it('should start a named session on the first edit and resume it on the repair when session reuse is on', async () => {
    const verify = vi.fn().mockResolvedValueOnce(FAILING_RUN).mockResolvedValueOnce(PASSING_RUN);
    const deps = makeMockPipelineDeps({ reuseAgentSession: true, verify });

    await runTicketToPr(makeMockWorkItem(), deps);

    const [first, repair] = vi.mocked(deps.launchAgent).mock.calls.map(([request]) => request);
    expect(first?.session).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), resume: false });
    expect(repair?.session).toEqual({ id: first?.session?.id, resume: true });
  });

  it('should send no session on any agent run when session reuse is off', async () => {
    const verify = vi.fn().mockResolvedValueOnce(FAILING_RUN).mockResolvedValueOnce(PASSING_RUN);
    const deps = makeMockPipelineDeps({ verify });

    await runTicketToPr(makeMockWorkItem(), deps);

    const sessions = vi.mocked(deps.launchAgent).mock.calls.map(([request]) => request.session);
    expect(sessions).toEqual([undefined, undefined]);
  });

  it('should run one repair with the feedback and no triage when a resume carries pull request feedback', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'ai-factory/proj-1', feedback: '3 check(s) failed: build.' });

    expect(deps.triage).not.toHaveBeenCalled();
    expect(deps.launchAgent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0]).toMatchObject({ role: 'repair', taskInstruction: expect.stringContaining('3 check(s) failed: build.') });
  });

  it('should run no agent first when a resume carries no feedback', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(deps.launchAgent).not.toHaveBeenCalled();
  });

  it('should push the branch and open no second pull request when one is already open', async () => {
    const openPullRequest = vi.fn(async () => 'https://example.test/pull/2');
    const deps = makeMockPipelineDeps({ openPullRequest });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'ai-factory/proj-1', existingPullRequest: '42' });

    expect(outcome).toMatchObject({ status: 'pr_created', pullRequest: '42' });
    expect(openPullRequest).not.toHaveBeenCalled();
    expect(deps.workspace.push).toHaveBeenCalled();
  });

  it('should report needsHuman from triage when triage skips', async () => {
    const deps = makeMockPipelineDeps({ triage: vi.fn(async () => ({ needsCode: false, routing: 'skip' as const, confidence: 0.2, provider: 'keyword', needsHuman: true })) });

    await expect(runTicketToPr(makeMockWorkItem(), deps)).resolves.toEqual({ status: 'ignored', ticketId: 'PROJ-1', needsHuman: true });
  });

  it('should quarantine as soon as verify is idle when an idle limit is set', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(() => new Promise<never>(() => undefined)), verifyIdleTimeoutMs: 20 });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'quarantined', ticketId: 'PROJ-1', attempts: 1, branch: 'quarantine/proj-1', reason: 'step verify was idle for 20ms', fault: expect.objectContaining({ code: 'STEP_IDLE' }) });
  });

  it('should stop with no PR when an afterVerify hook blocks a failing run', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => FAILING_RUN), hooks: hooksOf({ id: 'coverage', points: ['afterVerify'], run: BLOCK_ALL }) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'blocked', stepId: 'verify', reason: 'coverage: frozen' });
    expect(deps.classifyFailure).not.toHaveBeenCalled();
  });

  it('should load with the shipped personas when the persona registry is given', async () => {
    const deps = makeMockPipelineDeps({ personas: loadPersonas({ defaultsDir: defaultPersonasDir() }) });

    await expect(runTicketToPr(makeMockWorkItem(), deps)).resolves.toMatchObject({ status: 'pr_created' });
  });
  it('should name the coder persona on the first agent run and the fixer on the repair when a ticket heals', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn().mockResolvedValueOnce(FAILING_RUN).mockResolvedValueOnce(PASSING_RUN) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.launchAgent).toHaveBeenNthCalledWith(1, expect.objectContaining({ persona: 'coder' }));
    expect(deps.launchAgent).toHaveBeenNthCalledWith(2, expect.objectContaining({ persona: 'fixer' }));
  });
});

describe('ticketToPrWorkflow', () => {
  it('should list the ticket-to-pr steps in run order', () => {
    expect(ticketToPrWorkflow.steps).toMatchObject([{ id: 'triage' }, { id: 'recall' }, { id: 'implement' }, { id: 'verify' }, { id: 'dispatch' }]);
  });
});

describe('workItemFromEvent', () => {
  it('should return the original work item when the event was built from one', () => {
    const item = makeMockWorkItem();

    expect(workItemFromEvent(workEventFromItem(item, new Date('2026-10-22T09:00:00.000Z')))).toEqual(item);
  });
});

describe('workItemFromStored', () => {
  it('should return the stored copy when it is a valid work item', () => {
    const stored = makeMockWorkItem({ acceptanceCriteria: 'Stored criteria line' });

    expect(workItemFromStored(stored, makeMockWorkEvent({ raw: undefined }))).toEqual(stored);
  });

  it('should fall back to the event title and body with no acceptance criteria when the stored copy is not a work item', () => {
    expect(workItemFromStored({ id: 'PROJ-1' }, makeMockWorkEvent({ raw: undefined }))).toEqual({ id: 'PROJ-1', title: 'Add greet helper', description: 'Implement a greet() function in src/greet.ts', acceptanceCriteria: '' });
  });
});

describe('tierFromPrevious and lessonsFromPrevious', () => {
  it('should return tier low and no lessons when the earlier outputs are missing', () => {
    expect([tierFromPrevious({}), lessonsFromPrevious({})]).toEqual(['low', []]);
  });

  it('should warn once per step, naming only the step, when a seeded output cannot be read', () => {
    const log = { warn: vi.fn() };

    tierFromPrevious({ triage: { resumed: true } }, log);
    lessonsFromPrevious({ recall: { lessons: 1 } }, log);

    expect(log.warn.mock.calls).toEqual([
      [{ stepId: 'triage' }, 'an earlier step output could not be read; using the default'],
      [{ stepId: 'recall' }, 'an earlier step output could not be read; using the default'],
    ]);
  });

  it('should not warn when the earlier outputs are missing', () => {
    const log = { warn: vi.fn() };

    tierFromPrevious({}, log);
    lessonsFromPrevious({}, log);

    expect(log.warn).not.toHaveBeenCalled();
  });

  it('should return tier low and no lessons when the earlier outputs have the wrong shape', () => {
    expect([tierFromPrevious({ triage: { resumed: true } }), lessonsFromPrevious({ recall: { lessons: 1 } })]).toEqual(['low', []]);
  });
});

const SEEDED_LESSON: Episode = { id: 'ep-9', category: 'test_failure_self_healed', triggerSignature: 'TS2304', contextSummary: 'Ticket PROJ-0', failureReason: 'Unknown name', remedy: 'Import the helper before using it' };

describe('a resume that re-enters ticket-to-pr at implement', () => {
  it('should run on tier high with the seeded lessons and the stored acceptance criteria when triage and recall are seeded', async () => {
    const deps = makeMockPipelineDeps();
    const item = workItemFromStored(makeMockWorkItem({ acceptanceCriteria: 'Stored criteria: greet("Ada") returns "Hello, Ada"' }), makeMockWorkEvent({ raw: undefined }));
    const seeded = { triage: { needsCode: true, routing: 'high', confidence: 0.9, provider: 'keyword', needsHuman: false }, recall: { lessons: [SEEDED_LESSON] } };
    const tail = tailRuntime(createTicketToPrRuntime(item, deps).runtime as WorkflowRuntime<unknown>, 'recall', seeded) as WorkflowRuntime<unknown>;

    const result = await runWorkflow(tail, makeMockWorkEvent({ raw: undefined }), { logger: makeMockLogger() });

    expect(result.status).toBe('completed');
    expect(deps.triage).not.toHaveBeenCalled();
    // The one lookup is the reviewer's list of past failures; the skipped recall step made none.
    expect(vi.mocked(deps.memory.retrieveRelevantMemories).mock.calls).toEqual([['Stored criteria: greet("Ada") returns "Hello, Ada" diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+x', 2]]);
    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0]).toMatchObject({ tier: 'high', role: 'implement', taskInstruction: expect.stringContaining('Stored criteria: greet("Ada") returns "Hello, Ada"') });
    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0].taskInstruction).toContain('- Import the helper before using it (seen before: Unknown name)');
  });

  it('should mark the seeded lessons as helped when the resumed run opens a pull request', async () => {
    const markHelped = vi.fn();
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: vi.fn(() => []), markHelped } });
    const tail = tailRuntime(createTicketToPrRuntime(makeMockWorkItem(), deps).runtime as WorkflowRuntime<unknown>, 'recall', { recall: { lessons: [SEEDED_LESSON] } }) as WorkflowRuntime<unknown>;

    await runWorkflow(tail, makeMockWorkEvent({ raw: undefined }), { logger: makeMockLogger() });

    expect(markHelped).toHaveBeenCalledWith(['ep-9']);
  });
});

describe('pullRequestBody', () => {
  it('should add the human review note when the review gate is keyword', () => {
    const body = pullRequestBody(makeMockWorkItem(), { success: true, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'keyword' });

    expect(body).toContain('A human must review this change in full.');
  });
});

describe('runTicketToPr with typed agent results', () => {
  it('should quarantine with the agent reason and open no PR when the first agent run fails', async () => {
    const deps = makeMockPipelineDeps({ launchAgent: vi.fn(async () => ({ status: 'failed' as const, reason: 'codex exec exited with 1: boom', retryable: true })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'quarantined', ticketId: 'PROJ-1', attempts: 1, branch: 'quarantine/proj-1', reason: 'agent run failed: codex exec exited with 1: boom', fault: expect.objectContaining({ code: 'AGENT_FAILED' }) });
    expect(deps.openPullRequest).not.toHaveBeenCalled();
  });

  it('should quarantine at once when the first agent run times out', async () => {
    const deps = makeMockPipelineDeps({ launchAgent: vi.fn(async () => ({ status: 'timed_out' as const, reason: 'claude -p ran past 900000ms' })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'quarantined', ticketId: 'PROJ-1', attempts: 1, branch: 'quarantine/proj-1', reason: 'agent run timed out: claude -p ran past 900000ms', fault: expect.objectContaining({ code: 'AGENT_TIMED_OUT' }) });
  });

  it('should throw and push nothing when the first agent run is refused by policy', async () => {
    const deps = makeMockPipelineDeps({ launchAgent: vi.fn(async () => ({ status: 'policy_refused' as const, reason: 'persona coder changed files outside its policy: infra/main.bicep' })) });

    await expect(runTicketToPr(makeMockWorkItem(), deps)).rejects.toThrow('persona coder changed files outside its policy: infra/main.bicep');
    expect(deps.workspace.push).not.toHaveBeenCalled();
    expect(deps.workspace.remove).toHaveBeenCalledTimes(1);
  });

  it('should quarantine with a no-progress reason after two identical failures when the stop is on', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => FAILING_RUN), stopOnNoProgress: true });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', attempts: 2, reason: expect.stringContaining('no progress: verification failed the same way twice in a row') });
  });

  it('should run all three attempts when the stop is off and failures repeat', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => FAILING_RUN) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'quarantined', ticketId: 'PROJ-1', attempts: 3, branch: 'quarantine/proj-1', reason: 'verification still failing after 3 attempt(s)', fault: expect.objectContaining({ code: 'VERIFY_FAILING' }) });
  });
});

describe('runTicketToPr agent idle limit', () => {
  it('should quarantine the implement step when the agent goes silent past the agent idle limit', async () => {
    const deps = makeMockPipelineDeps({ launchAgent: vi.fn(() => new Promise<never>(() => undefined)), agentIdleTimeoutMs: 20 });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'quarantined', ticketId: 'PROJ-1', attempts: 1, branch: 'quarantine/proj-1', reason: 'step implement was idle for 20ms', fault: expect.objectContaining({ code: 'STEP_IDLE' }) });
  });

  it('should keep a long agent run alive when it keeps printing output', async () => {
    const deps = makeMockPipelineDeps({ launchAgent: makeMockChattyAgentRunner(6, 10), agentIdleTimeoutMs: 30 });

    await expect(runTicketToPr(makeMockWorkItem(), deps)).resolves.toMatchObject({ status: 'pr_created' });
  });
});

describe('stepIdleTimeouts', () => {
  it('should return no limits when neither setting is given', () => {
    expect(stepIdleTimeouts(undefined, undefined)).toBeUndefined();
  });

  it('should return no limits when the agent limit is zero', () => {
    expect(stepIdleTimeouts(undefined, 0)).toBeUndefined();
  });

  it('should keep the verify-only limit when only it is given', () => {
    expect(stepIdleTimeouts(20, undefined)).toEqual({ verify: 20 });
  });

  it('should limit both agent steps when only the agent limit is given', () => {
    expect(stepIdleTimeouts(undefined, 600)).toEqual({ implement: 600, verify: 600 });
  });

  it('should use the shorter limit for verify when both are given', () => {
    expect(stepIdleTimeouts(900, 600)).toEqual({ implement: 600, verify: 600 });
  });
});

const RISKY_DIFF = 'diff --git a/infra/main.bicep b/infra/main.bicep\n@@ -0,0 +1 @@\n+x\ndiff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+x\ndiff --git a/src/a.test.ts b/src/a.test.ts\n@@ -0,0 +1 @@\n+x';
const SAFE_DIFF = 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+x\ndiff --git a/src/a.test.ts b/src/a.test.ts\n@@ -0,0 +1 @@\n+x';

describe('runTicketToPr change risk', () => {
  it('should leave the PR body without a risk block when the mode is not set', async () => {
    const deps = makeMockPipelineDeps();
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(RISKY_DIFF);

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body).not.toContain('Change risk');
  });

  it('should add the risk block to the PR body when the mode is note', async () => {
    const deps = makeMockPipelineDeps({ changeRiskMode: 'note', protectedPrefixes: ['infra/'] });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(RISKY_DIFF);

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body).toContain('Change risk: HIGH');
  });

  it('should still open the PR when the mode is note and the change is high risk', async () => {
    const deps = makeMockPipelineDeps({ changeRiskMode: 'note', protectedPrefixes: ['infra/'] });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(RISKY_DIFF);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome.status).toBe('pr_created');
  });

  it('should keep the work on the quarantine branch and open no PR when the mode is hold and the change is high risk', async () => {
    const deps = makeMockPipelineDeps({ changeRiskMode: 'hold', protectedPrefixes: ['infra/'] });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(RISKY_DIFF);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'blocked', stepId: 'dispatch', reason: 'change risk is high: touches a protected path', branch: 'quarantine/proj-1' });
    expect(deps.openPullRequest).not.toHaveBeenCalled();
  });

  it('should open the PR when the mode is hold and the change is low risk', async () => {
    const deps = makeMockPipelineDeps({ changeRiskMode: 'hold', protectedPrefixes: ['infra/'] });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(SAFE_DIFF);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome.status).toBe('pr_created');
  });

  it('should put the review gate, its decision and each reviewer verdict on the verify event, with no review text', async () => {
    const events: RunEventInput[] = [];
    const review = vi.fn(async () => ({ approved: true, feedback: 'secret review prose', provider: 'agent:reviewer+agent:verifier', verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: true, findings: 0 }] }));
    const deps = makeMockPipelineDeps({ review, events: { emit: (event) => void events.push(event) } });

    await runTicketToPr(makeMockWorkItem(), deps);

    const verified = events.find((event) => event.type === 'step.finished' && event.step === 'verify');
    expect(verified?.payload).toEqual({ attempt: 1, review: { provider: 'agent:reviewer+agent:verifier', approved: true, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: true, findings: 0 }] } });
    expect(JSON.stringify(events)).not.toContain('secret review prose');
  });

  it('should put the rejecting review on the step.failed event when the last try is rejected', async () => {
    const events: RunEventInput[] = [];
    const review = vi.fn(async () => ({ approved: false, feedback: 'no', provider: 'keyword' }));
    const deps = makeMockPipelineDeps({ review, maxAttempts: 1, events: { emit: (event) => void events.push(event) } });

    await runTicketToPr(makeMockWorkItem(), deps);

    const failed = events.find((event) => event.type === 'step.failed' && event.step === 'verify');
    expect(failed?.payload).toMatchObject({ attempt: 1, review: { provider: 'keyword', approved: false } });
  });

  it('should send counts and tiers on the finished event and no file names when the mode is note', async () => {
    const events: RunEventInput[] = [];
    const deps = makeMockPipelineDeps({ changeRiskMode: 'note', protectedPrefixes: ['infra/'], events: { emit: (event) => void events.push(event) } });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(RISKY_DIFF);

    await runTicketToPr(makeMockWorkItem(), deps);

    const finished = events.find((event) => event.type === 'step.finished' && event.step === 'dispatch');
    expect(finished?.payload).toEqual({ attempt: 1, changeRisk: 'high', blastRadius: 'high', verificationComplexity: 'low', files: 3, lines: 3 });
  });

  it('should count a repeated failure as high verification complexity when verification failed the same way twice', async () => {
    const verify = vi.fn().mockResolvedValueOnce(FAILING_RUN).mockResolvedValueOnce(FAILING_RUN).mockResolvedValue(PASSING_RUN);
    const deps = makeMockPipelineDeps({ changeRiskMode: 'note', verify });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(SAFE_DIFF);

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body).toContain('failed verification the same way twice in a row');
  });
});

describe('pullRequestBody with a risk block', () => {
  it('should put the block before the hook notes when both are given', () => {
    const body = pullRequestBody(makeMockWorkItem(), { success: true, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'x' }, ['a note'], measureChangeRisk({ diff: SAFE_DIFF, protectedPrefixes: [], attempts: 1, maxAttempts: 3, repeatedFailure: false }));

    expect(body.indexOf('Change risk: LOW')).toBeLessThan(body.indexOf('Hook notes:'));
  });
});

describe('pullRequestBody with an independent test note', () => {
  it('should add the note as a quoted line when one is given', () => {
    const body = pullRequestBody(makeMockWorkItem(), { success: true, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'x' }, [], undefined, 'independent tests: passed');

    expect(body).toContain('\n\n> independent tests: passed');
  });

  it('should add nothing when no note is given', () => {
    const body = pullRequestBody(makeMockWorkItem(), { success: true, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'x' });

    expect(body).not.toContain('independent tests');
  });
});

describe('pullRequestBody with a template', () => {
  it('should render the template instead of the built-in body when one is given', () => {
    const body = pullRequestBody(makeMockWorkItem({ id: 'PROJ-1', title: 'Add a thing' }), { success: true, attempts: 2, healed: true, reviewFeedback: 'ok', reviewProvider: 'decision-score' }, [], undefined, undefined, { name: 'compliance', body: '{{ticketId}}: {{title}} (attempts {{attempts}})' });

    expect(body).toBe('PROJ-1: Add a thing (attempts 2)');
  });

  it('should use the built-in body when no template is given', () => {
    const body = pullRequestBody(makeMockWorkItem({ id: 'PROJ-1' }), { success: true, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'x' });

    expect(body).toContain('Automated change for PROJ-1.');
  });
});

describe('runTicketToPr with independent tests', () => {
  it('should put the blind-test note in the pull request body when one is given', async () => {
    const blindTests = vi.fn(async () => ({ note: 'independent tests: passed' }));
    const openPullRequest = vi.fn<PullRequestOpener>(async () => 'https://example.test/pull/9');
    const deps = makeMockPipelineDeps({ blindTests, openPullRequest });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(blindTests).toHaveBeenCalledTimes(1);
    const call = openPullRequest.mock.calls[0]![0];
    expect(call.body).toContain('independent tests: passed');
  });

  it('should still open the pull request with no blind-test note when runBlindTests throws', async () => {
    const blindTests = vi.fn(async () => {
      throw new Error('blind agent crashed');
    });
    const openPullRequest = vi.fn<PullRequestOpener>(async () => 'https://example.test/pull/9');
    const deps = makeMockPipelineDeps({ blindTests, openPullRequest });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'pr_created' });
    const call = openPullRequest.mock.calls[0]![0];
    expect(call.body).not.toContain('independent tests');
  });

  it('should never call the blind test runner when it is not configured', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.blindTests).toBeUndefined();
  });
});

describe('runTicketToPr prepare step', () => {
  it('should run the prepare step in the worktree before the first agent run when it is set', async () => {
    const order: string[] = [];
    const deps = makeMockPipelineDeps({ prepare: vi.fn(async () => (order.push('prepare'), { passed: true, output: 'ok' })), launchAgent: vi.fn(async () => (order.push('agent'), { status: 'ok' as const })) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(order.slice(0, 2)).toEqual(['prepare', 'agent']);
    expect(deps.prepare).toHaveBeenCalledWith('/repo/.worktrees/proj-1');
  });

  it('should quarantine with the output and run no agent when the prepare step fails', async () => {
    const deps = makeMockPipelineDeps({ prepare: vi.fn(async () => ({ passed: false, output: '$ npm ci\nENOTFOUND registry' })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', attempts: 1, reason: 'workspace preparation failed: $ npm ci\nENOTFOUND registry' });
    expect(deps.launchAgent).not.toHaveBeenCalled();
  });

  it('should use no verify attempt when the prepare step fails', async () => {
    const deps = makeMockPipelineDeps({ prepare: vi.fn(async () => ({ passed: false, output: 'boom' })) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.verify).not.toHaveBeenCalled();
  });

  it('should call no prepare step when none is set', async () => {
    const deps = makeMockPipelineDeps();

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome.status).toBe('pr_created');
  });
});

describe('runTicketToPr roles', () => {
  it('should send the implement role on the first agent run', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0].role).toBe('implement');
  });
});

describe('runTicketToPr resume from a branch', () => {
  it('should start the worktree from the given branch and not from the base branch', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(deps.workspace.createFromBranch).toHaveBeenCalledWith('/repo/.worktrees/proj-1', 'ai-factory/proj-1', 'quarantine/proj-1');
    expect(deps.workspace.create).not.toHaveBeenCalled();
  });

  it('should make no triage call and no agent run when resuming a ticket that verifies', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(deps.triage).not.toHaveBeenCalled();
    expect(deps.launchAgent).not.toHaveBeenCalled();
  });

  it('should open the pull request when the resumed branch verifies and is approved', async () => {
    const deps = makeMockPipelineDeps();

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(outcome).toEqual({ status: 'pr_created', ticketId: 'PROJ-1', attempts: 1, pullRequest: 'https://git.example.test/org/repo/pull/1' });
  });

  it('should run the prepare step before verifying when resuming', async () => {
    const order: string[] = [];
    const deps = makeMockPipelineDeps({ prepare: vi.fn(async () => (order.push('prepare'), { passed: true, output: '' })), verify: vi.fn(async () => (order.push('verify'), PASSING_RUN)) });

    await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(order).toEqual(['prepare', 'verify']);
  });

  it('should repair with the agent when the resumed branch still fails verification', async () => {
    const verify = vi.fn().mockResolvedValueOnce(FAILING_RUN).mockResolvedValue(PASSING_RUN);
    const deps = makeMockPipelineDeps({ verify });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(outcome.status).toBe('pr_created');
    expect(deps.launchAgent).toHaveBeenCalledTimes(1);
  });

  it('should keep the attempt cap of three when the resumed branch never verifies', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => FAILING_RUN) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(outcome).toMatchObject({ status: 'quarantined', attempts: 3 });
  });

  it('should still block the pull request when a hook blocks the resumed diff', async () => {
    const deps = makeMockPipelineDeps({ hooks: new HookRunner([createProtectedPathsHook(['infra/'])], makeMockLogger()) });
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue(INFRA_DIFF);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(outcome).toMatchObject({ status: 'blocked', stepId: 'dispatch' });
    expect(deps.openPullRequest).not.toHaveBeenCalled();
  });

  it('should quarantine with the reason and open no pull request when the branch is missing on the remote', async () => {
    const deps = makeMockPipelineDeps();
    vi.mocked(deps.workspace.createFromBranch).mockRejectedValue(new Error('branch quarantine/proj-1 is not on the remote'));

    await expect(runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' })).rejects.toThrow('is not on the remote');
    expect(deps.openPullRequest).not.toHaveBeenCalled();
  });

  it('should leave a normal run unchanged when no resume option is given', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.workspace.create).toHaveBeenCalledTimes(1);
    expect(deps.triage).toHaveBeenCalledTimes(1);
  });
});

describe('runTicketToPr resume with work already committed', () => {
  it('should push the branch and open the pull request when nothing is uncommitted but the branch differs from base', async () => {
    const deps = makeMockPipelineDeps();
    vi.mocked(deps.workspace.commitAll).mockResolvedValue(false);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(outcome.status).toBe('pr_created');
    expect(deps.workspace.push).toHaveBeenCalledWith('/repo/.worktrees/proj-1', 'ai-factory/proj-1', 'ai-factory/proj-1');
  });

  it('should report no changes when the resumed branch is identical to base', async () => {
    const deps = makeMockPipelineDeps();
    vi.mocked(deps.workspace.commitAll).mockResolvedValue(false);
    vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue('');

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(outcome).toEqual({ status: 'no_changes', ticketId: 'PROJ-1' });
  });

  it('should keep reporting no changes for a normal run when nothing was committed', async () => {
    const deps = makeMockPipelineDeps();
    vi.mocked(deps.workspace.commitAll).mockResolvedValue(false);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toEqual({ status: 'no_changes', ticketId: 'PROJ-1' });
  });
});

describe('runTicketToPr attempts requested by the ticket', () => {
  it('should stop after one attempt when the ticket asks for one and verification fails', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => FAILING_RUN) });

    const outcome = await runTicketToPr(makeMockWorkItem({ acceptanceCriteria: 'Greets by name.\nMax attempts: 1' }), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', attempts: 1 });
  });

  it('should still stop at three attempts when the ticket asks for nine', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => FAILING_RUN) });

    const outcome = await runTicketToPr(makeMockWorkItem({ acceptanceCriteria: 'Max attempts: 9' }), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', attempts: 3 });
  });
});

/** A shipped persona with its inputs replaced, so a test can turn the doc search on or off. */
function withInputs(id: string, inputs: string[]) {
  const persona = loadPersonas({ defaultsDir: defaultPersonasDir() }).get(id);
  return persona === undefined ? undefined : { ...persona, inputs };
}

describe('runTicketToPr agent resources', () => {
  it('should put the listed repo files in front of the first agent run, named and in order', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ttp-resources-'));
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Use pino, never console.');
    const deps = makeMockPipelineDeps({ agentResources: ['AGENTS.md', 'MISSING.md'], workspacePathFor: () => repo });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0].taskInstruction).toContain('--- AGENTS.md ---\nUse pino, never console.\n--- end of repository context ---');
  });

  it('should send no repository context when no files are listed', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0].taskInstruction).not.toContain('Repository rules and context');
  });

  it('should add doc passages, cited by path and lines, when the implement persona lists retrieved', async () => {
    const retrieveDocs = vi.fn(async () => [{ citation: 'docs/money.md:3-9', text: 'Use decimal.js for money.' }]);
    const deps = makeMockPipelineDeps({ retrieveDocs, personas: { get: (id: string) => withInputs(id, ['event', 'retrieved']) } });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.launchAgent).mock.calls[0]?.[0].taskInstruction).toContain('--- docs/money.md:3-9 ---\nUse decimal.js for money.');
  });

  it('should not search the docs when the implement persona does not list retrieved', async () => {
    const retrieveDocs = vi.fn(async () => []);
    const deps = makeMockPipelineDeps({ retrieveDocs, personas: { get: (id: string) => withInputs(id, ['event']) } });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(retrieveDocs).not.toHaveBeenCalled();
  });
});

describe('runTicketToPr lesson usefulness', () => {
  it('should mark the recalled lessons as helped when the change is pushed', async () => {
    const markHelped = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markHelped } });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(markHelped).toHaveBeenCalledWith(['ep-1']);
  });

  it('should not mark lessons when the ticket is held', async () => {
    const markHelped = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markHelped }, verify: vi.fn(async () => FAILING_RUN) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(markHelped).not.toHaveBeenCalled();
  });

  it('should mark the recalled lessons as missed when the ticket is held after failing checks', async () => {
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markMissed }, verify: vi.fn(async () => FAILING_RUN) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(markMissed).toHaveBeenCalledWith(['ep-1']);
  });

  it('should mark the recalled lessons neither helped nor missed when the baseline check fails', async () => {
    const markHelped = vi.fn();
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markHelped, markMissed }, baselineCheck: vi.fn(async () => ({ passed: false, output: 'main is red' })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', branch: 'quarantine/proj-1' });
    expect(markMissed).not.toHaveBeenCalled();
    expect(markHelped).not.toHaveBeenCalled();
  });

  it('should mark the recalled lessons neither helped nor missed when the agent program cannot start', async () => {
    const markHelped = vi.fn();
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const launchAgent = vi.fn(async () => ({ status: 'failed' as const, reason: 'codex exec could not start: spawn codex ENOENT', retryable: false, notStarted: true as const }));
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markHelped, markMissed }, launchAgent });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', branch: 'quarantine/proj-1', fault: expect.objectContaining({ code: 'AGENT_NOT_STARTED' }) });
    expect(markMissed).not.toHaveBeenCalled();
    expect(markHelped).not.toHaveBeenCalled();
  });

  it('should mark the recalled lessons neither helped nor missed when the agent program cannot start for a repair', async () => {
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const launchAgent = vi.fn().mockResolvedValueOnce({ status: 'ok' }).mockResolvedValue({ status: 'failed', reason: 'codex exec could not start: spawn codex ENOENT', retryable: false, notStarted: true });
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markMissed }, launchAgent, verify: vi.fn(async () => FAILING_RUN) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', branch: 'quarantine/proj-1' });
    expect(markMissed).not.toHaveBeenCalled();
  });

  it('should mark the recalled lessons neither helped nor missed when the spending limit refuses the agent run', async () => {
    const markHelped = vi.fn();
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const launchAgent = limitAgent(vi.fn(async () => ({ status: 'ok' as const })), () => ({ spent: 10, limit: 10, currency: 'USD', period: 'month', since: '2026-10-01T00:00:00.000Z', reached: true }));
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markHelped, markMissed }, launchAgent });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', branch: 'quarantine/proj-1' });
    expect(markMissed).not.toHaveBeenCalled();
    expect(markHelped).not.toHaveBeenCalled();
  });

  it('should mark the recalled lessons neither helped nor missed when the reviewer program cannot start', async () => {
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const review = vi.fn(async () => ({ approved: false, feedback: 'Reviewer reviewer could not finish: codex exec could not start: spawn codex ENOENT', provider: 'agent:reviewer', notStarted: true as const }));
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markMissed }, review });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', branch: 'quarantine/proj-1' });
    expect(markMissed).not.toHaveBeenCalled();
  });

  it('should mark the recalled lessons as missed when the reviewer rejects a change it reviewed', async () => {
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const review = vi.fn(async () => ({ approved: false, feedback: 'reviewer: misses the criteria', provider: 'agent:reviewer', findings: [{ file: 'src/a.ts', note: 'wrong' }] }));
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markMissed }, review });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(markMissed).toHaveBeenCalledWith(['ep-1']);
  });

  it('should mark the recalled lessons as missed when the agent run fails after it started', async () => {
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const launchAgent = vi.fn(async () => ({ status: 'failed' as const, reason: 'codex exec exited with 2: bad edit', retryable: false }));
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markMissed }, launchAgent });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(markMissed).toHaveBeenCalledWith(['ep-1']);
  });

  it('should mark the recalled lessons neither helped nor missed when the prepare step fails', async () => {
    const markHelped = vi.fn();
    const markMissed = vi.fn();
    const lesson = { id: 'ep-1', category: 'test_failure_self_healed', triggerSignature: 's', contextSummary: 'c', failureReason: 'f', remedy: 'r', timestamp: '2026-10-28T00:00:00.000Z' };
    const deps = makeMockPipelineDeps({ memory: { retrieveRelevantMemories: () => [lesson], markHelped, markMissed }, prepare: vi.fn(async () => ({ passed: false, output: 'npm ci failed' })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', branch: 'quarantine/proj-1' });
    expect(markMissed).not.toHaveBeenCalled();
    expect(markHelped).not.toHaveBeenCalled();
  });
});

describe('runTicketToPr reviewed change', () => {
  it('should put the passing check output and the diff hash in the pull request body', async () => {
    const deps = makeMockPipelineDeps({ verify: vi.fn(async () => ({ passed: true, output: '$ npm test\n12 passed\ntoken=abc123secretvalue' })) });

    await runTicketToPr(makeMockWorkItem(), deps);

    const body = vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body ?? '';
    expect(body).toMatch(/Checks that passed on this exact change \(diff sha256 [0-9a-f]{12}\):\n\n```\n\$ npm test\n12 passed\n\[redacted\]\n```/);
  });

  it('should write no evidence section when the review approved without a check output', () => {
    expect(evidenceSection(undefined, 'abc')).toBe('');
  });

  it('should quarantine and push nothing to the work branch when a file changes after the review approved the diff', async () => {
    const deps = makeMockPipelineDeps({ deliveryCheck: vi.fn(async () => ({ passed: true, output: 'ok' })) });
    vi.mocked(deps.deliveryCheck as NonNullable<typeof deps.deliveryCheck>).mockImplementation(async () => {
      vi.mocked(deps.workspace.diffAgainstBase).mockResolvedValue('diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1,2 @@\n+x\n+added after review');
      return { passed: true, output: 'ok' };
    });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', reason: 'the change to push is not the change the review approved: a file changed after the review. Fix: find what edits files after verify (a delivery check command or a hook), then resume the ticket' });
    expect(deps.workspace.push).not.toHaveBeenCalledWith('/repo/.worktrees/proj-1', 'ai-factory/proj-1', 'ai-factory/proj-1');
  });

  it('should push when the change is the one the review approved', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.workspace.push).toHaveBeenCalledWith('/repo/.worktrees/proj-1', 'ai-factory/proj-1', 'ai-factory/proj-1');
  });
});

describe('runTicketToPr delivery check', () => {
  it('should run the check in the worktree after the commit and before the push when it is set', async () => {
    const order: string[] = [];
    const deps = makeMockPipelineDeps({ deliveryCheck: vi.fn(async () => (order.push('check'), { passed: true, output: 'ok' })) });
    vi.mocked(deps.workspace.commitAll).mockImplementation(async () => (order.push('commit'), true));
    vi.mocked(deps.workspace.push).mockImplementation(async () => void order.push('push'));

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(order).toEqual(['commit', 'check', 'push']);
    expect(deps.deliveryCheck).toHaveBeenCalledWith('/repo/.worktrees/proj-1');
  });

  it('should quarantine with the output and push nothing when the check fails', async () => {
    const deps = makeMockPipelineDeps({ deliveryCheck: vi.fn(async () => ({ passed: false, output: '$ licence-scan\nGPL found in dep x' })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', reason: 'delivery check failed: $ licence-scan\nGPL found in dep x' });
    expect(deps.workspace.push).not.toHaveBeenCalledWith('/repo/.worktrees/proj-1', 'ai-factory/proj-1', 'ai-factory/proj-1');
  });

  it('should open no pull request when the check fails', async () => {
    const deps = makeMockPipelineDeps({ deliveryCheck: vi.fn(async () => ({ passed: false, output: 'no' })) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.openPullRequest).not.toHaveBeenCalled();
  });

  it('should use no extra agent run when the check fails', async () => {
    const deps = makeMockPipelineDeps({ deliveryCheck: vi.fn(async () => ({ passed: false, output: 'no' })) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.launchAgent).toHaveBeenCalledTimes(1);
  });

  it('should skip the check when there is nothing to commit', async () => {
    const deps = makeMockPipelineDeps({ deliveryCheck: vi.fn(async () => ({ passed: true, output: '' })) });
    vi.mocked(deps.workspace.commitAll).mockResolvedValue(false);

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.deliveryCheck).not.toHaveBeenCalled();
  });
});

describe('runTicketToPr baseline check', () => {
  it('should hold the ticket and run no agent when the checks already fail before any change', async () => {
    const deps = makeMockPipelineDeps({ baselineCheck: vi.fn(async () => ({ passed: false, output: '1 test failed' })) });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps);

    expect(outcome).toMatchObject({ status: 'quarantined', reason: 'baseline check failed: 1 test failed' });
    expect(deps.launchAgent).not.toHaveBeenCalled();
  });
});

describe('runTicketToPr baseline check order', () => {
  it('should run the baseline check after prepare and before the first agent run', async () => {
    const order: string[] = [];
    const deps = makeMockPipelineDeps({
      prepare: vi.fn(async () => (order.push('prepare'), { passed: true, output: '' })),
      baselineCheck: vi.fn(async () => (order.push('baseline'), { passed: true, output: '' })),
      launchAgent: vi.fn(async () => (order.push('agent'), { status: 'ok' as const })),
    });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(order.slice(0, 3)).toEqual(['prepare', 'baseline', 'agent']);
  });

  it('should run the baseline check in the worktree', async () => {
    const deps = makeMockPipelineDeps({ baselineCheck: vi.fn(async () => ({ passed: true, output: '' })) });

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(deps.baselineCheck).toHaveBeenCalledWith('/repo/.worktrees/proj-1');
  });

  it('should call no baseline check when none is set', async () => {
    const outcome = await runTicketToPr(makeMockWorkItem(), makeMockPipelineDeps());

    expect(outcome.status).toBe('pr_created');
  });
});

describe('runTicketToPr baseline check on a resume', () => {
  it('should skip the baseline check when a person resumes a quarantine branch that is red on purpose', async () => {
    const deps = makeMockPipelineDeps({ baselineCheck: vi.fn(async () => ({ passed: false, output: 'red' })) });

    await runTicketToPr(makeMockWorkItem(), deps, { resumeFromBranch: 'quarantine/proj-1' });

    expect(deps.baselineCheck).not.toHaveBeenCalled();
  });
});

describe('pullRequestBody with provenance', () => {
  const OUTCOME = { success: true as const, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'x' };

  it('should leave the built-in body unchanged when no provenance is given', () => {
    const body = pullRequestBody(makeMockWorkItem(), OUTCOME);

    expect(body).toBe('Automated change for PROJ-1.\n\n- Verification attempts: 1\n- Self-healed: no\n- Review gate (x): ok');
  });

  it('should add the section after the built-in body and leave the body itself unchanged', () => {
    const plain = pullRequestBody(makeMockWorkItem(), OUTCOME, [], undefined, undefined, undefined, '\n\nEVIDENCE');
    const body = pullRequestBody(makeMockWorkItem(), OUTCOME, [], undefined, undefined, undefined, '\n\nEVIDENCE', { ticket: 'PROJ-1' });

    expect(body.startsWith(plain)).toBe(true);
    expect(body.slice(plain.length)).toContain('## Provenance');
  });

  it('should add the section after a company template and leave the template text unchanged', () => {
    const template = { name: 'compliance', body: '{{ticketId}}: {{title}}' };
    const plain = pullRequestBody(makeMockWorkItem({ id: 'PROJ-1', title: 'Add a thing' }), OUTCOME, [], undefined, undefined, template);
    const body = pullRequestBody(makeMockWorkItem({ id: 'PROJ-1', title: 'Add a thing' }), OUTCOME, [], undefined, undefined, template, '', { ticket: 'PROJ-1' });

    expect(plain).toBe('PROJ-1: Add a thing');
    expect(body.startsWith(plain)).toBe(true);
    expect(body).toContain('## Provenance');
  });
});

describe('pullRequestBody with the shipped standard template', () => {
  it('should add the section after the shipped template text and keep that text unchanged', () => {
    const template = loadPrTemplate(path.resolve(__dirname, '../../pr-templates'), 'standard');
    const outcome = { success: true as const, attempts: 1, healed: false, reviewFeedback: 'ok', reviewProvider: 'x' };
    const plain = pullRequestBody(makeMockWorkItem(), outcome, [], undefined, undefined, template);
    const body = pullRequestBody(makeMockWorkItem(), outcome, [], undefined, undefined, template, '', { ticket: 'PROJ-1' });

    expect(body.startsWith(plain)).toBe(true);
    expect(parseProvenanceBlock(body)).toEqual({ ticket: 'PROJ-1' });
  });
});

describe('runTicketToPr provenance', () => {
  const BASE = 'a'.repeat(40);
  const HEAD = 'b'.repeat(40);

  it('should put the recorded run data in the PR body when the run has it', async () => {
    const times = [new Date('2026-01-05T09:00:00Z'), new Date('2026-01-05T09:05:00Z')];
    const deps = makeMockPipelineDeps({
      now: () => times.shift() ?? new Date('2026-01-05T09:05:00Z'),
      configVersion: 'acme-widgets',
      workspace: { ...makeMockPipelineDeps().workspace, commitIds: vi.fn(async () => ({ base: BASE, head: HEAD })) },
      launchAgent: vi.fn(async () => ({ status: 'ok' as const, usage: { runner: 'sample-agent', provider: 'sample', model: 'model-small-1', inputTokens: 1, outputTokens: 1, cacheTokens: 0 } })),
    });

    await runTicketToPr(makeMockWorkItem(), deps);

    const body = vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body ?? '';
    const parsed = parseProvenanceBlock(body);
    expect(parsed).toMatchObject({ agent: 'sample-agent', model: 'model-small-1', ticket: 'PROJ-1', baseSha: BASE, headSha: HEAD, configVersion: 'acme-widgets', startedAt: '2026-01-05T09:00:00.000Z', endedAt: '2026-01-05T09:05:00.000Z' });
    expect(parsed?.runId).toMatch(/^ticket-to-pr:/);
  });

  it('should say "not recorded" for what the run does not have', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    const body = vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body ?? '';
    expect(body).toContain('## Provenance');
    expect(body).toContain('- Model: not recorded');
    expect(body).toContain('- Head commit: not recorded');
    expect(body).toContain('- Configuration version: not recorded');
  });

  it('should keep the work folder path out of the PR body', async () => {
    const deps = makeMockPipelineDeps();

    await runTicketToPr(makeMockWorkItem(), deps);

    expect(vi.mocked(deps.openPullRequest!).mock.calls[0]?.[0].body).not.toContain('/repo/.worktrees');
  });
});
