# 0094. Check the repository before a ticket starts

- **Status:** accepted
- **Date:** 2026-10-26

## Context

In a live run the checks already failed on `main`. The agent was sent to fix tests it never broke, and spent three attempts on them.

## Decision

- After the worktree is made and `PREPARE_COMMANDS` has run, the `VERIFY_COMMANDS` run once on the untouched branch.
- If they fail, the ticket is held with fault `BASELINE_RED` and no agent runs. The reason holds the first lines of the failing output.
- `BASELINE_CHECK` turns it off. It is on by default and costs one extra check run per ticket.
- A resume skips it, because a person fixing a quarantine branch has a branch that is red on purpose.

## Proved by running it

- A red `main` (one type error planted on purpose): the ticket was held in about 60 seconds, the reason named the file, and the quarantine branch had 0 commits beyond `main`.
- A green `main`: the ticket went through to a pushed branch.
- The check also caught a real mistake of mine: a new database column that broke a repo test. The ticket was held before any agent ran.

## Not covered

- A check that fails on a flaky test holds the ticket. There is no retry.
