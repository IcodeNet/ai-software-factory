# Cost tracking

Records the tokens and cost of model calls per workflow run, from a price list you supply. Off unless `COST_PRICING_PATH` is set.

## Turn it on

1. Copy `examples/cost/pricing.example.json` and put in your real prices. The example prices are invented and use the test currency code `XTS`.
2. Set `COST_PRICING_PATH` to your copy.
3. Restart the gateway. It wires the cost module at startup (`wireCostTracking` in `src/gateway/index.ts`), so nothing else is needed.

The price file:

```json
{ "currency": "GBP", "per": 1000000, "models": [{ "provider": "anthropic", "model": "*", "input": 1, "output": 5 }] }
```

- `per`: how many tokens each price covers (1000000 = per million).
- `provider`: the model adapter id (`ollama`, `openai-compatible`, `litellm`, `anthropic`, `fake`).
- `model`: the model name the provider reports, or `*` for any model of that provider. An exact name wins.

A bad file stops startup with `pricing file … is invalid: <field>: <reason>`.

## Read the numbers

```sh
npm run cost:report -- --last 5      # needs the package.json line below
npx tsx scripts/cost-report.ts --last 5
```

It opens `SQLITE_DB_PATH` read-only, so it is safe next to a running gateway. Each run is also on the `run.finished` event as `payload.cost`.

The gateway's `GET /cost/summary` (what the Cost screen reads) needs `EVENTS_READ_TOKEN` as a Bearer header, like `/jobs`; with no token set it is not mounted and answers 404 ([ADR 0129](../decisions/0129-cost-route-read-token.md)).

| Status | Meaning |
| --- | --- |
| `actual` | Every call reported its usage and had a price. |
| `estimated` | At least one provider sent no usage (its tokens were guessed at 4 characters per token), or an agent run was priced from the agent's own dollar figure. |
| `unknown` | At least one call had no price in your file, or an agent reported no usage at all. That call adds tokens but no amount. |

## Agent cache hit rate

The Cost screen shows "Agent cache hits: N% of agent input". It is the share of the coding agents' input tokens that the provider served from its cache (`cached_input` divided by `agent_input` in `run_costs`). A falling rate usually means prompts changed between runs, which costs more. Runners that report no cache use (codex counts cached input; scion reports nothing) add zero to both. The field is not called `*_tokens`, because the event redactor masks keys that contain "token".

## Spending limit

Set `COST_LIMIT` (and `COST_LIMIT_PERIOD`, default `month`) to stop spending past an amount ([ADR 0106](../decisions/0106-spending-limit.md)). Before every agent run, the factory adds up the finished runs of the current period, in the price list's currency. Once the sum reaches the limit, the run is refused. The ticket is held on its quarantine branch with fault `COST_LIMIT_REACHED`, and the reason names the amount, the limit and the fix. Such a hold does not count against the lessons the ticket was given ([lessons guide](../guide/lessons.md)). The Cost screen shows "Spending limit: X of Y this month".

What it does not do:

- Stop a run already in progress. Only finished runs are counted, so one run can go over the limit.
- Count runs priced in another currency, or runs with no price (`unknown`). Those add nothing to the sum.
- Resume held tickets on its own when the next period starts. A person resumes them.

## Coding agents

Each agent run is counted too, as one call, under the provider and model the agent reports ([ADR 0104](../decisions/0104-agent-run-cost.md)). The Cost screen shows that part on its own line, "Coding agents", next to the factory's own model calls.

| Runner | What it reports | How it is priced |
| --- | --- | --- |
| `claude-code` | Tokens, model and its own US-dollar cost (`--output-format stream-json`). | Your file first, under the tier's provider. If the model is not in the file and your file is in `USD`, the agent's own figure, marked `estimated`. |
| `hermes` | Tokens, model, provider and its own US-dollar estimate (`--usage-file`). | Same as `claude-code`. |
| `codex` | Tokens only (`--json`). No cost. | Your file only, under provider `ollama` and the tier's model. |
| `scion` | Nothing known. | Never priced: the run is `unknown`, so it is never shown as free. |
| `scripted` | Nothing; it makes no model call. | Not counted. |

Cache tokens are charged at the input price, which can overstate the bill. Not counted: hosted decision adapters that do not go through the model tiers.

Model calls outside a ticket run are not counted, with one exception: the improvement report's optional model step (`IMPROVE_CLASSIFY_MAX_RUNS`) run by the gateway timer is stored as its own row, workflow `factory-improve`, and counts towards `COST_LIMIT` (`CostTracking.trackRun`, ADR 0135 Amendment 3).

## Storage

One table, `run_costs`, in the shared SQLite file. It adds missing columns by itself on start and never drops any (ADR 0062). Back it up with the rest of the file: see [sqlite-backup-restore.md](sqlite-backup-restore.md).
