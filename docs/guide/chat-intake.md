# Start work from a chat thread (Slack or Microsoft Teams)

A person asks for work in a Slack thread and gets the result back in that thread, or asks in a Microsoft Teams channel and is told at once that the work is queued.

## What it is for

A person mentions the factory's app in a Slack channel or thread, for example "@factory add a greet helper to Acme Widgets". The factory turns that message into a ticket, runs it, and, if you turn on write-back, replies in the same thread with the result. It is off by default.

In Microsoft Teams, a person mentions the factory's **outgoing webhook** in a channel, for example "@Factory add a greet helper". (An outgoing webhook is a small add-on a team owner creates inside Teams; it sends each message that mentions it to an address you give.) The factory turns the message into a ticket and answers straight away, under the message: "Queued as ticket teams:…", or why nothing was queued. Teams waits only about 5 seconds for that answer, so the factory cannot post the finished result there yet; you see it on the factory's monitor pages. Posting the result later needs a full Teams bot, which is planned (part 2 in the technical record). It is off by default too.

## How to turn it on

### Slack

You need:

- A Slack app in your workspace, which you create at the Slack apps page. Even without replies, it needs a bot user with the `app_mentions:read` scope (the permission to see messages that mention the app), and it must be installed in the workspace (OAuth & Permissions page, "Install to Workspace"); otherwise Slack sends the factory nothing.
- From that app:
  - the **signing secret** (Basic Information page): a key Slack uses to sign every request, so the factory can tell a real request from a forged one. The factory refuses to start without it; it never falls back to `WEBHOOK_SECRET`.
  - only if you want replies: the `chat:write` scope (the permission to post messages) and the **bot token** (OAuth & Permissions page, starts with `xoxb-`) that the install gives you.
- Your workspace id (also called the team id, it starts with `T`, for example `T0ACME001`). It is in the workspace's browser address, `https://app.slack.com/client/T0ACME001/...`. Only workspaces on this list can start work.
- The gateway reachable from the internet at `https://<your gateway>/sources/slack`.

Keep the secret and the token out of any file you commit. Export them in the shell that starts the gateway. Then:

1. Add the source: `npm run factory -- config set SOURCE_ADAPTERS=generic-json,slack` (keep the sources you already use in the list).
2. Allow your workspace: `npm run factory -- config set CHAT_ALLOWED_WORKSPACES=T0ACME001` (your id; several are separated by commas). A message from any other workspace is ignored and logged.
3. Turn on the memory of delivered messages: `npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60`. Slack resends a message when it gets no quick answer; this makes the factory remember each message for an hour and not run it twice. The factory refuses to start with the slack source while this is `0`. It also needs the job list kept on disk (`JOB_LEDGER_ENABLED=true`, the default), so a message it remembers as received is never lost in a restart.
4. Give the factory the signing secret, in the shell that starts the gateway: `export SOURCE_SECRETS='{"slack":"<signing secret>"}'`. `SOURCE_SECRETS` holds one signing secret per source, as JSON; add `slack` beside any entries you already have.
5. Optional, to get replies: `export CHAT_REPLY_TOKEN=<bot token>` in the same shell, and `npm run factory -- config set TICKET_WRITE_BACK=on`.
6. Start (or restart) the gateway from that same shell.
7. In the Slack app, open Event Subscriptions, turn events on and enter `https://<your gateway>/sources/slack` as the Request URL. Slack sends a check request; the factory answers it and Slack shows "Verified". Under "Subscribe to bot events" add `app_mention`, and save.
8. Invite the app to the channel: `/invite @<app name>`.

### Microsoft Teams

You need:

- To be an owner of the team (a Teams team, the group that holds the channels) where people will ask for work.
- The gateway reachable from the internet over https at `https://<your gateway>/sources/teams`. This is the **callback URL**: the address Teams sends each message to.
- Your tenant id: the id of your organisation in Microsoft's systems, a long id in the form `a1b2c3d4-0000-4000-8000-000000000001`. The easiest place to find it: in Teams, open the channel's `•••` menu, choose "Get link to channel", and copy the link; the part after `tenantId=` is it. Only tenants on this list can start work.

Keep the security token out of any file you commit. Then:

1. Create the outgoing webhook in Teams: select **Teams** in the left pane, find your team, select `•••` beside it, then **Manage team**. Open the **Apps** tab and select **Create an outgoing webhook**.
2. Fill in the form:
   - **Name**: the name people will @mention, for example `Factory`.
   - **Callback URL**: `https://<your gateway>/sources/teams`.
   - **Description**: a line such as "Asks the software factory for work".
