# 5. Monitor it

## Where to look

| Question | Where | Needs |
|---|---|---|
| Is it alive and ready? | `GET /healthz`, `GET /readyz`; the console sidebar | nothing |
| What is queued, running, done, failed or waiting on a person? | Console **Dashboard** (count tiles, one result line per ticket, "Delivered" filter); `GET /jobs` | `JOB_LEDGER_ENABLED` (on by default), `EVENTS_READ_TOKEN` |
| What is waiting on me right now? | Console **Dashboard**, "Waiting on you" panel at the top; `GET /inbox` (JSON, read-only; see [Waiting on you](#waiting-on-you)) | `EVENTS_READ_TOKEN`; held runs need `JOB_LEDGER_ENABLED` |
| Can I ask from my chat app or coding agent? | `npm run --silent factory -- mcp`, started by the app (read-only tools: waiting on you, metrics, job status, definition check; see [Ask the factory from a chat app](../guide/factory-mcp.md)) | `EVENTS_READ_TOKEN`, same value for gateway and server |
| What is a run doing right now, and what did it do? | Console **Monitor** (live steps, replay slider); `GET /events`, `/runs`, `/runs/:id` | `EVENTS_READ_TOKEN`, same value for gateway and console |
| Why did a ticket stop? | The ticket's step trail on the Dashboard: the failed step, the fault code and one sentence of what to do | — |
| Is the setup still healthy? | Console **Doctor**; `npm run factory -- doctor` | — |
| Over the last N days: how much was delivered, how long did it take, what did each change cost? | `GET /metrics/summary?days=30` (JSON, read-only; see [Metrics summary](#metrics-summary)) | `EVENTS_READ_TOKEN`; cost figures need `COST_PRICING_PATH` |
| What is it costing? | Console **Cost** (by day, week or month; agents vs the factory's own calls; limit used); `npm run cost:report` | a price list (`COST_PRICING_PATH`) |
| Who approved what? | Gate audit log; `npm run audit:export` | `GATE_APPROVE_TOKEN` |
| Which steps are switched on? | Console **Pipeline** | — |

Screen by screen: [The console](../guide/screens.md). Logs are structured JSON lines (pino) with request bodies and model text never logged.

## What to watch each week

1. **Delivered share:** finished tickets that left a branch or pull request you can use. The Dashboard shows it for the newest 50 jobs it loads; `GET /metrics/summary` gives it over the whole window.
2. **Needs a person:** the "Waiting on you" panel lists gates, quarantined runs and runs held for change risk, oldest first. Each should have an owner and a decision.
3. **Repeat faults:** the same fault code again and again usually means a setup gap (a red baseline, a missing install step) rather than a bad ticket.
4. **Cost per run and the spending limit:** the Cost screen.
5. **Review catch rate and golden replay:** run them after changing models, personas or thresholds. [Review catch rate](../runbooks/review-catch-rate.md), [Golden replay](../runbooks/golden-replay.md)

## When something goes wrong

- **A run is stuck or heading the wrong way:** steer it with a message, or stop it (drain lets the step finish; force stops at once). **Too much is going wrong:** pause the queue. [Stop, steer and pause](../guide/stop-steer-pause.md)
- **A quarantined branch:** read the reason on the branch and follow [quarantined branch triage](../runbooks/quarantined-branch-triage.md).
- **A gate is waiting:** answer it through the gate routes. [Human gates](../guide/human-gates.md)
- **The gateway will not start:** it prints every bad setting and stops; `npm run factory -- doctor` gives the fix for each.

## Metrics summary

`GET /metrics/summary?days=N` (default 30, at most 365) sends the same bearer token as `/jobs` and returns figures computed only from what the factory already stores ([ADR 0128](../decisions/0128-metrics-summary.md)):

```sh
curl -s -H "Authorization: Bearer $EVENTS_READ_TOKEN" "http://127.0.0.1:3000/metrics/summary?days=30"
```

| Field | What it is | From |
|---|---|---|
| `window` | `from`, `to`, `days` | the request |
| `jobs` | count per ledger state (queued, running, done, failed, quarantined), `finished`, and `finishedTickets`, for jobs accepted in the window | job ledger |
| `delivered` | `count` and `share` of finished tickets that are done with a pull request or a pushed branch. "No changes" and holds do not count; defects, alerts, changes and signals are left out. The Dashboard's Delivered filter uses the same rule | job ledger result line |
| `quarantined`, `heldAtGate` | quarantined jobs; runs whose last event is a gate wait | job ledger; run events |
| `attempts` | finished runs, median tries per run (the highest try count of any step), and `repairedShare`: finished runs that succeeded but needed a repair (more than one try) | run events |
| `cycleTime` | median minutes from accepted to finished for tickets, and `stepMedianMinutes` per step (first start to last end) | job ledger; run events |
| `cost` | `currency`, `total`, `runs`, `medianPerRun`, `medianPerDeliveredChange`, `estimatedShare` | run costs |
| `autonomy` | always `null`: it needs merge data from the code host, and the factory never merges | — |
| `coverage`, `partial` | days each source still holds (`jobsDays`, `runsDays`, `costDays`), and whether any figure used part of the data | retention settings; event read limit |
| `reasons` | why a figure is null or partial, keyed by its path, for example `"cost": "cost tracking is off (COST_PRICING_PATH)"` | — |

The window cannot reach past what is kept: finished jobs leave the ledger after `JOB_LEDGER_RETENTION_DAYS` and events after `EVENTS_RETENTION_DAYS`; a longer window says so in `coverage` and `reasons`. At most 100 000 run events are read, the newest first. The console does not show these figures yet.

## Waiting on you

`GET /inbox` sends the same bearer token as `/jobs` and lists everything waiting on a person, oldest first, derived from the gate store and the job ledger; nothing new is stored ([ADR 0132](../decisions/0132-waiting-on-you-inbox.md)):

```sh
curl -s -H "Authorization: Bearer $EVENTS_READ_TOKEN" "http://127.0.0.1:3000/inbox"
```

The answer is `{ items, counts, notes }`. `counts` has one number per kind; `notes` says what is missing, for example that the job ledger is off. Each item has:

| Field | What it is |
|---|---|
| `kind` | `gate` (a decision is needed), `quarantined` (a run stopped and its work was kept) or `held-for-risk` (the change risk was high and `CHANGE_RISK_MODE=hold` kept it back; fault code `CHANGE_RISK_HELD`) |
| `id` | the gate id or the job id |
| `ticket`, `title` | the ticket, defect or signal id, and a plain line saying what the work is |
| `asks` | what you are asked to do, in one sentence |
| `since` | when it started waiting |
| `actions` | how to act: a gate's routes (`GET /gates/:id`, `POST /gates/:id/approve` or `/confirm`, `POST /gates/:id/reject`) with the token they need (`GATE_APPROVE_TOKEN`; a `POST` also needs the `x-gate-approver` header, and reject needs a JSON body with a `reason`), or for a held run the triage guide and one `factory resume` command per kept branch (`<ticket file>` is a JSON file you write with the ticket's id, title, description and acceptanceCriteria; `--job` is the item's job key, so the resumed run's result is recorded against this item) |
| `gateId`, `expiresAt` | gates only |
| `branches`, `reason` | held runs only: every branch the work is kept on and why it stopped (a job that ran more than once can have several) |

**When an item leaves.** A gate leaves once it is confirmed, rejected or expired. A held run leaves once a newer ledger row exists for the same job key, which replaces it. That row comes from sending the ticket to the gateway again, or from carrying on with the item's own `npm run factory -- resume ... --job <job key>` command while the job ledger is on (`JOB_LEDGER_ENABLED`, on by default): when the resumed run ends, it records its result under that key, with the source `factory-resume`. If it delivered a pull request or a branch, the item leaves; if it was held again, the new hold is listed instead, with its new reason. A resume that could not start, or any resume with the ledger off, records nothing, so the item stays. A run that only paused at a gate is never listed on its own. Otherwise only `JOB_LEDGER_RETENTION_DAYS` removes a held run.

The inbox only reads. Approving or rejecting still happens on the gate routes. An HQ will read this route to build its own approval queue and relay each decision to the gate routes; that link is part 2 and is not built yet.

## Planned

Autonomy (the share of merged pull requests that needed no human code change, which needs merge data from the code host), Last 30 days tiles on the Dashboard, the most expensive changes listed, and run-level scorer results. HQ reading the inbox for its approval queue is next. See [How we build it](02-how-we-build-it.md#where-it-is-going).
