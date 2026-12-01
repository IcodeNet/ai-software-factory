# 0014. Pipeline hooks

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Teams want local checks (block PRs to `infra/`, scan prompts for secrets, send metrics) without editing the pipeline. Letting extensions change run data would make runs hard to reason about.

## Decision

The gateway calls hooks at seven fixed points: beforeTriage, afterTriage, beforeAgentRun, afterVerify, beforeReview, beforePullRequest, afterOutcome. A hook gets a read-only, already redacted context and returns continue, block(reason) or annotate(note). Each hook declares fail-open or fail-closed and a timeout. Agent-side hooks (checks inside coding-agent CLIs used on this repo) are a separate thing and live in each tool's config.

## Consequences

- Policy checks can be added without touching `pipeline.ts`.
- Hooks cannot leak data they never receive, and cannot change a run.
- Each hook adds latency. Timeouts and the failure mode must be chosen with care.

## Where it lives in code

- `src/ports/hook.ts` (types only). See [hooks.md](../architecture/hooks.md).

## Open questions

1. Are hooks loaded from code only, or also from config?
2. Which agent-side hooks should the repo ship?
