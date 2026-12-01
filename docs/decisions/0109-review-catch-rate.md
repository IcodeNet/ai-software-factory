# 0109. Measure how many planted defects the review gate catches

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The review gate runs on every attempt, but nothing measured whether it catches bugs. A gate that approves everything passes every test. Independent tests (`INDEPENDENT_TESTS`, `src/workflows/blind-test-run.ts`) check that a second agent can test the ticket blind, not whether review finds a planted bug.

## Decision

- `npm run review:catch-rate` (`scripts/review-catch-rate.ts`) runs the configured review gate, built by the real `wire()`, on each case in `examples/review-eval/`.
- Each case is sealed: a new git repo with one commit of the `before` files, and the `after` files staged. The reviewer gets the staged diff and the acceptance criteria, nothing else.
- Scoring (`src/review-eval/score.ts`) is a plain word match, not a model judge. A planted defect is `caught` only when the review rejects, a finding names the planted file, and its note contains one of the case's mechanism words. Naming the file alone is `named_file_only`, which is not a catch; otherwise a reviewer that rejects every change would score 100%. Clean controls give the false-alarm rate.
- Percentages are worked out with `decimal.js` and rounded down.
- It reports by default. `--min-catch-rate N` exits 1 below N, for use as a gate once a baseline exists.
- Eight seed cases: one per defect class (swallowed error, wrong behaviour, weak test, reimplemented primitive, doubly owned logic, false claim) and two clean changes.

## Trade-offs

- A word match can miss a correct finding phrased differently, and can count a lucky word. A model judge would read meaning, but it costs money, changes between runs, and needs its own checking. The word lists are short and visible in each case, so a person can check any verdict.
- It is not in CI: with the default score-based gate it measures nothing useful (see below), and agent reviewers need a model.

## Proved by running it

- `src/review-eval/score.test.ts` (12 tests): each verdict kind, the file-only rule, rounding, zero cases, path escape refused, unknown class refused. Mutation check: counting every rejection on the file as a catch fails one test.
- In a clean shell with the defaults (score-based gate, stub model): caught 0 of 6, rejected 0 of 2 clean. That gate never looks for defects, which is what this check is for.
- With `REVIEWER_ADAPTER=persona-agent` and a stand-in reviewer CLI that spots two of the defects: caught 2 of 6 (33%), 1 `named_file_only`, 0 false alarms; `--min-catch-rate 50` exited 1.
- A probe reviewer that reported what it could see: in every case one commit, one branch, only that case's files, and nothing named after the case or the defect. The parent folder holds only the case repo itself.

## Backtests from real branches

`npm run review:export-case` (`scripts/review-export-case.ts`) writes a case from a real branch, such as a held ticket's quarantine branch: the files it changed since it left the base branch, before and after, as text (binary or files over 50 KB are left out). A person adds the `planted` label, because a held ticket says that it failed, not why. Proved: a throwaway repo with a `quarantine/demo-1` branch exported to a case with the changed file and a new file; once labelled, `review:catch-rate` scored it; `--branch=-x` was refused.

## Not covered

- Not run with a real model reviewer. That is the run that gives a real baseline.
