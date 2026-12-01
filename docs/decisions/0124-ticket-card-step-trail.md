# 0124. Ticket card: the steps of the latest run, the try count and the fault, on the Dashboard

- **Status:** accepted
- **Date:** 2026-10-30

## Context

The Dashboard said a ticket was running, done or held, but not where it was. To see which step failed, on which try, and what to do, a person had to open the Monitor and pick the run by hand. The engine already records each step's start, finish or failure with the try number, the most tries allowed and, on failure, the fault (code and one sentence of what to do next) (`src/workflows/engine.ts`).

## Decision

1. `runTrail` (`src/events/run-trail.ts`) folds one run's events into one entry per step: its last state (running, passed, failed, skipped, waiting), its last try and its maximum, plus the fault that stopped the run.
2. `GET /jobs` adds a `trail` to each job: the trail of the newest run whose event id matches the job's key, from the 200 most recent runs. A job with no such run gets none. The ticket text is never added; events carry progress only.
3. The Dashboard shows, under each job's summary: one chip per step coloured by its state, "Try N of M (step)" for the step that may retry, and the fault code with its sentence. A trail of the wrong shape is dropped (`trailOf` in `ui/src/jobs.ts`) and the rest of the job still shows.
4. The fault sentence is shown as text, not in the Fix popup: the popup is built to copy one command, and a fault action is advice, not a command.

## Consequences

- One look at the Dashboard says where a ticket stopped and what to do, without opening the Monitor.
- A job older than the 200 newest runs, or whose events were purged by retention, shows no trail.
- Each `/jobs` call reads up to one run's events per job listed (50 by default). That is a handful of indexed SQLite reads.
- State colours on their soft tint are now tested for 4.5 to 1 contrast in both themes (`src/ui/tokens.test.ts`).

## Where it lives in code

- `src/events/run-trail.ts`, `src/events/http.ts` (`withTrail`)
- `ui/src/jobs.ts` (`trailOf`, `tryText`), `ui/src/dashboard.tsx`, `ui/static/app.css`
- `scripts/ui-check.ts` (CHK-1 shows five passed chips and "Try 1 of N (verify)")
