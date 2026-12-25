# 0145. Chat intake: start a ticket from a Slack thread and reply there

- **Status:** proposed
- **Date:** 2026-12-25

This is parity plan step 9, part 3, in [02-how-we-build-it.md](../software-factory/02-how-we-build-it.md) ("Intake and write-back"). Parts 1 and 2 are [ADR 0131](0131-ticket-write-back.md).

## Context

Other software factories let a person start work from a chat thread and get the result back in that thread. Ours took tickets only from trackers, monitors, the console form and signed JSON. A chat message is short, written by anyone in the channel, and its sender retries when the answer is slow, so it needs the same checks as the other sources: a signature, a replay window, retry dedupe and untrusted text.

## Decision

1. **Slack Events API `app_mention`, not a slash command.** A person writes `@factory add a greet helper` in a channel or thread. The mention carries the channel and the message time, so the reply can go in that thread, and Slack documents a stable `event_id` for its retries. A slash command was left out: Slack does not offer slash commands inside threads, its body is form-encoded, and its reply address (`response_url`) expires after 30 minutes, which is shorter than many runs. The source id is `slack` (`src/adapters/source/slack.ts`), off unless listed in `SOURCE_ADAPTERS`.
2. **Signature first.** `X-Slack-Signature` must equal `v0=` plus the hex HMAC-SHA256 of `v0:<X-Slack-Request-Timestamp>:<raw body>`, keyed with the app's signing secret, compared in constant time (`secretsMatch`). A timestamp more than 5 minutes from now is refused (Slack's own advice), so a captured request cannot be replayed later, and changing the timestamp breaks the signature. The signing secret is the `slack` entry in `SOURCE_SECRETS`, the existing per-source secret setting; no new secret mechanism.
3. **The URL check is answered, and signed too.** Slack's `url_verification` request is checked like any other, then answered 200 with its `challenge`. `SourcePort` gains an optional `handshake`; the `/sources/:id` route calls it before `handleWebhook`. No other source has one, so their routes are unchanged.
4. **Retries are deduped by the body's id.** Slack retries a delivery up to three times with the same body and a new timestamp. The id is the body's `event_id`, not a header, so `SourcePort` gains an optional `deliveryId`, read after the signature passed, and the route uses it in place of the header table. The delivery-id store (`DELIVERY_ID_TTL_MINUTES`, off by default) answers a retry 200 `duplicate`; without it, a retry that arrives while the first run is queued is answered `already_queued` by the queue. `WEBHOOK_MAX_AGE_SECONDS` reads the signed Slack timestamp too.
5. **The message is untrusted text.** The text, with the `<@…>` mention removed, becomes the ticket body; its first line (up to 120 characters) the title. It reaches prompts only through `untrustedBlock` as every ticket does (ADR 0127), and is masked before it is stored or logged (ADR 0021, `redactText`). An empty message after the mention starts nothing.
6. **Loop guard.** A mention posted by a bot (`bot_id`), an edited or otherwise sub-typed message, a message with no person, or one from the app's own user (`authorizations[].user_id`) is ignored. The reply never mentions the app and is escaped, so it cannot trigger another mention either.
7. **Reply in the same thread, behind `TICKET_WRITE_BACK`.** With `TICKET_WRITE_BACK=on` and a bot token in the new secret setting `CHAT_REPLY_TOKEN`, the result is posted with `chat.postMessage` and `thread_ts`, in the same words as ADR 0131 (`writeBackText`, masked by `redactText`). It is one more write-back beside the tracker one, built in `buildWriteBacks`; a chat ticket goes only to its thread, never to the tracker. The text is escaped (`&`, `<`, `>`), so a branch name cannot become `<!channel>`; link previews are off.
8. **The target never comes from the text.** The address is the fixed `https://slack.com/api/chat.postMessage`. The channel and thread come from the signed event's structured fields, checked against Slack's id shapes, and are kept on the event as one origin link `https://slack.com/archives/<channel>/p<ts>`, so a job recovered after a restart can still reply. Write-back reads that link back only in that exact shape, only for a `slack` ticket, and the reply adapter checks the channel and time again before it sends. Any other link posts nothing.
9. **Microsoft Teams is not in this part.** The planned shape is an outgoing webhook: `Authorization: HMAC <base64>` over the raw body, keyed with the base64-decoded shared secret, answered in the webhook response. That response must come within about 5 seconds, so it could only say "queued", never the result; posting the result later needs the Bot Framework (a bot registration, token checks against the vendor's signing keys, and a stored conversation reference), which is a larger change than this part's budget. Teams is listed on the roadmap.

## Consequences

- A person can start factory work from a Slack thread and see the pull request link (or "held", or "no changes") in the same thread.
- Two optional methods on `SourcePort`; existing sources are unchanged.
- One new secret setting, `CHAT_REPLY_TOKEN`. Without it, chat tickets run but get no reply.
- Not tested against a live Slack workspace; the request shapes follow the cited docs and are covered by tests with fixed signatures and a fake fetch.
- Watch: anyone in a channel the app is in can start a run. Invite the app only to channels whose members may ask for work; a channel allow-list is a possible follow-up.
- Watch: the delivery-id store is off by default; set `DELIVERY_ID_TTL_MINUTES` (for example 60) so a retry after the run finished does not start it again.

## Where it lives in code

- `src/adapters/source/slack.ts` (source, `slackThreadRefOf`, `createSlackThreadReply`), `src/adapters/source/index.ts` (`buildChatReply`)
- `src/ports/source.ts` (`handshake`, `deliveryId`), `src/gateway/app.ts` (`/sources/:id`), `src/gateway/webhook.ts` (`signedTimestampMs`)
- `src/gateway/write-back.ts` (`buildWriteBacks`)
- `src/config/env.ts`, `src/cli/settings-meta.ts` (`CHAT_REPLY_TOKEN`, `slack` in `SOURCE_ADAPTER_IDS`)
