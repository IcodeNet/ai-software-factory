# 0015. Provider adapters behind ports

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The gateway already reaches models, decision services and coding agents through small interfaces (ports) with swappable adapters. `src/adapters/registry.ts` picks adapters from config. New edges (sources, trackers, notifications, retrieval, owners, gates) need the same pattern so helpers can build them in parallel.

## Decision

Keep the existing pattern and extend it. Today:

- **Model port** (`src/ports/model.ts`): adapters `anthropic`, `openai-compatible` (with `ollama` and `litellm` presets) and `fake`. `modelChain` falls through on `ModelUnavailableError`. `tiered` picks by `low`/`high`.
- **Decision port** (`src/ports/decision.ts`): adapters `keyword`, `local-model`, `jev`, `microsoft-decision`. `keyword` always closes the chain.
- **Agent runner port** (`src/ports/agent-runner.ts`): runners `codex`, `claude-code`, `scion`, `scripted`.
- **VCS:** `src/vcs/git-workspace.ts` and `src/vcs/pull-request.ts`, not yet behind a port.

New ports, types only for now: `SourcePort`, `TicketPort`, `NotifyPort`, `RetrieverPort`, `OwnerPort`, `VcsPort`, `GatePort`, plus persona, workflow and hook types. Each port has a readonly `id`. Ports with fallbacks throw a typed `*UnavailableError` so chains can move on. `GateRefusedError` and `SourceAuthError` must never be swallowed by a chain. `src/ports/index.ts` re-exports all of them.

## Consequences

- Helpers can build adapters against fixed types without waiting for each other.
- Tests use fakes of the port, not mocks of vendor SDKs.
- `VcsPort` adds `comment`, which `src/vcs` does not do yet, so `pipeline.ts` cannot switch to it until an adapter exists.

## Where it lives in code

- `src/ports/*.ts`, `src/adapters/registry.ts`

## Open questions

1. Should `pipeline.ts` move to `VcsPort` in the next wave, or later?
2. Should `AgentRequest` gain a persona id, which needs a change to `src/ports/agent-runner.ts`?

## Checked against the published Microsoft-Decision-1 docs

Checked on 2026-10-23 against the Microsoft Learn how-to page and OpenRouter's model page. Matches: the Foundry path `<endpoint>/providers/microsoft/v1/systemone`, the OpenRouter path `/api/alpha/decisions`, the body `{model, state, questions}`, the three question types (`noul`, `choice`, `score`), `criteria` as a map for `choice` and a list for `score`, the `api-key` header and the Entra bearer token, the deployment name as `model` on Foundry, and the `input_tokens` and `output_tokens` usage fields. Extra response fields (`confidence`, `legend`, `cost`, `provider`) are ignored on purpose. The client now also rejects an answer that picks an option we never offered, or leaves a question unanswered; the published sample code does the first check too.

**Not run:** no real call was made to either host, because that needs a paid key. The tests use a fake server and a response shaped like the published examples. The OpenRouter host also serves `/api/v1/systemone` in one third-party report; the adapter keeps `/api/alpha/decisions`, which OpenRouter's own page documents.
