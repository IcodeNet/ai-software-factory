# 0112. Lessons reach the repair and review runs, and count when they help

- **Status:** accepted
- **Date:** 2026-10-28

## Context

Lessons from earlier runs (the `episodes` table) went into the first agent prompt only. A repair run, which is where a known failure shows up again, never saw them, and neither did the reviewer. Nothing recorded whether a lesson ever helped.

## Decision

- Repair runs: the engine searches the lessons with the tail of the failure output (400 characters, where the error usually is) and lists up to two under "Fixes that worked for a failure like this before".
- Review: the engine searches with the acceptance criteria and the start of the diff, and passes the failures of matching lessons to the review gate as `pitfalls`. Agent reviewers see them under "Failures seen before in this repository; reject if the change repeats one". The score-based gate ignores them.
- Usefulness: when a ticket's change is pushed, every lesson its first prompt was given gets `helped_count` plus one (a new column, added to existing databases). Held tickets add nothing. `use_count` already counts how often a lesson was handed out, so the two together show which lessons pay off.
- The same memory search as before, with its redaction and blocked-lesson rules, feeds all three.

## Trade-offs

- A pushed change does not prove a lesson caused it; `helped_count` is a signal, not proof. Comparing it with `use_count` over many runs is what makes it useful.
- One or two more full-text searches per attempt, on a local SQLite file.

## Proved by running it

- `engine.test.ts`: the exact repair prompt with lessons; the engine searches with the failure tail and the repair gets the lesson; the review gate gets the pitfalls. `agent-review.test.ts`: the reviewer prompt lists the pitfalls, and leaves the section out when there are none. `ticket-to-pr.test.ts`: lessons are marked helped after a push and not when the ticket is held. `sqlite-store.test.ts`: `markHelped` counts once per call and ignores unknown ids; old databases gain the column.
- Mutation checks: dropping the lessons from the repair prompt fails a test; dropping the pitfalls from the agent reviewer fails a test.

## Not covered

- Whether a real model repairs faster with the lessons. That needs live runs, and `helped_count` is how to see it.
