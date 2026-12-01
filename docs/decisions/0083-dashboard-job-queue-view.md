# 0083. The Dashboard: a read-only view of the job queue

- **Status:** accepted
- **Date:** 2026-10-24

## Context

`factory ui` has Setup, Doctor and Monitor. A person cannot see what is waiting or what failed. Monitor shows runs (steps of a workflow), not jobs (tickets the gateway accepted). The job ledger (ADR 0068) already holds every accepted job with its state (`queued`, `running`, `done`, `failed`, `quarantined`), attempts, recoveries and a redacted last error. The gateway does not expose it.

## Decision

- The gateway gets one read-only route: `GET /jobs?state=&limit=`, next to `/runs` and `/events`, behind the same read token. It answers `{ counts, jobs }`: a count per state, and the newest jobs (default 50, at most 200), optionally of one state.
- A job is returned without its payload. The payload can hold ticket text; the list needs only id, key, source, summary, state, attempts, recoveries, last error, and the two dates. The summary and error are already redacted when written.
- When the ledger is off (`JOB_LEDGER_ENABLED` not true) the route answers 200 with `{ enabled: false, counts: {}, jobs: [] }`, so the page can say how to turn it on instead of showing an error.
- The UI server relays it as `GET /api/monitor/jobs`, under the same token rules as the other Monitor calls.
- A new Dashboard page is the first screen after Setup in the nav. It shows five count tiles (one per state) and a table of jobs, filtered by clicking a tile. A quarantined or failed job shows its last error and a Fix hint. It refreshes every 10 seconds and has a Refresh button.
- No write actions in this change: no retry, cancel or delete buttons. They need their own design (ideas 10 and 7 in the notes).

## Consequences

- Needs `EVENTS_READ_TOKEN` on both sides, as Monitor does. The Dashboard shows the same shared-token Fix when it is missing.
- The ledger and the event log share one SQLite file; the route only reads.
- Tested at three levels: the ledger query (unit), the gateway route (HTTP, with and without the ledger and the token), and the page (real browser through `npm run ui:check`).
