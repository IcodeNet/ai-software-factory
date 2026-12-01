# 0101. The Cost dashboard

- **Status:** accepted
- **Date:** 2026-10-26

## Context

`summariseCosts` (day/week/month cost buckets) already existed and was tested, but nothing in the gateway or UI exposed it; a person had to query the sqlite file by hand to see spend.

## Decision

- `GET /cost/summary?period=day|week|month&days=N` on the gateway (`src/cost/http.ts`) reads `SqliteRunCostStore.since(days)` and returns buckets from `summariseCosts`. Mounted as one more `extraRouters` entry, the same way the scan and stop routers are.
- The UI server proxies it at `GET /api/cost/summary`, behind the normal UI token, the same pattern `/api/monitor` already uses for the gateway's own data.
- A new **Cost** screen (`ui/src/cost-dashboard.tsx`) renders a bar chart with `recharts`, one bar per bucket, with day/week/month buttons that change both the grouping and the lookback window (30/90/366 days).
- When cost tracking is off (`COST_PRICING_PATH` unset), `since()` returns `[]` through `COST_TRACKING_OFF`, and the page shows a plain "no data yet" message instead of an empty chart.
- `recharts` was added as a dependency (the user asked for React charts specifically); version 3.10.1, confirmed to support React 19.

## Proved by running it

- `src/cost/sqlite-run-cost-store.test.ts`: `since()` returns `[]` on a table-less file, returns rows inside the window oldest-first, excludes rows outside the window.
- `src/cost/http.test.ts`: the route defaults to day/90 days, honours `period`/`days` query params, rejects an invalid period with 400, returns `[]` buckets cleanly.
- `src/ui/server.test.ts`: the proxy passes the query through, forwards the gateway's body, answers 502 when the gateway cannot be reached, and refuses a request without the UI token.
- `npm run build:ui` bundles `recharts` into `dist/ui` without error.
- Full gate: `tsc --noEmit` clean, full vitest suite green.

## Not covered

- No currency conversion: a bucket is per currency, so two currencies show as separate bars rather than one converted total.
