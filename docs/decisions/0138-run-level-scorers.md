# 0138. Run-level scorers: rule checks that grade each finished run

- **Status:** accepted
- **Date:** 2026-12-16

## Context

A factory with scorers (the model is the scorers in Warp's factory product, described in [What is a software factory?](../software-factory/01-what-is-a-software-factory.md)) grades every finished run with a few checks, each giving a label, a score, a threshold and a short reason, and shows the grades on the run and as pass rates on a dashboard. We already had the pieces a grade needs: the run events (ADR 0134) say which verify attempt passed, whether review approved each try, how many attempts a step used and, with `CHANGE_RISK_MODE` on, the measured change risk. The review eval scripts (`src/review-eval/score.ts`) grade the reviewer against labelled cases, not a live run, so they are a different thing and stay as they are. This is part of the Measurement step in the factory's plan ([How we build it](../software-factory/02-how-we-build-it.md#where-it-is-going), item 3).

## Decision

1. **A scorer registry** in `src/scorers/scorers.ts`. Part 1 has four rule scorers, each a pure function of one run's events: `verify-first-try` (1 when verify passed on attempt 1, else 0), `review-rejections` (1 / (1 + rejections)), `attempts-used` (1 for one attempt, down to 1/N when all N allowed attempts were used; it reads every `step.started` event of the run and takes the highest attempt number and the highest attempt limit across all steps, so the step that retried most decides the grade) and `change-size` (change risk low 1, medium 0.5, high 0; only when `CHANGE_RISK_MODE` is `note` or `hold`). A scorer with nothing to grade (no verify step, no change risk) gives no grade, so a defect or risk-capture run is not marked as failing.
2. **A grade** is `{ id, label, score, reason }`. `label` is `pass` when `score` is at or above the threshold. The reason is built from counts and labels only ("verify passed on attempt 2"), never from ticket, run or agent text.
3. **Off by default.** `SCORERS_ENABLED` (empty), `SCORERS_SAMPLE_RATE` (1: every run) and `SCORERS_THRESHOLD` (0.5), or `scorers.enabled`, `scorers.sampleRate` and `scorers.threshold` in `factory.json` (checked by the definition schema: known ids, no repeats, 0 to 1).
4. **Stored on the run's own `run.finished` event as `payload.scores`.** A sink wrapper (`withScoringSink`) keeps each sampled run's event types and payloads in memory and adds the grades when the run finishes, the same way the cost sink adds `payload.cost`. No new table: the grades are small (four grades fit well inside the 2 KB event payload cap), they belong to one run, and the event log already gives them redaction, retention (`EVENTS_RETENTION_DAYS`), the run view (`GET /runs/:id`) and the metrics read. A run that pauses at a gate is dropped from memory and not graded, because it has not finished. A run that never sends `run.finished` or `gate.waiting` (for example when the gateway crashes) would otherwise stay in memory, so at most 1,000 runs are kept at once and the oldest is dropped, ungraded, when a new one starts. A scorer that throws leaves the event unchanged.
5. **Shown in three places.** `GET /metrics/summary` gains `scorers`: per scorer, runs graded, runs passed and the pass rate over the window. The Dashboard's Last 30 days panel lists them as "Run checks" with a plain label for each id. `factory bench` adds `scorers` to each setup row (and `scores` to each ticket) and prints a line per setup; the benchmark grades every run whatever the sample rate (above 0), so its figures stay repeatable.
6. **Model judges are left to part 2.** `RunScorer.kind` is `rule` only. A judge that asks a model to grade a run costs money and reads run or ticket text, so it needs an explicit setting with a cost note, and every piece of that text must go through `untrustedBlock` (ADR 0127). None is built here.

## Consequences

- A person can turn on a check, run tickets or `factory bench --overlay 'SCORERS_ENABLED=verify-first-try'`, and see how often runs pass it, for free and offline.
- A grade is deterministic for the same events.
- Grades exist only for runs that finished after the setting was turned on; older runs show none.
- `change-size` grades nothing while `CHANGE_RISK_MODE` is `off`, and only runs that opened a pull request carry a change risk on their events, so a run that pushed a branch only (`VCS_PROVIDER=none`, as in the benchmark) is not graded by it.
- A cost-within-limit scorer needs a per-run limit the factory does not have yet (`COST_LIMIT` is per period), so it is left out.

## Where it lives in code

- `src/scorers/scorers.ts`: `SCORER_IDS`, the four rule scorers, `scoreRun`, `runScoresSchema`, `tallyScores`.
- `src/scorers/sink.ts`: `withScoringSink`, `scoringFor`; wired in `src/gateway/index.ts` and `src/bench/golden.ts`.
- `src/config/env.ts`, `src/cli/settings-meta.ts`: the three settings. `src/definition/schema.ts`, `src/definition/to-settings.ts`: the `scorers` section.
- `src/metrics/summary.ts`: `scorers` in the summary. `ui/src/metrics.ts`, `ui/src/metrics-panel.tsx`: the Run checks list.
- `src/bench/bench.ts`, `src/cli/commands/bench.ts`: per-setup tallies and the table line.
- Tests: `src/scorers/scorers.test.ts`, `src/scorers/sink.test.ts`, and the summary, bench, definition, config and panel tests.
