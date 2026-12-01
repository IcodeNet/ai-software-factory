# 0114. Several diagnoses per defect, the best cited one wins

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The defect responder asked the model for one diagnosis. If that one cited nothing, the step failed and was retried, one call at a time. One answer is also one guess: a second try with a little more spread can find a better-supported cause.

## Decision

`DEFECT_HYPOTHESES` (default `1`, range 1 to 5) sets how many diagnoses the diagnose step asks for at once, from the same prompt.

- The first try keeps the original temperature (0.1). Later tries spread out by 0.25 each, up to 1, so they are not copies.
- Each answer goes through the same `checkDiagnosis` rule: every claim cited or marked a hypothesis, every citation real.
- `pickHypothesis` keeps the most confident accepted answer. A tie goes to the one citing more sources, then to the earlier try.
- If none is accepted, the step fails with the first reason, and the normal retry runs again.
- Every try is a model call, so cost tracking and the spending limit (ADR 0106) count each one. The default of 1 behaves exactly as before.

The tries do not edit anything. Only the diagnosis reaches the later steps (owner, notice, gate, fix).

## Proved by running it

- `defect-responder.test.ts`: with three tries (uncited, unsure, confident), the confident one is kept and passes the quiet-notice bar. With two uncited tries on both attempts, four calls are made and the run is held. `pickHypothesis` tie rules and `hypothesisTemperature` values are tested.
- Mutation checks: ignoring confidence in `pickHypothesis` fails 1 test; forcing one try fails 2.
- A copy of `scripts/sample-defect.ts` (real FTS5 retriever, real SQLite gate store) with `hypotheses: 2`: the uncited and the cited replies arrive in one step, and diagnose passes on its first attempt (`diagnose#1:done`, confidence 0.86). The unchanged sample still shows the rejected first answer and the retry.
