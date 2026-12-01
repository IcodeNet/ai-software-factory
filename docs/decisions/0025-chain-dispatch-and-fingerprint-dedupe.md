# 0025. Chain dispatch and fingerprint dedupe

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0011 allows one workflow to hand off to another. Chains can loop, and an alert storm can start hundreds of runs. The workflow engine (`src/workflows/engine.ts`) runs one workflow for one event and must not change for this.

## Decision

1. A dispatcher (`dispatch`) sits outside the engine. It checks the event against the neutral schema, claims the fingerprint, routes, runs the workflow through `WorkflowCatalog.run`, then follows the workflow's `Handoff`.
2. **Hop limit.** The chain keeps the smallest `hopLimit` it has seen (default 3). A hand-off past it is refused.
3. **No repeats.** A chain keeps a `visited` list of workflow ids. A hand-off to one already in it is refused as a cycle.
4. **When.** `on_success` needs `completed`. `always` needs a run that started. `on_gate_confirmed` needs `completed`; a paused run records `handoff_deferred` and the gate resume path continues the chain.
5. **Dedupe.** A new table `event_fingerprints` in the existing SQLite file holds each fingerprint, its first event and an expiry. Created with `CREATE TABLE IF NOT EXISTS`, so old files keep opening. Claim and write run in one transaction. A repeat inside `DEDUPE_WINDOW_MINUTES` (default 30) is dropped and counted. Handed-off events get a derived fingerprint, so they dedupe too.
6. The trail holds ids, names and statuses only. Titles and bodies stay out of it and out of logs.

## Consequences

- Workflows stay single-run units; chaining is testable without them.
- One fingerprint means one run per window, even if the second copy carries new detail. A per-source window may be needed later.
- A deferred hand-off depends on the gate resume path calling `dispatch` again. That wiring is not part of this change.

## Where it lives in code

- `src/router/dispatcher.ts`, `src/dedupe/sqlite-dedupe.ts`, `scripts/sample-chain.ts`
