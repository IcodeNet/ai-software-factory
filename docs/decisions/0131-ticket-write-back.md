# 0131. Write-back: post each ticket's result on the ticket it came from

- **Status:** proposed
- **Date:** 2026-12-15

This is parity plan step 9, part 1, in [02-how-we-build-it.md](../software-factory/02-how-we-build-it.md) ("Intake and write-back").

## Context

Other software factories post their result back where the work started. Ours stored the result only in the job ledger and on the console. The defect responder already comments through the ticket adapter (`TicketPort.comment`), but ticket-to-pr did not. The README roadmap listed this.

The job ledger's job kinds, queue, gates and recovery are held for an owner decision, so this change must not touch them.

## Decision

1. **A side effect after the result is known.** `runEvent` in `src/gateway/edges.ts` runs routing and the workflow, then hands the event and its outcome to `createWriteBack` (`src/gateway/write-back.ts`). The job queue, the ledger and the workflows are unchanged. Recovery after a restart calls the same `runEvent`, so a recovered job also writes back.
2. **Off by default.** `TICKET_WRITE_BACK` is `off` or `on`. A list of outcomes to post was left out: one setting is easier to reason about, and a list can be added later without breaking `on`.
3. **One short comment, built from the result, never from text.** `writeBackText` in `src/gateway/job-result.ts` reuses the delivered line that the ledger stores (pull request, pushed branch, no changes). The comment starts "Update from the software factory:". For a held run it gives the kept branch and a fixed sentence for the reporter ("A person on the team will look at it."). It leaves out the fault code, the reason (which can quote check or agent output) and the fault's `action` (written for the operator, with setting names and commands). A run paused at a human gate gets no comment, because it is not finished. The ticket's own text is never in it. The comment goes through `redactText` before the adapter, and each adapter masks again.
4. **Only where the adapter can comment.** `originTicketRef` (`src/adapters/ticket/index.ts`) maps an event of kind `ticket` to a ref in the adapter's own form. `github-issues` reads the issue from the event's `origin` link, because the raw payload is dropped when a job is stored and so is gone after a restart. The source (`src/adapters/source/github-issues.ts`) keeps that link only when its path is `/<repository>/issues/<number>` from the same payload, and `githubIssueRefOf` accepts only `https://github.com/` links and refuses `.` and `..` segments. `stdout` prints under the correlation id. `file` returns nothing, because it only holds tickets it created. Anything else is skipped with a debug log.
5. **A failure never fails the job.** The comment call is caught; a warning is logged with the error's name only, no values, and the outcome is returned unchanged. There is no run event: the run has already emitted `run.finished`, and a new event type would change the run-event schema.
6. **Idempotent in memory, keyed by the job's event id.** This is the simplest safe choice. The queue already refuses a second job with the same key while one is queued, so the set guards the case where the same job finishes twice in one process. A job that runs again after a restart does the work again and gets a new result, so a new comment is right. Checking the tracker for a marker comment would need a new "list comments" call on every adapter; storing the post in SQLite would need a new table. Neither is worth it for this part.

## Consequences

- People see the result on their GitHub issue without opening the console.
- Tickets from `POST /webhooks/jira-or-ado` and scan tickets run through `processTicket`, not routing, so they get no comment yet. Jira and Azure Boards need a ticket adapter that can comment first. Both are part 2.
- A restart in the short gap between the comment and the ledger's `finish` reruns the job, so that ticket can get a second comment. This is accepted and noted here.
- Watch: the comment uses the account behind `TICKET_TOKEN`; its permission must include commenting on issues.

## Where it lives in code

- `src/gateway/write-back.ts`
- `src/gateway/job-result.ts` (`writeBackText`)
- `src/adapters/ticket/index.ts` (`originTicketRef`), `src/adapters/ticket/github-issues.ts` (`githubIssueRefOf`)
- `src/gateway/edges.ts` (`runEvent`)
- `src/config/env.ts`, `src/cli/settings-meta.ts` (`TICKET_WRITE_BACK`)
