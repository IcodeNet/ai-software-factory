# 0119. Pause and resume the job queue

- **Status:** accepted
- **Date:** 2026-10-28

## Context

A person could stop one run (ADR 0088), but had no way to hold all new work, for example during a repo freeze or a model outage, without stopping the gateway. Stopping the gateway also stops webhooks being accepted.

## Decision

- `POST /control/queue/pause` and `POST /control/queue/resume`, with the gate token and the approver header, like the stop route. Mounted only when `GATE_APPROVE_TOKEN` is set.
- While paused, the queue still accepts and records jobs (the job ledger keeps them), but starts none. The job already running finishes. The first person who paused is kept until resume.
- The pause lives in memory: a restart starts unpaused, and recovered jobs then run.
- `GET /jobs` gains `pausedBy` (a handle or `null`). The Dashboard shows "The queue is paused by X. N tickets are waiting; none starts until it is resumed." with the shell line to resume as its Fix. The sidebar shows "Queue: N waiting, M running" or "Queue: paused by X". The page holds no gate token, so it has no pause button.

## Proved by running it

- `job-queue.test.ts`: accepts while paused and starts nothing until resume; a pause during a job lets it finish and holds the next; the first pauser is kept.
- `stop-router.test.ts`: pause and resume, `401` with a wrong token, no route without a queue. `http.test.ts`: `/jobs` names who paused.
- `ui:check` against the real gateway: pause over HTTP, the banner and the sidebar badge read "paused by ui-check"; resume, and both clear. 33 of 33 checks passed.
