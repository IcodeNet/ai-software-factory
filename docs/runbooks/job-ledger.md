# Job ledger: recover, inspect and clear jobs

The job ledger keeps every accepted webhook job in the `job_ledger` table of `SQLITE_DB_PATH`. It is off unless `JOB_LEDGER_ENABLED=true`. Design: [ADR 0050](../decisions/0050-durable-job-ledger.md).

## Turn it on

1. Set `JOB_LEDGER_ENABLED=true`. Optionally set `JOB_LEDGER_RETENTION_DAYS` (default 30) and `JOB_LEDGER_PURGE_HOURS` (hours between purges while the gateway runs; default 6, `0` purges at startup only). The same timer also purges run events older than `EVENTS_RETENTION_DAYS` (ADR 0021 amendment), expired delivery ids and risk signals older than `RISK_RETENTION_DAYS`.
2. Restart the gateway.
3. Check: send one test webhook, then run the list query below. It shows one row in `done`, `failed` or `quarantined`.

## What happens at startup

- Rows left `queued` never started. They are queued again.
- Rows left `running` were cut off. They get one more try.
- A row cut off a second time is set to `quarantined` and is not run again.
- Each one is logged at `warn` with `jobId`, `ticketId`, `source` and `leftIn`. Look for `job found unfinished at startup` and `job interrupted twice`.

## List unfinished or stuck jobs

`better-sqlite3` is installed, so no `sqlite3` CLI is needed:

```sh
node -e "const D=require('better-sqlite3');console.table(new D(process.argv[1],{readonly:true}).prepare(\"select id,job_key,source,state,attempts,recoveries,updated_at,last_error from job_ledger where state in ('queued','running','quarantined') order by created_at\").all())" ./data/factory-memory.db
```

`summary` and `last_error` are masked before they are written. `payload` is masked too.

## Retry a quarantined job

1. Read the row's `last_error` and check the `quarantine/<ticket>` branch, as in [quarantined-branch-triage.md](quarantined-branch-triage.md).
2. Stop the gateway.
3. Set the row back to `queued`, and reset `recoveries` so it gets its one retry:

   ```sh
   node -e "const D=require('better-sqlite3');console.log(new D(process.argv[1]).prepare(\"update job_ledger set state='queued', recoveries=0 where id=? and state='quarantined'\").run(process.argv[2]).changes)" ./data/factory-memory.db job-<id>
   ```

   Check: it prints `1`.
4. Start the gateway. The job runs once at startup.

## Drop a job for good

Set its state to `failed` with the same command, using `state='failed'`. Finished rows are purged after `JOB_LEDGER_RETENTION_DAYS`.

## Not verified

- A crash-and-restart run against a real container has not been done. The recovery path is covered by unit tests only.
- These commands on Azure Files (`SQLITE_JOURNAL_MODE=DELETE`) have not been run.
