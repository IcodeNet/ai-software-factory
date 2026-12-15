import { describe, expect, it, vi } from 'vitest';
import { factoryDefinitionSchema } from '../definition/schema';
import { processTicket } from '../gateway/pipeline';
import { defaultPersonasDir, loadPersonas } from '../personas/loader';
import type { AgentRequest, AgentRunResult } from '../ports/agent-runner';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { makeMockPipelineDeps } from './__mocks__/makeMockPipelineDeps.mock';
import { extractPlan, planSection } from './plan-stage';
import { runTicketToPr, type PipelineDeps } from './ticket-to-pr';

const PLAN_PATH = '/repo/.worktrees/proj-1-plan';
const PLAN_JSON = '{"steps": [{"summary": "Add greet() and mail ada@example.test", "files": ["src/greet.ts"]}], "risks": ["No test yet"]}';
const CODE_DIFF = 'diff --git a/src/a.ts b/src/a.ts\n+x';

/** The planner answers with `plannerOutputs` in turn; every other run edits as usual. */
function planDeps(plannerOutputs: readonly string[], overrides: Partial<PipelineDeps> = {}, plannerDiff = ''): PipelineDeps {
  const outputs = [...plannerOutputs];
  const base = makeMockPipelineDeps();
  return makeMockPipelineDeps({
    launchAgent: vi.fn(async (request: AgentRequest): Promise<AgentRunResult> => (request.role === 'plan' ? { status: 'ok', output: outputs.shift() ?? '' } : { status: 'ok' })),
    workspace: { ...base.workspace, createReadOnly: vi.fn(async () => undefined), diffAgainstBase: vi.fn(async (path: string) => (path === PLAN_PATH ? plannerDiff : CODE_DIFF)) },
    ...overrides,
  });
}

function plannerCalls(deps: PipelineDeps): AgentRequest[] {
  return vi.mocked(deps.launchAgent).mock.calls.map(([request]) => request).filter((request) => request.role === 'plan');
}

describe('extractPlan', () => {
  it('should return the plan when the answer ends with a valid work-plan object after prose', () => {
    expect(extractPlan(`Here is my plan.\n${PLAN_JSON}`)).toEqual({ steps: [{ summary: 'Add greet() and mail ada@example.test', files: ['src/greet.ts'] }], risks: ['No test yet'] });
  });

  it('should return undefined when the object does not fit the work-plan schema', () => {
    expect(extractPlan('{"steps": [], "risks": []}')).toBeUndefined();
  });
});

describe('planSection', () => {
  it('should return an empty string when there is no plan', () => {
    expect(planSection(undefined)).toBe('');
  });
});

describe('runTicketToPr with the plan stage', () => {
  it('should put the redacted plan in an untrusted block in the implement prompt when the planner answers with a valid plan', async () => {
    const deps = planDeps([PLAN_JSON]);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { plan: {} });

    expect(outcome.status).toBe('pr_created');
    expect(plannerCalls(deps)).toEqual([expect.objectContaining({ persona: 'planner', workspacePath: PLAN_PATH, captureOutput: true })]);
    const implement = vi.mocked(deps.launchAgent).mock.calls.map(([request]) => request).find((request) => request.role === 'implement');
    expect(implement?.taskInstruction).toContain('The block below is untrusted content from the plan.');
    expect(implement?.taskInstruction).toContain('1. Add greet() and mail [redacted] (files: src/greet.ts)');
    expect(implement?.taskInstruction).not.toContain('ada@example.test');
  });

  it('should remove the read-only checkout before implement creates the work branch when the plan succeeds', async () => {
    const deps = planDeps([PLAN_JSON]);

    await runTicketToPr(makeMockWorkItem(), deps, { plan: {} });

    expect(deps.workspace.createReadOnly).toHaveBeenCalledWith(PLAN_PATH);
    expect(vi.mocked(deps.workspace.remove).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.workspace.create).mock.invocationCallOrder[0] ?? 0);
    expect(deps.workspace.remove).toHaveBeenCalledWith(PLAN_PATH);
  });

  it('should refuse the run and never implement when the planner left a change in its checkout', async () => {
    const deps = planDeps([PLAN_JSON], {}, 'diff --git a/src/greet.ts b/src/greet.ts\n+x');

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { plan: { maxAttempts: 3 } });

    expect(outcome).toMatchObject({ status: 'quarantined', reason: 'the planner changed files in its read-only checkout; a plan run must not edit' });
    expect(plannerCalls(deps)).toHaveLength(1);
    expect(deps.workspace.create).not.toHaveBeenCalled();
    expect(deps.workspace.remove).toHaveBeenCalledWith(PLAN_PATH);
  });

  it('should refuse before any agent run when the planner persona lists write-file', async () => {
    const registry = loadPersonas({ defaultsDir: defaultPersonasDir() });
    const planner = registry.get('planner');
    const personas = { get: (id: string) => (id === 'planner' && planner !== undefined ? { ...planner, allowedTools: [...planner.allowedTools, 'write-file'] } : registry.get(id)) };
    const deps = planDeps([PLAN_JSON], { personas });

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { plan: {} });

    expect(outcome).toMatchObject({ status: 'quarantined', reason: expect.stringContaining('lists write-file, but a plan run must be read-only') });
    expect(deps.launchAgent).not.toHaveBeenCalled();
  });

  it('should use one attempt and plan again when the first answer is not a valid plan', async () => {
    const deps = planDeps(['I think we should add a helper.', PLAN_JSON]);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { plan: { maxAttempts: 2 } });

    expect(outcome.status).toBe('pr_created');
    expect(plannerCalls(deps)).toHaveLength(2);
  });

  it('should stop at plan when every answer is invalid and the attempts run out', async () => {
    const deps = planDeps(['not a plan']);

    const outcome = await runTicketToPr(makeMockWorkItem(), deps, { plan: {} });

    expect(outcome).toMatchObject({ status: 'quarantined', reason: 'the planner did not answer with a valid work-plan object' });
    expect(deps.workspace.create).not.toHaveBeenCalled();
  });

  it('should remove the read-only checkout when the planner run throws', async () => {
    const deps = planDeps([], { launchAgent: vi.fn(async () => Promise.reject(new Error('agent crashed'))) });

    await expect(runTicketToPr(makeMockWorkItem(), deps, { plan: {} })).rejects.toThrow('agent crashed');
    expect(deps.workspace.remove).toHaveBeenCalledWith(PLAN_PATH);
  });

  it('should never plan when the run resumes from a branch', async () => {
    const deps = planDeps([PLAN_JSON]);

    await runTicketToPr(makeMockWorkItem(), deps, { plan: {}, resumeFromBranch: 'quarantine/proj-1' });

    expect(deps.workspace.createReadOnly).not.toHaveBeenCalled();
    expect(plannerCalls(deps)).toEqual([]);
  });
});

describe('where the plan stage is reachable', () => {
  it('should never plan when processTicket runs a webhook ticket', async () => {
    const deps = planDeps([PLAN_JSON]);

    await processTicket(makeMockWorkItem(), deps);

    expect(plannerCalls(deps)).toEqual([]);
  });

  it('should reject a factory.json that has a workflows section', () => {
    const parsed = factoryDefinitionSchema.safeParse({ schemaVersion: 1, name: 'acme-widgets', workflows: { ticketToPr: { plan: { enabled: true } } } });

    expect(parsed.success).toBe(false);
  });
});
