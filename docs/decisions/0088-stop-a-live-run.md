# 0088. A person can stop a live run

- **Status:** accepted
- **Date:** 2026-10-25

## Context

Once a ticket starts, nothing can end it early. A wrong ticket, a runaway agent or a bad branch means waiting for the time limits, or killing the whole gateway, which also kills every other run and loses their state.

## Decision

- `POST /control/runs/:id/stop` with body `{"mode":"drain"}` or `{"mode":"force"}`. Any other body is refused.
- The route uses the gate token (`GATE_APPROVE_TOKEN`) and the `x-gate-approver` handle, the same as the review routes. The read token can not stop a run. With no gate token the route does not exist.
- **drain:** the step that is running finishes. The run then stops before its next step or attempt.
- **force:** the step that is running is abandoned at once. Its signal is aborted, so an agent child process is killed, and its late result is ignored (the same rule as an idle timeout).
- A second request does not replace the first. A `force` after a `drain` upgrades it, and the first person stays on record.
- A stopped run takes the normal quarantine path: the work so far is committed to the quarantine branch and nothing is deleted. The fault code is `RUN_CANCELLED` (retry: after a person). `factory resume` works on that branch.
- The closing event is `run.finished` with outcome `cancelled` and a payload naming who stopped it and how. The gateway also logs the request at `warn` level.
- Live runs are kept in memory (`RunRegistry`). A run that has ended, or one lost in a restart, answers 404.

## Consequences

- A stop is not an undo. With `force`, the agent may have written half a change. That half change is kept on the quarantine branch for a person to read.
- A job that is still waiting in the queue has no run yet, so it can not be stopped by this route.
- The handle is asserted, not proven, as for the review routes.
- A run that is paused at a gate is not live, so it can not be stopped here.
- Not covered: stopping a scan, and a stop that survives a restart.
