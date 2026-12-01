# 0053. Maximum age for deliveries with a signed timestamp

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Someone who captures a signed delivery can send it again later, and it still passes the signature check. A timestamp stops this only if the sender signs it together with the body. A timestamp outside the signature can be changed freely.

## Decision

1. `WEBHOOK_MAX_AGE_SECONDS` (default 0, off) refuses a delivery whose signed send time is older than that, with `401`.
2. It applies only where the docs cited in ADR 0023 put a timestamp inside the signature:
   - `incident-io`: yes. The signed content is `webhook-id.webhook-timestamp.body`. The adapter already refuses anything more than 5 minutes off; this setting can make the window tighter.
   - `sentry`: no. It sends `Sentry-Hook-Timestamp`, but the documented signature covers the body only.
   - `jira`: no. The body has a `timestamp`, but it is the event time and retries reuse the same body. Using it would refuse honest retries.
   - `github-issues`, `azure-devops-boards`, `generic-json` and the legacy route: no signed timestamp is documented.
3. The check runs only after the source's own signature check passed.

## Consequences

- Senders with no signed timestamp are not affected.
- Delivery ids (ADR 0051) defend against replays for more senders.

## Where it lives in code

- `src/gateway/webhook.ts` (`signedTimestampMs`), `src/gateway/app.ts`
