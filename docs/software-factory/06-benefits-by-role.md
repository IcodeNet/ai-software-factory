# 6. Benefits by role

A software factory pays off when a team has a steady backlog of routine, well-described work and wants it done without losing control. This page says what each role gets and how to tell whether it is working.

## CTO and head of engineering

- **Numbers for agent ROI.** On the Dashboard's Last 30 days panel and `GET /metrics/summary`: autonomy (the share of finished tickets that reached a pull request or pushed branch with no person stepping in), how often work needed a person and why (decisions at a gate, resumes, tickets sent again, runs stopped for a person), the typical (median) cost per delivered change in your price list's currency, the time each step of each workflow takes, and the five most expensive runs. The Cost screen splits spend by day, week or month. Comparing that with the hours a person would have spent is yours to do.
- **One place to govern agents.** Instead of every developer running their own agent with their own keys, agents run in one place with fenced permissions, an audit trail, a spending limit and a stop switch.
- **No lock-in.** Model host, coding agent and code host are adapters. A better or cheaper model is a settings change.
- **Data stays where you put it.** Local models by default; your own cloud if you deploy; secrets masked before anything is stored.

## Engineering lead

- **The queue moves.** Small tickets (a doc fix, a missing null check, a config tweak) stop waiting for someone with time.
- **Predictable quality.** Nothing reaches a pull request without your own tests, your own build and a review (with the default rule-based review, the pull request tells a person to review it in full). A red repository stops the factory before it spends anything.
- **A clear hand-off.** Every ticket ends with one line: the pull request, the branch, or why it was held, and on what step.

## Developer

- **Review instead of type** for routine work, with the factory's reasoning, the review score and the change-risk note in the pull request.
- **Steer or stop** a run that is going the wrong way.
- **Fewer repeat mistakes.** Lessons from healed runs are recalled into later prompts.

## Operations and SRE

- **Alert to diagnosis.** The defect responder turns a bug report into a diagnosis with citations from your docs and past lessons, names an owner, and attempts a fix only after a person confirms.
- **Quiet when it should be.** Routing rules drop repeats, keep noisy alerts in the log and escalate on the Nth repeat.

## Security, risk and compliance

- **Audit trail:** run events, gate decisions with the approver's handle, and job states, stored with secrets masked; gate decisions export for review.
- **Human gates** with expiry for risky steps; protected paths that block a pull request; a change-risk hold for large changes.
- **Least privilege for agents:** no gateway secrets, an allow-list of files and tools per persona, refused work saved locally and never pushed.

## Finance and the business owner

- **Known cost.** A spending limit per day, week or month, and a cost screen split by agents and the factory's own calls.
- **Low running cost.** Free local defaults; in the cloud the service can scale to zero between tickets (off by default; set `scaleQueueName`).
- **Small teams punch above their weight:** routine maintenance keeps moving without new hires.

## How to measure it

| Measure | What it tells you | Today |
|---|---|---|
| Delivered share | Finished tickets that left a usable branch or pull request | Dashboard |
| Cost per run | What one ticket costs | Cost screen, `cost:report` |
| Median cost per delivered change | What a usable pull request or branch typically costs, all its runs added up, in the price list's currency | Dashboard, Last 30 days |
| Needs-a-person rate | How often work stops for a decision: gate decisions, resumes and runs stopped for a person, counted over the window | Dashboard, Last 30 days |
| Review catch rate | Whether review still finds planted faults | runbook |
| Golden replay | Whether a change to the factory altered known outcomes | `replay:golden` |
| Autonomy | Finished tickets that reached a pull request or branch with no person stepping in (a gate, a resend or a resume); steering notes are not stored, so they are not counted | Dashboard, Last 30 days |
| Cycle time per stage | Where tickets wait: median and 90th percentile (nine in ten runs took at most this) minutes per step. Queue time, gate waits and the pull request's review on the code host are not timed | Dashboard, Last 30 days |
| Merged without changes | Merged pull requests that needed no human code change | planned (needs merge data from the code host) |
| Acceptance and defect rate | Whether delivered changes stick | planned |

## Adopting it in stages

1. **Crawl:** one safe use on one repository, such as the defect responder's diagnosis behind a human gate, or branch-only ticket-to-PR on a docs repository.
2. **Walk:** the full ticket-to-PR loop on a low-risk repository (docs, an internal tool), with templates and a review panel.
3. **Run:** more repositories, routing rules for alerts, scans that find work, and a spending limit per team.

Move to the next stage when the delivered share is steady and the needs-a-person items are understood, not before.
