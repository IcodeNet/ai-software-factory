# 0031. Resume after a gate by running the remaining steps

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The engine (ADR 0019) returns at once when a step answers `paused`, and keeps no state across a restart. A confirmed gate must start the run again at the next step. The engine always starts at the first step of a definition, and this change could not edit it.

## Decision

When a step opens a gate it saves a *resume point*: workflow id, step id, the redacted event and the outputs of the earlier steps. `resumeFromGate` (`src/gate/resume.ts`) loads it, builds a fresh runtime for the workflow, and runs a *tail runtime* through the normal `runWorkflow`. The tail is the same definition with only the steps after the gate. Each step is wrapped so its `previous` holds the saved outputs plus the confirmed gate. The resume is claimed in the database (`resumed_at`) before any step runs, so it happens once. Workflows that use gates must read earlier results only from `previous`, not from closure state, so a fresh runtime can carry on.

## Consequences

- No engine change. Retries, quarantine, hooks and run events all apply to the resumed part.
- The resumed run gets a new run id in the event stream, and the trigger is checked again against the stored event.
- A step before the gate is never run twice. A crash after the claim but before the tail finishes leaves the gate marked resumed; a human must send the event again.
- An engine-level `startAt` option would be simpler. If the engine gains one, `tailRuntime` can be replaced by it.

## Where it lives in code

- `src/gate/resume.ts`, `src/workflows/defect-responder.ts` (`defectResponderFactory`)
