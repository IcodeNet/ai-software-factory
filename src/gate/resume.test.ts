import { afterEach, describe, expect, it } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockStep, makeMockWorkflowRuntime } from '../workflows/__mocks__/makeMockWorkflowRuntime.mock';
import type { WorkflowRuntime } from '../workflows/types';
import { makeMockApprover, makeMockGateInput } from './__mocks__/makeMockGateInput.mock';
import { resumeFromGate, tailRuntime } from './resume';
import { SqliteGateStore } from './sqlite-gate-store';

const GATE_ID = 'defect-responder:DEF-1:abcd1234';

const THREE_STEPS: WorkflowRuntime<string> = makeMockWorkflowRuntime({
  definition: { id: 'defect-responder', trigger: { kinds: ['defect'] }, steps: [{ id: 'first', hookPoints: [] }, { id: 'gate', hookPoints: [] }, { id: 'after', hookPoints: [] }] },
  steps: { first: makeMockStep('first'), gate: makeMockStep('gate'), after: makeMockStep('after') },
});

let store: SqliteGateStore | undefined;

async function makeStore(): Promise<SqliteGateStore> {
  store = new SqliteGateStore(':memory:', { now: () => new Date('2026-10-22T09:00:00.000Z') });
  const event = { id: 'DEF-1', kind: 'defect' as const, source: 'generic-json', receivedAt: '2026-10-22T09:00:00.000Z', title: 'Stale prices', body: 'details', links: [], fingerprint: 'f', correlationId: 'DEF-1', hops: 0, revision: 0, redacted: true as const };
  await store.open(makeMockGateInput(), { resume: { workflowId: 'defect-responder', stepId: 'gate', event, previous: { first: 'first-output' } } });
  return store;
}

async function confirm(gates: SqliteGateStore): Promise<void> {
  await gates.decide(GATE_ID, makeMockApprover(), { kind: 'approve', itemId: 'proposal' });
  await gates.confirm(GATE_ID, makeMockApprover());
}

afterEach(() => {
  store?.close();
  store = undefined;
});

describe('tailRuntime', () => {
  it('should keep only the steps after the gate when the gate step is known', () => {
    expect(tailRuntime(THREE_STEPS, 'gate', {})?.definition.steps).toEqual([{ id: 'after', hookPoints: [] }]);
  });

  it('should return undefined when the gate was the last step', () => {
    expect(tailRuntime(THREE_STEPS, 'after', {})).toBeUndefined();
  });
});

describe('resumeFromGate', () => {
  it('should run the steps after the gate with the saved outputs when the gate is confirmed', async () => {
    const gates = await makeStore();
    await confirm(gates);
    const after = makeMockStep('after');

    const outcome = await resumeFromGate(GATE_ID, { store: gates, runtimeFor: () => ({ ...THREE_STEPS, steps: { ...THREE_STEPS.steps, after } }), options: { logger: makeMockLogger() } });

    expect(outcome).toMatchObject({ status: 'resumed', fromStep: 'after', result: { status: 'completed' } });
    expect(after.run).toHaveBeenCalledWith(expect.objectContaining({ previous: expect.objectContaining({ first: 'first-output', gate: expect.objectContaining({ state: 'confirmed', confirmedBy: 'river.lead', acceptedItemIds: ['proposal'] }) }) }));
  });

  it('should not run anything when the gate is still open', async () => {
    const gates = await makeStore();

    const outcome = await resumeFromGate(GATE_ID, { store: gates, runtimeFor: () => THREE_STEPS, options: { logger: makeMockLogger() } });

    expect(outcome).toEqual({ status: 'not_confirmed', gateId: GATE_ID, state: 'open' });
  });

  it('should refuse a second resume when the gate was already resumed', async () => {
    const gates = await makeStore();
    await confirm(gates);
    const deps = { store: gates, runtimeFor: () => THREE_STEPS, options: { logger: makeMockLogger() } };
    await resumeFromGate(GATE_ID, deps);

    expect(await resumeFromGate(GATE_ID, deps)).toEqual({ status: 'already_resumed', gateId: GATE_ID });
  });

  it('should report an unknown workflow when no runtime is built for the stored id', async () => {
    const gates = await makeStore();
    await confirm(gates);

    const outcome = await resumeFromGate(GATE_ID, { store: gates, runtimeFor: () => undefined, options: { logger: makeMockLogger() } });

    expect(outcome).toEqual({ status: 'unknown_workflow', gateId: GATE_ID, workflowId: 'defect-responder' });
  });
});
