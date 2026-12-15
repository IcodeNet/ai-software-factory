# 3. What it offers

Everything below exists in the code today unless it is under "Planned". Each line links to the page that explains it.

## Getting work in

- Tickets from a tracker webhook, a signed `curl`, the console's ticket form, or a file dropped in a folder. [Send a ticket](../guide/send-a-ticket.md)
- Bug reports and alerts from error monitors and incident tools, logged by default and sent to a workflow by routing rules. [Routing and chaining](../guide/routing.md)
- Ticket templates: a ticket missing required fields or acceptance criteria is refused with the reason. [Ticket templates](../runbooks/ticket-templates.md)
- Scheduled scans that look for gaps (missing tests, mutation survivors, small improvements) and draft tickets, dry run by default. [Scans](../guide/scans.md)

## Doing the work

- The ticket-to-PR pipeline: triage, recall, baseline check, implement, verify, repair, review, deliver. [The ticket pipeline](../guide/ticket-pipeline.md)
- The defect responder: a bug report in, a diagnosis with citations out, a fix only after a person confirms. [The defect responder](../guide/defect-responder.md)
- Risk capture: signals in, drafted risk tickets out, behind two gates. [Risk capture](../runbooks/risk-capture.md)
- Choice of coding agent, and a different agent for the first edit, the repairs and the reviewers. [Personas](../guide/personas.md)
- Two model tiers with fallback chains; local models by default. [Local models](../runbooks/local-models.md)

## Keeping it safe

- Baseline check, fenced agents, protected paths, change-risk measure (note it in the PR, or hold a high-risk change). [Pull requests](../guide/pull-requests.md)
- Review by score or by a panel of reviewer agents, all of whom must approve. [Review](../guide/review.md)
- Human gates with an audit log, expiry and resume. [Human gates](../guide/human-gates.md)
- Quarantine branches for work that cannot finish; nothing deleted. [Quarantined branch triage](../runbooks/quarantined-branch-triage.md)
- Secrets masked before anything is stored, logged or shown.
- Ticket, defect and signal text fenced in every prompt as untrusted content that cannot change the rules. [ADR 0127](../decisions/0127-untrusted-ticket-text-in-prompts.md)

## Staying in control

- Stop a run (drain or force), steer a running ticket with a message, pause and resume the queue. [Stop, steer and pause](../guide/stop-steer-pause.md)
- A spending limit per day, week or month. [Cost](../guide/cost.md)
- Lessons the factory learns from healed runs, and retires when they stop helping. [Lessons](../guide/lessons.md)

## Seeing what happened

- The console: setup wizard, dashboard, doctor, live monitor with replay, pipeline, cost, docs. [The console](../guide/screens.md)
- Run events and job states, readable as a live stream. [Monitor it](05-monitor.md)
- See which failures keep repeating, with the runs as evidence, and get a proposed change to `factory.json`, opened as a pull request only when you ask. [Improvement proposals](../guide/improvement-proposals.md)
- Ask the factory from Claude Code, Claude Desktop or another MCP chat app: what is waiting on you, metrics, where a ticket is, and whether a definition file is valid. Read-only. [Ask the factory from a chat app](../guide/factory-mcp.md)
- Golden-ticket replay and a review catch-rate measure, to prove a change did not make the factory worse. [Golden replay](../runbooks/golden-replay.md), [Review catch rate](../runbooks/review-catch-rate.md)
- Audit export of gate decisions (`npm run audit:export`).
- Write-back: each ticket's result posted as one comment on the GitHub issue, Jira issue or Azure Boards work item it came from, off by default. [Write-back](../guide/write-back.md)

## Running it

- Local with Node, in Docker, or as a container app in the cloud, with secrets from a key vault. [Install it](04-install.md)

## Planned

Factory as code, stages as data with a plan stage, run scorers and benchmarks, self-improving pull requests on a timer, chat intake, creating tickets on Jira and Azure Boards, local hand-off, parallel runs and sandboxes. See [How we build it](02-how-we-build-it.md#where-it-is-going).
