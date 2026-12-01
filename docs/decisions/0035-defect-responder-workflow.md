# 0035. The defect-responder workflow

- **Status:** accepted
- **Date:** 2026-10-22

## Context

`docs/architecture/workflows.md` plans a workflow that answers a defect with a cited diagnosis. It suggests by default and fixes only with a human yes.

## Decision

`defect-responder` (`src/workflows/defect-responder.ts`) runs on the engine for `kind: defect`. Steps:

1. `triage`: builds the search text from the redacted event.
2. `retrieve`: asks the RetrieverPort. No hits skips the run.
3. `diagnose`: one high-tier ModelPort call. The reply must be JSON. Each claim must cite a retrieved hit by number or be marked `hypothesis`, and at least one hit must be cited. Anything else fails the attempt. Two attempts.
4. `assign`: the owner chain.
5. `suggest`: a comment through TicketPort and a notice through NotifyPort, when they are given.
6. `gate`: opens a gate with the fix proposal, only when a fix runner and gate store exist and confidence is at or above `DEFECT_FIX_CONFIDENCE`.
7. `fix`: runs ticket-to-pr only after the gate is confirmed, using the reviewer's edited proposal if there is one.

Ticket and notify are injected as port types; tests and the sample use in-memory fakes.

Rules: the model and notices only see the redacted event, never `raw`. No step writes to disk before `fix`. The fix reuses ticket-to-pr, which works in a worktree under the repository, and `fixWithTicketToPr` refuses a worktree path outside it. No step is given production credentials.

## Consequences

- Suggest-only is the default: with no gate store or no fix runner, no fix can run.
- An uncited diagnosis never reaches a human or a ticket.
- The gateway does not route to this workflow yet; it must be added to the catalogue.
- Saving a confirmed resolution as a lesson is not built.

## Where it lives in code

- `src/workflows/defect-responder.ts`, `src/workflows/defect-responder-fakes.ts`
- `scripts/sample-defect.ts`
