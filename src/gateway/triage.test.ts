import { describe, expect, it } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { createKeywordAdapter } from '../adapters/decision/keyword';
import { DecisionUnavailableError, type DecisionPort } from '../ports/decision';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { triageWorkItem } from './triage';

const THRESHOLDS = { needsCode: 0.65, minConfidence: 0.5 };

function answering(answers: Record<string, { probability?: number; choice?: string; probabilities?: Record<string, number> }>): DecisionPort {
  return { id: 'stub', decide: async () => ({ provider: 'stub', answers }) };
}

const unavailable: DecisionPort = {
  id: 'down',
  decide: async () => {
    throw new DecisionUnavailableError('down', 'HTTP 503');
  },
};

describe('triageWorkItem', () => {
  it('should skip when the keyword adapter sees an administrative request', async () => {
    const result = await triageWorkItem(makeMockWorkItem({ title: 'Access request for the VPN', description: 'Please grant access', acceptanceCriteria: '' }), createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(result).toEqual({ needsCode: false, routing: 'skip', confidence: 1, provider: 'keyword', needsHuman: false });
  });

  it('should route to the low tier when the keyword adapter sees a small documentation fix', async () => {
    const result = await triageWorkItem(makeMockWorkItem({ title: 'Fix typo in README', description: 'Spelling of "recieve"', acceptanceCriteria: '' }), createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(result.routing).toBe('low');
  });

  it('should route to the high tier when the keyword adapter sees concurrency', async () => {
    const result = await triageWorkItem(makeMockWorkItem({ title: 'Fix race condition in session refresh', description: 'Two async refreshes overwrite state', acceptanceCriteria: '' }), createKeywordAdapter(), THRESHOLDS, makeMockLogger());

    expect(result.routing).toBe('high');
  });

  it('should use the provider routing when the provider is confident', async () => {
    const decision = answering({ needs_code: { probability: 0.9 }, routing: { choice: 'low', probabilities: { low: 0.92, high: 0.05, skip: 0.03 } } });

    const result = await triageWorkItem(makeMockWorkItem(), decision, THRESHOLDS, makeMockLogger());

    expect(result).toEqual({ needsCode: true, routing: 'low', confidence: 0.92, provider: 'stub', needsHuman: false });
  });

  it('should flag the ticket for a human when the top choice probability is low', async () => {
    const decision = answering({ needs_code: { probability: 0.9 }, routing: { choice: 'high', probabilities: { low: 0.35, high: 0.4, skip: 0.25 } } });

    const result = await triageWorkItem(makeMockWorkItem(), decision, THRESHOLDS, makeMockLogger());

    expect(result.needsHuman).toBe(true);
  });

  it('should skip when the provider scores needs_code below the threshold', async () => {
    const result = await triageWorkItem(makeMockWorkItem(), answering({ needs_code: { probability: 0.2 }, routing: { choice: 'low' } }), THRESHOLDS, makeMockLogger());

    expect(result.routing).toBe('skip');
  });

  it('should skip and ask for a human when no provider can answer', async () => {
    const result = await triageWorkItem(makeMockWorkItem(), unavailable, THRESHOLDS, makeMockLogger());

    expect(result).toEqual({ needsCode: false, routing: 'skip', confidence: 0, provider: 'none', needsHuman: true });
  });
});
