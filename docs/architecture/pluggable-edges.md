# Pluggable edges: sources, routing, chaining

- **Status:** accepted (code built; HTTP wiring in the gateway is a follow-up)
- **Types:** `src/ports/work-event.ts`, `src/ports/source.ts`, `src/ports/workflow.ts`, `src/ports/ticket.ts`, `src/ports/notify.ts`, `src/ports/vcs.ts`
- **Decisions:** [0010](../decisions/0010-neutral-work-event.md), [0011](../decisions/0011-workflow-routing-and-chaining.md), [0015](../decisions/0015-provider-adapters-and-ports.md), [0023](../decisions/0023-source-adapters-from-published-docs.md), [0024](../decisions/0024-json-routing-rules.md), [0025](../decisions/0025-chain-dispatch-and-fingerprint-dedupe.md), [0026](../decisions/0026-file-first-ticket-and-notify-adapters.md)

One webhook route still parses Jira and Azure DevOps payloads straight into a `WorkItem` (`src/gateway/webhook.ts`). The pieces below give a neutral middle, so new sources and new outputs plug in at the edges and the core does not change.

```mermaid
flowchart LR
  subgraph Sources
    S1[generic-json]
    S2[jira, azure-devops-boards, github-issues]
    S3[sentry, incident-io]
    S4[file drop folder]
  end
  Sources -->|WorkEvent| D{Fingerprint<br/>window}
  D -->|new| R[Router<br/>routing rules]
  D -->|repeat| X[dropped]
  R --> W[Workflow]
  W --> K
  subgraph K[Sinks]
    K1[TicketPort: file, stdout, github-issues]
    K3[NotifyPort: file, stdout]
  end
  W -. hand-off .-> D
```

## WorkEvent

Implementation status: built (`src/ports/work-event.ts`).

Every source turns its input into a `WorkEvent`. Key fields:

- `kind`: `ticket`, `defect`, `alert`, `change` or `signal`.
- `fingerprint`: a stable hash of what makes two events the same problem.
- `correlationId`: shared by every event in one chain.
- `parentId`, `hops`: where a handed-off event came from, and how many hand-offs led here.
- `raw`: the original payload. It never reaches a model or a hook. They get `RedactedWorkEvent`.

Sources may also attach `labels` (`LabelledWorkEvent` in `src/ports/source.ts`). Routing rules can match on them. They sit beside the event, not inside `raw`, so the router never reads a vendor payload.

## Sources

Implementation status: built (`src/adapters/source/`). Not yet mounted on HTTP: see "Gateway wiring" below.

A source implements `SourcePort`. `handleWebhook` checks the signature or token *before* it parses. A failed check throws `SourceAuthError` (answer 401). An authentic body of the wrong shape throws `SourcePayloadError` (answer 400). Sources with no webhooks implement `collect({ project, from, to })` (pull mode).

