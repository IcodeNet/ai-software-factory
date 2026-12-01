# 0060. Circuit breaker for decision and model providers

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Each decision and model provider has a timeout (`DECISION_TIMEOUT_MS`, `MODEL_<TIER>_TIMEOUT_MS`). When a hosted provider is down, every call waits for the full timeout before the chain falls back. A ticket makes three or more decision calls, so every ticket pays that wait while the outage lasts. Nothing in the logs says the fallback has become the normal path.

## Decision

- A `CircuitBreaker` (a switch that stops calling a failing service for a while) wraps each link the registry builds. One breaker per decision provider, and one per model tier and provider.
- After `CIRCUIT_FAILURE_THRESHOLD` failures in a row the circuit opens. While open, the link throws its normal "unavailable" error at once, so the existing `decisionChain` and `modelChain` move on with no change.
- After `CIRCUIT_COOLDOWN_SECONDS` the circuit is half-open: one probe call goes through. Success closes it. Failure opens it again for a fresh cooldown.
- Only provider faults count: `DecisionUnavailableError` and `ModelUnavailableError`. A bug, or a call the caller aborted, leaves the count alone.
- The `keyword` adapter never gets a breaker. It closes every decision chain and must always answer.
- State is in memory, per process. It resets on restart. Each replica keeps its own.
- Every state change is logged once: provider label, from, to, failure count, cooldown. Request and response content is never logged.
- `CIRCUIT_FAILURE_THRESHOLD=0` (the default) builds no breaker, so links are exactly as before.

## Consequences

- During an outage, calls skip the failing provider at once instead of waiting for its timeout.
- A single-link chain with an open breaker fails fast; callers already handle that error (triage skips, review rejects, classification goes to the high tier).
- The cooldown is fixed, not doubling. That is simpler to reason about; revisit if probes are noisy.
- Replicas do not share state, so each one finds an outage on its own.

## Where it lives in code

- `src/adapters/model/circuit-breaker.ts`, `src/adapters/decision/circuit-breaker.ts`
- `src/adapters/registry.ts` (`breakerFor`, `buildModels`, `buildDecision`)
- `src/config/env.ts` (`CIRCUIT_FAILURE_THRESHOLD`, `CIRCUIT_COOLDOWN_SECONDS`)
