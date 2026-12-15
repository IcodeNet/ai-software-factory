# Golden-ticket replay

Runs five invented tickets through the real `ticket-to-pr` workflow, offline, and checks each one ends the way its file says. Use it before you change triage rules, the heal loop, review thresholds or the scripted runner. CI runs it on every push.

## Run it

```sh
npx tsx scripts/replay-golden.ts            # the shipped set in examples/golden/
npx tsx scripts/replay-golden.ts ./my-set   # another folder of *.json tickets
```

No network, model, agent or token is used. Each ticket gets a throwaway git repo in `$TMPDIR` that is deleted afterwards. It uses keyword decisions, the fake model, the scripted runner and `VCS_PROVIDER=none`.

Good output ends with `5/5 golden tickets match` and exit code 0.

## When it fails

The script exits 1 and names each field that changed:

```
FAIL  gold-4-unfixable.json
      status: expected "branch_pushed", got "quarantined"
```

A ticket whose run throws an error also gets a `FAIL` line, with the error (secrets masked) after `the run threw:`, and the other tickets are still checked.

1. Decide whether the change is intended. If your code change meant to alter this outcome, edit the `expected` block in that file in the same change, and say why in the PR.
2. If it was not intended, your change broke a behaviour. Fix the code, not the golden file.
3. Add `LOG_LEVEL=info` before the command to see the pipeline's own log lines.

## What each file holds

| Field | Meaning |
| --- | --- |
| `ticket` | id, title, description, acceptance criteria. Invented text only. |
| `repo` | Files in the seed repository, by plain file name. |
| `verify` | The verify command, run with no shell (same as `VERIFY_COMMANDS`). |
| `agentAttempts` | The files the scripted agent writes on its 1st, 2nd and 3rd run. |
| `expected.triage` | `needsCode` and `routing` (`low`, `high` or `skip`). |
| `expected.status` | Final outcome: `ignored`, `branch_pushed`, `quarantined`, and so on. |
| `expected.attempts` | Verify attempts used. Leave it out for `ignored`. |
| `expected.repairTiers` | The tier given to each failed verify, in order. |
| `expected.reviews` | Each review-gate verdict, in order: `true` approved. |
| `expected.lessonsDistilled` | Lessons saved after a heal. |

## The shipped tickets

| File | Covers |
| --- | --- |
| `gold-1-docs-typo.json` | Docs fix routed `low`, passes first time. |
| `gold-2-heal-once.json` | First attempt fails, repair passes, one lesson saved. |
| `gold-3-not-code.json` | Access request: triage skips it. |
| `gold-4-unfixable.json` | Permission error: quarantined at once, no retry. |
| `gold-5-never-converges.json` | Three failed attempts, then quarantined. |

## Compare setups

`npm run factory -- bench` runs the same tickets under the defaults and under each `--definition` or `--overlay` you give, and prints the figures side by side. See [Benchmarks](../guide/benchmarks.md) and ADR 0136. The replay code lives in `src/bench/golden.ts`.

## Add a ticket

Copy a file, change it, run the replay, and commit it once it passes. Keep the text invented. Never paste a real ticket.
