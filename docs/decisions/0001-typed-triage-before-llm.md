# 0001. Typed triage before any coding model

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Coding models cost the most per ticket. Many tickets are not code: access requests, questions, manual QA. Some code tickets are trivial. Sending everything to a premium model wastes tokens.

## Decision

Before any agent runs, ask Jev two typed questions. The first is a Noul (yes/no score): "does this need code?". The second is a Choice: "hermes, claude_codex or skip?". A `needs_code` score of 0.65 or below means skip. Repair routing (step 7) and the review gate (step 8) use the same pattern.

When Jev has no key, is unreachable, errors, or returns an answer of the wrong shape, deterministic keyword rules decide instead. The pipeline never blocks on Jev.

## Consequences

- Non-code tickets cost zero coding tokens.
- Tests and local runs need no Jev key.
- Keyword fallbacks are crude. When unsure, they route to `claude_codex`, which costs more but is safer.
- A fallback-approved PR says in its body that a human must review it in full.
- The Jev wire format in the code has not been tested against a live endpoint: **unverified**.

## Where it lives in code

- `src/adapters/decision/jev.ts`, `src/gateway/triage.ts`, `src/gateway/review.ts`
