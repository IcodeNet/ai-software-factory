# 0117. Retire lessons that keep missing

- **Status:** accepted
- **Date:** 2026-10-28

## Context

ADR 0112 counts when a lesson helped (`helped_count`). A lesson that is wrong, or out of date because the code changed, kept being handed to agents for ever. The only way a lesson left recall was the unsafe-text scanner.

## Decision

- New column `missed_count`. When a ticket that was given lessons is held because its checks kept failing (stop cause `failed`), each of those lessons gets one miss. A hook block, a person's stop or an idle timeout does not count. Since December 2026, setup stops do not count either: a failed prepare step, a failing baseline check, a stop at the plan step, an agent or reviewer program that could not start, or an agent run the spending limit refused. In those cases the agent never worked on the ticket, so the lessons are not to blame.
- A lesson with at least 3 misses and no more helps than misses gets status `retired`. Recall only returns `active` lessons, so it is no longer given out. The row stays for a person to read; setting `status` back to `active` restores it.
- A warning names the retired lesson id.

## Proved by running it

- `sqlite-store.test.ts` on a real SQLite file: two misses keep the lesson in recall, the third retires it; a lesson with 4 helps and 3 misses stays `active`. The migration test lists the new column.
- `ticket-to-pr.test.ts`: a held ticket marks its lessons missed.
- Mutation checks: never counting misses fails 1 test; retiring without the helped comparison fails 1 test.
