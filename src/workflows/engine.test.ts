import { describe, expect, it, vi } from 'vitest';
import { makeMockHook } from '../hooks/__mocks__/makeMockHook.mock';
import { HookRunner } from '../hooks/runner';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockWorkEvent } from './__mocks__/makeMockWorkEvent.mock';
import { makeMockHookRaisingStep, makeMockSlowStep, makeMockStep, makeMockStuckStep, makeMockWorkflowRuntime, TWO_STEP_WORKFLOW } from './__mocks__/makeMockWorkflowRuntime.mock';
import { clampAttempts, matchesTrigger, runWorkflow, WorkflowCatalog, WorkflowDefinitionError } from './engine';
import { RunRegistry } from './run-registry';
import type { RuntimeStep } from './types';

const EVENT = makeMockWorkEvent();
const OPTIONS = { logger: makeMockLogger() };
const FAILED = { status: 'failed' as const, reason: 'tests red' };

describe('runWorkflow', () => {
  it('should run every step in order and collect outputs when each step is done', async () => {
    const runtime = makeMockWorkflowRuntime();

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'completed', outputs: { first: 'first-output', second: 'second-output' } });
  });

  it('should pass earlier outputs to a later step when it runs', async () => {
    const runtime = makeMockWorkflowRuntime();

    await runWorkflow(runtime, EVENT, OPTIONS);

    expect(runtime.steps['second']?.run).toHaveBeenCalledWith(expect.objectContaining({ previous: { first: 'first-output' }, attempt: 1 }));
  });

  it('should retry a failed step up to its attempt cap when it then succeeds', async () => {
    const first = makeMockStep('first', FAILED, FAILED);
    const runtime = makeMockWorkflowRuntime({ steps: { first, second: makeMockStep('second') }, attempts: { first: 3 } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result.status).toBe('completed');
    expect(first.run).toHaveBeenCalledTimes(3);
  });

  it('should quarantine with the last reason and never run later steps when a step fails past its cap', async () => {
    const second = makeMockStep('second');
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', FAILED, FAILED, FAILED), second }, attempts: { first: 3 } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'quarantined', stepId: 'first', cause: 'failed', reason: 'tests red', attempts: 3, preserved: 'quarantine/proj-1' });
    expect(runtime.quarantine).toHaveBeenCalledWith({ stepId: 'first', cause: 'failed', reason: 'tests red', attempts: 3, outputs: {} });
    expect(second.run).not.toHaveBeenCalled();
  });

  it('should cap attempts at three when a larger cap is configured', async () => {
    const first = makeMockStep('first', FAILED, FAILED, FAILED, FAILED);
    const runtime = makeMockWorkflowRuntime({ steps: { first, second: makeMockStep('second') }, attempts: { first: 10 } });

    await runWorkflow(runtime, EVENT, OPTIONS);

    expect(first.run).toHaveBeenCalledTimes(3);
  });

  it('should quarantine at once without retrying when a step returns a final failure', async () => {
    const first = makeMockStep('first', { status: 'failed', reason: 'unfixable', retryable: false });
    const runtime = makeMockWorkflowRuntime({ steps: { first, second: makeMockStep('second') }, attempts: { first: 3 } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'quarantined', attempts: 1, reason: 'unfixable' });
    expect(first.run).toHaveBeenCalledTimes(1);
  });

  it('should stop as blocked and still call the quarantine handler when a step is blocked', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'blocked', reason: 'hook said no' }), second: makeMockStep('second') } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'blocked', cause: 'blocked', reason: 'hook said no', preserved: 'quarantine/proj-1' });
  });

  it('should stop as skipped without quarantine when a step skips', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'skipped', reason: 'nothing to do' }), second: makeMockStep('second') } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'skipped', stepId: 'first', reason: 'nothing to do' });
    expect(runtime.quarantine).not.toHaveBeenCalled();
  });

  it('should stop as paused with the gate id when a step pauses', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'paused', gateId: 'gate-1' }), second: makeMockStep('second') } });

    await expect(runWorkflow(runtime, EVENT, OPTIONS)).resolves.toMatchObject({ status: 'paused', gateId: 'gate-1' });
  });

  it('should quarantine with an idle timeout and abort the step signal when a step stops sending heartbeats', async () => {
    const stuck = makeMockStuckStep('first');
    const runtime = makeMockWorkflowRuntime({ steps: { first: stuck, second: makeMockStep('second') }, attempts: { first: 3 }, idleTimeoutMs: { first: 20 } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'quarantined', cause: 'idle_timeout', reason: 'step first was idle for 20ms', attempts: 1 });
    expect(stuck.signals[0]?.aborted).toBe(true);
  });

  it('should not time out when a slow step keeps sending heartbeats', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockSlowStep('first', 4, 10), second: makeMockStep('second') }, idleTimeoutMs: { first: 25 } });

    await expect(runWorkflow(runtime, EVENT, OPTIONS)).resolves.toMatchObject({ status: 'completed', outputs: { first: 'slow-but-alive' } });
  });

  it('should run cleanup and rethrow when a step throws', async () => {
    const first: RuntimeStep = { id: 'first', run: async () => Promise.reject(new Error('disk gone')) };
    const runtime = makeMockWorkflowRuntime({ steps: { first, second: makeMockStep('second') } });

    await expect(runWorkflow(runtime, EVENT, OPTIONS)).rejects.toThrow('disk gone');
    expect(runtime.cleanup).toHaveBeenCalledTimes(1);
  });

  it('should still return the result when cleanup throws', async () => {
    const runtime = makeMockWorkflowRuntime({ cleanup: async () => Promise.reject(new Error('worktree busy')) });

    await expect(runWorkflow(runtime, EVENT, OPTIONS)).resolves.toMatchObject({ status: 'completed' });
  });

  it('should return not_triggered and run no step when the event kind does not match', async () => {
    const runtime = makeMockWorkflowRuntime();

    const result = await runWorkflow(runtime, makeMockWorkEvent({ kind: 'alert' }), OPTIONS);

    expect(result.status).toBe('not_triggered');
    expect(runtime.steps['first']?.run).not.toHaveBeenCalled();
  });

  it('should throw a definition error when a declared step has no code', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first') } });

    await expect(runWorkflow(runtime, EVENT, OPTIONS)).rejects.toThrow(WorkflowDefinitionError);
  });

  it('should throw a definition error when a step names an unknown persona', async () => {
    const runtime = makeMockWorkflowRuntime({ definition: { ...TWO_STEP_WORKFLOW, steps: [{ id: 'first', persona: 'ghost', hookPoints: [] }, { id: 'second', hookPoints: [] }] } });

    await expect(runWorkflow(runtime, EVENT, { ...OPTIONS, personas: { get: () => undefined } })).rejects.toThrow('unknown personas ghost');
  });

  it('should report a block from a hook the step raises when a hook blocks', async () => {
    const hooks = new HookRunner([makeMockHook({ id: 'paused-service', run: async () => ({ action: 'block', reason: 'service paused' }) })], makeMockLogger());
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockHookRaisingStep('first', 'beforeTriage'), second: makeMockStep('second') } });

    const result = await runWorkflow(runtime, EVENT, { ...OPTIONS, hooks });

    expect(result).toMatchObject({ status: 'blocked', reason: 'paused-service: service paused' });
  });

  it('should throw a definition error when a step raises a hook point it did not declare', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockHookRaisingStep('first', 'beforePullRequest'), second: makeMockStep('second') } });

    await expect(runWorkflow(runtime, EVENT, OPTIONS)).rejects.toThrow('raised undeclared hook point beforePullRequest');
  });

  it('should call afterOutcome hooks with the outcome when a run ends', async () => {
    const hook = makeMockHook({ points: ['afterOutcome'] });
    const runtime = makeMockWorkflowRuntime();

    await runWorkflow(runtime, EVENT, { ...OPTIONS, hooks: new HookRunner([hook], makeMockLogger()) });

    expect(hook.run).toHaveBeenCalledWith(expect.objectContaining({ point: 'afterOutcome', outcome: 'completed' }), expect.any(AbortSignal));
  });

  it('should ignore a block from afterOutcome when the run has already ended', async () => {
    const hook = makeMockHook({ points: ['afterOutcome'], run: vi.fn(async () => ({ action: 'block' as const, reason: 'too late' })) });
    const runtime = makeMockWorkflowRuntime();

    const result = await runWorkflow(runtime, EVENT, { ...OPTIONS, hooks: new HookRunner([hook], makeMockLogger()) });

    expect(result.status).toBe('completed');
  });
});

