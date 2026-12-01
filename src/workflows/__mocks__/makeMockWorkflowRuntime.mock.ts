import { vi } from 'vitest';
import type { HookPoint } from '../../ports/hook';
import type { Workflow } from '../../ports/workflow';
import type { EngineStepResult, RuntimeStep, WorkflowRuntime } from '../types';

export const TWO_STEP_WORKFLOW: Workflow = {
  id: 'two-step',
  trigger: { kinds: ['ticket'] },
  steps: [
    { id: 'first', hookPoints: ['beforeTriage'] },
    { id: 'second', hookPoints: [] },
  ],
};

export function makeMockStep(id: string, ...results: EngineStepResult[]): RuntimeStep {
  const run = vi.fn<RuntimeStep['run']>();
  for (const result of results) run.mockResolvedValueOnce(result);
  run.mockResolvedValue({ status: 'done', output: `${id}-output` });
  return { id, run };
}

/** Never settles, and records the abort signal it was given, to exercise the idle timeout. */
export function makeMockStuckStep(id: string): RuntimeStep & { signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  return {
    id,
    signals,
    run: (input) => {
      if (input.signal) signals.push(input.signal);
      return new Promise(() => undefined);
    },
  };
}

/** Takes `ticks * tickMs` in total but sends a heartbeat after every tick. */
export function makeMockSlowStep(id: string, ticks: number, tickMs: number): RuntimeStep {
  return {
    id,
    run: async (input) => {
      for (let tick = 0; tick < ticks; tick++) {
        await new Promise((resolve) => setTimeout(resolve, tickMs));
        input.heartbeat();
      }
      return { status: 'done', output: 'slow-but-alive' };
    },
  };
}

/** Raises one hook point and turns a block into a blocked result. */
export function makeMockHookRaisingStep(id: string, point: HookPoint): RuntimeStep {
  return {
    id,
    run: async (input) => {
      const gate = await input.hook(point);
      return gate.blocked ? { status: 'blocked', reason: gate.reason } : { status: 'done', output: 'ok' };
    },
  };
}

/** Defaults describe a two-step workflow where both steps finish on the first attempt. */
export function makeMockWorkflowRuntime(overrides: Partial<WorkflowRuntime<string>> = {}): WorkflowRuntime<string> {
  return {
    definition: TWO_STEP_WORKFLOW,
    steps: { first: makeMockStep('first'), second: makeMockStep('second') },
    quarantine: vi.fn(async () => 'quarantine/proj-1'),
    cleanup: vi.fn(async () => undefined),
    ...overrides,
  };
}
