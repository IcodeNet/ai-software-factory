# 0098. The persona prompt reaches the agent, and an empty change is not reviewed

- **Status:** accepted
- **Date:** 2026-10-26

## Context

Two things were found by reading live runs.

1. The text in `personas/*.md` was loaded but never sent to the agent. Only a persona's tools and file rules had any effect.
2. The first prompt and the coder persona both said "add or update tests that prove the change". On a one-line README ticket the agent added an unrequested test file, and the review gate rejected it.
3. A ticket that needed no edit (for example a typo that is not there) sent an empty diff to the review gate. The gate rejected it three times and the ticket was held after three wasted agent runs.

## Decision

- `withPersonaGuard` puts the persona prompt, a separator and then the task in the request. It never adds the prompt twice.
- The first prompt and the coder persona now say: add or change a test only when the ticket asks for one or the change needs one, and do not edit a file the ticket does not need.
- When the checks pass and the diff is empty, the review gate is skipped. The attempt ends as approved with the feedback "The agent made no change, so there was nothing to review." and the ticket ends as `done` with the result "no changes were needed".

## Proved by running it

- A one-line README ticket with no extra instructions changed one line in one file and no test (before: three similar tickets each added an unrequested file).
- The typo ticket that needed no edit ended in one attempt as `done` (before: three attempts, then held).

## Not covered

- One real run each. This is evidence, not a rate.
- A persona prompt that is long grows every agent request.
- Every persona goes through the same guard, so reviewer personas get their text too. Only the coder was run for real.

## Addendum: the review reads the whole diff (found by the first self-test)

The review gate used to read 3,500 bytes of a diff: its head and its tail. A real 10,098-byte change written by the factory was cut to 3,530 bytes. With a hardcoded key planted in the middle of that diff, the old limit never saw it and the change was rejected only because its match was low. The limit is now 20,000 bytes. With it, the same planted key raised the flaw risk to 60 to 80 percent. A larger diff still keeps its head and tail and carries the partial-diff note.

The cost is a bigger review call for a larger change. The approval bar (`DECISION_REVIEW_THRESHOLD`, 0.85) was not changed: good work scored about 85 percent, so it passes about one run in three at that bar. That is a known weakness, left for a decision.
