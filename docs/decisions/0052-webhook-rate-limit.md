# 0052. Per-source webhook rate limit

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The webhook routes have a body-size limit and a signature check, but no rate limit. Every request in a flood costs a signature check, and each signed one queues an agent run.

## Decision

1. `WEBHOOK_RATE_LIMIT_PER_MINUTE` (default 0, off) sets a token bucket (a counter that refills over time) per source (`src/ledger/rate-limit.ts`). The bucket holds one minute's worth and refills evenly, so a short burst passes and a flood is cut to the set rate.
2. The key is the source id on `/sources/:id`. Unknown ids share one `unknown` bucket. The legacy route uses the key `jira-or-ado`.
3. Over the limit, the route answers `429` with `Retry-After` in whole seconds. The limit runs before the body is read.

## Consequences

- One noisy sender cannot use up the limit for the others.
- Buckets live in memory. The gateway runs as one replica, so that is enough. A restart resets them.
- Jira treats `429` as retryable, so a limited delivery comes back later and is not lost.

## Where it lives in code

- `src/ledger/rate-limit.ts`, `src/gateway/app.ts`
