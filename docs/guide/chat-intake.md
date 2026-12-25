# Start work from a chat thread (Slack) and get the result back there

A person asks for work in a Slack thread and gets the result back in that thread.

## What it is for

A person mentions the factory's app in a Slack channel or thread, for example "@factory add a greet helper to Acme Widgets". The factory turns that message into a ticket, runs it, and, if you turn on write-back, replies in the same thread with the result. It is off by default. Microsoft Teams is not supported yet; the technical record below explains why and what is planned.

## How to turn it on

You need:

- A Slack app in your workspace, which you create at the Slack apps page. Two values from it go to the factory:
  - the **signing secret** (Basic Information page): a key Slack uses to sign every request, so the factory can tell a real request from a forged one;
  - the **bot token** (OAuth & Permissions page, starts with `xoxb-`), only if you want replies. It needs the `chat:write` scope (the permission to post messages) and the `app_mentions:read` scope (the permission to see messages that mention the app).
- The gateway reachable from the internet at `https://<your gateway>/sources/slack`.

Keep both values out of any file you commit. Put them in the shell that starts the gateway. Then:

1. Add the source: `npm run factory -- config set SOURCE_ADAPTERS=generic-json,slack` (keep the sources you already use in the list).
2. Give the factory the signing secret, in the shell that starts the gateway: `SOURCE_SECRETS='{"slack":"<signing secret>"}'`. `SOURCE_SECRETS` holds one signing secret per source, as JSON; add `slack` beside any entries you already have.
3. Optional, to get replies: set `CHAT_REPLY_TOKEN=<bot token>` in the same shell and `npm run factory -- config set TICKET_WRITE_BACK=on`.
4. Optional but advised: `npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60`, so the factory remembers each Slack message for an hour and does not start the work again when Slack resends it.
5. Restart the gateway.
6. In the Slack app, open Event Subscriptions, turn events on and enter `https://<your gateway>/sources/slack` as the Request URL. Slack sends a check request; the factory answers it and Slack shows "Verified". Under "Subscribe to bot events" add `app_mention`, and save.
7. Invite the app to the channel: `/invite @<app name>`.

## What happens, step by step

1. A person writes a message that mentions the app. Slack sends it to `/sources/slack`.
2. The factory checks the signature: the request must be signed with your signing secret and sent within the last 5 minutes. Anything else is refused with HTTP 401 (not authorised), and nothing runs. This stops forged requests and stops an old request from being sent again later.
3. The message text, without the mention, becomes the ticket: the first line is the title, the whole message is the body. The text is treated as untrusted: the agent may read it as a description of the work, but it cannot change the factory's rules.
4. The factory ignores messages posted by a bot, edited messages, and messages from the app itself, so its own reply never starts a new run.
5. If Slack does not get an answer within 3 seconds it sends the same message again. The factory recognises the message by Slack's event id and answers "duplicate" instead of running it twice (with `DELIVERY_ID_TTL_MINUTES` set; without it, only a resend that arrives while the first run is still waiting is caught).
6. The ticket runs through the [ticket pipeline](ticket-pipeline.md) as usual.
7. With write-back on, one reply goes in the thread, in the same words as a tracker comment ([write-back](write-back.md)): "Update from the software factory:" and the pull request link, the pushed branch, "no changes were needed", or that the work is held for a person. The message's own text is never repeated, and secrets are masked.

## Where you see the result

- In the Slack thread: one reply from the app. It goes only to the thread the message came from, and only through Slack's own address for posting (`https://slack.com/api/chat.postMessage`). The channel and thread are read from Slack's signed request, never from the words in the message, so a message cannot send the reply somewhere else.
- In the gateway log: `result posted back on the ticket` with the reply's id.

When no reply appears:

- The gateway log says `could not post the result back on the ticket` with `status`: the token is wrong, lacks `chat:write`, or the app is not in the channel (Slack's error code is in the message, for example `not_in_channel`).
- No log line at all: check that `TICKET_WRITE_BACK=on`, that `CHAT_REPLY_TOKEN` is set in the gateway's shell, and that `slack` is in `SOURCE_ADAPTERS`.
- A run paused at a human gate (a step that waits for a person's approval) gets no reply until it finishes.

Anyone in a channel the app is in can start work. Invite the app only to channels whose members may ask the factory for work.

## How to turn it off

1. Remove `slack` from `SOURCE_ADAPTERS` and restart the gateway.
2. To keep intake but stop replies, unset `CHAT_REPLY_TOKEN` or set `TICKET_WRITE_BACK=off`, and restart.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `SOURCE_ADAPTERS` | `generic-json` | Add `slack` to listen on `POST /sources/slack`. |
| `SOURCE_SECRETS` | not set | JSON; the `slack` entry is the app's signing secret. |
| `CHAT_REPLY_TOKEN` | not set | Secret. The bot token that posts the reply in the thread. |
| `TICKET_WRITE_BACK` | `off` | `on` posts results back, here and on trackers. |
| `DELIVERY_ID_TTL_MINUTES` | `0` (off) | Minutes to remember each message, so a resend is not run twice. |

Technical record: ADR 0145, linked as [`../decisions/0145-chat-intake-slack.md`](../decisions/0145-chat-intake-slack.md).
