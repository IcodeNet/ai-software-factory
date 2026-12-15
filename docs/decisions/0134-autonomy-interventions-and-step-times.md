# 0134. Autonomy, interventions, step times and the costliest runs

- **Status:** accepted
- **Date:** 2026-12-15

## Context

A factory dashboard (Warp's is the model) answers three questions for a head of engineering: how often work reaches a pull request with no person stepping in, where time goes, and what a delivered change costs. `GET /metrics/summary` (ADR 0128) already has delivered share, cycle time, a median per step and the median cost per delivered change, but autonomy was always null and nothing was shown in the console. This is build plan step 6, part 2 (measurement).

## Decision

1. **Same route, more figures.** `GET /metrics/summary?days=N` gains `autonomy`, `interventions`, `cycleTime.steps` and `cost.mostExpensive`. A sibling route would read the same three stores over the same window and repeat the coverage and partial rules, so one route keeps one definition of the window. Nothing is stored; the gate store gains one read query (`answeredBetween`) and no index (the audit table holds one row per decision, so a count over it is small).
2. **The window** is ADR 0128's: the last N days (default 30) up to the request time. Jobs are counted by when the gateway accepted them, runs by whether they had an event in the window, gate decisions and costs by when they happened.
3. **Human involvement** means any of: a person answered a gate for the work (a `gate.waiting` event on any of the job's runs), the work was carried on with `factory resume` (a ledger row with source `factory-resume`), or the same job key was sent again (more than one ledger row in the window for the key; counted as `interventions.resends`). A resend is counted as involvement even when a tracker sent it again by itself, because the factory cannot tell the two apart. A steering note also counts as involvement, but notes live only in memory for the live run and are not stored, so they cannot be seen; `interventions.steers` is always null with a reason, and autonomy can read slightly high because of it.
4. **Autonomy** (`autonomy.rate`) = hands-off tickets / finished tickets, counted once per job key. A key's outcome is its newest ledger row in the window; it is finished when that row is done, failed or quarantined. It is hands-off when it is the key's only row, that row is not a resume, it is delivered (done with a pull request or pushed branch, ADR 0128's rule), and no run of the key waited at a gate. Defects, alerts, changes and signals are left out, as in the delivered share. This replaces ADR 0128 point 9: autonomy now means "reached a pull request with no person", not "merged with no human code change", which still needs merge data from the code host.
5. **Interventions by kind:** `gateDecisions` = gates a person decided, confirmed or rejected in the window (distinct gate ids with an audit entry not written by `system`; an expiry does not count); `resumes` = ledger rows from `factory resume` accepted in the window; `resends` = ledger rows in the window that repeat a job key already seen in it, not counting resumes; `quarantines` = jobs accepted in the window that ended quarantined (a person must look at each); `steers` = null (point 3). These are times work needed a person, not all of them actions a person took: a quarantine is the factory stopping, and a resend may come from the tracker.
6. **Time per step:** `cycleTime.steps` is a list with one row per workflow and step (`workflow`, `step`), because two workflows can use the same step name (`triage` is in both the ticket and the defect workflow) for different work. Each row has `medianMinutes`, `p90Minutes` (nearest rank: nine in ten runs took at most this) and `runs`, from each run's first `step.started` to its last `step.finished` or `step.failed`. `stepMedianMinutes` stays for older readers, keyed by step name across workflows. **What cannot be timed:** time queued before a run starts, time waiting at a gate (the step's end is in a later run, so the step is left out of that run), and the pull request's review and merge on the code host. Review has no step of its own; it runs inside verify.
7. **Cost:** `medianPerDeliveredChange` is unchanged (ADR 0128 point 6). `mostExpensive` lists the 5 costliest runs finished in the window, each with its run id, job key (`ticket`), the work's title from the ledger (null once the job is purged or the ledger is off), amount in the summary's currency, and the pull request link when the job's result line names one.
8. **The console shows it.** A "Last 30 days" panel on the Dashboard, below "Waiting on you", has four tiles (delivered hands-off, times work needed a person with each kind named, typical cost per delivered change, typical time to finish a ticket), a time-per-step table with a plain label per workflow step (an unknown step shows as `Step "<id>"`) that says which stages are not timed, and the most expensive runs. When `partial` is true, one line above the tiles says "These figures are partial:" and gives every reason from `partialBecause` (retention shorter than the window, or the event read cut short, each saying that earlier gate waits are missed and the hands-off share may read high), even when the figures themselves are shown. A figure that is null shows a dash and "Not known:" with the reason. It reads `/api/monitor/metrics/summary?days=30` through the monitor relay when the page opens and on Refresh, not every 10 seconds, because the summary reads up to 100 000 events.

## Consequences

- A head office reads autonomy, interventions, step times and the costliest runs from the same JSON with the same token.
- `autonomy` changes from always `null` to an object (or null when the job ledger is off). A reader that tested for null now gets figures.
- Only rows accepted in the window are read: a ticket first sent before the window and resent inside it has one row in the window, so it can read as hands-off.
- Steering is invisible until notes are stored; storing them would be a new table and is not part of this change.

### Known limits

- A ticket whose ledger row was replaced by a newer row for the same key (for example, sent again after a gateway restart) is not hands-off, even if no person did anything.
- A most-expensive run's title and link come from the key's newest row in the window, so the link can be a later run's pull request.
- A gate decision by an approver whose handle is literally `system` is not counted, because expiries are written as `system`.

## Where it lives in code

- `src/metrics/summary.ts`: `autonomyOf`, `p90`, `stepTimes`, `stepMedians`, `resendsOf`, `costlyRuns`, `STEERS_REASON`.
- `src/gate/sqlite-gate-store.ts`: `answeredBetween`; `src/events/http.ts` (`MetricsSources.gates`), `src/gateway/index.ts` and `src/gateway/edges.ts` (wiring).
- `src/ui/server.ts`: the `/metrics/summary` relay in `monitorRouter`.
- `ui/src/metrics.ts`, `ui/src/metrics-panel.tsx`, `ui/src/dashboard.tsx`, `ui/static/app.css`: the panel.
- Tests: `src/metrics/summary.test.ts`, `src/gate/sqlite-gate-store.test.ts`, `src/events/http.test.ts`, `src/ui/server.test.ts`, `ui/src/metrics.test.ts`, `ui/src/metrics-panel.test.tsx`; browser check in `scripts/ui-check.ts`.
