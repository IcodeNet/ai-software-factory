# 0095. The job ledger says what a ticket produced

- **Status:** accepted
- **Date:** 2026-10-26

## Context

Two problems were found by reading the live database.

1. A ticket the factory held showed as DONE. A webhook or `/sources` ticket returns a dispatch outcome with a `results` list, and the ledger only looked at a top-level status.
2. The ledger kept no outcome. A person could not see which branch or pull request a ticket produced.

## Decision

- A run that is quarantined or blocked, anywhere in `results`, makes the job `quarantined`.
- `job_ledger.result` (new, added on open to an older file) holds one masked line, at most 500 characters:
  - `pull request <url>`
  - `branch <name> pushed (no pull request provider)`
  - `no changes were needed`
  - `held (<fault code>): <first line of the reason>; kept on <branch>`
- `GET /jobs` returns it and the Dashboard shows it under the summary.
- The column is declared in the redaction coverage test, so a new text column can not skip masking.

## Proved by running it

- A delivered ticket read `branch ai-factory/... pushed`. A held one read `held (REVIEW_REJECTED): ... kept on quarantine/...`.

## Not covered

- Tickets recorded before this change have no result line.
- There is no filter for delivered work yet.
