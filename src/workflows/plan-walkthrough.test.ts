import { afterEach, describe, expect, it } from 'vitest';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { agentCalls, makeMockPlanDeps, MOCK_PLAN_JSON } from './__mocks__/makeMockPlanDeps.mock';
import { walkPlanGate } from './plan-walkthrough';

let gates: SqliteGateStore | undefined;

afterEach(() => {
  gates?.close();
  gates = undefined;
});

describe('walkPlanGate', () => {
  it('should plan, pause, approve and open a pull request when the plan is approved', async () => {
    gates = new SqliteGateStore(':memory:');
    const deps = makeMockPlanDeps([MOCK_PLAN_JSON]);

    const walk = await walkPlanGate(makeMockWorkItem(), { pipeline: deps, gates }, false);

    expect([walk.outcome.status, walk.steps.length, agentCalls(deps, 'plan').length, agentCalls(deps, 'implement').length]).toEqual(['pr_created', 3, 1, 1]);
  });

  it('should plan again after a reject with a reason, then approve the new plan and open a pull request', async () => {
    gates = new SqliteGateStore(':memory:');
    const deps = makeMockPlanDeps([MOCK_PLAN_JSON, MOCK_PLAN_JSON]);

    const walk = await walkPlanGate(makeMockWorkItem(), { pipeline: deps, gates }, true);

    expect([walk.outcome.status, walk.steps.length, agentCalls(deps, 'plan').length, agentCalls(deps, 'implement').length]).toEqual(['pr_created', 5, 2, 1]);
  });
});
