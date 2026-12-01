# 0073. A measured change risk on every finished change

- **Status:** accepted
- **Date:** 2026-10-23

## Context

A person reviewing a pull request from the factory sees a title, a pass count and a review line. Nothing says how big the change is, whether it touched something sensitive, or how hard it was to get to green. A one-line fix and a change across six folders look the same. Story points would not help: they measure how long a person would take, and the agent writes code in minutes. What a reviewer needs is how much could break (blast radius) and how hard the change was to prove (verification complexity).

## Decision

- `measureChangeRisk` in `src/change-risk/measure.ts` is a pure function. It reads the real diff and the verify history. It uses fixed rules, no model, no network and no worktree.
- **Blast radius.** It counts files, changed lines and areas (the first folder of each path). It raises four flags: a protected path touched, a build, dependency or CI file touched, a test file deleted, and source changed with no test file changed. Any flag makes it high. Otherwise it is high above 15 files, 600 lines or 3 areas, and medium above 5 files, 150 lines or 2 areas.
- **Verification complexity.** It is high when the change used every allowed attempt, when the same failure repeated, or when source changed with no test. It is medium after a self-heal. Otherwise low.
- The tier is the higher of the two. A medium or high tier lists its reasons in plain words.
- `CHANGE_RISK_MODE` is `off` (default), `note` or `hold`. `off` measures nothing and changes nothing. `note` adds a "Change risk" block to the PR body and sends counts and tiers on the `step.finished` event of the `dispatch` step (`changeRisk`, `blastRadius`, `verificationComplexity`, `files`, `lines`). `hold` also stops a high-risk change before the PR opens; the work is kept on the quarantine branch for a person, like any blocked run.
- Protected paths reuse `HOOK_PROTECTED_PATHS`, so there is one list.
- The event payload holds counts and labels only. It never holds file names, a diff or ticket text.
- The engine now remembers a repeated failure even when `HEAL_STOP_ON_NO_PROGRESS` is off, so the measure can use it. The stop itself still follows that setting.
- A step result may carry an `eventPayload` that the engine adds to `step.finished`.

## Consequences

- The cut-offs are starting values chosen by hand. They are constants in one file. They have no data behind them yet, and they should become settings once real runs show where the lines belong.
- The measure runs at `dispatch`, after the change is final. It cannot steer the agent while it works, and it does not choose the model tier at triage, because a ticket's title says little about its true size.
- Lines are counted from the diff text, so a rename counts as the lines in its diff, and a binary file counts as zero lines.
- A hold uses the existing blocked outcome. It does not open a human gate, so there is no approve button yet. A person pushes the branch by hand.
- Test files are found by name and folder only. A project with another naming style will see "source with no test" more often.
