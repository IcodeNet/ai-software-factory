# Start work from a chat thread (Slack) and get the result back there

A person asks for work in a Slack thread and gets the result back in that thread.

## What it is for

A person mentions the factory's app in a Slack channel or thread, for example "@factory add a greet helper to Acme Widgets". The factory turns that message into a ticket, runs it, and, if you turn on write-back, replies in the same thread with the result. It is off by default. Microsoft Teams is not supported yet; the technical record below explains why and what is planned.

## How to turn it on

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
3. Turn on the memory of delivered messages: `npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60`. Slack resends a message when it gets no quick answer; this makes the factory remember each message for an hour and not run it twice. The factory refuses to start with the slack source while this is `0`.
4. Give the factory the signing secret, in the shell that starts the gateway: `export SOURCE_SECRETS='{"slack":"<signing secret>"}'`. `SOURCE_SECRETS` holds one signing secret per source, as JSON; add `slack` beside any entries you already have.
5. Optional, to get replies: `export CHAT_REPLY_TOKEN=<bot token>` in the same shell, and `npm run factory -- config set TICKET_WRITE_BACK=on`.
6. Start (or restart) the gateway from that same shell.
7. In the Slack app, open Event Subscriptions, turn events on and enter `https://<your gateway>/sources/slack` as the Request URL. Slack sends a check request; the factory answers it and Slack shows "Verified". Under "Subscribe to bot events" add `app_mention`, and save.
8. Invite the app to the channel: `/invite @<app name>`.

If a setting is missing, the gateway stops at start-up with one line per problem, each ending in a `Fix:` command.

## What happens, step by step

1. A person writes a message that mentions the app. Slack sends it to `/sources/slack`.
2. The factory checks the signature: the request must be signed with your signing secret and sent within the last 5 minutes. Anything else is refused with HTTP 401 (not authorised), and nothing runs. This stops forged requests and stops an old request from being sent again later.
3. The factory checks the workspace id against `CHAT_ALLOWED_WORKSPACES`. A message from another workspace starts nothing; the log says `chat event ignored: the workspace is not in CHAT_ALLOWED_WORKSPACES` with its id.
4. The message text, without the mention of the app, becomes the ticket (mentions of people are kept): the first line is the title, the whole message is the body. The text is treated as untrusted: the agent may read it as a description of the work, but it cannot change the factory's rules.
5. The factory ignores messages posted by a bot, edited messages, and messages from the app itself, so its own reply never starts a new run.
6. If Slack does not get an answer within 3 seconds it sends the same message again. The factory recognises the message by Slack's event id and answers "duplicate" instead of running it twice, even after the first run has finished (for `DELIVERY_ID_TTL_MINUTES`).
7. The ticket runs through the [ticket pipeline](ticket-pipeline.md) as usual.
8. With write-back on, one reply goes in the thread, in the same words as a tracker comment ([write-back](write-back.md)): "Update from the software factory:" and the pull request link, the pushed branch, "no changes were needed", or that the work is held for a person. The message's own text is never repeated, and secrets are masked.

## Where you see the result

- In the Slack thread: one reply from the app. It goes only to the thread the message came from, and only through Slack's own address for posting (`https://slack.com/api/chat.postMessage`). The channel and thread are read from Slack's signed request, never from the words in the message, so a message cannot send the reply somewhere else.
- In the gateway log: `result posted back on the ticket` with the reply's id.

When no reply appears:

- The gateway log says `could not post the result back on the ticket` with `status`: the token is wrong, lacks `chat:write`, or the app is not in the channel (Slack's error code is in the message, for example `not_in_channel`).
- No log line at all: check that `TICKET_WRITE_BACK=on`, that `CHAT_REPLY_TOKEN` is exported in the gateway's shell, that `slack` is in `SOURCE_ADAPTERS`, and that the workspace is in `CHAT_ALLOWED_WORKSPACES`.
- A run paused at a human gate (a step that waits for a person's approval) gets no reply until it finishes.

Anyone in a channel the app is in, in an allowed workspace, can start work. Invite the app only to channels whose members may ask the factory for work.

## How to turn it off

1. Remove `slack` from `SOURCE_ADAPTERS` and restart the gateway.
2. To keep intake but stop replies, unset `CHAT_REPLY_TOKEN` or set `TICKET_WRITE_BACK=off`, and restart.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `SOURCE_ADAPTERS` | `generic-json` | Add `slack` to listen on `POST /sources/slack`. |
| `SOURCE_SECRETS` | not set | JSON; the `slack` entry is the app's signing secret. Required for slack. |
| `CHAT_ALLOWED_WORKSPACES` | not set | Workspace ids that may start work. Required for slack. |
| `CHAT_REPLY_TOKEN` | not set | Secret. The bot token that posts the reply in the thread. |
| `TICKET_WRITE_BACK` | `off` | `on` posts results back, here and on trackers. |
| `DELIVERY_ID_TTL_MINUTES` | `0` (off) | Minutes to remember each message, so a resend is not run twice. Must be above 0 for slack. |

Technical record: ADR 0145, linked as [`../decisions/0145-chat-intake-slack.md`](../decisions/0145-chat-intake-slack.md).
