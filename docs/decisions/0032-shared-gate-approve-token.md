# 0032. A shared approve token for the gate API

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0013 asks for a named approver with a role, checked in code. There is no identity provider yet. The gate API still needs a safe default that is off unless an operator turns it on.

## Decision

`createGateRouter` (`src/gate/http.ts`) has no routes unless `GATE_APPROVE_TOKEN` is set. The token must be at least 16 characters and differ from `WEBHOOK_SECRET` and `EVENTS_READ_TOKEN`; config refuses to load otherwise. It is sent as `Authorization: Bearer`, never in a URL. It is compared in constant time with the same `tokenMatches` the event stream uses. The approver's handle comes from an `x-gate-approver` header. It must be a plain handle (no `@`, so no email lands in the audit log), and it is given the single role `gate-approver`.

## Consequences

- Off by default. Nothing can be approved over HTTP until an operator chooses to.
- Anyone holding the token can claim any handle. The audit log records the claimed handle, not a proven identity. That is acceptable for a small trusted team. It must be replaced by an identity provider before wider use.
- Reading and approving share one token. A read-only reviewer role needs a second token or real identity.

## Where it lives in code

- `src/gate/http.ts`, `src/config/env.ts` (`GATE_APPROVE_TOKEN`)
