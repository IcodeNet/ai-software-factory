# Send a ticket: how work reaches the factory

A ticket reaches the gateway (the server that receives work) as a signed message, and the gateway checks it before it queues anything.

## What it is for

The factory only works on tickets that reach its gateway. This page shows every way in: a signed web message from your ticket tool, a message from your own program, and the **Send a ticket** form in the local console. Every way is checked before any work starts, so a stranger cannot send work.

## How to turn it on

It is always on. The gateway needs one secret, `WEBHOOK_SECRET`, or it will not start. Everything else below is optional.

1. Set the secret in your shell: `export WEBHOOK_SECRET="$(openssl rand -hex 32)"`. It must be at least 16 characters. Use the same value in the shell that starts the gateway and in the shell that starts the console, or the console's signed tickets get a `401`.
2. Start the gateway: `npm start`.
3. Pick the way in (see the next section). The tools that send tickets must hold the same secret.
4. Optional: give one source its own secret with `SOURCE_SECRETS` (a JSON object, shell only). A source with no entry uses `WEBHOOK_SECRET`.
5. Optional: turn on ticket templates, repeat-delivery checks and the rate limit (see "Settings").

## What happens, step by step

1. **A message arrives.** There are three kinds of door:
   - `POST /sources/generic-json`: the plain format for your own scripts and for the console form. It is signed with the header `x-factory-signature-256: sha256=<code>`, where the code is the HMAC-SHA256 (a keyed fingerprint) of the exact body, made with `WEBHOOK_SECRET`. This source is on by default.
   - `POST /sources/:id` for a ticket tool, where `:id` is one of `jira`, `azure-devops-boards`, `github-issues`, `sentry` or `incident-io`. Each one checks the signature its vendor sends. `jira` uses `X-Hub-Signature`. `azure-devops-boards` accepts Basic auth with the secret as the password, or the secret in `x-factory-token`. Pick which sources are open with `SOURCE_ADAPTERS`; the default is `generic-json` only. An id that is not open gets `404 unknown source`.
   - `POST /webhooks/jira-or-ado`: the older route. It still works and takes a Jira or Azure DevOps message. It accepts `X-Hub-Signature` (or `X-Hub-Signature-256`) or the secret in `x-factory-token`. Prefer the `/sources/:id` doors for anything new.
2. **Rate limit first.** If `WEBHOOK_RATE_LIMIT_PER_MINUTE` is above 0, each source gets that many requests a minute. Extra requests get `429 rate limit exceeded` and a `Retry-After` header. Each source counts on its own. The limit is off by default.
3. **The signature is checked.** A wrong or missing signature gets `401 invalid or missing signature`. Sign the exact bytes you send. Change one character after signing and you get a `401`.
4. **The body is read.** A body the source cannot read gets `400 payload not accepted`, with an `issues` list that names the field. A body over `REQUEST_BODY_LIMIT` gets `413`.
5. **The ticket template is applied** (older route only). If `TICKET_TEMPLATE_DIR` is set, the older route checks the ticket against the matching template (a JSON file that lists the fields a ticket must have). A ticket that misses a required field gets `400 work item does not match the ticket template`, plus `missing` and `unclear` lists that name the fields. Nothing is queued. The author fixes the ticket and the tracker sends it again. The `/sources/:id` doors do not apply templates.
6. **Repeat deliveries are dropped.** Some senders resend a message with the same delivery id. If `DELIVERY_ID_TTL_MINUTES` is above 0, the gateway remembers the id for that long (it stores only hashes, never the text). A repeat with the same body gets `200` with `"status":"duplicate"` and nothing new is queued. The same id with a different body gets `409 conflict`. This works for senders that name a delivery id: `jira` (`x-atlassian-webhook-identifier`), `github-issues` (`x-github-delivery`), `incident-io` (`webhook-id`) and `sentry` (`request-id`). The `generic-json` and `azure-devops-boards` doors have no delivery id, so they are never checked this way. The older route reads the Jira header.
7. **Old signed messages are refused** (incident.io only). If `WEBHOOK_MAX_AGE_SECONDS` is above 0 and the signed send time is older, the answer is `401`.
8. **The ticket is queued.** The gateway answers `202` at once and works on the ticket later, one at a time. The `/sources/:id` doors reply `{"status":"queued","accepted":1,"ignored":false}`. The older route replies `{"status":"queued","ticketId":"..."}`. `accepted` can be `0` when the same problem is already known (the same title and kind), or `ignored` can be `true` when the message holds nothing the source cares about.
9. **Only a `ticket` becomes code.** By default the router sends only the kind `ticket` to the code workflow. The kinds `defect`, `alert`, `change` and `signal` are logged unless a routing rule picks them up.

