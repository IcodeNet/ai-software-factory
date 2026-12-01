---
name: add-model-adapter
description: Use when adding a new text-model provider behind the model port (src/ports/model.ts), so a tier can pick it by id.
---

# Add a model adapter

A model adapter turns `complete(prompt, options)` into one HTTP call. It returns trimmed text and usage, or throws `ModelUnavailableError` so `modelChain` can fall through.

## Steps

1. Read `src/ports/model.ts` and copy the shape of `src/adapters/model/anthropic.ts`.
2. Create `src/adapters/model/<id>.ts` exporting `create<Name>Adapter(settings): ModelPort`.
   - `id` is the config id, in lowercase with dashes.
   - No key when one is needed: throw `new ModelUnavailableError('<id>', 'API key is not set')` before any call.
   - Call `postJson` from `src/lib/http.ts`. Catch every error and rethrow `ModelUnavailableError` with `HTTP <status>` only. Never put the body in the message.
   - Parse the reply with a zod `looseObject`. Wrong shape: throw `ModelUnavailableError`.
3. Add the id to `MODEL_PROVIDERS` in `src/config/env.ts`.
4. Add a branch in `buildModel` in `src/adapters/registry.ts`. Keep the import list sorted.
5. Add a case to `CASES` in `src/adapters/model/model-contract.test.ts`: `build`, a `success` body, `expectedPath`, `expectedHeader`. All three contract tests then run for it.
6. Add one test in `src/adapters/registry.test.ts` if the registry branch has its own logic (for example a required URL).
7. Add a row to the README Adapters table, and write an ADR (skill `write-adr`).
8. If deploys can choose it, check `infra/main.bicep` (`modelLowProvider`, `modelHighProvider`).

## Verify

```sh
npx tsc --noEmit
npx vitest run src/adapters/model/model-contract.test.ts src/adapters/registry.test.ts src/config/env.test.ts
npx oxlint src
```

## Pitfalls

- The contract test asserts the error does not contain `secret upstream detail`. If you rethrow `error.message` from a non-`HttpError`, check it cannot hold the body.
- `MODEL_CHAIN_LOW` and `MODEL_CHAIN_HIGH` reject unknown ids at startup. Forget step 3 and the id is refused.
- The vendor name belongs in `src/adapters/**` only. Run `sh .agents/hooks/vendor-name-check.sh` and make sure your change added no new hit outside it.
- Never call the live service in a test. Use `startFakeServer` from `src/adapters/__mocks__/fake-server.mock.ts`.
