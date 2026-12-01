# 0017. Vendor-neutral configuration

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Variable names such as `<VENDOR>_API_KEY` tie the config, the infra and the runbooks to one vendor. Swapping a vendor then means renaming secrets in Key Vault, CI variables and docs.

## Decision

Names describe the role, never the vendor. Vendor names appear only as adapter id values and inside `src/adapters/**`.

- Decision: `DECISION_PROVIDER`, `DECISION_URL`, `DECISION_API_KEY`, `DECISION_MODEL`, `DECISION_TIMEOUT_MS`, `DECISION_CHAIN`.
- Models: `MODEL_LOW_*` and `MODEL_HIGH_*` (`PROVIDER`, `URL`, `API_KEY`, `MODEL`, `TIMEOUT_MS`), plus `MODEL_CHAIN_LOW` and `MODEL_CHAIN_HIGH`.
- Agent: `AGENT_RUNNER` (adapter id) and `AGENT_RUNNER_BIN`.
- VCS: `VCS_PROVIDER=none|github|azure_devops`, `VCS_TOKEN`, `VCS_ORG_URL`, `VCS_PROJECT`, `VCS_REPOSITORY`.
- Key Vault secrets: `decision-api-key`, `model-low-api-key`, `model-high-api-key`, `vcs-token`.

There are no aliases for the old names; the project is unreleased. Third-party CLI variables (`GH_TOKEN`, `AZURE_DEVOPS_EXT_PAT`) are set only in the environment of the one `gh` or `az` command being launched, mapped from `VCS_TOKEN`.

## Consequences

- Changing a vendor is a value change, not a rename across files.
- Old `.env` files stop working. The zod schema ignores unknown names, so a stale file falls back to the free defaults instead of failing.
- A grep for vendor names outside `src/adapters/**` should come back with only adapter id values.

## Where it lives in code

- `src/config/env.ts`, `src/vcs/pull-request.ts` (`cliEnv`), `infra/main.bicep`
