# 5. Monitor it

## Where to look

| Question | Where | Needs |
|---|---|---|
| Is it alive and ready? | `GET /healthz`, `GET /readyz`; the console sidebar | nothing |
| What is queued, running, done, failed or waiting on a person? | Console **Dashboard** (count tiles, one result line per ticket, "Delivered" filter); `GET /jobs` | `JOB_LEDGER_ENABLED` (on by default), `EVENTS_READ_TOKEN` |
| What is a run doing right now, and what did it do? | Console **Monitor** (live steps, replay slider); `GET /events`, `/runs`, `/runs/:id` | `EVENTS_READ_TOKEN`, same value for gateway and console |
| Why did a ticket stop? | The ticket's step trail on the Dashboard: the failed step, the fault code and one sentence of what to do | — |
| Is the setup still healthy? | Console **Doctor**; `npm run factory -- doctor` | — |
| What is it costing? | Console **Cost** (by day, week or month; agents vs the factory's own calls; limit used); `npm run cost:report` | a price list (`COST_PRICING_PATH`) |
| Who approved what? | Gate audit log; `npm run audit:export` | `GATE_APPROVE_TOKEN` |
| Which steps are switched on? | Console **Pipeline** | — |

Screen by screen: [The console](../guide/screens.md). Logs are structured JSON lines (pino) with request bodies and model text never logged.

## What to watch each week

1. **Delivered share:** finished tickets that left a branch or pull request you can use. The Dashboard shows it for the newest 50 jobs it loads.
2. **Needs a person:** tickets held at a gate or quarantined. Each should have an owner and a decision.
3. **Repeat faults:** the same fault code again and again usually means a setup gap (a red baseline, a missing install step) rather than a bad ticket.
4. **Cost per run and the spending limit:** the Cost screen.
5. **Review catch rate and golden replay:** run them after changing models, personas or thresholds. [Review catch rate](../runbooks/review-catch-rate.md), [Golden replay](../runbooks/golden-replay.md)

## When something goes wrong

- **A run is stuck or heading the wrong way:** steer it with a message, or stop it (drain lets the step finish; force stops at once). **Too much is going wrong:** pause the queue. [Stop, steer and pause](../guide/stop-steer-pause.md)
- **A quarantined branch:** read the reason on the branch and follow [quarantined branch triage](../runbooks/quarantined-branch-triage.md).
- **A gate is waiting:** answer it through the gate routes. [Human gates](../guide/human-gates.md)
- **The gateway will not start:** it prints every bad setting and stops; `npm run factory -- doctor` gives the fix for each.

## Planned

Autonomy (the share of merged pull requests that needed no human code change), cycle time per stage, median cost per pull request with the most expensive listed, run-level scorer results, and one "waiting on you" inbox. See [How we build it](02-how-we-build-it.md#where-it-is-going).
