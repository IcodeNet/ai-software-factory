# 0115. Steer a running ticket

- **Status:** accepted
- **Date:** 2026-10-28

## Context

A person watching a ticket fail its checks could only stop it (ADR 0088) or wait. Often they know the one thing the agent is missing ("use the existing money helper"). Stopping and re-sending the ticket throws the work away.

## Decision

`POST /control/runs/:id/steer` with `{ "note": "..." }` queues a note for a live run. It uses the same gate token and approver header as the stop route, and is mounted only when `GATE_APPROVE_TOKEN` is set.

- The note is masked with the event redactor before it is stored, and cut to 1,000 characters. A run holds at most 5 waiting notes (`429` after that). An unknown or finished run answers `404`.
- Notes live in the in-memory run registry, like stop requests; a gateway restart drops them.
- The next repair or review-refinement prompt ends with "A person watching this ticket sent these notes. Follow them unless they conflict with the constraints above:" and one line per note, `- <who>: <text>`. Each note is taken once, so it reaches exactly one prompt.
- Notes never reach the first edit prompt of a run already under way, and never change the checks, the review or the push rules.

## Proved by running it

- `stop-router.test.ts`: queued and masked, handed out once, `401`, `400` for empty or extra fields, `429` at six, `404` for a run that is not live.
- `engine.test.ts`: a waiting note appears in the repair prompt; no note leaves it unchanged. Mutation check: ignoring the notes fails a test.
- A copy of `scripts/sample-ticket.ts` through the real `wire()`, a real run registry and the real router on a local port: the note was sent over HTTP during the first check (`202`), the first prompt had no note, the repair prompt had it, the `api_key=` value was masked in both, and the ticket was pushed after 2 attempts.
