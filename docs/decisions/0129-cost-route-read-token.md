# 0129. Put /cost and /pr-templates behind the read token

- **Status:** proposed
- **Date:** 2026-12-03

## Context

`GET /cost/summary` (ADR 0101) was mounted as a bare `extraRouters` entry with no token check. The gateway listens on every interface, because webhooks must reach it. So anyone who could reach the port could read the factory's spend, token counts, run counts and spending-limit state (ADR 0106). `GET /pr-templates` (the Setup screen's template picker) was mounted the same way and listed the files in `PR_TEMPLATES_DIR`. The other read-only routes, `/events`, `/runs`, `/jobs`, `/scans` and `/metrics/summary` (ADR 0128), already need `EVENTS_READ_TOKEN` as a Bearer header, and are not mounted at all when it is unset.

## Decision

1. **One guard.** The token check in `src/events/http.ts` becomes `requireReadToken(readToken)`: Bearer header, constant-time `secretsMatch`, 401 `invalid or missing read token`, `Cache-Control: no-store`. The event routes (`/events`, `/runs`, `/jobs`, `/scans`, `/metrics`), `/cost/summary` and `/pr-templates` all use it.
2. **Same behaviour when the token is unset.** `costRouters(store, readToken)` returns no router when `EVENTS_READ_TOKEN` is unset, so `/cost/summary` answers 404, exactly like `/jobs`. `prTemplatesRouters(dir, readToken)` does the same for `/pr-templates`.
3. **The console sends the token.** The ui server's `/api/cost/summary` proxy reads `EVENTS_READ_TOKEN` the way the Monitor proxy does (shell, then `.env`) and sends it as `Authorization: Bearer`. Unset in the console: 503 with the same message and fix as the Monitor, naming the cost screen. Refused by the gateway: the same "must hold the SAME EVENTS_READ_TOKEN" fix. Gateway down: the same 502 fix.
4. **The Cost screen shows the fix.** An error is shown as an `Issue` banner with its (i) Fix popup, like the Monitor and Dashboard banners.
5. **The PR template picker sends the token too.** The ui's `/api/pr-templates` proxy works like the cost proxy (503 and the Monitor's fix when the ui has no token). The picker shows the error with its Fix only when `PR_TEMPLATES_DIR` is set; otherwise it stays hidden as before, so a setup with no templates sees no new banner.
6. **A gateway without the token gets its own fix.** When the ui holds the token but the gateway answers its catch-all 404 (`{"error":"not found"}`) for a read route, the ui says the gateway does not serve its read-only routes and gives the make-once `EVENTS_READ_TOKEN` line, with the note "set EVENTS_READ_TOKEN in the shell that starts the gateway and restart it; it must be the same value the ui has, so if the ui read it from .env, export that value instead". This lives in the shared relay, so the Monitor, the Dashboard, the Cost screen and the picker all get it. A route's own 404, such as `run not found`, is passed through unchanged. The Monitor's run list now keeps the fix for any error, not only 503.

## Consequences

- A setup that had cost tracking on but no `EVENTS_READ_TOKEN` loses the Cost screen until the token is set in both shells. The screen says so and shows the fix.
- Anything else that read `/cost/summary` or `/pr-templates` without a token now gets 401 (token set) or 404 (token unset).
- With no token, the Setup screen cannot list PR templates. `PR_TEMPLATE` can still be set with `factory config set`.

## Where it lives in code

- `src/events/http.ts`: `requireReadToken`.
- `src/cost/http.ts`: `costRouter`, `costRouters`.
- `src/pr-templates/http.ts`: `prTemplatesRouter`, `prTemplatesRouters`.
- `src/gateway/index.ts`: mounts `costRouters(cost, intake.events?.readToken)` and `prTemplatesRouters(config.PR_TEMPLATES_DIR, intake.events?.readToken)`.
- `src/ui/server.ts`: `requireUiReadToken`, `costProxyRouter`, `prTemplatesProxyRouter`, the 404 case in `relayJson`.
- `src/cli/fixes.ts`: `gatewaySecretFix`.
- `ui/src/cost-dashboard.tsx`, `ui/src/pr-template-picker.tsx`, `ui/src/monitor.tsx`: the error banners.
- Tests: `src/cost/http.test.ts`, `src/pr-templates/http.test.ts`, `src/events/http.test.ts`, `src/ui/server.test.ts`; browser check in `scripts/ui-check.ts`.
