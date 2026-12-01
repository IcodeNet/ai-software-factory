# 0010. A neutral work event between sources and workflows

- **Status:** accepted
- **Date:** 2026-10-22

## Context

`src/gateway/webhook.ts` parses Jira and Azure DevOps payloads straight into a `WorkItem`. Every new source would add more vendor code to the core. Error monitors, incident tools and chat exports do not look like tickets at all.

## Decision

Every source adapter turns its input into one `WorkEvent` shape. It has a `kind` (`ticket`, `defect`, `alert`, `change`, `signal`), a `fingerprint` for dedupe, a `correlationId` for chains, and `hops`/`parentId` for hand-offs. The original payload stays in `raw`. Models, hooks and logs only ever get `RedactedWorkEvent`, which has no `raw` and has personal data masked. Adapters check authenticity before parsing and throw `SourceAuthError` on failure.

## Consequences

- New sources do not touch routing or workflows.
- One mapping step per source to write and test.
- Fields some vendors have and others lack must be optional, or they get lost.
- We must keep `raw` out of every model call and log line. Tests should prove it.

## Where it lives in code

- `src/ports/work-event.ts`, `src/ports/source.ts` (types only; nothing uses them yet)

## Open questions

1. Which redaction rules define `RedactedWorkEvent` for body text?
2. Does `WorkItem` in `triage.ts` become a view over `WorkEvent`, or stay separate?
