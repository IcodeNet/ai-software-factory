# 0116. Quiet rules escalate when an alert repeats

- **Status:** accepted
- **Date:** 2026-10-28

## Context

A `log-only` rule (ADR 0113 bucket `noise`) silences an alert. If the alert was real, nobody hears of it: repeats are dropped as duplicates by the dedupe window, with only a count. Wrongly silencing a real problem is the worst failure for a triage step.

## Decision

A `log-only` rule may name `escalate: { after, workflow }` (`after` from 2 to 1000).

- The dispatcher already counts repeats of a fingerprint inside the dedupe window. When the sighting number (the first event plus its duplicates) equals `after`, the named workflow runs once for that event. Earlier and later sightings stay quiet, so a storm starts one escalation, not hundreds.
- The trail gets an `escalated` entry (rule, workflow, sighting number) and the log a warning.
- Config refuses `escalate` on a rule that already runs a workflow, an escalation to `log-only`, and an unknown workflow name at startup.
- Scope cut: an escalated run does not follow the workflow's hand-off. It is a single run for a person to look at.

## Proved by running it

- `dispatcher.test.ts`: sightings 1 and 2 are only logged, sighting 3 runs the workflow, and sighting 4 is quiet. Mutation check: escalating on every sighting at or past `after` fails the test.
- `rules.test.ts`: each of the three refusals.
- A copy of `scripts/sample-chain.ts` with real signed webhooks, the real SQLite dedupe store and the real file ticket workflow: four low-severity repeats gave `logged`, `dropped_duplicate`, `dropped_duplicate` + `escalated` + `ran: completed`, `dropped_duplicate`. One real ticket file (`TKT-0001`) was written.
