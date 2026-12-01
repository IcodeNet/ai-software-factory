# Review catch rate

Measures whether the review gate catches real bugs, not only that it ran ([ADR 0109](../decisions/0109-review-catch-rate.md)).

## Run it

```sh
npm run review:catch-rate
npm run review:catch-rate -- --min-catch-rate 50   # exit 1 below 50%
npm run review:catch-rate -- path/to/cases          # your own cases
```

It uses the same settings as the gateway (shell, then `.env`), so it measures the review gate you have configured. With the defaults that is the score-based gate. To measure the agent reviewers, set `REVIEWER_ADAPTER=persona-agent`, `PERSONAS_DIR=personas` and your agent runner.

Output: one line per case (`caught`, `missed`, `named_file_only`, `clean_passed`, `false_alarm`), then the totals and a JSON line.

## What a case is

One JSON file in `examples/review-eval/`:

- `acceptanceCriteria`: what the reviewer is told the change must do.
- `before` and `after`: file maps. The reviewer gets only the diff between them.
- `planted` (leave it out for a clean control): `class` (one of `reimplemented_primitive`, `doubly_owned`, `wrong_behaviour`, `swallowed_error`, `weak_test`, `false_claim`), `file`, and `mechanism`, the words a finding must use to count as a catch.

Each case runs in a new repo with one commit and the change staged: no history, no other case, no case file. Write mechanism words that a correct finding would use, and that a vague one would not.

## Backtest a real held ticket

A held ticket keeps its work on a `quarantine/<ticket>` branch. Turn it into a case:

```sh
npm run review:export-case -- --repo <repo> --branch quarantine/<ticket> --base main --criteria "<the ticket's acceptance criteria>" --out examples/review-eval/<name>.json
```

The case holds the files the branch changed, before and after. It has no `planted` block, because a held ticket says that it failed, not why: read the branch, then add `planted` (the class, the file, and the words a correct finding would use). Without `planted` it counts as a clean control.

## Reading the result

- A high catch rate with a high false-alarm rate means the reviewer rejects everything. Read both.
- `named_file_only` means the reviewer pointed at the right file without saying what is wrong. It is not a catch.
- Re-run after any change to a review prompt, reviewer persona, model or runner, and compare.
