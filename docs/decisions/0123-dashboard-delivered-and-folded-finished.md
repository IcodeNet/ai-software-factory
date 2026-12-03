# 0123. Dashboard: a Delivered filter, finished tickets folded, and a result line for every ticket

- **Status:** accepted
- **Date:** 2026-10-30

## Context

The Dashboard table listed every job, finished or not, so the work still waiting or running got lost under old rows. There was no way to see only what the factory delivered (ADR 0095 added the result line, but no filter). A ticket sent to the legacy route also showed no result line at all: that route calls the ticket pipeline directly, which returns its own outcome (`branch_pushed`, `pr_created`, `no_changes`, `quarantined` with `branch`), while the result reader understood only the dispatch shape (`completed` with `outputs.dispatch`, and `preserved` for the kept branch).

## Decision

1. `resultOf` (`src/gateway/job-result.ts`) also reads a bare ticket outcome, so every route stores a result line: the pull request, the pushed branch, "no changes were needed", or the held reason with its kept branch.
2. The Dashboard folds finished jobs (done, failed, needs a person) by default and offers "Show finished (N)". Picking a state tile shows that state's rows as before.
3. A "Delivered" button shows only finished jobs that left a result a person can use: state done with a result line that is not a hold. A line beside it says "N of M finished tickets delivered", over the rows the page holds.
4. The logic lives in pure functions in `ui/src/jobs.ts` (`isDelivered`, `visibleJobs`, `deliveredLine`); the page only renders them.

## Consequences

- ADR 0128 replaces the Delivered rule in point 3: the gateway marks a job delivered only when it is done with a pull request or a pushed branch, so a clean "no changes" no longer counts.
- The table shows live work first; nothing is hidden for good, and the count of folded rows is always shown.
- "Delivered" and its line count only the rows the page fetched (the newest 50 by default), not the whole ledger. A full count would need a ledger query.
- One factory serves one repository (`REPO_PATH`), so the per-repo line is one line.

## Where it lives in code

- `src/gateway/job-result.ts`
- `ui/src/jobs.ts`, `ui/src/dashboard.tsx`, `ui/static/app.css`
- `scripts/ui-check.ts` (folded rows, Show finished, Delivered with CHK-1's pushed branch)
