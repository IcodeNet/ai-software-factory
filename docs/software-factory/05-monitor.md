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
| Over the last N days: how much was delivered, how often did a person step in, how long did each step take, what did each change cost? | Console **Dashboard**, "Last 30 days" panel; `GET /metrics/summary?days=30` (JSON, read-only; see [Metrics summary](#metrics-summary)) | `EVENTS_READ_TOKEN`; cost figures need `COST_PRICING_PATH` |
| What is it costing? | Console **Cost** (by day, week or month; agents vs the factory's own calls; limit used); `npm run cost:report` | a price list (`COST_PRICING_PATH`) |
| Who approved what? | Gate audit log; `npm run audit:export` | `GATE_APPROVE_TOKEN` |
| Which steps are switched on? | Console **Pipeline** | — |

Screen by screen: [The console](../guide/screens.md). Logs are structured JSON lines (pino) with request bodies and model text never logged.

## What to watch each week

1. **Delivered share and autonomy:** finished tickets that left a branch or pull request you can use, and the share that did so with no person stepping in. The Dashboard's Delivered line counts the newest 50 jobs it loads; its Last 30 days panel and `GET /metrics/summary` cover the whole window.
2. **Needs a person:** the "Waiting on you" panel lists gates, quarantined runs and runs held for change risk, oldest first. Each should have an owner and a decision.
3. **Repeat faults:** the same fault code again and again usually means a setup gap (a red baseline, a missing install step) rather than a bad ticket.
4. **Cost per run and the spending limit:** the Cost screen.
5. **Review catch rate and golden replay:** run them after changing models, personas or thresholds. [Review catch rate](../runbooks/review-catch-rate.md), [Golden replay](../runbooks/golden-replay.md). To compare setups before you switch, run `npm run factory -- bench --definition factory.json` ([Benchmarks](../guide/benchmarks.md)): the golden tickets under the defaults and under your file, with matched tickets, steps, attempts, tickets stopped for a person and cost side by side.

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
| `jobs` | count per ledger state (queued, running, done, failed, quarantined), `finished`, and `finishedTickets`, for jobs accepted in the window. A ticket whose plan waits at its `work-plan` gate ([ADR 0130](../decisions/0130-stages-as-data.md)) is in `done` and in `finished`, because its job did end, but not in `finishedTickets`: the ticket itself is not finished. While the approved plan is being resumed (the row reads "plan approved at gate …") the ticket is still left out of `finishedTickets`, the cycle time and `autonomy.finished`. Once the resume job ends, the ticket's row takes that job's result and state, so it counts as finished then (and as delivered when the resumed run opened a pull request). The resume job's own row (key `plan-resume:<gate id>`) is not a ticket row and is never marked delivered, so a ticket is not counted twice, here or in the Dashboard's Delivered line. While a rejected plan is being re-planned ("plan changes requested at gate …") the ticket is left out the same way. A plan rejected at the limit ends the ticket's row as `done`, and an expired one as `failed`; both are finished and not delivered | job ledger |
| `delivered` | `count` and `share` of finished tickets that are done with a pull request or a pushed branch. "No changes" and holds do not count; defects, alerts, changes and signals are left out, and so is a ticket whose plan waits at its gate. The Dashboard's Delivered filter uses the same rule | job ledger result line |
| `quarantined`, `heldAtGate` | quarantined jobs; runs whose last event is a gate wait | job ledger; run events |
| `attempts` | finished runs, median tries per run (the highest try count of any step), and `repairedShare`: finished runs that succeeded but needed a repair (more than one try) | run events |
| `cycleTime` | `medianMinutes`: median minutes from accepted to finished for tickets. `steps`: a list, one row per workflow step (`workflow`, `step`), with `medianMinutes`, `p90Minutes` (the 90th percentile: nine in ten runs took at most this many minutes) and `runs` (how many runs were timed), each from the step's first start to its last end in one run. `stepMedianMinutes` repeats the medians for older readers | job ledger; run events |
| `cost` | `currency` (the price list's, for example `USD`), `total`, `runs`, `medianPerRun`, `medianPerDeliveredChange` (all runs of one delivered ticket added up, then the median), `estimatedShare`, and `mostExpensive`: the 5 costliest runs, each with `runId`, `ticket` (the job key), `title`, `amount` and `link` (the pull request, when there is one) | run costs; job ledger |
| `autonomy` | `finished` (finished tickets, once per job key; a ticket whose plan waits at its gate is left out, as in `finishedTickets` and `delivered`), `handsOff` (of those, delivered on their only row with no gate wait, no resume and no steering note) and `rate` (`handsOff` / `finished`, from 0 to 1) | job ledger; run events |
| `scorers` | one entry per run-level scorer that graded a run in the window ([ADR 0138](../decisions/0138-run-level-scorers.md)): `id` (for example `verify-first-try`: verify passed on attempt 1), `graded` (runs it graded), `passed` (runs that scored at or above `SCORERS_THRESHOLD`) and `passRate` (`passed` / `graded`, 0 to 1). Empty when `SCORERS_ENABLED` is empty. The Dashboard lists them under "Run checks" | `payload.scores` on run events |
| `interventions` | how often work needed a person, by kind (not all are actions a person took): `gateDecisions` (gates a person decided, confirmed or rejected; an expiry does not count), `resumes` (`factory resume` runs), `resends` (the same job key sent again), `quarantines` (jobs stopped for a person), `steers` (steering notes: messages a person sent to a live run to redirect it; `null` when the job ledger is off) | gate audit; job ledger |
| `coverage`, `partial`, `partialBecause` | days each source still holds (`jobsDays`, `runsDays`, `costDays`), whether any figure used part of the data, and one plain line per reason (each says when the hands-off share may read high) | retention settings; event read limit |
| `reasons` | why a figure is null or partial, keyed by its path, for example `"cost": "cost tracking is off (COST_PRICING_PATH)"` | — |

The window cannot reach past what is kept: finished jobs leave the ledger after `JOB_LEDGER_RETENTION_DAYS` and events after `EVENTS_RETENTION_DAYS`; a longer window says so in `coverage` and `reasons`. At most 100 000 run events are read, the newest first.

**What counts as a person stepping in** ([ADR 0134](../decisions/0134-autonomy-interventions-and-step-times.md)): a gate wait on any of the job's runs, a `factory resume` of it, the same job key sent again in the window, or a steering note sent to one of its runs in the window. **What cannot be timed:** time in the queue before a run starts, time waiting at a gate (the step ends in a later run, so it is left out), and the pull request's review and merge on the code host. Review runs inside the verify step.

**On the Dashboard.** The "Last 30 days" panel, below "Waiting on you", shows four tiles: *Delivered hands-off* (autonomy as a percentage, with "5 of 8 finished tickets"), *Times work needed a person* (the sum, then each kind: decisions at a gate, steering notes, resumes, tickets sent again, runs stopped for a person), *Typical cost per delivered change* (the median, in the price list's currency) and *Typical time to finish a ticket* (the median, in minutes or hours). When the figures are partial, a line above the tiles says so and why. Below them, a time-per-step table (the workflow, the step in plain words, typical, slow = 9 in 10 runs took at most this, runs timed) and the most expensive runs with their title and pull request. A figure that cannot be worked out shows a dash and "Not known:" with the reason. The panel is read when the page opens and when you press Refresh.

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

Merged without changes (the share of merged pull requests that needed no human code change, which needs merge data from the code host) HQ reading the inbox for its approval queue is next. See [How we build it](02-how-we-build-it.md#where-it-is-going).
