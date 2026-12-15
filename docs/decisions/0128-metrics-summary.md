# 0128. A read-only metrics summary from data the factory already stores

- **Status:** accepted
- **Date:** 2026-12-03

## Context

The Dashboard's delivered line counts only the newest 50 jobs the page loads (ADR 0123), and cost lives on its own screen. A person, or a head-office status page reading several factories, had no single answer to "over the last month, how much did the factory deliver, how long did it take and what did each change cost?". The data is already stored: the job ledger has each job's state, accept and finish time and result line; the run events have each step's tries and times; the run costs have each run's amount.

## Decision

1. **`GET /metrics/summary?days=N`** (default 30, 1 to 365) on the events router, behind `EVENTS_READ_TOKEN` like `/jobs`. It is read-only and adds no table.
2. **One pure function, `summariseMetrics`** (`src/metrics/summary.ts`), computes every figure; the route only reads the stores. The ledger gains `createdBetween` (no payload leaves SQLite; it is read there only for the ticket flag), the event log `runsTouchedBetween` (every event of each run with an event in the window).
3. **One definition of delivered, for the Dashboard and the summary:** a done job whose result line names a pull request or a pushed branch (`isDeliveredJob` in `src/gateway/job-result.ts`, next to the code that writes the line). `GET /jobs` now sends it as `delivered` on each job and the Dashboard's Delivered filter reads that flag. This replaces ADR 0123's rule: "no changes were needed" is finished but no longer delivered, and a held line is never delivered.
4. **Delivered share and cycle time count tickets only:** jobs from the legacy webhook or an event of kind `ticket`. Defects, alerts, changes and signals appear in the state counts (`jobs.finished` against `jobs.finishedTickets`) but not in the share.
5. **Tries come from the run events:** the highest `attempt` on any step event of the run. `repairedShare` is finished runs that succeeded on a try after the first (they needed a repair), over all finished runs.
6. **Cost per delivered change** adds the cost of every run of a delivered ticket (a run id carries the job's key), then takes the median. A key sent again (a ticket resent after a hold) shares its runs, so their costs are added to the one change. Cost is null when tracking is off, when nothing was priced, or when runs were priced in more than one currency.
7. **Coverage, not silence.** The route gets `JOB_LEDGER_RETENTION_DAYS` and `EVENTS_RETENTION_DAYS`. When the window is longer, `coverage` gives the days each source still holds (cost always covers the full window), `partial` is true, and `reasons` says which figures cover fewer days.
8. **A bounded event read keeps the newest.** At most 100 000 events are read, newest first; past that the oldest run in the read (which may lack its start) is left out, `partial` is true, and `attempts`, `heldAtGate` and `cycleTime.stepMedianMinutes` carry a reason.
9. **Null with a reason, never a guess.** Each figure whose source is off or empty is null, and `reasons` says why, keyed by the figure's path. **Autonomy is always null**: the factory opens pull requests but never merges them, so it cannot know which merged without a human change. (Replaced by ADR 0134, which defines autonomy as reaching a pull request with no person stepping in.)

## Consequences

- A status page can read one JSON object per factory with one token.
- The Dashboard's delivered line can be lower than before, because clean "no changes" runs no longer count.
- Jobs are counted by when they were accepted, runs by whether they touched the window, and costs by when the run finished, so the three can differ slightly at the window's edges.
- The Dashboard does not show these figures yet; a row of Last 30 days tiles is a follow-up (built in ADR 0134).

## Where it lives in code

- `src/metrics/summary.ts`
- `src/events/http.ts` (`/metrics/summary`), `src/gateway/index.ts` (wiring)
- `src/ledger/job-ledger.ts` (`createdBetween`), `src/events/sqlite-event-log.ts` (`runsTouchedBetween`)
- `src/gateway/job-result.ts` (`deliversChange`, `isDeliveredJob`), `src/ports/run-event.ts` (`eventIdOf`)
- `src/cost/sqlite-run-cost-store.ts` (`since` takes the clock, so the window and the cost read agree)
- `ui/src/jobs.ts` (`isDelivered` reads the gateway's flag)
