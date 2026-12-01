---
name: add-decision-adapter
description: Use when adding a new decision provider behind the decision port (src/ports/decision.ts) for triage, repair routing or review.
---

# Add a decision adapter

A decision adapter answers typed questions (`yesNo`, `choice`, `score`) with numbers. It throws `DecisionUnavailableError` for any transport, auth or shape problem, so `decisionChain` falls through. `keyword` always closes the chain.

## Steps

1. Read `src/ports/decision.ts`. Pick a model to copy:
   - Rule-based, offline: `src/adapters/decision/keyword.ts`.
   - Asks the local model: `src/adapters/decision/local-model.ts`.
   - Hosted, speaks the system-one wire shape: `src/adapters/decision/jev.ts` (it calls `callSystemOne` in `systemone-protocol.ts`).
2. Create `src/adapters/decision/<id>.ts` exporting `create<Name>Adapter(settings): DecisionPort`.
   - Set `id` and `provider` in the result to the config id.
   - Missing credential: throw `DecisionUnavailableError` before any call.
   - Unknown `request.task`: throw `DecisionUnavailableError`, so the chain moves on.
3. Add the id to `DECISION_PROVIDERS` in `src/config/env.ts`.
4. Add a branch in `buildDecisionLink` in `src/adapters/registry.ts`. Read settings from `DECISION_URL`, `DECISION_API_KEY`, `DECISION_MODEL`, `DECISION_TIMEOUT_MS`. Add new settings with skill `add-env-setting`.
5. Tests:
   - Hosted system-one adapter: add a case to `CASES` in `src/adapters/decision/systemone-protocol.test.ts`.
   - Anything else: a sibling `<id>.test.ts` with a success case and a `DecisionUnavailableError` case.
   - Add a test in `src/adapters/registry.test.ts`, for example that the chain id is `<id>>keyword`.
6. Add a row to the README Adapters table and write an ADR (skill `write-adr`).

## Verify

```sh
npx tsc --noEmit
npx vitest run src/adapters src/config/env.test.ts
npx oxlint src
```

## Pitfalls

- Throwing a plain `Error` breaks the chain: `decisionChain` only falls through on `DecisionUnavailableError`.
- `buildDecision` appends `keyword` unless the chain already has it. Expect the id `<id>>keyword` in tests.
- Probabilities must be 0..1. `probabilityOf` and `choiceOf` reject anything else.
- Never call a live service in a test. Use `startFakeServer` from `src/adapters/__mocks__/fake-server.mock.ts`.
