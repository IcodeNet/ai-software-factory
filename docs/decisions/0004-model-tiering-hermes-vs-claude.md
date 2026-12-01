# 0004. Model tiering: Hermes for simple work, Claude for complex work

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Premium models are worth their cost on logic, state and multi-file work. For typos, docs, imports and lint errors, they are overkill.

## Decision

Two tiers:

- **Hermes**, through any OpenAI-compatible endpoint: tickets triaged `hermes`, repairs classified `hermes_fix`, and lesson summaries.
- **Claude**, through the agent harness: tickets triaged `claude_codex`, repairs classified `claude_fix`, and every review-gate refinement.

The tier decides which key the agent process receives: `ANTHROPIC_API_KEY`, or `OPENAI_*` pointing at Hermes.

## Consequences

- Cheap work stays cheap.
- Refinements after a review rejection always use Claude, because they are about meeting the criteria, not about syntax.
- If the Hermes key is missing, distillation falls back to a rule-based lesson. Hermes-tier agent runs still start, but whether they work depends on the harness: **unverified**.

## Where it lives in code

- `src/gateway/engine.ts` (`REPAIR_MODEL`), `src/gateway/pipeline.ts`, `src/adapters/agent/runners.ts`, `src/adapters/model/openai-compatible.ts`
