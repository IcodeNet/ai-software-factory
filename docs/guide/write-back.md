# Write-back: the result is posted on the ticket it came from

When the factory finishes a ticket, it can post one short comment on that ticket saying what happened.

## What it is for

People watch their tracker, not the factory's console. With write-back on, the person who filed a GitHub issue sees the result on the issue itself: the pull request link (a proposal to merge a branch, which a person reviews), the pushed branch, "no changes were needed", or that the work is held for a person and what to do next. It is off by default.

## How to turn it on

1. Send tickets through a source the factory can comment back to. Today that is the `github-issues` source (`POST /sources/github-issues`, see [Send a ticket](send-a-ticket.md)).
2. Use the matching ticket adapter, which is the part that writes to the tracker: `npm run factory -- config set TICKET_ADAPTER=github-issues`, and set `TICKET_TOKEN` in the shell that starts the gateway. The token needs permission to comment on issues. Do not type it into a file you commit.
3. Turn write-back on: `npm run factory -- config set TICKET_WRITE_BACK=on`.
4. Restart the gateway.

To try it without a tracker, use `TICKET_ADAPTER=stdout` and send a ticket from the console's ticket form: the comment is printed by the gateway as one line of JSON (`"op":"ticket.comment"`) instead of being posted.

## What happens, step by step

1. A ticket arrives and runs through the [ticket pipeline](ticket-pipeline.md) as usual. Write-back changes nothing about the run.
2. When the run has a result, the factory works out which ticket it came from. For a GitHub issue it reads the issue's web link that the source kept, for example `acme/widgets#12`. The source keeps that link only when it names the same repository and issue number as the rest of the message, so a comment cannot be sent to some other issue.
3. It writes one comment, starting "Update from the software factory:":
   - **Pull request opened:** "Result: pull request" and the link.
   - **Branch pushed** (no pull request provider is set): the branch name.
   - **No change needed:** "Result: no changes were needed."
   - **Paused at a human gate** (a person must approve a step first): no comment, because the run is not finished.
   - **Held** (stopped for a person, on a `quarantine/` branch or by a rule): the branch the work is kept on, and "A person on the team will look at it." The operator's fix steps stay in the console and the log, not on the public ticket.
4. Secrets in the comment are masked before it is sent. The comment never holds the ticket's own text, the agent's output or a check's output.
5. Each job is posted once. If the same job finishes twice in one run of the gateway, the second comment is skipped. Each edit or label change on a GitHub issue arrives as a new event, so it runs again and may post a new comment.
6. If the tracker refuses or is down, the factory logs a warning and the job keeps its result. A failed comment never fails the ticket.

A ticket the triage step skipped, and an event that is not a ticket (a bug report or an alert), get no comment.

## Where you see the result

- On the ticket: one comment from the account that owns `TICKET_TOKEN`.
- In the gateway log: `result posted back on the ticket` with the comment id, or the warning `could not post the result back on the ticket; the job result is unchanged`.
- With `LOG_LEVEL=debug`, a skipped write-back logs why: the adapter cannot comment where the ticket came from, or the job had no result to post.

## How to turn it off

1. `npm run factory -- config set TICKET_WRITE_BACK=off` (or unset it).
2. Restart the gateway.

## What it does not cover yet

- Tickets sent to the plain webhook (`POST /webhooks/jira-or-ado`) and tickets a scan queues skip the routing step, so they get no comment yet.
- Jira and Azure Boards: there is no ticket adapter that can comment there yet. Their tickets run as before and are skipped quietly.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `TICKET_WRITE_BACK` | `off` | `on` posts each ticket's result as one comment on the ticket it came from. |
| `TICKET_ADAPTER` | `file` | Where tickets are written. Write-back needs `github-issues` (or `stdout` to print). `file` only holds tickets it created, so it posts nothing. |
| `TICKET_TOKEN` | not set | Token for `github-issues`. |

Technical record: ADR 0131, linked as [`../decisions/0131-ticket-write-back.md`](../decisions/0131-ticket-write-back.md).
