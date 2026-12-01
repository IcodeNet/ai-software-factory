# 0055. Typed agent run result

- **Status:** accepted
- **Date:** 2026-10-22

## Context

An agent runner threw for every failure: a missing binary, a timeout and a policy breach all looked the same to the engine, so a failed run lost its work instead of being parked.

## Decision

Runners return `AgentRunResult` (`src/ports/agent-runner.ts`): `ok`, `failed{reason,retryable}`, `timed_out` or `policy_refused`. A `failed` or `timed_out` result ends the ticket as `quarantined` with the work kept. `policy_refused` still throws `PersonaPolicyError`, so a change outside the persona's rules is never pushed. A real bug still throws.

## Consequences

Existing outcomes do not change. Tests that expected a throw for an expected failure now expect a `failed` result.

## Where it lives in code

src/ports/agent-runner.ts, src/adapters/agent/runners.ts, src/gateway/engine.ts, src/workflows/ticket-to-pr.ts
