# 0078. A ticket may ask for fewer attempts, never more

- **Status:** accepted
- **Date:** 2026-10-24

## Context

Every ticket got the deployment's attempt count (`MAX_ATTEMPTS`, capped at three). A small, cheap change and a risky one used the same budget, and a person could not say "try once, then hand it to me".

## Decision

- A ticket may carry a line of its own: `Max attempts: N` (also `Maximum attempts`, with `:` or `=`, and an optional leading `- `). It is read from the acceptance criteria first, then the description.
- The ticket's number can only lower the attempts: the result is the smaller of N and the deployment's setting, and the setting is itself capped at three. `0`, a negative number, a fraction, text and a sentence that merely mentions attempts are ignored.
- The rule is a pure function, `attemptsForTicket`, in `src/gateway/attempt-request.ts`. The pipeline calls it once per ticket.

## Consequences

- Ticket text comes from outside, so it must never raise a limit. The tests pin that a ticket asking for nine still gets three.
- Only the verify loop's attempts change. The idle limits, the agent time limit and the heal rules are unchanged.
- The tracker's own fields (for example a numeric field in Azure Boards) are not read. Only the text line is.
- A ticket that asks for one attempt and fails goes to quarantine after one run, with the same branch and fault code as any other failure.
