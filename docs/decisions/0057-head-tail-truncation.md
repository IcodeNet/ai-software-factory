# 0057. Keep both ends when text is cut

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Cutting log or diff text at a fixed length kept the start and dropped the end, where the test failure or the last changed lines usually are.

## Decision

`headTail(text, maxBytes)` in `src/lib/truncate.ts` keeps the start and the end and puts `[... N bytes omitted ...]` between them. Verify output, the repair prompt, the review diff and the lesson prompt use it. When the review sees a cut diff, its feedback says the middle needs a human look.

## Consequences

Prompts can be slightly longer than a hard cut at the same limit, because of the marker.

## Where it lives in code

src/lib/truncate.ts, src/gateway/verify.ts, src/gateway/review.ts
