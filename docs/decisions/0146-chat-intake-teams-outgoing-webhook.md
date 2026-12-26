# 0146. Chat intake: Microsoft Teams (part 1, outgoing webhook)

- **Status:** accepted
- **Date:** 2026-12-26

This follows [ADR 0145](0145-chat-intake-slack.md) (Slack), whose item 10 sketched this shape. It is parity plan step 9 in [02-how-we-build-it.md](../software-factory/02-how-we-build-it.md) ("Intake and write-back").

## Context

The owner chose Microsoft Teams as the next chat source (26 Dec 2026). Teams offers two ways for a channel to reach outside code:

- An **outgoing webhook**: a team owner creates it in the team's Apps page, names it, and gives a callback address. When someone @mentions it in a channel, Teams POSTs the message to that address and shows the HTTP answer as a reply. It needs no app registration. Microsoft's docs still support it (read 2026-12-26, [Create Outgoing Webhooks](https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook)). The Office 365 connectors retired in 2026 are the *incoming* kind, a different feature.
- A **Bot Framework bot**: an app registration, token checks against the vendor's signing keys, and a stored conversation reference, so it can post at any time later.

The outgoing webhook must answer within about 5 seconds, which is far shorter than a run. So it can say "queued", but it cannot post the result.

## Decision

1. **Part 1 is the outgoing webhook only.** The source id is `teams` (`src/adapters/source/teams.ts`), off unless listed in `SOURCE_ADAPTERS`. With it unlisted, `POST /sources/teams` answers 404 `unknown source`, the same as Slack.
2. **Signature first, before the JSON is read.** The `Authorization` header must be `HMAC <base64>`, where the value is the base64 HMAC-SHA256 of the raw UTF-8 body, keyed with the base64-decoded security token Teams shows when the webhook is created. It is compared in constant time (`secretsMatch`). A missing, malformed or wrong value is a 401 and the body is never parsed. The token is the `teams` entry in `SOURCE_SECRETS`. There is no fallback to `WEBHOOK_SECRET`, as for Slack: start-up refuses `teams` without its own entry, and refuses an entry that is not base64 of at least 16 bytes, each with a `Fix:` line.
3. **A replay window on the signed time.** The HMAC header carries no time, but the body's `timestamp` is inside the signature. A message whose `timestamp` is more than 5 minutes from now is a 401, so a captured request cannot be sent again later. `WEBHOOK_MAX_AGE_SECONDS` reads only headers, so it does not apply here.
4. **Only allowed tenants.** New setting `CHAT_ALLOWED_TENANTS`, a comma list of tenant (organisation) ids in GUID form, required when `teams` is listed. It is the Teams counterpart of `CHAT_ALLOWED_WORKSPACES`: a neutral name, required, and an empty list refuses start-up. The tenant is read from `channelData.tenant.id`, else `conversation.tenantId`. A signed message from any other tenant starts nothing; it is answered "this organisation is not allowed to start work here" and logged with the id. A missing or badly shaped tenant id is a 400. Each webhook has its own token, so this is a second fence behind the signature.
5. **Retries are deduped by the body's id.** The message `id` is read through `SourcePort.deliveryId`, the same delivery-id store as Slack. Start-up refuses `teams` while `DELIVERY_ID_TTL_MINUTES` is 0; its `Fix:` line sets 60. A repeat is answered "already received" and not queued again. Two gaps found in review are closed for both chat sources:
   - The receipt is on disk, so the job must be too: start-up refuses `teams` and `slack` when `JOB_LEDGER_ENABLED` is false. Otherwise a restart would lose a job kept only in memory, and the sender's resend would be answered "already received".
   - The job row is written before the receipt, so a crash between the two leaves a job with no receipt. For a source that reads its delivery id from the body (its event id is the message id), the route also asks the job ledger (`hasKeySince`, over the same `DELIVERY_ID_TTL_MINUTES` window) and answers a retry whose job is already recorded as a duplicate. Tracker sources are not checked this way, since sending the same issue again is a real new request there.
