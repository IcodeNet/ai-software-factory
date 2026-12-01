# 0001. Offline sample baseline

- **Date:** 2026-10-23
- **Status:** done

## Question

On a clean checkout with no keys, no network model and no agent installed, do the three offline checks pass? These are the one-ticket sample, the golden-ticket replay and the unit tests. Their numbers are the baseline later changes are compared against.

## Setup

- Machine and OS: Linux on WSL2.
- Node `v22.20.0`, npm `10.9.3`. Node 22 was first on `PATH`.
- Commit: the latest on `main` at the time. Other docs were being written at the same time (two untracked files under `docs/`); no source file was changed.
- No `.env` settings were needed. Both scripts set their own offline adapters: the `keyword` decision adapter, the `fake` model, the `scripted` runner (copies prepared files, no model) and `VCS_PROVIDER=none`.

## What we ran

From the repo root, one after the other, on 2026-10-23:

    npm run sample:ticket
    npm run replay:golden
    npm test

## Result

| Command | Exit code | What it showed |
| --- | --- | --- |
| `npm run sample:ticket` | 0 | One ticket, `SAMPLE-1`. Attempt 1 failed verification on purpose and was classified `high_fix`. Attempt 2 passed. Outcome: `{"status":"branch_pushed","ticketId":"SAMPLE-1","attempts":2,"branch":"ai-factory/sample-1"}`. One lesson stored: "Run the failing test locally and change only the code it names". Origin branches: `ai-factory/sample-1` and `main`. Commit on the work branch: `feat(SAMPLE-1): Add a greet function`. |
| `npm run replay:golden` | 0 | `5/5 golden tickets match`: `gold-1-docs-typo`, `gold-2-heal-once`, `gold-3-not-code`, `gold-4-unfixable`, `gold-5-never-converges`. |
| `npm test` (vitest 5.0.5) | 0 | `Test Files 95 passed (95)`, `Tests 897 passed (897)`. Duration 6.29 s. |

The five golden tickets cover each end state the ticket path has:

| Ticket | Expected end | Attempts | Repair tiers | Lessons stored |
| --- | --- | --- | --- | --- |
| gold-1-docs-typo | `branch_pushed` (low tier) | 1 | none | 0 |
| gold-2-heal-once | `branch_pushed` (high tier) | 2 | `high_fix` | 1 |
| gold-3-not-code | `ignored` (triage said skip) | none | none | 0 |
| gold-4-unfixable | `quarantined` | 1 | `unfixable` | 0 |
| gold-5-never-converges | `quarantined` | 3 | `high_fix` x3 | 0 |

What this shows:

- The whole ticket path runs offline: triage, recall, worktree, agent run, verify, heal, review, lesson, push.
- A failed check is healed once, and the heal leaves exactly one lesson.
- Work that cannot pass is quarantined, either at once (`unfixable`) or after the 3-attempt cap.
- A ticket that needs no code spends no agent run.

What this does not show:

- Anything about a real model, a real agent runner or a real VCS provider. Those were all replaced by offline fakes: **unverified** here.
- Token cost. The fake model reports no real usage.

## Decision

No change. Use these numbers as the baseline: the sample ends `branch_pushed` after 2 attempts, the replay shows 5/5, and the unit tests show 95 files and 897 tests passing. A change that moves any of them needs a new experiment note that explains why.
