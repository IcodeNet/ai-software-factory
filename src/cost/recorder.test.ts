import { describe, expect, it } from 'vitest';
import { makeMockPricing } from './__mocks__/makeMockPricing.mock';
import { CostRecorder, estimateTokens } from './recorder';

async function inRun<T>(recorder: CostRecorder, runId: string, body: () => Promise<T> | T): Promise<T> {
  recorder.bindRun(runId);
  return body();
}

describe('estimateTokens', () => {
  it('should count one token per four characters rounded up when given text', () => {
    expect(estimateTokens('abcdefghi')).toBe(3);
  });
});

describe('CostRecorder', () => {
  it('should report actual cost when the provider reported usage and has a price', async () => {
    const recorder = new CostRecorder(makeMockPricing());

    const cost = await inRun(recorder, 'run-1', () => {
      recorder.record('prompt', { text: 'ok', provider: 'example-cloud', model: 'example-large', usage: { inputTokens: 1_000_000, outputTokens: 500_000 } });
      return recorder.finish('run-1');
    });

    expect(cost).toEqual({ status: 'actual', currency: 'XTS', amount: 6, input: 1_000_000, output: 500_000, calls: 1, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 });
  });

  it('should mark the run estimated and use the char/4 count when the provider reported no usage', async () => {
    const recorder = new CostRecorder(makeMockPricing());

    const cost = await inRun(recorder, 'run-2', () => {
      recorder.record('12345678', { text: '1234', provider: 'example-cloud', model: 'example-large' });
      return recorder.finish('run-2');
    });

    expect(cost).toMatchObject({ status: 'estimated', input: 2, output: 1, estimatedCalls: 1 });
  });

  it('should mark the run unknown and add no amount when the model has no price', async () => {
    const recorder = new CostRecorder(makeMockPricing());

    const cost = await inRun(recorder, 'run-3', () => {
      recorder.record('p', { text: 't', provider: 'unlisted', model: 'm', usage: { inputTokens: 10, outputTokens: 10 } });
      return recorder.finish('run-3');
    });

    expect(cost).toMatchObject({ status: 'unknown', amount: 0, unpricedCalls: 1, calls: 1 });
  });

  it('should keep concurrent runs apart when each awaits its own calls', async () => {
    const recorder = new CostRecorder(makeMockPricing());
    const call = { text: 't', provider: 'example-cloud', model: 'x', usage: { inputTokens: 1, outputTokens: 0 } };
    const runA = inRun(recorder, 'a', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      recorder.record('p', call);
      recorder.record('p', call);
      return recorder.finish('a');
    });
    const runB = inRun(recorder, 'b', async () => {
      recorder.record('p', call);
      return recorder.finish('b');
    });

    const [costA, costB] = await Promise.all([runA, runB]);

    expect(costA?.calls).toBe(2);
    expect(costB?.calls).toBe(1);
  });

  it('should ignore a call when no run is bound', () => {
    const recorder = new CostRecorder(makeMockPricing());

    recorder.record('p', { text: 't', provider: 'example-cloud', model: 'x' });

    expect(recorder.finish('nothing')).toBeUndefined();
  });

  it('should price an agent run from the price list and count it as agent spend when the model is listed', async () => {
    const recorder = new CostRecorder(makeMockPricing());

    const cost = await inRun(recorder, 'agent-1', () => {
      recorder.recordAgent({ runner: 'claude-code', provider: 'example-cloud', model: 'example-large', inputTokens: 400_000, outputTokens: 500_000, cacheTokens: 600_000, reportedUsd: 99 });
      return recorder.finish('agent-1');
    });

    expect(cost).toEqual({ status: 'actual', currency: 'XTS', amount: 6, input: 1_000_000, output: 500_000, calls: 1, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 6, agentCalls: 1, cachedInput: 600_000, agentInput: 1_000_000 });
  });

  it('should use the agent own dollar figure as an estimate when the list is in USD and has no entry', async () => {
    const recorder = new CostRecorder(makeMockPricing({ currency: 'USD' }));

    const cost = await inRun(recorder, 'agent-2', () => {
      recorder.recordAgent({ runner: 'hermes', provider: 'anthropic', model: 'unlisted', inputTokens: 4, outputTokens: 110, cacheTokens: 25_157, reportedUsd: 0.128001 });
      return recorder.finish('agent-2');
    });

    expect(cost).toMatchObject({ status: 'estimated', amount: 0.128001, agentAmount: 0.128001, estimatedCalls: 1, unpricedCalls: 0 });
  });

  it('should leave the agent run unpriced when the list is in another currency and has no entry', async () => {
    const recorder = new CostRecorder(makeMockPricing());

    const cost = await inRun(recorder, 'agent-3', () => {
      recorder.recordAgent({ runner: 'hermes', provider: 'anthropic', model: 'unlisted', inputTokens: 1, outputTokens: 1, cacheTokens: 0, reportedUsd: 0.5 });
      return recorder.finish('agent-3');
    });

    expect(cost).toMatchObject({ status: 'unknown', amount: 0, agentAmount: 0, unpricedCalls: 1, agentCalls: 1 });
  });

  it('should keep agent spend apart from model spend when a run has both', async () => {
    const recorder = new CostRecorder(makeMockPricing());

    const cost = await inRun(recorder, 'mixed', () => {
      recorder.record('p', { text: 't', provider: 'example-cloud', model: 'other', usage: { inputTokens: 1_000_000, outputTokens: 0 } });
      recorder.recordAgent({ runner: 'codex', provider: 'example-cloud', model: 'other', inputTokens: 2_000_000, outputTokens: 0, cacheTokens: 0 });
      return recorder.finish('mixed');
    });

    expect(cost).toMatchObject({ amount: 3, agentAmount: 2, calls: 2, agentCalls: 1 });
  });
});