6. **The message is untrusted text.** Teams sends the text as HTML. The webhook's own mention (`<at>Name</at>`, found through the `mention` entity whose `mentioned.id` is the activity's `recipient.id`, or, with no recipient, a mention of a `28:` bot id) is removed. Then every other tag is removed with its text kept (so `<at>Jane</at>` becomes `Jane`), and HTML entities are decoded. The result is the ticket body; its first line (up to 120 characters) the title. It reaches prompts only through `untrustedBlock` (ADR 0127) and is masked before it is stored or logged. An empty message after the mention starts nothing.
7. **Loop guard.** A message whose sender has `role: bot`, whose sender id begins `28:` (a bot or app in Bot Framework ids), or which has no sender, is ignored. Any activity type other than `message` is ignored.
8. **The answer is the reply.** `SourcePort` gains an optional `reply(request, outcome)`. The `/sources/:id` route calls it, after `handleWebhook` accepted the request, with what it did (queued, already queued, duplicate, conflict, shutting down), and sends the shape it returns. Other sources do not have it, so their answers are unchanged. For `teams` it is HTTP 200 `{"type":"message","text":"..."}`: "Queued as ticket teams:<id>." or the reason nothing was queued. Every answer that reaches `reply` is HTTP 200, including the two that queue nothing for a reason outside the message: a conflict and a queue that cannot take the job. This was first a 409 and a 503. It changed (follow-up to #154) because Microsoft's outgoing-webhook page documents only the 200-message reply and no resend on failure, and Teams is reported to show a generic "there was a problem" error in place of any text for other answers (a Microsoft Q&A report, not the docs). A non-200 would hide the reason and buy no retry, so the text tells the person what to do instead:
   - **Can't take it** (shutting down, or a failed ledger write): "the factory cannot take this right now. Send the message again in a minute." No receipt is written, so a resend of that message is taken as new.
   - **Conflict** (the message id is already stored with a different body): "Write it as a new message." The route does not replace the stored receipt, so sending the same delivery again stays a conflict until the receipt expires (`DELIVERY_ID_TTL_MINUTES`). A new Teams message has a new id and is taken as new. It names only the ticket id, never the message's own words. The route never waits for the run, so the answer comes inside the 5 seconds. A refused signature stays a plain 401, and a bad payload a plain 400.
9. **No result is posted later.** `teams` is in `CHAT_SOURCE_IDS`, so tracker write-back skips its tickets, and `buildChatReply` builds no reply for it. People see the result on the factory's monitor pages, which need `EVENTS_READ_TOKEN`; start-up logs a warning when `teams` is listed without it.

## Not covered

- **Part 2, the Bot Framework bot.** It would register a bot, check each request's token against the vendor's published signing keys, store the conversation reference from the first message, and post the result into the same reply chain when the run ends, like Slack's thread reply. It is larger than this part's budget and is on the roadmap.
- One webhook per gateway: `SOURCE_SECRETS` holds one token, and each webhook (one per team) has its own. Several teams would need several tokens.
- Cards in the answer. Plain text is enough to say "queued".
- Not tested against a live Teams tenant; the request shape follows the cited docs and the Bot Framework activity schema, and is covered by tests with fixed signatures.

## Consequences

- A person can start factory work from a Teams channel and see at once that it is queued, with the ticket id.
- One more optional method on `SourcePort`; existing sources are unchanged.
- One new setting, `CHAT_ALLOWED_TENANTS` (151 settings in all). Listing `teams` also requires its own `SOURCE_SECRETS` entry and `DELIVERY_ID_TTL_MINUTES` above 0.
- Slack now also needs `JOB_LEDGER_ENABLED=true` (the default), refused at start-up otherwise.
- Watch: anyone in a team where the webhook was created, in an allowed tenant, can start a run. Create it only in teams whose members may ask for work.

## Where it lives in code

- `src/adapters/source/teams.ts` (source, `plainRequestText`), `src/adapters/source/index.ts` (`buildSource`, `CHAT_SOURCE_IDS`)
- `src/ports/source.ts` (`reply`, `InboundOutcome`, `SourceReply`), `src/gateway/app.ts` (`/sources/:id`)
- `src/config/env.ts` (`CHAT_ALLOWED_TENANTS`, the start-up checks), `src/cli/settings-meta.ts`
- `src/ledger/job-ledger.ts` (`hasKeySince`), `src/ledger/wire.ts` (`alreadyRecordedFor`), `chatStartupWarnings` in `src/adapters/source/index.ts`
