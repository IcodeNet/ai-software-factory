# 0061. Per-run cost tracking with an honest status

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Model calls report token usage, but nothing adds it up. You cannot tell what a run costs, or whether a cheaper provider saves money. Vendor prices change and differ by contract, so they must not live in code.

## Decision

- `src/cost/` holds a `CostRecorder`, a `meterModel` wrapper for any `ModelPort` or tiered model object, a price list loader and a SQLite store.
- Tokens come from the provider's reported usage. When a provider reports none, the recorder estimates one token per four characters of prompt and reply (`CHARS_PER_TOKEN`). The run is then marked `estimated`.
- Prices come only from the JSON file at `COST_PRICING_PATH`: `currency`, `per` (tokens a price covers) and `models` entries by provider and model, with `*` as a provider-wide fallback. The shipped `examples/cost/pricing.example.json` uses the test currency code `XTS` and invented numbers.
- Each run gets a status: `actual` (all usage reported, all priced), `estimated` (some tokens guessed) or `unknown` (some call had no price; its amount is left out, never guessed).
- Totals are kept per workflow run. The run is found through `AsyncLocalStorage`: the event sink binds it when `run.started` is emitted, so every model call awaited inside that run is counted to it.
- On `run.finished` the sink stores one row in a new `run_costs` table and adds `payload.cost` to the event. The payload key names avoid "token" because the event redactor drops such keys.
- `npm run cost:report -- --last N` prints the last N runs. It opens the file read-only.
- `COST_PRICING_PATH` unset (the default): nothing is wrapped, no table is created, events are unchanged.

## Consequences

- No change to `src/workflows/engine.ts` was needed: the engine already emits `run.started` in the run's async context, and the cost sink wraps the existing `EventSink`.
- Agent runner (coding CLI) usage is not counted; runners do not report it yet.
- Decision adapters that call hosted services directly (not through a `ModelPort`) are not metered; only `local-model` is, because it uses the models.
- Gateway wiring is a separate change in `src/gateway/index.ts`, which this change does not own. See the runbook for the exact lines.

## Where it lives in code

- `src/cost/recorder.ts`, `src/cost/meter.ts`, `src/cost/pricing.ts`, `src/cost/sink.ts`, `src/cost/sqlite-run-cost-store.ts`, `src/cost/report.ts`, `src/cost/index.ts`
- `scripts/cost-report.ts`, `examples/cost/pricing.example.json`
