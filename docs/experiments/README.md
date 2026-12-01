# Experiments

An experiment note records one thing we tried, so a later reader can see what we learned without running it again. Each note answers five questions:

1. **Question.** What did we want to find out? One sentence.
2. **Setup.** The machine, the versions and the settings. Enough for someone else to repeat it.
3. **What we ran.** The exact commands, copied as typed.
4. **Result.** What came out: exit codes (the number a command returns; 0 means success), counts and timings. Copy real output. Never round or guess.
5. **Decision.** What we will do because of the result, or "no change".

## Rules

- Record only what you ran. If a claim was not checked, write **unverified** next to it.
- One question per note. A follow-up gets a new note that links back.
- Never edit a note's result after the fact. If a later run disagrees, write a new note.
- Name files `NNNN-short-title.md` and take the next number.

## Notes

- [0001-offline-sample-baseline.md](0001-offline-sample-baseline.md): the offline sample, the golden replay and the unit tests all pass on a clean checkout.

## Template

Copy this into a new file:

```markdown
# NNNN. Title in a few words

- **Date:** YYYY-MM-DD
- **Status:** planned | done

## Question

What do we want to find out?

## Setup

- Machine and OS:
- Node version (`node -v`):
- Commit (`git rev-parse --short HEAD`):
- Settings that differ from `.env.example`:

## What we ran

    exact commands here

## Result

| Command | Exit code | What it showed |
| --- | --- | --- |
|  |  |  |

## Decision

What we will do now, or "no change".
```