3. Select **Create**. Teams shows a **security token** (a long base64 string, the key Teams uses to sign every message so the factory can tell a real one from a forged one). Copy it now and keep it somewhere safe.
4. Add the source: `npm run factory -- config set SOURCE_ADAPTERS=generic-json,teams` (keep the sources you already use in the list).
5. Allow your tenant: `npm run factory -- config set CHAT_ALLOWED_TENANTS=a1b2c3d4-0000-4000-8000-000000000001` (your id; several are separated by commas). A message from any other tenant is answered "not allowed" and logged.
6. Turn on the memory of delivered messages: `npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60`, so a message sent twice is not run twice. The factory refuses to start with the teams source while this is `0`. It also needs the job list kept on disk (`JOB_LEDGER_ENABLED=true`, the default), so a message it remembers as received is never lost in a restart.
7. Give the factory the security token, in the shell that starts the gateway: `export SOURCE_SECRETS='{"teams":"<security token>"}'`. Paste it exactly as Teams showed it. Add `teams` beside any entries you already have (for example `slack`).
8. Make sure you can see the result. Teams shows only "queued"; the finished result appears only on the factory's monitor pages (`npm run ui`), and those pages read it through a read token. Set `EVENTS_READ_TOKEN` in the shell that starts the gateway and in the shell that starts the pages, as in [Start the factory](start-the-factory.md). Without it, the gateway still starts, but logs a warning that nobody can see the result.
9. Start (or restart) the gateway from that same shell.
10. In the channel, write `@Factory add a greet helper` (with your webhook's name). The answer "Queued as ticket teams:…" appears under your message.

If a setting is missing, the gateway stops at start-up with one line per problem, each ending in a `Fix:` command.

## What happens, step by step

### Slack

1. A person writes a message that mentions the app. Slack sends it to `/sources/slack`.
2. The factory checks the signature: the request must be signed with your signing secret and sent within the last 5 minutes. Anything else is refused with HTTP 401 (not authorised), and nothing runs. This stops forged requests and stops an old request from being sent again later.
3. The factory checks the workspace id against `CHAT_ALLOWED_WORKSPACES`. A message from another workspace starts nothing; the log says `chat event ignored: the workspace is not in CHAT_ALLOWED_WORKSPACES` with its id.
4. The message text, without the mention of the app, becomes the ticket (mentions of people are kept): the first line is the title, the whole message is the body. The text is treated as untrusted: the agent may read it as a description of the work, but it cannot change the factory's rules.
5. The factory ignores messages posted by a bot, edited messages, and messages from the app itself, so its own reply never starts a new run.
6. If Slack does not get an answer within 3 seconds it sends the same message again. The factory recognises the message by Slack's event id and answers "duplicate" instead of running it twice, even after the first run has finished (for `DELIVERY_ID_TTL_MINUTES`).
7. The ticket runs through the [ticket pipeline](ticket-pipeline.md) as usual.
8. With write-back on, one reply goes in the thread, in the same words as a tracker comment ([write-back](write-back.md)): "Update from the software factory:" and the pull request link, the pushed branch, "no changes were needed", or that the work is held for a person. The message's own text is never repeated, and secrets are masked.

### Microsoft Teams

1. A person mentions the webhook in a channel. Teams sends the message to `/sources/teams`.
2. The factory checks the signature in the `Authorization` header with your security token, before it reads anything else. A missing or wrong signature is refused with HTTP 401 (not authorised), and nothing runs. A message more than 5 minutes old is refused the same way, so an old request cannot be sent again later.
3. The factory checks the tenant id against `CHAT_ALLOWED_TENANTS`. A message from another tenant starts nothing; the answer says the organisation is not allowed, and the log says `chat event ignored: the tenant is not in CHAT_ALLOWED_TENANTS` with its id.
4. Messages from bots are ignored, so another bot cannot start a loop.
5. Teams sends the message as HTML (web page markup). The factory removes the mention of the webhook, removes the markup, and keeps the words, including the names of people mentioned. The first line is the title, the whole message the body. The text is treated as untrusted: the agent may read it as a description of the work, but it cannot change the factory's rules.
6. If the same message arrives twice, the factory recognises it by its message id and answers "already received" instead of running it again (for `DELIVERY_ID_TTL_MINUTES`).
7. The factory answers at once, without waiting for the run: "Queued as ticket teams:…" with the ticket id, or the reason nothing was queued. The message's own words are never repeated.
8. The ticket runs through the [ticket pipeline](ticket-pipeline.md) as usual. Nothing more is posted in Teams, and write-back to a tracker skips it.

## Where you see the result

### Slack

- In the Slack thread: one reply from the app. It goes only to the thread the message came from, and only through Slack's own address for posting (`https://slack.com/api/chat.postMessage`). The channel and thread are read from Slack's signed request, never from the words in the message, so a message cannot send the reply somewhere else.
- In the gateway log: `result posted back on the ticket` with the reply's id.

When no reply appears:

- The gateway log says `could not post the result back on the ticket` with `status`: the token is wrong, lacks `chat:write`, or the app is not in the channel (Slack's error code is in the message, for example `not_in_channel`).
- No log line at all: check that `TICKET_WRITE_BACK=on`, that `CHAT_REPLY_TOKEN` is exported in the gateway's shell, that `slack` is in `SOURCE_ADAPTERS`, and that the workspace is in `CHAT_ALLOWED_WORKSPACES`.
- A run paused at a human gate (a step that waits for a person's approval) gets no reply until it finishes.

Anyone in a channel the app is in, in an allowed workspace, can start work. Invite the app only to channels whose members may ask the factory for work.

### Microsoft Teams

- Under the message in Teams: the answer "Queued as ticket teams:…" with the ticket id. The finished result (the pull request link, "no changes", or "held") is not posted in Teams yet.
- On the factory's monitor pages (`npm run ui`): the ticket with that id and its result. They need `EVENTS_READ_TOKEN` (step 8 above).

When no answer appears, or Teams shows that the webhook did not respond:

- The gateway log says the request was refused with 401. First check the gateway's clock: a correctly signed message is also refused when its time is more than 5 minutes from the gateway's time, so a clock that is wrong by more than that refuses every message. If the clock is right, the security token in `SOURCE_SECRETS` is not the one Teams showed for this webhook. Copy it again (or create the webhook again for a new one) and restart.
- The answer says the organisation is not allowed: add the tenant id from the log line to `CHAT_ALLOWED_TENANTS`.
- No log line at all: check that the callback URL is `https://<your gateway>/sources/teams`, that the gateway is reachable from the internet, and that `teams` is in `SOURCE_ADAPTERS`.

Anyone in the team where the webhook was created, in an allowed tenant, can start work. Create it only in teams whose members may ask the factory for work.

## How to turn it off

1. Remove `slack` or `teams` from `SOURCE_ADAPTERS` and restart the gateway. The route then answers 404 (not found).
2. Slack only: to keep intake but stop replies, unset `CHAT_REPLY_TOKEN` or set `TICKET_WRITE_BACK=off`, and restart.
3. Teams only: you can also remove the webhook in the team's **Apps** tab.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `SOURCE_ADAPTERS` | `generic-json` | Add `slack` to listen on `POST /sources/slack`, `teams` for `POST /sources/teams`. |
| `SOURCE_SECRETS` | not set | JSON; the `slack` entry is the app's signing secret, the `teams` entry the webhook's security token. Each is required for its source. |
| `CHAT_ALLOWED_WORKSPACES` | not set | Workspace ids that may start work. Required for slack. |
| `CHAT_ALLOWED_TENANTS` | not set | Tenant (organisation) ids that may start work. Required for teams. |
| `CHAT_REPLY_TOKEN` | not set | Secret. The bot token that posts the reply in the thread. |
| `TICKET_WRITE_BACK` | `off` | `on` posts results back, in Slack threads and on trackers (not in Teams yet). |
| `JOB_LEDGER_ENABLED` | `true` | Keeps the job list on disk. Must be `true` for slack and teams. |
| `EVENTS_READ_TOKEN` | not set | Secret. Lets the monitor pages show each ticket's result. Teams itself only ever says "queued", so for teams tickets the monitor pages are the only place the result shows. |
| `DELIVERY_ID_TTL_MINUTES` | `0` (off) | Minutes to remember each message, so a resend is not run twice. Must be above 0 for slack and teams. |

Technical records: ADR 0145 for Slack, linked as [`../decisions/0145-chat-intake-slack.md`](../decisions/0145-chat-intake-slack.md), and ADR 0146 for Teams, linked as [`../decisions/0146-chat-intake-teams-outgoing-webhook.md`](../decisions/0146-chat-intake-teams-outgoing-webhook.md).
