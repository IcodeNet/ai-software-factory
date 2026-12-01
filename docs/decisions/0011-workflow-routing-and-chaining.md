# 0011. Workflow routing and chaining

- **Status:** accepted
- **Date:** 2026-10-22

## Context

There is one flow today: ticket to pull request. We want more (defect response, risk capture), and we want one to start another. Chains can loop, and alert storms can start hundreds of runs.

## Decision

A rules file lists routing rules in order. The first match wins. The last rule is a required default. A workflow may hand off by emitting a new `WorkEvent` into the router. Each chain has a hop limit (default 3) and a `visited` list of workflow ids; a repeat is a cycle and is refused. Events with the same fingerprint inside a TTL window (time-to-live) are dropped. The correlation id is copied along the whole chain.

## Consequences

- Adding a workflow is config plus code for its steps, not a change to the gateway core.
- First-match-wins is easy to read, but rule order now matters and must be reviewed.
- Dedupe can hide a real second problem with the same fingerprint. The TTL must be short enough.

## Where it lives in code

- `src/ports/workflow.ts` (types only). See [pluggable-edges.md](../architecture/pluggable-edges.md).

## Open questions

1. What is the default dedupe TTL?
2. Who may edit the routing rules file?
