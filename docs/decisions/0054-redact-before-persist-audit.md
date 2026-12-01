# 0054. Redact before persist, checked by a coverage test

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Run events, gate items, risk signals and retrieval chunks are masked before they are written. Nothing checks that a new column or a new store does the same. An audit covered every text column and log call in `src/memory`, `src/events`, `src/gate`, `src/risk`, `src/dedupe` and the new ledger. It found these gaps:

- `episodes` (lesson store): `trigger_signature`, `context_summary`, `failure_reason` and `remedy` were written as given. The trigger signature is a line of verify output, so it can hold a token.
- `event_fingerprints.fingerprint`: a `generic-json` sender may choose its own fingerprint text, and it was stored as sent.
- Logs: the queue logged the whole error object (`err`). The summariser failure in `reflector.ts` and the gate resume failure in `gate/http.ts` logged `error.message` raw. Each can carry command output.

## Decision

1. Each gap now goes through a shared redactor. Episodes and fingerprints use `redactGateText` (`src/gate/redact.ts`). The ledger summary uses `redactText` (`src/events/redact.ts`), its payload `redactGatePayload`, and its error `redactJobError`, which wraps `redactGateText`. The three log lines log a masked `reason` instead.
2. `src/lib/redaction-coverage.test.ts` opens every store on one temp file and lists every TEXT column. Each column must be on an allow-list. The entry names either the file and redaction call that writes it, or why it needs none (id, enum, timestamp, hash). The test fails on a new unlisted column, on a listed column the schema no longer has, and on a redaction call that is gone from its file.

## Consequences

- A plain fingerprint such as an id passes through unchanged, so dedupe keys stay stable. A fingerprint that held a secret gets a new, masked key and can be accepted once more inside its window.
- Lessons stored before this change stay as they were. Only new writes are masked.
- The test checks that the call is in the writing file. It does not prove every code path reaches it, so review still matters.

## Where it lives in code

- `src/lib/redaction-coverage.test.ts`, `src/memory/sqlite-store.ts`, `src/dedupe/sqlite-dedupe.ts`, `src/memory/reflector.ts`, `src/gate/http.ts`, `src/gateway/job-queue.ts`
