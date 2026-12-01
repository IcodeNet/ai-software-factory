import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import type { ModelPort } from '../ports/model';
import type { RunEventInput } from '../ports/run-event';
import { makeMockPricing } from './__mocks__/makeMockPricing.mock';
import { meterModel } from './meter';
import { CostRecorder } from './recorder';
import { redactPayload } from '../events/redact';
import { withCostSink } from './sink';
import { SqliteRunCostStore } from './sqlite-run-cost-store';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { makeMockStep, makeMockWorkflowRuntime } from '../workflows/__mocks__/makeMockWorkflowRuntime.mock';
import { runWorkflow } from '../workflows/engine';
import type { RuntimeStep } from '../workflows/types';

const FINISHED: RunEventInput = { type: 'run.finished', runId: 'r1', workflow: 'ticket-to-pr', outcome: 'succeeded', timestamp: '2026-10-22T10:00:00.000Z', payload: { kept: true } };

describe('withCostSink', () => {
  it('should add the run cost to run.finished and store it when model calls ran inside the run', async () => {
    const recorder = new CostRecorder(makeMockPricing());
    const store = new SqliteRunCostStore(':memory:');
    const emitted: RunEventInput[] = [];
    const sink = withCostSink({ emit: (event) => emitted.push(event) }, { recorder, store, logger: { warn: vi.fn() } });
    const port: ModelPort = { id: 'm', complete: async () => ({ text: 'ok', provider: 'example-cloud', model: 'example-large', usage: { inputTokens: 500_000, outputTokens: 0 } }) };
    const model = meterModel(port, recorder);

    sink.emit({ type: 'run.started', runId: 'r1', workflow: 'ticket-to-pr' });
    await model.complete('p', { tier: 'low' });
    sink.emit(FINISHED);

    const cost = { status: 'actual', currency: 'XTS', amount: 1, input: 500_000, output: 0, calls: 1, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 };
    expect(emitted[1]).toEqual({ ...FINISHED, payload: { kept: true, cost } });
    expect(store.latest(1)).toEqual([{ runId: 'r1', workflow: 'ticket-to-pr', finishedAt: '2026-10-22T10:00:00.000Z', ...cost }]);
  });

  it('should pass run.finished through unchanged when the run was never started', () => {
    const emitted: RunEventInput[] = [];
    const sink = withCostSink({ emit: (event) => emitted.push(event) }, { recorder: new CostRecorder(makeMockPricing()), store: { record: vi.fn() }, logger: { warn: vi.fn() } });

    sink.emit(FINISHED);

    expect(emitted).toEqual([FINISHED]);
  });

  it('should still emit the event and log when the store fails', () => {
    const warn = vi.fn();
    const emitted: RunEventInput[] = [];
    const recorder = new CostRecorder(makeMockPricing());
    const store = {
      record: () => {
        throw new Error('disk full');
      },
    };
    const sink = withCostSink({ emit: (event) => emitted.push(event) }, { recorder, store, logger: { warn } });

    sink.emit({ type: 'run.started', runId: 'r1', workflow: 'ticket-to-pr' });
    sink.emit(FINISHED);

    expect(emitted).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith({ runId: 'r1', reason: 'disk full' }, 'run cost not stored');
  });
});

describe('withCostSink with the workflow engine', () => {
  it('should put the cost on run.finished when a step calls a metered model', async () => {
    const recorder = new CostRecorder(makeMockPricing());
    const emitted: RunEventInput[] = [];
    const sink = withCostSink({ emit: (event) => emitted.push(event) }, { recorder, store: new SqliteRunCostStore(':memory:'), logger: { warn: vi.fn() } });
    const port: ModelPort = { id: 'm', complete: async () => ({ text: 'ok', provider: 'example-cloud', model: 'example-large', usage: { inputTokens: 1_000_000, outputTokens: 0 } }) };
    const model = meterModel(port, recorder);
    const first: RuntimeStep = {
      id: 'first',
      run: async () => {
        await model.complete('p', { tier: 'low' });
        return { status: 'done', output: 'ok' };
      },
    };

    await runWorkflow(makeMockWorkflowRuntime({ steps: { first, second: makeMockStep('second') } }), makeMockWorkEvent(), { logger: makeMockLogger(), events: sink });

    expect(emitted.at(-1)?.payload).toEqual({ cost: { status: 'actual', currency: 'XTS', amount: 2, input: 1_000_000, output: 0, calls: 1, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 } });
  });
});

describe('cost payload and the run-event redactor', () => {
  it('should survive redaction unchanged when stored in the event log', () => {
    const cost = { status: 'estimated', currency: 'XTS', amount: 0.25, input: 10, output: 2, calls: 1, estimatedCalls: 1, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 };

    expect(redactPayload({ cost })).toEqual({ cost });
  });
});
