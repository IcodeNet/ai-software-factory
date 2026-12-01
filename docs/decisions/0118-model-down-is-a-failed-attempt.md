# 0118. A model that is down is a failed attempt, not a crash

- **Status:** accepted
- **Date:** 2026-10-28

## Context

A drill for "the model provider is down during a defect" found that the defect responder's diagnose step and the risk-capture score step let the model's error escape. The workflow engine rethrows a step that throws (`engine.test.ts` "should run cleanup and rethrow when a step throws"). The run then skipped its retry and its hold. The job queue still marked the ledger row `failed` with the reason, so the job was recorded, but the run never reached the state a person acts on.

## Decision

Both steps catch the model error and return a failed attempt, with the reason masked by the event redactor ("model call failed: ..."). The engine's normal attempt cap applies (2 for both steps), and the run is then held (`quarantined`) for a person. No notice is sent while the model is down.

Other model calls already did this: the ticket pipeline's agent runner and review return results, and the chaos suite (`src/chaos/model-chaos.test.ts`) covers the model client's own error messages.

## Proved by running it

- `defect-responder.test.ts`: with a model that always throws, the run is `quarantined`, the model was called twice, and no notice was sent.
- `risk-capture.test.ts`: after the signal gate is confirmed, a model that always throws leaves the run `quarantined` at `score` after two calls.
- Mutation check: with the risk-capture change undone, its drill fails. The defect drill failed before its fix was written.
