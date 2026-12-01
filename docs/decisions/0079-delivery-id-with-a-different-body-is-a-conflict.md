# 0079. The same delivery id with a different body is a conflict

- **Status:** accepted
- **Date:** 2026-10-24

## Context

[ADR 0051](0051-delivery-id-idempotency.md) answers a repeated delivery id with 200 `duplicate`. That is right for a retry. It is wrong when the second delivery carries a different body under the same id: the sender made a mistake, or someone is replaying an old id with new content. The change was dropped silently and the sender was told all was well.

## Decision

- The store keeps a SHA-256 hash of the raw request body next to the hash of the id. The body itself is never stored.
- `check(source, id, body)` returns `new`, `duplicate` (same id, same body) or `conflict` (same id, different body). It replaces `seen`.
- A conflict is answered **409** with `{ "status": "conflict", "error": "this delivery id was already used with a different body" }` on both webhook routes. Nothing is queued. The first body stays remembered, so a later retry of the first delivery is still a `duplicate`.
- A table made before this change gets a nullable `body_hash` column added when the store opens. A row without a hash counts as a `duplicate`, because it is most likely a retry and the old rule did the same.
- `remember` is still called only after a delivery was accepted, so a refused delivery stays retryable.

## Consequences

- A sender that retries with a re-serialised body (different spacing or key order) now gets 409, not 200. The hash covers the raw bytes. Senders that sign the raw body, as the vendors here do, send identical bytes on a retry.
- The 409 is not logged as an alert and has no metric yet.
- Verified with a real HTTP run against a real SQLite file, including an old-format table (see Step 28h in `docs/build-this.md`).
