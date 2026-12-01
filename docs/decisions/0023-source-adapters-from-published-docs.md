# 0023. Source adapters built from published docs

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0010 fixed one neutral `WorkEvent`. Each source now needs an adapter that checks authenticity and maps one vendor payload. A field guessed from memory looks right and then fails in production. The existing Jira and Azure DevOps parser in `src/gateway/webhook.ts` is tested and stays as it is.

## Decision

1. `generic-json` is our own format, specified in [generic-json-format.md](../architecture/generic-json-format.md) before any code. It is the default source. The `file` source reads the same shape from a drop folder (pull mode).
2. A vendor adapter is built only from that vendor's published docs. The file header cites each URL, the date read and the exact fields read. Fixtures keep only documented fields, with invented values.
3. Docs used (read 2026-10-22):
   - `github-issues`: https://docs.github.com/en/webhooks/webhook-events-and-payloads#issues, https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries, https://docs.github.com/en/rest/issues/issues#get-an-issue
   - `sentry`: https://docs.sentry.io/organization/integrations/integration-platform/webhooks/issue-alerts/, https://docs.sentry.io/organization/integrations/integration-platform/webhooks/, https://develop.sentry.dev/sdk/data-model/event-payloads/
   - `incident-io`: https://docs.incident.io/api-reference/webhooks, https://docs.incident.io/openapi/webhooks.json, https://docs.svix.com/receiving/verifying-payloads/how-manual
   - `jira`: https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks
   - `azure-devops-boards`: https://learn.microsoft.com/en-us/azure/devops/service-hooks/services/webhooks, https://learn.microsoft.com/en-us/azure/devops/service-hooks/events
4. `jira` and `azure-devops-boards` call the existing `parseWorkItem`. They add only the documented authenticity check and the mapping to `WorkEvent`.
5. Authenticity runs over the raw bytes before parsing. Comparisons hash both sides first, so they take the same time. A repeated header is refused, since only one value can be signed. Each source can have its own secret (`SOURCE_SECRETS`, JSON). A source with no entry uses `WEBHOOK_SECRET`.
6. A new error, `SourcePayloadError`, separates "authentic but unreadable" (400) from `SourceAuthError` (401).

## Consequences

- A new source is one file, one fixture and one test, plus its id in `SOURCE_ADAPTER_IDS` (`src/config/env.ts`) and a branch in `buildSource` (`src/adapters/source/index.ts`). Routing and workflows do not change.
- Sentry's docs show a check over re-serialised JSON. We check the raw body instead, which is the body Sentry sent. If Sentry ever re-orders keys before signing, the check fails closed.
- incident.io's severity scale is per organisation, so it is a label, never a severity. Rules must match the label.
- Azure DevOps cannot sign. Basic auth over HTTPS is the strongest check its docs offer.

## Where it lives in code

- `src/adapters/source/*.ts`, `src/ports/source.ts`
- Gateway wiring (parent change): add to `src/gateway/index.ts`
  - `import { buildSources } from '../adapters/source';`
  - `const sources = buildSources(config, logger);` inside `wire`, returned beside `pipelineDeps`
  - and an `app.post('/sources/:id', express.raw({ type: 'application/json', limit: config.REQUEST_BODY_LIMIT }), …)` route in `app.ts` that calls `sources.get(id)?.handleWebhook({ headers: req.headers, rawBody: req.body, path: req.path })`, maps `SourceAuthError` to 401 and `SourcePayloadError` to 400, and passes each event to `dispatch`.
