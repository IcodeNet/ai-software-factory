# 0062. The run_costs table is additive and self-migrating

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The gateway shares one SQLite file across stores (lessons, run events, gates, risk signals). A new table must open safely on any existing file, including one written by an older or newer build, with no separate migration step.

## Decision

- `run_costs` starts with three columns: `run_id` (primary key), `workflow`, `finished_at`. Every other column is listed in `COLUMNS` and added with `ALTER TABLE ... ADD COLUMN` when `pragma_table_info` shows it is missing. All added columns are nullable.
- Nothing is ever renamed or dropped. A reader maps a null column to a neutral value (`unknown`, `0`, empty currency).
- The store touches only its own table and index, so other stores in the same file are unaffected.
- The report opens the file read-only and returns no rows when the table does not exist yet.

## Consequences

- Rolling back to an older build is safe: it ignores the extra table.
- A column can never change type in place. A new meaning needs a new column.

## Where it lives in code

- `src/cost/sqlite-run-cost-store.ts`
