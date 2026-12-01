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