| Adapter | Mode | Authenticity check | Built from |
| --- | --- | --- | --- |
| `generic-json` | push | `x-factory-signature-256: sha256=<hex HMAC of raw body>` | Our spec: [generic-json-format.md](generic-json-format.md) |
| `file` | pull | Folder permissions; project allow-list (`SOURCE_PROJECTS`) | Our spec |
| `github-issues` | push | `X-Hub-Signature-256` | [GitHub webhook payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads#issues), [validating deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) |
| `sentry` | push | `Sentry-Hook-Signature` (hex HMAC) | [Sentry issue alerts](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/issue-alerts/), [Sentry webhooks](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/) |
| `incident-io` | push | `webhook-signature` over `id.timestamp.body`, 5 minute timestamp window | [incident.io webhooks](https://docs.incident.io/api-reference/webhooks), [OpenAPI](https://docs.incident.io/openapi/webhooks.json), [Svix manual check](https://docs.svix.com/receiving/verifying-payloads/how-manual) |
| `slack` | push | `X-Slack-Signature: v0=<hex HMAC of v0:timestamp:body>`, 5 minute timestamp window; `url_verification` answered; retries deduped by the body's `event_id` | [Verifying requests](https://api.slack.com/authentication/verifying-requests-from-slack), [Events API](https://api.slack.com/apis/events-api), [app_mention](https://api.slack.com/events/app_mention), [chat.postMessage](https://api.slack.com/methods/chat.postMessage) (read 2026-12-25; ADR 0145) |
| `teams` | push | `Authorization: HMAC <base64 HMAC of the raw body>`, keyed with the base64-decoded webhook token; 5 minute window on the signed body `timestamp`; retries deduped by the body's `id`; answered in the response | [Create Outgoing Webhooks](https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook) (read 2026-12-26; ADR 0146) |
| `jira` | push | `X-Hub-Signature: sha256=…` | [Jira Cloud webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks); payload parsing reuses `webhook.ts` |
| `azure-devops-boards` | push | Basic auth password, or `x-factory-token` | [Service hook webhooks](https://learn.microsoft.com/en-us/azure/devops/service-hooks/services/webhooks), [events](https://learn.microsoft.com/en-us/azure/devops/service-hooks/events); parsing reuses `webhook.ts` |

All docs were read on 2026-10-22. Each adapter's file header lists the exact fields it reads. **Rule:** build a vendor adapter only from the vendor's published docs, cite the URL, and never invent a field.

Not built: none of the planned sources were skipped. Every vendor's docs could be fetched.

Mapping notes:

- `sentry`: `level` maps `fatal→critical`, `error→high`, `warning→medium`, `info`/`debug→info`. The fingerprint is the issue id, so every event of one issue dedupes together.
- `incident-io`: severity names are set per organisation, so they become a `severity:<name>` label and are never mapped onto our scale. Private incidents send only an id, so they are ignored.
- `slack`: only `app_mention` from a workspace in `CHAT_ALLOWED_WORKSPACES` starts work; listing it also needs its own `SOURCE_SECRETS` entry, `DELIVERY_ID_TTL_MINUTES` above 0 and `JOB_LEDGER_ENABLED=true`. The message text, without the mention of the app, is the ticket body (untrusted text, ADR 0127). A bot's post, an edited message and the app's own user are ignored, so the reply never starts a new run.
- `teams`: only a channel message from a tenant in `CHAT_ALLOWED_TENANTS` starts work; listing it also needs its own `SOURCE_SECRETS` entry (the webhook's security token), `DELIVERY_ID_TTL_MINUTES` above 0 and `JOB_LEDGER_ENABLED=true`. The text, without the webhook's own `<at>` mention and with HTML tags and entities removed, is the ticket body (untrusted text, ADR 0127). A message from a bot or app is ignored. The webhook's HTTP answer is the only reply (`SourcePort.reply`): it says the ticket is queued, with its id, or why nothing was queued. The result is not posted later, and tracker write-back skips `teams` tickets. For both chat sources a retry whose job is already in the job ledger is answered as a duplicate (`SourcePort.deliveryId` sources only).
- `jira`, `azure-devops-boards`: a tracker type of `Bug` or `Defect` gives `kind: defect`, anything else `kind: ticket`.

## Routing rules

Implementation status: built (`src/router/rules.ts`). Set `ROUTING_RULES_PATH`; unset uses the built-in rules (tickets to `ticket-to-pr`, the rest logged).

The rules file is JSON, checked by zod. The router reads rules in order. **The first match wins.** The last rule must be `default: true` with an empty `match`, so every event goes somewhere. The name `log-only` means "log and stop".

```json
{
  "version": 1,
  "rules": [
    { "id": "prod-errors", "match": { "kinds": ["defect", "alert"], "environment": "production", "minSeverity": "medium" }, "workflow": "defect-responder" },
    { "id": "checkout-signals", "match": { "kinds": ["signal"], "labels": ["checkout"] }, "workflow": "risk-capture" },
    { "id": "tickets", "match": { "kinds": ["ticket"] }, "workflow": "ticket-to-pr" },
    { "id": "fallback", "match": {}, "workflow": "log-only", "default": true }
  ]
}
```

Match keys: `kinds`, `sources`, `minSeverity`, `environment`, `service`, `labels` (every listed label must be present). Every listed key must match. Unknown keys are refused.

A rule may also name a `bucket` (`now`, `later` or `noise`) and a `description`. Both are logged with the routing decision, so a person sees why an event went where it went, for example `{ "id": "flaky", "bucket": "noise", "description": "known flaky check", "match": { "kinds": ["alert"] }, "workflow": "log-only" }` ([ADR 0113](../decisions/0113-triage-buckets-quiet-notices-evidence.md)).

A `log-only` rule may add a safety net, `"escalate": { "after": 3, "workflow": "file-defect" }`: when the same alert (same fingerprint) is seen for the third time inside the dedupe window, that workflow runs once ([ADR 0116](../decisions/0116-quiet-rules-escalate-on-repeat.md)).

A bad file stops the gateway at startup with one line per problem: not JSON, a missing or misplaced default, a duplicate rule id, an unknown key, or a workflow name no workflow has. `npm run doctor` reports the same lines.

## Chaining

Implementation status: built (`src/router/dispatcher.ts`, `src/dedupe/sqlite-dedupe.ts`).

`dispatch(event, deps)` runs the routed workflow through `WorkflowCatalog.run`, then follows its `Handoff`:

- **When.** `on_success` hands off after `completed`. `always` hands off after any run that started. `on_gate_confirmed` hands off after `completed`; a `paused` run records `handoff_deferred` and the gate's resume path owns the rest.
- **Hop limit.** The smallest limit seen in the chain wins (default 3). A hand-off whose `hops` would pass it is refused and logged.
- **Cycle detection.** The chain's `visited` list holds every workflow id already run. A hand-off to one of them is refused.
- **Dedupe.** Every event, handed-off ones included, must claim its fingerprint in the `event_fingerprints` table (same SQLite file as the rest). A repeat inside `DEDUPE_WINDOW_MINUTES` (default 30) is dropped. Claim and write are one transaction.
- **Correlation id.** Copied to every handed-off event, every log line and the trail. `parentId` points at the event that caused it.

The dispatcher returns a trail of ids and names only: no titles, bodies or payloads. Run events go to the engine's `events` sink as usual.

Try it offline: `npx tsx scripts/sample-chain.ts`. A generic-json defect is routed to a workflow that files a ticket. That hands off once to a workflow that sends a notice. The notice workflow's hand-off back is refused as a cycle, and a repeat of the alert is dropped.

## Ticket and notice sinks

Implementation status: built (`src/adapters/ticket/`, `src/adapters/notify/`).

| Port | Adapter | Notes |
| --- | --- | --- |
| `TicketPort` | `file` (default) | `TKT-0001.json` and `.md` per ticket under `TICKET_DIR`. Refs are checked against a strict pattern. |
| `TicketPort` | `stdout` | One JSON line per call. |
| `TicketPort` | `github-issues` | REST API, pinned version `2022-11-28`. Needs `TICKET_TOKEN`. Built from [create an issue](https://docs.github.com/en/rest/issues/issues#create-an-issue), [update an issue](https://docs.github.com/en/rest/issues/issues#update-an-issue), [create a comment](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment). |
| `TicketPort` | `jira` | Comments only (a dry-run create returns a preview with a warning), REST v2 (`POST /rest/api/2/issue/{key}/comment`). Needs `TICKET_TOKEN` and `TICKET_URL`; `TICKET_USER` set means basic auth (cloud), unset means a bearer token (self-hosted). Built from [add comment](https://developer.atlassian.com/cloud/jira/platform/rest/v2/api-group-issue-comments/#api-rest-api-2-issue-issueidorkey-comment-post) and [basic auth](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/). |
| `TicketPort` | `azure-devops-boards` | Comments only: one JSON Patch `add` of `/fields/System.History`, api-version `7.1`, HTML-escaped. Needs `TICKET_TOKEN` and `TICKET_URL` (or `VCS_ORG_URL`, https only). Built from [update a work item](https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update?view=azure-devops-rest-7.1). |
| `NotifyPort` | `file` (default) | One markdown file per notice under `NOTIFY_DIR/<channel>/`. |
| `NotifyPort` | `stdout` | One JSON line per notice. |

Every adapter redacts title and body text (`redactText`) before it writes or sends, as a second line behind the caller.

Write-back (`TICKET_WRITE_BACK=on`, ADR 0131): after an event of kind `ticket` from `POST /sources/:id` finishes, or a work item from `POST /webhooks/jira-or-ado`, `src/gateway/write-back.ts` posts one comment on the ticket it came from. `originTicketRef` and `originWorkItemRef` in `src/adapters/ticket/index.ts` find that ticket: `github-issues` reads the issue from the event's `origin` link; `jira` and `azure-devops-boards` accept the `origin` link only when it is under `TICKET_URL` and names the event's own key or number, and always send to `TICKET_URL`; `stdout` prints under the correlation id; `file` posts nothing because it only holds tickets it created. The tracker parser (`src/gateway/webhook.ts`) keeps that link from the payload and drops the tracker's echo of the factory's own comment.

## Gateway wiring

Not done in this change: `src/gateway/**` is owned elsewhere. The lines to add are in the report for the parent and in ADR 0023.

## Open questions

1. Should `webhook.ts` be retired once `/sources/jira` and `/sources/azure-devops-boards` are mounted, or kept for existing hook URLs?
2. Should the dedupe window be per source (an incident tool resends updates on purpose)?
3. Who may change the routing rules file in production? Today it is a mounted file, so whoever can deploy.
4. Should the `file` source run on a timer inside the gateway, or from an outside scheduler hitting a route?
