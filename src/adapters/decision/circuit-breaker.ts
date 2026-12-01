import { DecisionUnavailableError, type DecisionPort } from '../../ports/decision';
import { throughBreaker, type CircuitBreaker } from '../model/circuit-breaker';

/** While open, the link throws DecisionUnavailableError at once, so `decisionChain` moves to the next link without waiting. */
export function withDecisionBreaker(port: DecisionPort, breaker: CircuitBreaker): DecisionPort {
  return {
    id: port.id,
    decide: (request, signal) =>
      throughBreaker(breaker, {
        call: () => port.decide(request, signal),
        refuse: () => new DecisionUnavailableError(port.id, 'circuit open'),
        isProviderFault: (error) => error instanceof DecisionUnavailableError && signal?.aborted !== true,
      }),
  };
}
