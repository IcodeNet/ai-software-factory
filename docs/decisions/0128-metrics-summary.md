# 0128. A read-only metrics summary from data the factory already stores

- **Status:** accepted
- **Date:** 2026-12-03

## Context

The Dashboard's delivered line counts only the newest 50 jobs the page loads (ADR 0123), and cost lives on its own screen. A person, or a head-office status page reading several factories, had no single answer to "over the last month, how much did the factory deliver, how long did it take and what did each change cost?". The data is already stored: the job ledger has each job's state, accept and finish time and result line; the run events have each step's tries and times; the run costs have each run's amount.

## Decision

1. **`GET /metrics/summary?days=N`** (default 30, 1 to 365) on the events router, behind `EVENTS_READ_TOKEN` like `/jobs`. It is read-only and adds no table.
2. **One pure function, `summariseMetrics`** (`src/metrics/summary.ts`), computes every figure; the route only reads the stores. The ledger gains `createdBetween`, the event log `runsTouchedBetween` (every event of each run with an event in the window, at most 100 000).
3. **Delivered means a change a person can take:** a done job whose result line names a pull request or a pushed branch (`deliversChange` in `src/gateway/job-result.ts`, next to the code that writes the line). "No changes were needed" is finished but not delivered.
4. **Tries come from the run events:** the highest `attempt` on a run's step events. Healed share is finished runs that succeeded on a try after the first, over all finished runs.
5. **Cost per delivered change** adds the cost of every run of a delivered job (a run id carries the job's key), then takes the median. Cost is null when tracking is off, when nothing was priced, or when runs were priced in more than one currency.
6. **Null with a reason, never a guess.** Each figure whose source is off or empty is null, and `reasons` says why, keyed by the figure's path. **Autonomy is always null**: the factory opens pull requests but never merges them, so it cannot know which merged without a human change.

## Consequences

- A status page can read one JSON object per factory with one token.
- The window is bounded by retention: `JOB_LEDGER_RETENTION_DAYS` and `EVENTS_RETENTION_DAYS` purge older rows.
- Jobs are counted by when they were accepted, runs by whether they touched the window, and costs by when the run finished, so the three can differ slightly at the window's edges.
- The Dashboard does not show these figures yet; a row of Last 30 days tiles is a follow-up.

## Where it lives in code

- `src/metrics/summary.ts`
- `src/events/http.ts` (`/metrics/summary`), `src/gateway/index.ts` (wiring)
- `src/ledger/job-ledger.ts` (`createdBetween`), `src/events/sqlite-event-log.ts` (`runsTouchedBetween`)
- `src/gateway/job-result.ts` (`deliversChange`), `src/ports/run-event.ts` (`eventIdOf`)
