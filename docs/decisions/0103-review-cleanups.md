# 0103. Cleanups from the architecture and simplicity review

- **Status:** accepted
- **Date:** 2026-10-28

## Context

Two read-only reviews (one on module layering, one on code simplicity) listed findings with file and line. Each was checked against the code before any change. This record covers the small, safe ones. The larger moves (the retry loop out of `src/gateway`, settings code out of `src/cli`, one wiring root) are listed as open work, not done here.

## Decision

- **One secret check.** Secrets were compared in four ways. Two compared lengths first (`src/gateway/webhook.ts` and the risk scan route), so the time taken could reveal the secret's length. All callers now use `secretsMatch` in `src/lib/secret-compare.ts`, which hashes both sides first.
- **The scan route has its own file and tests.** `POST /risk/scans` moved from inside `wireEdges` to `src/gateway/scan-router.ts`, the same shape as the stop route. It had no test of its token check before.
- **The right size in a "too large" message.** The local UI said "larger than 4 KB" for every too-big body, but the ticket route allows 200 KB. `bodyErrorMessage` names the limit of the route that refused.
- **No import cycle.** `StopCause` now lives in `src/fault/taxonomy.ts`, so the fault and workflow modules no longer import each other.
- **`WorkItem` is a port type.** It moved from `src/gateway/triage.ts` to `src/ports/work-item.ts`, so the ledger, templates and workflows no longer import a gateway file just for the type.
- **Shared helpers instead of copies.** `tableExists` (three copies), `minimalEnv` (two), `redactChange` (two) and `contextEnv` (eight calls with the same three arguments).
- **Two unused options removed** from the defect responder (`notifyChannel`, `retrievalLimit`). `gateUrlFor` stays: a sample sets it.

## Proved by running it

- Full suite, type checks and `npm run lint` pass.
- Mutation check: making `secretsMatch` always return true fails tests in 14 files, including the new scan route tests.
- A real 210 KB ticket sent to the local UI now gets `413` with `body is larger than 200kb`.
- `madge --circular` over `src` and `ui/src` reports no cycle. `wireEdges` dropped from 110 to 83 lines.

## Not covered

- The timing difference that the length check caused was read from the code, not measured.
- The review's larger findings stay open; see the notes for the list.
