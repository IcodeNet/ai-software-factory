# 0063. Golden-ticket replay evals

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Unit tests mock the pipeline's dependencies. Nothing proved that a real worktree, real verify commands and the real triage rules still end each kind of ticket the same way. A change to keyword rules or the heal loop could flip an outcome and pass every unit test.

## Decision

- `examples/golden/*.json` holds invented tickets. Each file has the ticket, the seed repo files, the verify command, the files the scripted agent writes on each attempt, and the expected result: triage (`needsCode`, `routing`), final status, attempts, the repair tier of each failed verify, each review verdict, and how many lessons were distilled.
- `scripts/replay-golden.ts` runs each ticket through the real `ticket-to-pr` workflow with the offline adapters: keyword decisions, the fake model, the scripted runner, a throwaway git repo and `VCS_PROVIDER=none`. It observes the decision points by wrapping them, without changing their answers.
- Any field that differs is printed by name, and the script exits 1. CI runs it after the sample ticket.
- The five shipped tickets cover: a docs fix that passes first time, a heal after one failure, a non-code ticket that is skipped, an unfixable failure that quarantines at once, and a fix that never converges and quarantines after three attempts.

## Consequences

- An outcome change must now be a deliberate edit to a golden file, reviewed with the code change.
- The replay proves the offline path only. Hosted decision providers and real agents are not covered.
- Each ticket builds a git repo, so the whole replay takes a few seconds.

## Where it lives in code

- `scripts/replay-golden.ts`, `examples/golden/`
- `.github/workflows/ci.yml`
- `docs/runbooks/golden-replay.md`