describe('matchesTrigger', () => {
  it('should match when the severity is at the threshold', () => {
    expect(matchesTrigger({ kinds: ['alert'], minSeverity: 'high' }, makeMockWorkEvent({ kind: 'alert', severity: 'high' }))).toBe(true);
  });

  it('should not match when the severity is below the threshold', () => {
    expect(matchesTrigger({ kinds: ['alert'], minSeverity: 'high' }, makeMockWorkEvent({ kind: 'alert', severity: 'medium' }))).toBe(false);
  });

  it('should not match when a threshold is set and the event has no severity', () => {
    expect(matchesTrigger({ kinds: ['alert'], minSeverity: 'low' }, makeMockWorkEvent({ kind: 'alert' }))).toBe(false);
  });

  it('should not match when the source is not listed', () => {
    expect(matchesTrigger({ kinds: ['ticket'], sources: ['tracker-a'] }, makeMockWorkEvent())).toBe(false);
  });
});

describe('clampAttempts', () => {
  it('should default to one attempt when none is configured', () => {
    expect(clampAttempts(undefined)).toBe(1);
  });

  it('should raise to one when zero is configured', () => {
    expect(clampAttempts(0)).toBe(1);
  });
});

describe('WorkflowCatalog', () => {
  it('should run the named workflow when the name is registered', async () => {
    const catalog = new WorkflowCatalog({ 'two-step': () => makeMockWorkflowRuntime() });

    await expect(catalog.run('two-step', EVENT, OPTIONS)).resolves.toMatchObject({ status: 'completed' });
  });

  it('should return not_triggered when the name is not registered', async () => {
    const catalog = new WorkflowCatalog({});

    await expect(catalog.run('missing', EVENT, OPTIONS)).resolves.toEqual({ status: 'not_triggered', workflowId: 'missing', reason: 'no workflow named missing' });
  });
});

