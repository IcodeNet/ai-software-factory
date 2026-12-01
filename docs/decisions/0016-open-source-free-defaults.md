# 0016. Open-source free defaults

- **Status:** accepted
- **Date:** 2026-10-22

## Context

A fresh clone should run with no account, no key and no bill. Paid or hosted services must stay possible, but only when someone opts in.

## Decision

Every default is free and local:

- Decision: `keyword` (rules, offline).
- Models: `ollama` for both tiers. This is the `openai-compatible` adapter with no key. Bare metal uses `http://localhost:11434/v1`; compose sets `http://ollama:11434/v1` and adds an `ollama` service under the `local-models` profile.
- Model tags: `MODEL_LOW_MODEL=qwen2.5-coder:1.5b-instruct`, `MODEL_HIGH_MODEL=qwen2.5-coder:7b-instruct`. Both pages return HTTP 200 on the public library (https://ollama.com/library/qwen2.5-coder:1.5b-instruct, https://ollama.com/library/qwen2.5-coder:7b-instruct), and both manifests resolve on `registry.ollama.ai`. A pull and a completion against them were not run here: **unverified**.
- Agent runner: `codex` (Apache-2.0, https://www.npmjs.com/package/@openai/codex) in OSS mode against the local model.
- VCS: `none`. The gateway commits and pushes a branch and opens no PR.

The README lists every adapter with its cost model and what it was verified against.

## Consequences

- `npm run sample:ticket` and the test suite need no network.
- Small local models produce weaker changes than hosted ones. The review gate and the human review note stay on.
- Paid adapters need an explicit `*_PROVIDER` or `*_CHAIN` value plus a key.

## Where it lives in code

- `src/config/env.ts`, `.env.example`, `docker-compose.yml`, `docs/runbooks/local-models.md`
