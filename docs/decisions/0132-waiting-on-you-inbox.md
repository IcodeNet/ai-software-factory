# 0132. One read-only "waiting on you" inbox

- **Status:** proposed
- **Date:** 2026-12-15

## Context

Work that needs a person is spread over three places. Open human gates are listed by `GET /gates`, which needs the approve token. Quarantined runs, and runs held because their change risk is high (`CHANGE_RISK_MODE=hold`), are rows in the job ledger with state `quarantined`, shown on the Dashboard among all other jobs. A person has to look in each place to know what waits on them. The owner decided how the factory links to an HQ: gates are approved in HQ's queue, HQ relays the decision to the factory's gate routes, and the console mirrors the result. HQ needs one list to read for that queue. This is build plan step 8, part 1 (the back office).

## Decision

1. **One route, read-only.** `GET /inbox` lists everything waiting on a person, oldest first. It sits behind `EVENTS_READ_TOKEN` through `requireReadToken` (ADR 0129) and is not mounted when that token is unset, like `/jobs`. Reading needs only the read token; acting still goes through each item's own route, which keeps its own token.
2. **Derived, nothing stored.** Items come from what is already kept: pending gates (`open` or `decided`) from the gate store, with the work's title from the gate's saved resume point, and `quarantined` rows from the job ledger (at most the newest 200). No table or column is added.
3. **Three kinds.** `gate` (a decision is needed), `quarantined` (a run stopped and its work was kept) and `held-for-risk` (the result line says the change risk is high). A held run whose result names a gate still in the inbox is left out, so one pause is not listed twice. There is no separate "waiting for a human review" state today; a run whose review keeps failing ends as `quarantined` and is listed as such.
4. **Plain English for a person.** Each item has `kind`, `ticket`, a `title` that says what the work is, `asks` (what the person is asked to do), `since`, and `actions`: a gate's routes with the method and the token setting they need (`GATE_APPROVE_TOKEN`), or for a held run the triage guide and the `factory resume` command with the kept branch. A bare id is never shown without a title.
5. **A `notes` list says what is missing.** With the job ledger off, the inbox says held runs are not listed. When more than 200 runs are held, it says the list is cut.
6. **The console shows it on the Dashboard.** A "Waiting on you (N)" panel at the top of the Dashboard reads it through the console's monitor proxy (`/api/monitor/inbox`), which sends the read token like the other Monitor routes. It is read-only and refreshes with the Dashboard.

## Consequences

- HQ can build its queue from one route (part 2). Approving still happens on `/gates/:id/...`; HQ relays to it.
- A gate that expires leaves the inbox on the next read, because the gate store expires it when read.
- The result line is a masked, shortened text; the reason shown comes from it and can be cut short.
- Runs that triage marked as needing a person but did not hold (`ignored` with `needsHuman`) are not listed; the ledger records them as `done`.

## Where it lives in code

- `src/inbox/inbox.ts`: `buildInbox`, `countByKind`.
- `src/inbox/http.ts`: `inboxRouter`, `inboxRouters`.
- `src/gateway/edges.ts`: exposes the gate store as `gates`; `src/gateway/index.ts` mounts `inboxRouters`.
- `src/ui/server.ts`: the `/inbox` relay in `monitorRouter`.
- `ui/src/inbox.ts`, `ui/src/waiting-panel.tsx`, `ui/src/dashboard.tsx`: the panel.
- Tests: `src/inbox/inbox.test.ts`, `src/inbox/http.test.ts`, `src/ui/server.test.ts`, `ui/src/inbox.test.ts`, `ui/src/waiting-panel.test.tsx`; browser check in `scripts/ui-check.ts`.