describe('runWorkflow run events', () => {
  const makeRecorder = () => {
    const emitted: Array<{ type: string; step?: string; outcome?: string }> = [];
    return { emitted, sink: { emit: (input: { type: string; step?: string; outcome?: string }) => void emitted.push({ type: input.type, step: input.step, outcome: input.outcome }) } };
  };

  it('should emit the full lifecycle in order when every step succeeds', async () => {
    const { emitted, sink } = makeRecorder();

    await runWorkflow(makeMockWorkflowRuntime(), EVENT, { ...OPTIONS, events: sink });

    expect(emitted).toEqual([
      { type: 'run.started' },
      { type: 'step.started', step: 'first' },
      { type: 'step.finished', step: 'first' },
      { type: 'step.started', step: 'second' },
      { type: 'step.finished', step: 'second' },
      { type: 'run.finished', outcome: 'succeeded' },
    ]);
  });

  it('should emit step.failed and a failed run.finished when a step exhausts its attempts', async () => {
    const { emitted, sink } = makeRecorder();
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', FAILED), second: makeMockStep('second') } });

    await runWorkflow(runtime, EVENT, { ...OPTIONS, events: sink });

    expect(emitted).toEqual([{ type: 'run.started' }, { type: 'step.started', step: 'first' }, { type: 'step.failed', step: 'first' }, { type: 'run.finished', outcome: 'failed' }]);
  });

  it('should keep running when the event sink throws', async () => {
    const sink = {
      emit: () => {
        throw new Error('disk full');
      },
    };

    await expect(runWorkflow(makeMockWorkflowRuntime(), EVENT, { ...OPTIONS, events: sink })).resolves.toMatchObject({ status: 'completed' });
  });

  it('should not put the failure reason in any event when a step fails', async () => {
    const payloads: unknown[] = [];
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'failed', reason: 'secret-ticket-text' }), second: makeMockStep('second') } });

    await runWorkflow(runtime, EVENT, { ...OPTIONS, events: { emit: (input) => void payloads.push(input.payload) } });

    expect(JSON.stringify(payloads)).not.toContain('secret-ticket-text');
  });
});

describe('runWorkflow fault codes', () => {
  it('should put a fault with a code and an action in the step.failed event when a step fails', async () => {
    const payloads: Array<Record<string, unknown> | undefined> = [];
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'failed', reason: 'verification still failing after 3 attempt(s)' }), second: makeMockStep('second') } });

    await runWorkflow(runtime, EVENT, { ...OPTIONS, events: { emit: (input) => void payloads.push(input.payload) } });

    expect(payloads.at(-2)).toMatchObject({ fault: { code: 'VERIFY_FAILING', retry: 'after_human', severity: 'warning' } });
  });

  it('should return the fault on a quarantined result', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'failed', reason: 'agent run failed: boom' }), second: makeMockStep('second') } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'quarantined', fault: { code: 'AGENT_FAILED' } });
  });

  it('should return the HOOK_BLOCKED fault on a blocked result', async () => {
    const runtime = makeMockWorkflowRuntime({ steps: { first: makeMockStep('first', { status: 'blocked', reason: 'protected-paths: infra/' }), second: makeMockStep('second') } });

    const result = await runWorkflow(runtime, EVENT, OPTIONS);

    expect(result).toMatchObject({ status: 'blocked', fault: { code: 'HOOK_BLOCKED' } });
  });
});

