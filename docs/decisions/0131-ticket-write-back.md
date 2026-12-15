# 0131. Write-back: post each ticket's result on the ticket it came from

- **Status:** proposed
- **Date:** 2026-12-15

This is parity plan step 9, parts 1 and 2, in [02-how-we-build-it.md](../software-factory/02-how-we-build-it.md) ("Intake and write-back").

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

## Part 2: Jira and Azure Boards (2026-12-15)

7. **Comment-only adapters.** `jira` and `azure-devops-boards` join `TICKET_ADAPTER_IDS` (`src/adapters/ticket/jira.ts`, `azure-devops-boards.ts`). They implement `comment` only; `create`, `update` and `transition` throw `TicketUnavailableError`, and `factory doctor` warns when scans would need them to create. Building creation now would double this change; it is listed on the roadmap.
8. **The host comes from settings, never from the ticket.** New neutral settings: `TICKET_URL` (https only; the boards adapter falls back to `VCS_ORG_URL`, which already holds the organisation for pull requests) and `TICKET_USER` (set: basic auth, as a Jira cloud site wants; unset: bearer). The token is the existing `TICKET_TOKEN`; no secret allow-list entry was added. The comment is always sent to `TICKET_URL`.
9. **The origin link is checked against that host.** The shared tracker parser (`parseWorkItem`) keeps an origin link from the payload only when it has the documented shape and names the same ticket: Jira `issue.self` becomes `<site>/browse/<KEY>`, Azure Boards `resource.url` becomes `<org>/_apis/wit/workItems/<id>`. Write-back then needs that link to be under `TICKET_URL` (compared as text, so a different host, port or userinfo never matches; at most one collection or project part for boards) and to name the event's own id. A link from another instance, or no link, posts nothing. Both the `/sources/jira` and `/sources/azure-devops-boards` events and the legacy route's work items carry the link; `WorkItem` gains an optional `origin`, stored in the ledger's JSON payload (no SQL change), so a recovered job also writes back.
10. **The legacy route writes back too.** `POST /webhooks/jira-or-ado` runs `processTicket`, not routing. `src/gateway/index.ts` wraps it the same way `runEvent` is wrapped, through `writeBackWorkItem` from `wireEdges`. Scan and ticket-form items carry no origin, so they post nothing.
11. **The tracker's echo is dropped.** Unlike GitHub's separate comment event, Jira sends issue and comment events that carry the whole issue, and Azure Boards sends `workitem.updated` for a `System.History` change. Each would parse as a new ticket and run the agent again. `parseWorkItem` marks a payload whose added comment holds the comment's first line (`WRITE_BACK_LEAD`) as an echo: the legacy route answers 200 `ignored` and the sources return no event. Other comments behave as before.
12. **Same wording and safety as part 1.** Same `writeBackText`; each adapter masks again; Azure Boards' discussion field is HTML, so the text is escaped.

## Consequences

- People see the result on their GitHub issue without opening the console.
- Jira and Azure Boards tickets get the comment too, from either route. Scan and ticket-form tickets have no origin and get none; a legacy-route job stored before part 2 has no origin either.
- With `TICKET_ADAPTER=jira` or `azure-devops-boards`, ticket creation (scans, risk capture, defect tickets) is refused until those adapters can create.
- One adapter at a time: a GitHub issue gets no comment while the adapter is `jira`, and the other way round.
- Not tested against a live Jira site or Azure DevOps organisation; the request shapes follow the cited docs and are covered by tests with a fake fetch.
- A restart in the short gap between the comment and the ledger's `finish` reruns the job, so that ticket can get a second comment. This is accepted and noted here.
- Watch: the comment uses the account behind `TICKET_TOKEN`; its permission must include commenting on issues.

## Where it lives in code

- `src/gateway/write-back.ts`
- `src/gateway/job-result.ts` (`writeBackText`)
- `src/adapters/ticket/index.ts` (`originTicketRef`, `originWorkItemRef`, `trackerUrlOf`), `src/adapters/ticket/github-issues.ts` (`githubIssueRefOf`)
- `src/adapters/ticket/jira.ts`, `src/adapters/ticket/azure-devops-boards.ts`, `src/adapters/ticket/tracker-http.ts`
- `src/gateway/webhook.ts` (`parseWorkItem`: origin link and echo), `src/gateway/index.ts` (`runWorkItem`)
- `src/gateway/edges.ts` (`runEvent`)
- `src/config/env.ts`, `src/cli/settings-meta.ts` (`TICKET_WRITE_BACK`, `TICKET_URL`, `TICKET_USER`)
