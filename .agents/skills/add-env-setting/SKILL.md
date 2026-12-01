---
name: add-env-setting
description: Use when adding or changing an environment variable that the gateway reads at startup.
---

# Add an env setting

Every setting is read once by the zod schema in `src/config/env.ts`. A bad value stops startup with one line per variable. Values are never printed.

## Steps

1. Add the key to `configSchema` in `src/config/env.ts`. Reuse the helpers at the top of the file: `optionalSecret`, `optionalText`, `optionalUrl`, `positiveInt(n)`, `probability(n)`, `csv(s)`.
   - Secrets: always `optionalSecret` (blank and `none` mean unset, because Key Vault cannot store an empty value).
   - Cross-field rules go in `loadConfig` as an `issues.push(...)`.
   - If `npm run doctor` needs it before a secret exists, also add it to `toolingSchema`.
2. Add tests in `src/config/env.test.ts`: the default, and one rejected value.
3. Add the key to `.env.example`, in the matching section, with a safe default or blank.
4. Add a row to the Configuration table in `README.md`.
5. If compose needs a value other than the default, add it under `environment:` in `docker-compose.yml`.
6. If Azure needs it, add it to the container `env` list in `infra/main.bicep`. A secret uses `secretRef` and a Key Vault entry, never `value`. Add a param to `infra/main.bicepparam` if operators should set it.
7. Read it where it is used, through `Config`. Never read `process.env` outside `src/config` and `src/gateway/index.ts`.

## Verify

```sh
npx tsc --noEmit
npx vitest run src/config/env.test.ts
docker compose config -q
az bicep build --file infra/main.bicep --stdout > /dev/null
```

## Pitfalls

- A new secret must not reach agents or verify commands. `baseEnv` (`src/adapters/agent/runners.ts`) and `verifierEnvironment` (`src/gateway/verify.ts`) build fresh envs. Keep it that way.
- If you add a secret, add its Key Vault name to `docs/runbooks/rotate-secrets.md`.
- `MAX_ATTEMPTS`-style caps belong in the schema and in code. The schema alone can be bypassed by tests that build config by hand.
