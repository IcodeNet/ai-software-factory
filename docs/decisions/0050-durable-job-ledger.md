# 0050. Durable job ledger before the 202 reply

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The webhook routes reply `202`, then queue the job in memory. Jira retries only on 408, 409, 425, 429, 5xx or a timeout (its retry-policy section, linked in ADR 0023). So once the gateway has sent `202`, Jira will not send that job again. A restart or a crash then loses every queued ticket and the one that was running, and nothing records the loss.

## Decision

1. `JOB_LEDGER_ENABLED=true` turns on a `job_ledger` table in the gateway's SQLite file (`src/ledger/job-ledger.ts`). Each row holds: id, job key, source, redacted summary, redacted payload, state (`queued`, `running`, `done`, `failed`, `quarantined`), attempts, recoveries, last error (redacted) and timestamps.
2. `JobQueue.enqueue` writes the row before it returns `accepted`, so the route sends `202` only for a job that is on disk. If the write fails, `enqueue` returns `closed` and the route answers `503`, so the sender retries.
3. Before a job runs, the queue claims it with one conditional update (`queued` to `running`). A row that is not `queued` is skipped, so no row runs twice.
4. `JobQueue.recover` runs once at startup. Every row left `queued` or `running` is logged at `warn` (id, source, state, summary) and queued again. A row cut off while `running` gets one more try. If it is cut off again, it is parked as `quarantined` for a human and not tried a third time.
5. The schema is additive. Columns added later are listed in code and added with `ALTER TABLE` when an older file lacks them, so no migration step is needed.
6. Finished rows older than `JOB_LEDGER_RETENTION_DAYS` (default 30) are purged at startup. Unfinished rows are never purged.

## Consequences

- With the setting unset, the queue behaves as before and its old tests pass unchanged.
- A recovered event job has no vendor `raw` payload. It runs from the neutral, redacted fields. A recovered work item runs from its redacted title and description, so a secret in the ticket is masked in the rerun.
- A job that was running at the crash may already have pushed a branch. Its one retry runs the same steps again.
- Wiring is a parent change in `src/gateway/index.ts` and `edges.ts`. See [job-ledger.md](../runbooks/job-ledger.md).

## Where it lives in code

- `src/ledger/job-ledger.ts`, `src/ledger/wire.ts`, `src/gateway/job-queue.ts`

## Amendment (2026-12-16): the purge also runs on a timer

Point 6 purged only at startup, so a gateway that ran for weeks without a restart kept finished rows (and steering notes, ADR 0134) well past `JOB_LEDGER_RETENTION_DAYS`. Now:

1. **When.** The same purge runs at startup and then every `JOB_LEDGER_PURGE_HOURS` hours (default `6`, up to `168`, one week). `0` keeps the old startup-only behaviour.
2. **How.** One `setInterval` in `wireIntakeDurability` (`src/ledger/wire.ts`). It is `unref`'d, so it never keeps the process alive on its own, and `close()` clears it before the database closes, so a graceful shutdown (SIGTERM or SIGINT) stops it. A tick that throws (for example a locked database) is logged at `warn` as "timed ledger purge failed" with the error message and never thrown; the next tick tries again.
3. **Why on by default.** The repo's rule is that a new ops setting defaults to off unless the old behaviour is unchanged. The timer removes only rows the stated retention already promises to remove, and the next restart would remove them anyway, so what is kept matches what `JOB_LEDGER_RETENTION_DAYS` says. The purge is two indexed `DELETE` statements, cheap every few hours.
4. **Still startup only.** Expired delivery ids (ADR 0051) and run events (ADR 0021) are not on this timer. (Changed by the note below.)

Code: `purgeLedger` and the timer in `src/ledger/wire.ts`; `JOB_LEDGER_PURGE_HOURS` in `src/config/env.ts` and `src/cli/settings-meta.ts`. Tests: `src/ledger/wire.test.ts` (fake timers), `src/config/env.test.ts`.

### Note (2026-12-16): run events and delivery ids join the timer

Point 4 of the amendment no longer holds. `JOB_LEDGER_PURGE_HOURS` now also sets how often run events (ADR 0021 amendment) and expired delivery ids (ADR 0051) are purged; no new setting was added, and `0` still means startup only for all three. The timer code moved into one helper, `startPurgeTimer` (`src/lib/purge-timer.ts`), used by `wireIntakeDurability` and `wireIntakeExtras`; each store has its own timer, so a failure in one is logged ("timed ledger purge failed", "timed delivery id purge failed", "timed run event purge failed") and never stops the others.

A delivery-id purge deletes only rows whose `expires_at_ms` has passed (`purgeExpired` in `src/ledger/delivery-ids.ts`). An id still inside `DELIVERY_ID_TTL_MINUTES` is kept, so a replayed webhook inside its window is still answered `200 duplicate` (or `409 conflict`) and does not run again. A test in `src/ledger/wire.test.ts` remembers one id, remembers a second five hours later, and checks that the tick after the first expires deletes only the first.

Risk signals (ADR 0040) joined the same timer later: `startSignalPurge` in `src/risk/signal-store.ts`, wired in `wireEdges` and stopped by its `close()` before the store closes, purges by `RISK_RETENTION_DAYS` and logs "timed risk signal purge failed" on a failed tick.