describe('runWorkflow stop requests', () => {
  function makeRecorder() {
    const emitted: Array<{ type: string; outcome?: string; payload?: Record<string, unknown> }> = [];
    return { emitted, sink: { emit: (input: { type: string; outcome?: string; payload?: Record<string, unknown> }) => void emitted.push({ type: input.type, outcome: input.outcome, payload: input.payload }) } };
  }

  it('should record a step heartbeat as the run progress time when a registry is given', async () => {
    let now = Date.UTC(2026, 9, 29, 9, 0, 0);
    const registry = new RunRegistry(() => now);
    const seen: string[] = [];
    const first = makeMockStep('first');
    first.run = vi.fn(async (input) => {
      now += 45_000;
      input.heartbeat();
      seen.push(registry.lastProgress()[0]?.at ?? 'none');
      return { status: 'done' as const, output: 'first-output' };
    });
    const runtime = makeMockWorkflowRuntime({ steps: { first, second: makeMockStep('second') } });

    await runWorkflow(runtime, EVENT, { ...OPTIONS, registry });

    expect(seen).toEqual(['2026-10-29T09:00:45.000Z']);
  });

  it('should finish the running step and stop before the next one when a drain is requested', async () => {
    const registry = new RunRegistry();
    const first = makeMockStep('first');
    const second = makeMockStep('second');
    first.run = vi.fn(async () => {
      registry.stop(registry.runIds()[0] ?? '', { mode: 'drain', who: 'ann' });
      return { status: 'done' as const, output: 'first-output' };
    });
    const runtime = makeMockWorkflowRuntime({ steps: { first, second } });

    const result = await runWorkflow(runtime, EVENT, { ...OPTIONS, registry });

    expect(result).toMatchObject({ status: 'quarantined', cause: 'cancelled', stepId: 'second', fault: { code: 'RUN_CANCELLED' } });
    expect(first.run).toHaveBeenCalledTimes(1);
    expect(second.run).not.toHaveBeenCalled();
  });

  it('should abandon the running step and abort its signal when a force is requested', async () => {
    const registry = new RunRegistry();
    const stuck = makeMockStuckStep('first');
    const runtime = makeMockWorkflowRuntime({ steps: { first: stuck, second: makeMockStep('second') } });

    const running = runWorkflow(runtime, EVENT, { ...OPTIONS, registry });
    await new Promise((resolve) => setTimeout(resolve, 10));
    registry.stop(registry.runIds()[0] ?? '', { mode: 'force', who: 'ann' });
    const result = await running;

    expect(result).toMatchObject({ status: 'quarantined', cause: 'cancelled', stepId: 'first' });
    expect(stuck.signals[0]?.aborted).toBe(true);
  });

  it('should close the run with a cancelled outcome that names who stopped it', async () => {
    const registry = new RunRegistry();
    const { emitted, sink } = makeRecorder();
    const stuck = makeMockStuckStep('first');
    const runtime = makeMockWorkflowRuntime({ steps: { first: stuck, second: makeMockStep('second') } });

    const running = runWorkflow(runtime, EVENT, { ...OPTIONS, registry, events: sink });
    await new Promise((resolve) => setTimeout(resolve, 10));
    registry.stop(registry.runIds()[0] ?? '', { mode: 'force', who: 'ann' });
    await running;

    expect(emitted.at(-1)).toEqual({ type: 'run.finished', outcome: 'cancelled', payload: { stoppedBy: 'ann', mode: 'force' } });
  });

  it('should forget the run once it has ended', async () => {
    const registry = new RunRegistry();

    await runWorkflow(makeMockWorkflowRuntime(), EVENT, { ...OPTIONS, registry });

    expect(registry.runIds()).toEqual([]);
  });

  it('should run to the end as before when no stop is requested', async () => {
    const registry = new RunRegistry();

    const result = await runWorkflow(makeMockWorkflowRuntime(), EVENT, { ...OPTIONS, registry });

    expect(result.status).toBe('completed');
  });
});
