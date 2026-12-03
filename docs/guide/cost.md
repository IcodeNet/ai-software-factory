# Cost: what each run costs, and a spending limit

The factory adds up what every run costs, shows it on the Cost screen, and can refuse new agent runs once you have spent your limit.

## What it is for

AI work costs money. The factory counts the tokens (small pieces of text a model reads or writes) that each run uses. It turns them into money with a price list that you supply. You see the result per run, per day, per week or per month. You can also set a spending limit, so a busy week cannot run up a bill you did not plan for.

## How to turn it on

1. Cost tracking is on by default. `COST_PRICING_PATH` points at a sample price list, `examples/cost/pricing.example.json`. Its prices are invented and its currency is `XTS` (a code made for tests). Use it to see the screen work, not to read real spend.
2. For real numbers, copy that file and put your own prices in it. The file is JSON with three parts: `currency` (three capital letters, for example `GBP`), `per` (how many tokens one price covers, for example `1000000` for "per million"), and `models` (one line per model with `provider`, `model`, `input` and `output` prices). A model of `*` means every model of that provider. An exact model name wins over `*`.
3. Point the factory at your copy: `npm run factory -- config set COST_PRICING_PATH=/full/path/to/pricing.json`.
4. Optional, to set a spending limit: `npm run factory -- config set COST_LIMIT=25`. The amount is in the currency of your price list.
5. Optional, to choose what the limit covers: `npm run factory -- config set COST_LIMIT_PERIOD=week`. The choices are `day`, `week` and `month`. The default is `month`.
6. Restart the gateway (`npm start`).

If the price file is broken, the gateway refuses to start and says which file is wrong. This is on purpose, so runs are never priced wrongly in silence. `COST_LIMIT` needs a price list, so setting it while `COST_PRICING_PATH` is `none` is an error.

## What happens, step by step

1. **A run starts.** The factory opens a cost count for that run.
2. **Each model call is counted.** The factory's own model calls (for example the check of a ticket, or the review score) add their tokens and price. If a provider reports no token numbers, the factory guesses about four characters per token and marks the call "estimated".
3. **Each agent run is counted.** A coding agent run counts as one call. Each runner (the program that drives the coding agent) reports differently:
   - `claude-code`: tokens, the model name, and its own cost in US dollars. The factory prices the run from your file first. If the model is not in your file and your file is in `USD`, it uses the agent's own figure and marks the call "estimated".
   - `hermes`: the same as `claude-code`. It writes a small usage report that the factory reads.
   - `codex`: tokens only, no cost. It is priced from your file only, under the provider `ollama` and the model of that tier.
   - `scion`: reports nothing. The run is counted as one call with no price, so the run shows as "unknown", never as free.
   - `scripted` (the offline demo runner): makes no model call, so it adds nothing.
4. **Cache tokens count as normal input.** Some agents re-read text from the provider's cache, which is cheaper. The factory charges it at the plain input price, so the figure can be a little too high.
5. **The run ends.** The totals are saved in the factory's database (`SQLITE_DB_PATH`) and added to the run's closing event. A run's status is `actual` (every call had real numbers and a price), `estimated` (some tokens or prices were guessed), or `unknown` (some call had no price).
6. **The limit is checked before each agent run.** If you set `COST_LIMIT`, the factory adds up the runs that finished in the current period (UTC time; weeks start on Monday), in your price list's currency. When the sum reaches the limit, the agent run is refused and is not tried again. The ticket is held on its quarantine branch (a side branch that keeps the work for a person). The reason reads: `spending limit reached: 25.00 of 25.00 GBP spent this month. Fix: raise COST_LIMIT, or wait for the next month`.
7. **What the limit does not do.** It counts only runs that have finished, so the run in progress when you cross the limit can go over it. Runs in another currency, and runs with no price, add nothing to the sum. When the next period starts, held tickets do not restart by themselves. A person resumes them (`npm run factory -- resume --ticket FILE`).

## Where you see the result

- The Cost screen in the UI (`npm run ui`, then open Cost). Buttons switch the grouping between day, week and month. It shows:
  - the total, how many runs it covers, and how many were estimated or unpriced;
  - "Coding agents" and "The factory's own model calls" as two separate numbers, and as two colours in the bar chart;
  - "Agent cache hits", the share of agent input served from the provider's cache;
  - the line "Spending limit: X of Y CUR this month (N%)" when a limit is set, and "Reached: no new agent run starts until the next month" once it is used up;
  - a note that the prices are samples while the currency is `XTS`.

  The screen needs `EVENTS_READ_TOKEN`, the same value in the shell that starts the gateway and the shell that starts the console, because spend is read through the gateway's read-only routes. If it is unset in the console, the screen says "EVENTS_READ_TOKEN is not set in .env or the shell that started the ui, so the cost screen cannot read the gateway" and shows a fix, the same as the Monitor and the Dashboard. If it is unset in the gateway, the gateway does not offer `/cost/summary` at all, and the screen says so with the fix to set it in the shell that starts the gateway and restart it. If the two values differ, the screen says "the ui and the gateway must hold the SAME EVENTS_READ_TOKEN".
- The last runs, as plain columns in your terminal: `npm run cost:report -- --last 5`. It reads the database without writing, so it is safe next to a running gateway. With no number it shows the last 10.
- The closing event of each run carries the cost under `payload.cost`.
- A ticket held by the limit shows the fault code COST_LIMIT_REACHED (a label for this kind of stop) and the fix above.

## How to turn it off

1. If you set a limit, remove it first: `npm run factory -- config unset COST_LIMIT`. A limit cannot stay on without a price list.
2. Turn off cost tracking: `npm run factory -- config set COST_PRICING_PATH=none`.
3. Restart the gateway.

To keep tracking but drop only the limit, do step 1 and restart.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `COST_PRICING_PATH` | the sample file `examples/cost/pricing.example.json` | Your price list. `none` turns cost tracking off. |
| `COST_LIMIT` | not set (no limit) | Most you want to spend in one period, in the price list's currency. Must be more than 0. |
| `COST_LIMIT_PERIOD` | `month` | What the limit covers: `day`, `week` or `month`, counted in UTC. |
| `AGENT_RUNNER` | `codex` | Which coding agent runs. It decides what cost the agent reports. |
| `AGENT_RUNNER_IMPLEMENT` | not set | Runner for the first edit. Blank means `AGENT_RUNNER`. |
| `AGENT_RUNNER_REPAIR` | not set | Runner for repair runs. Blank means `AGENT_RUNNER`. |
| `AGENT_RUNNER_REVIEW` | not set | Runner for reviewer agents. Blank means `AGENT_RUNNER`. |
| `SQLITE_DB_PATH` | `./data/factory-memory.db` | The database file that keeps the saved run costs. |
| `EVENTS_READ_TOKEN` | not set | Lets the Cost screen read the costs from the gateway. Must be the same in both shells. Without it, the gateway offers no cost route. |

Technical record: [ADR 0061](../decisions/0061-per-run-cost-tracking.md), [ADR 0062](../decisions/0062-run-costs-table-migration.md), [ADR 0100](../decisions/0100-running-cost.md), [ADR 0101](../decisions/0101-cost-dashboard.md), [ADR 0104](../decisions/0104-agent-run-cost.md), [ADR 0106](../decisions/0106-spending-limit.md), [ADR 0129](../decisions/0129-cost-route-read-token.md).
