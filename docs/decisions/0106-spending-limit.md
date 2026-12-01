# 0106. A spending limit stops new agent runs

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The factory records what each run costs (ADR 0061, ADR 0104), but nothing stopped it from spending more. The user asked for a limit in the settings, so that cost cannot pass a set amount.

## Decision

- Two settings: `COST_LIMIT`, a plain amount in the price list's currency (unset means no limit), and `COST_LIMIT_PERIOD`, `day`, `week` or `month` (default `month`). Periods are UTC calendar periods, and weeks start on Monday, the same as the Cost screen buckets.
- The check sits in front of every agent run (`limitAgent` wraps the metered runner in `src/gateway/index.ts`), not only in front of new tickets. A ticket already under way therefore stops at its next agent run, not after its last.
- Over the limit, the run returns a final failure (not retryable): `spending limit reached: X of Y CUR spent this period. Fix: raise COST_LIMIT, or wait for the next period`. A new fault code, `COST_LIMIT_REACHED` (retry after a person), names it on the Monitor and in the job ledger.
- The sum is added up with `decimal.js`, from finished runs in the current period and in the price list's currency only.
- Config refuses `COST_LIMIT` when cost tracking is off (`COST_PRICING_PATH=none`), because then nothing is counted.
- `GET /cost/summary` includes the limit's status, and the Cost screen shows one line: "Spending limit: X of Y CUR this period (N%)", which turns red when the limit is reached.

## Trade-offs

- Only finished runs count, so the run that crosses the limit can overshoot it. A hard stop mid-run would need the agent's usage while it runs, which no runner reports.
- Runs with no price add nothing. A deployment using `scion` (no usage report) is not protected by this limit.
- A held ticket is not resumed by itself in the next period; a person resumes it.

## Proved by running it

- `src/cost/limit.test.ts`: period starts (day, Monday week, Sunday edge, month), Decimal sum reaching the limit exactly, other periods and currencies left out, the refusal text, and that a refused run never starts the agent. Mutation check: disabling the guard fails a test.
- `src/config/env.test.ts`: defaults, a valid amount and period, refusal of `0`, `-5`, `ten`, `1e3`, `$20`, and of a limit with cost tracking off.
- A copy of `scripts/sample-ticket.ts` through the real `wire()`, with 1.00 already spent today: with a limit of 0.50 the ticket was held at once with fault `COST_LIMIT_REACHED` and the full reason; with a limit of 100 it ran to `branch_pushed`.
- `npm run ui:check`: the Cost screen against a real gateway with `COST_LIMIT=100` shows `Spending limit: 1.75 of 100.00 XTS this month (2%).`

## Not covered

- Not run with real paid agents or real prices.
