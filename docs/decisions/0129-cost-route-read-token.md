# 0129. Put /cost behind the read token

- **Status:** proposed
- **Date:** 2026-12-03

## Context

`GET /cost/summary` (ADR 0101) was mounted as a bare `extraRouters` entry with no token check. The gateway listens on every interface, because webhooks must reach it. So anyone who could reach the port could read the factory's spend, token counts, run counts and spending-limit state (ADR 0106). The other read-only routes, `/events`, `/runs`, `/jobs` and `/scans`, already need `EVENTS_READ_TOKEN` as a Bearer header, and are not mounted at all when it is unset.

## Decision

1. **One guard.** The token check in `src/events/http.ts` becomes `requireReadToken(readToken)`: Bearer header, constant-time `secretsMatch`, 401 `invalid or missing read token`, `Cache-Control: no-store`. The event routes and the cost route both use it.
2. **Same behaviour when the token is unset.** `costRouters(store, readToken)` returns no router when `EVENTS_READ_TOKEN` is unset, so `/cost/summary` answers 404, exactly like `/jobs`.
3. **The console sends the token.** The ui server's `/api/cost/summary` proxy reads `EVENTS_READ_TOKEN` the way the Monitor proxy does (shell, then `.env`) and sends it as `Authorization: Bearer`. Unset in the console: 503 with the same message and fix as the Monitor, naming the cost screen. Refused by the gateway: the same "must hold the SAME EVENTS_READ_TOKEN" fix. Gateway down: the same 502 fix.
4. **The Cost screen shows the fix.** An error is shown as an `Issue` banner with its (i) Fix popup, like the Monitor and Dashboard banners.

## Consequences

- A setup that had cost tracking on but no `EVENTS_READ_TOKEN` loses the Cost screen until the token is set in both shells. The screen says so and shows the fix.
- Anything else that read `/cost/summary` without a token now gets 401 (token set) or 404 (token unset).
- The number may need renumbering if another open pull request takes 0129 first.

## Where it lives in code

- `src/events/http.ts`: `requireReadToken`.
- `src/cost/http.ts`: `costRouter`, `costRouters`.
- `src/gateway/index.ts`: mounts `costRouters(cost, intake.events?.readToken)`.
- `src/ui/server.ts`: `requireUiReadToken`, `costProxyRouter`.
- `ui/src/cost-dashboard.tsx`: the error banner.
- Tests: `src/cost/http.test.ts`, `src/ui/server.test.ts`; browser check in `scripts/ui-check.ts`.
