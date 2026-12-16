# 0051. Delivery-id idempotency with a TTL

- **Status:** accepted
- **Date:** 2026-10-22

A repeated id that carries a different body is a conflict, not a duplicate: see [ADR 0079](0079-delivery-id-with-a-different-body-is-a-conflict.md).

## Context

The queue drops a repeat only while the first copy is still queued. A sender retries when it did not see our reply in time. That retry can arrive after the first run ended, and it then starts a second run. Several senders put a delivery id in a header and say it stays the same across retries.

## Decision

1. Only headers named in the docs that ADR 0023 cites (read 2026-10-22) are read. The list is `DELIVERY_ID_HEADERS` in `src/gateway/webhook.ts`:
   - `jira`: `X-Atlassian-Webhook-Identifier`. The retry-policy section says it "is the same across retries".
   - `github-issues`: `X-GitHub-Delivery`, from the "Delivery headers" list on the webhook events page.
   - `incident-io`: `webhook-id`. The signing-scheme page says it is "the same when the same webhook is being resent".
   - `sentry`: `Request-ID`, from the "Headers" section. The page calls it a unique identifier but does not say retries reuse it, so for Sentry this is best effort.
   - `azure-devops-boards` and `generic-json`: no documented delivery header, so no dedupe here.
2. The legacy route `/webhooks/jira-or-ado` reads the Jira header only.
3. `DELIVERY_ID_TTL_MINUTES` (default 0, off) sets how long an id is remembered. A repeat inside the window gets `200 {"status":"duplicate"}` and queues nothing. Expired ids are deleted at startup and every `JOB_LEDGER_PURGE_HOURS` (ADR 0050 amendment note); an id inside its window is never deleted.
4. The store keeps only `sha256(source, NUL, id)` (`src/ledger/delivery-ids.ts`). An id is remembered only after its job was accepted, so a refused delivery can still be retried.
5. A repeated header, or one with characters outside `[A-Za-z0-9._:-]`, is ignored. The request is handled as if it had no id.

## Consequences

- The check runs after the signature check and the parse, so a forged request cannot plant an id.
- `200` tells the sender the delivery is done, so it stops retrying.
- An edit in the tracker is a new delivery with a new id. It still runs, as before.

## Where it lives in code

- `src/gateway/webhook.ts` (`deliveryIdOf`), `src/gateway/app.ts`, `src/ledger/delivery-ids.ts`
