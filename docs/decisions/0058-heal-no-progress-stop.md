# 0058. Stop repair when it makes no progress

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The repair loop ran to `MAX_ATTEMPTS` even when every attempt failed the same way.

## Decision

The engine hashes a normalised form of each verify failure. Two in a row with the same hash stop repair and quarantine with reason `no progress: …`. `HEAL_STOP_ON_NO_PROGRESS` defaults to `false`: forcing it on failed 5 existing tests, so it stays opt-in until those tests are reviewed.

## Consequences

Off by default, so the loop is unchanged until a person turns it on.

## Where it lives in code

src/gateway/engine.ts, src/config/env.ts
