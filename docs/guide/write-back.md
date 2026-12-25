# Write-back: the result is posted on the ticket it came from

When the factory finishes a ticket, it can post one short comment on that ticket saying what happened.

## What it is for

People watch their tracker, not the factory's console. With write-back on, the person who filed a GitHub issue, a Jira issue or an Azure Boards work item sees the result on the ticket itself: the pull request link (a proposal to merge a branch, which a person reviews), the pushed branch, "no changes were needed", or that the work is held for a person and what to do next. It is off by default.

## How to turn it on

1. Send tickets through a route the factory can comment back to (see [Send a ticket](send-a-ticket.md)):
   - GitHub Issues: the `github-issues` source, `POST /sources/github-issues`.
   - Jira: the `jira` source, `POST /sources/jira`, or the plain tracker webhook, `POST /webhooks/jira-or-ado`.
   - Azure Boards: the `azure-devops-boards` source, `POST /sources/azure-devops-boards`, or the same plain tracker webhook.
2. Use the matching ticket adapter, which is the part that writes to the tracker, and set `TICKET_TOKEN` in the shell that starts the gateway. The token needs permission to comment. Do not type it into a file you commit.
   - GitHub Issues: `npm run factory -- config set TICKET_ADAPTER=github-issues`.
   - Jira: `npm run factory -- config set TICKET_ADAPTER=jira` and `npm run factory -- config set TICKET_URL=https://acme-widgets.atlassian.net` (your site's address, with its path if it has one). On a Jira Cloud site, `TICKET_TOKEN` is an API token and `TICKET_USER` is the email of the account it belongs to (basic auth). On a self-hosted site, leave `TICKET_USER` unset and use a personal access token (sent as a bearer token).
   - Azure Boards: `npm run factory -- config set TICKET_ADAPTER=azure-devops-boards`, and `TICKET_URL=https://dev.azure.com/acme-widgets` (the organisation's address). If `VCS_ORG_URL` already holds it for pull requests, `TICKET_URL` can stay unset. `TICKET_TOKEN` is a personal access token with the "Work Items: Read & write" scope.
3. Turn write-back on: `npm run factory -- config set TICKET_WRITE_BACK=on`.
4. Restart the gateway.

To try it without a tracker, use `TICKET_ADAPTER=stdout` and send a ticket from the console's ticket form: the comment is printed by the gateway as one line of JSON (`"op":"ticket.comment"`) instead of being posted.

## What happens, step by step

1. A ticket arrives and runs through the [ticket pipeline](ticket-pipeline.md) as usual. Write-back changes nothing about the run.
2. When the run has a result, the factory works out which ticket it came from. For a GitHub issue it reads the issue's web link that the source kept, for example `acme/widgets#12`. The source keeps that link only when it names the same repository and issue number as the rest of the message, so a comment cannot be sent to some other issue. For Jira and Azure Boards the source keeps the ticket's address from the message (Jira's `issue.self`, Azure Boards' `resource.url`) only when it names the same ticket. The factory then comments only when that address is under `TICKET_URL` and names the same ticket key or work item number. The comment always goes to `TICKET_URL`; an address from the ticket is never used to pick where to send it.
3. It writes one comment, starting "Update from the software factory:":
   - **Pull request opened:** "Result: pull request" and the link.
   - **Branch pushed** (no pull request provider is set): the branch name.
   - **No change needed:** "Result: no changes were needed."
   - **Paused at a human gate** (a person must approve a step first): no comment, because the run is not finished.
   - **Held** (stopped for a person, on a `quarantine/` branch or by a rule): the branch the work is kept on, and "A person on the team will look at it." The operator's fix steps stay in the console and the log, not on the public ticket.
4. Secrets in the comment are masked before it is sent. The comment never holds the ticket's own text, the agent's output or a check's output.
5. Each run is posted once. If the same run finishes twice in one run of the gateway, the second comment is skipped. Sending the same ticket again starts a new run, which posts a new comment. Each edit or label change on a GitHub issue arrives as a new event, so it runs again and may post a new comment. Jira and Azure Boards send a webhook for the factory's own comment too; the factory sees that the new comment starts with "Update from the software factory:" and drops that message (the plain webhook answers 200 `ignored`), so its own comment never starts a new run. A person's comment that starts with those words is dropped the same way, on purpose; one that only quotes them further in is handled as usual.
6. If the tracker refuses or is down, the factory logs a warning and the job keeps its result. A failed comment never fails the ticket.

A ticket the triage step skipped, and an event that is not a ticket (a bug report or an alert), get no comment. A Jira or Azure Boards item of type Bug or Defect sent to its `/sources` route is a bug report, so it gets none; the same item sent to the plain webhook runs as a ticket and does.

A ticket that started in a Slack thread gets the same words as one reply in that thread instead; see [chat intake](chat-intake.md).

## Where you see the result

- On the ticket: one comment from the account that owns `TICKET_TOKEN`.
- In the gateway log: `result posted back on the ticket` with the comment id, or the warning `could not post the result back on the ticket; the job result is unchanged`.
- `write-back skipped: the ticket address is not under TICKET_URL`, at info, with the ticket's host (`ticketHost`): the ticket came from this tracker, but from an address the factory was not told about. See below.
- With `LOG_LEVEL=debug`, a skipped write-back logs why: the adapter cannot comment where the ticket came from, or the job had no result to post.

## When no comment appears

If the log says the ticket address is not under `TICKET_URL`, compare `ticketHost` with `TICKET_URL`:
- Azure Boards organisations have two addresses, `https://acme-widgets.visualstudio.com` and `https://dev.azure.com/acme-widgets`. Set `TICKET_URL` to the one the webhook sends (the host in the log).
- Host names match whatever their letter case, but the path does not: `https://dev.azure.com/Acme-Widgets` and `https://dev.azure.com/acme-widgets` are different. Copy the organisation name exactly as the tracker writes it.
- A project name with spaces arrives percent-encoded (`Gift%20Shop`); that is accepted. A Jira site with a path (`https://tracker.acme.example/jira`) needs that path in `TICKET_URL`.

If the log says `could not post the result back on the ticket`, its `status` is the tracker's HTTP answer: 401 or 403 means the token (or `TICKET_USER`) is wrong or cannot comment; 404 means the ticket is not on that site.

## How to turn it off

1. `npm run factory -- config set TICKET_WRITE_BACK=off` (or unset it).
2. Restart the gateway.

## What it does not cover yet

- Tickets a scan queues and tickets from the console's ticket form have no tracker address, so they get no comment.
- A plain-webhook job stored before this change, and re-run after a restart, has no kept address, so it gets no comment.
- The `jira` and `azure-devops-boards` ticket adapters can only comment so far. With either one set, dry-run previews from scans and risk capture still work and carry a warning, but sending a new ticket (a scan or risk capture with dry run off) is refused with a clear error; keep `github-issues` or `file` if you need that.
- One ticket adapter at a time: a GitHub issue gets no comment while `TICKET_ADAPTER=jira`, and the other way round.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `TICKET_WRITE_BACK` | `off` | `on` posts each ticket's result as one comment on the ticket it came from. |
| `TICKET_ADAPTER` | `file` | Where tickets are written. Write-back needs `github-issues`, `jira` or `azure-devops-boards` (or `stdout` to print). `file` only holds tickets it created, so it posts nothing. |
| `TICKET_TOKEN` | not set | Token for the hosted adapter. A secret: set it in the shell, never in a committed file. |
| `TICKET_URL` | not set | The tracker's https address: the Jira site, or the Azure Boards organisation (if unset, `VCS_ORG_URL`, which must then be https too). Write-back comments only on tickets whose address is under it. |
| `TICKET_USER` | not set | For a Jira Cloud site: the email of the account that owns `TICKET_TOKEN`. Unset sends the token as a bearer token. |

Technical record: ADR 0131, linked as [`../decisions/0131-ticket-write-back.md`](../decisions/0131-ticket-write-back.md).
