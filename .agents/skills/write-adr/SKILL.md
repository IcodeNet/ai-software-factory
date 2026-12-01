---
name: write-adr
description: Use when a change makes or reverses a design decision (a new adapter, a new port, a hosting or storage change) and needs an architecture decision record.
---

# Write an ADR

An ADR (architecture decision record) is a short file that says what we chose and why. They live in `docs/decisions/`, one per decision.

## Steps

1. Find the next number.
   ```sh
   ls docs/decisions
   ```
   Take the highest `NNNN` and add one. Numbers can have gaps; never reuse one.
2. Copy the template.
   ```sh
   cp docs/decisions/0000-template.md docs/decisions/NNNN-short-title.md
   ```
3. Fill every section of the template: Status (`proposed` until merged and in use, then `accepted`), Date, Context, Decision, Consequences, Where it lives in code.
4. Under "Where it lives in code", list real paths only. Check each one exists.
5. Superseding an old decision: write a new ADR. In the old one change only the Status line to `superseded by NNNN`. Never rewrite an accepted ADR's body.
6. If the decision adds an adapter, also update the README Adapters table.

## Verify

```sh
ls docs/decisions
grep -n "NNNN\|YYYY\|path/to/file" docs/decisions/NNNN-short-title.md
```

The `grep` must print nothing, so no template placeholder is left.

## Pitfalls

- Short sentences. Mark anything you could not check as **unverified**.
- One decision per file. If you have two, write two ADRs.
- Keep regulatory or ticket notes in the PR description, not in the ADR body.