**The console form.** In the local console, open the Dashboard and find **Send a ticket**. Pick a **Kind**, type a **Title** (up to 1000 characters) and a **Description**, and press **Send ticket**. The console makes an id that starts with `ui-`, signs the message with `WEBHOOK_SECRET` for you, and posts it to `/sources/generic-json` on the gateway. The secret never appears on the page and is never typed into it. If `WEBHOOK_SECRET` is missing where the console started, the form says so and shows a Fix. If the gateway does not answer, the form says it did not answer.

**Sending from your own program.** Make the body, sign it, and post it:

```sh
body='{"version":1,"id":"my-1","kind":"ticket","title":"Add a line to the README","body":"Add one line at the end of README.md: Hello."}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -s -X POST localhost:3000/sources/generic-json -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$body"
```

The fields are `version` (always `1`), `id`, `kind`, `title`, and an optional `body`. A batch looks like `{"events":[...]}` and holds 1 to 100 events. One bad event rejects the whole batch.

## Where you see the result

- The answer to your request: `202` with `queued` means the gateway accepted it. `401`, `400`, `404`, `409`, `413` and `429` mean it refused it, and the body says why.
- The form shows a line such as "Sent as ui-… The gateway queued it. Watch the Dashboard for its state and result." A repeat shows "was already sent. Nothing new was queued."
- The Dashboard jobs table: one row per ticket, with its state and result.
- A template check: run `npm run factory -- doctor`. With `TICKET_TEMPLATE_DIR` set, it adds a `ticket-templates` row that lists the kinds it loaded. A bad template folder also stops the gateway at startup.

## How to turn it off

1. You cannot turn the signed door off. A request without a valid signature is always refused.
2. To close a source, leave its id out of `SOURCE_ADAPTERS` (for example `npm run factory -- config set SOURCE_ADAPTERS=generic-json`) and restart the gateway.
3. To turn off ticket templates, clear the setting with `npm run factory -- config unset TICKET_TEMPLATE_DIR` and restart.
4. To turn off the repeat check or the rate limit, set `DELIVERY_ID_TTL_MINUTES=0` or `WEBHOOK_RATE_LIMIT_PER_MINUTE=0` and restart.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `WEBHOOK_SECRET` | none, required | The shared secret that signs tickets. At least 16 characters. Shell or `.env` only. |
| `SOURCE_ADAPTERS` | `generic-json` | Which `/sources/:id` doors are open. |
| `SOURCE_SECRETS` | not set | A secret per source, as JSON. A source with no entry uses `WEBHOOK_SECRET`. |
| `TICKET_TEMPLATE_DIR` | not set | Folder of ticket templates. Turns on the template check on the older route. |
| `DELIVERY_ID_TTL_MINUTES` | `0` (off) | How long a sender's delivery id is remembered. |
| `WEBHOOK_RATE_LIMIT_PER_MINUTE` | `0` (off) | Requests a minute per source. Extra requests get `429`. |
| `WEBHOOK_MAX_AGE_SECONDS` | `0` (off) | Refuses signed messages older than this. incident.io only. |
| `REQUEST_BODY_LIMIT` | `256kb` | The biggest body the gateway reads. Bigger gets `413`. |
| `PORT` | `3000` | The port the gateway listens on. |

Technical record: [ADR 0097](../decisions/0097-send-a-ticket.md), [ADR 0023](../decisions/0023-source-adapters-from-published-docs.md), [ADR 0022](../decisions/0022-ticket-templates.md), [ADR 0051](../decisions/0051-delivery-id-idempotency.md), [ADR 0079](../decisions/0079-delivery-id-with-a-different-body-is-a-conflict.md), [ADR 0052](../decisions/0052-webhook-rate-limit.md), [ADR 0053](../decisions/0053-signed-timestamp-max-age.md).
