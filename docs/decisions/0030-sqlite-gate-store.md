# 0030. Gates and their audit log in the shared SQLite file

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0013 asks for saved gates and an append-only audit log, but leaves the store open. The gateway already keeps lessons and run events in one SQLite file (`SQLITE_DB_PATH`). A second database would mean a second backup, a second volume and a second failure mode.

## Decision

`SqliteGateStore` (`src/gate/sqlite-gate-store.ts`) adds three tables to the same file: `gates`, `gate_items` and `gate_audit`. The schema uses `CREATE ... IF NOT EXISTS`. Later changes only add tables or nullable columns, as ADR 0021 does for run events, so older files open with no migration step. Two SQLite triggers abort any `UPDATE` or `DELETE` on `gate_audit`. Every write that changes a gate and adds an audit row runs in one transaction. Payloads, reasons and resume points are redacted before they are written, and item hashes are of the redacted payload. Expiry is checked on every read and decision, not only by a sweep, so an overdue gate can never be acted on.

## Consequences

- One file to back up and restore (see the SQLite runbook).
- The triggers stop mistakes and casual edits. They do not stop someone with file access from dropping the table. Use `scripts/audit-export.ts` to copy the log somewhere admins cannot edit when tamper evidence matters.
- The audit log has no retention limit yet.
- With several replicas the file must be shared, as for run events.

## Where it lives in code

- `src/gate/sqlite-gate-store.ts`, `src/gate/redact.ts`, `src/gate/canonical.ts`, `src/gate/audit-export.ts`
- `scripts/audit-export.ts`
