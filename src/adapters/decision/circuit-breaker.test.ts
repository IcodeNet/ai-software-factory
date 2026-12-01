import { describe, expect, it, vi } from 'vitest';
import { DecisionUnavailableError, decisionChain, type DecisionPort } from '../../ports/decision';
import { makeMockCircuitLogger } from '../model/__mocks__/makeMockCircuitLogger.mock';
import { CircuitBreaker } from '../model/circuit-breaker';
import { createKeywordAdapter } from './keyword';
import { withDecisionBreaker } from './circuit-breaker';

const REQUEST = { task: 'triage', state: { title: 'Fix typo in README' }, questions: {} };

describe('withDecisionBreaker', () => {
  it('should skip the open provider and answer from the next link when the circuit is open', async () => {
    const decide = vi.fn(async () => {
      throw new DecisionUnavailableError('hosted', 'HTTP 503');
    });
    const hosted: DecisionPort = { id: 'hosted', decide };
    const breaker = new CircuitBreaker('decision:hosted', { failureThreshold: 1, cooldownMs: 60_000 }, makeMockCircuitLogger());
    const chain = decisionChain([withDecisionBreaker(hosted, breaker), createKeywordAdapter()]);
    await chain.decide(REQUEST);

    const result = await chain.decide(REQUEST);

    expect(result.provider).toBe('keyword');
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('should not count the failure when the caller aborted the request', async () => {
    const controller = new AbortController();
    controller.abort();
    const hosted: DecisionPort = {
      id: 'hosted',
      decide: async () => {
        throw new DecisionUnavailableError('hosted', 'aborted');
      },
    };
    const breaker = new CircuitBreaker('decision:hosted', { failureThreshold: 1, cooldownMs: 60_000 }, makeMockCircuitLogger());

    await expect(withDecisionBreaker(hosted, breaker).decide(REQUEST, controller.signal)).rejects.toThrow('aborted');
    expect(breaker.current).toBe('closed');
  });
});
