# 0107. The factory suggests improvements to itself when idle

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The user asked for the factory to improve itself when it has nothing to do, on a timer, and to choose whether the suggestions wait for a person or go straight through. Scheduled gap scans (ADR 0084) already had a timer, scanners, dedupe, a per-run cap, a dry run and ticket drafts. They had no scanner that reads the code, no idle rule, and no way to send a finding into the factory's own queue.

## Decision

- A new scanner, `agent` (`src/scan/agent-scanner.ts`), runs the configured coding agent as the new `improver` persona. That persona may read and search, and has an empty file policy, so the persona guard refuses any run that changes a file. The agent answers in the same JSON-lines shape the command scanner reads, so one parser and the same report path handle it.
- The agent never runs in the factory's own clone: it gets a detached `git worktree` of `HEAD` in a temp folder, which is removed after the run. The persona guard can refuse an edit but cannot undo it, so a refused edit in the clone would stay there.
- `SCAN_ADAPTERS=agent` needs `PERSONAS_DIR`. Without personas there is no guard, so config refuses it.
- `SELF_IMPROVE_MODE` is `draft` (default) or `auto`. `draft` keeps today's path: tickets in the configured tracker, which a person sends to the factory. `auto` swaps the tracker for `src/scan/queue-ticket.ts`, whose `create` puts the suggestion into the factory's own queue as a ticket, so it goes through triage, verify, review and dispatch like any other. The factory never merges. The Pipeline screen has a draft/auto choice that writes the setting, and it can be switched back the same way.
- A scheduled tick is skipped while the queue holds a ticket (`isBusy` in `wireScans`), so a scan never competes with work a person sent.
- `SCAN_SCHEDULE` gains `hourly`.
- The scan's agent run goes through the same metered, limited runner as every ticket, so the spending limit (ADR 0106) stops it too.

## Running it from a system timer

The gateway's own timer checks every 15 minutes. To run scans from cron instead (with the gateway's timer off, `SCAN_SCHEDULE` unset), add a line such as:

```
0 * * * * cd /path/to/ai-software-factory && npm run factory -- scan run
```

`factory scan run` is a separate process with no agent runner, so the `agent` scanner is skipped there (only the gateway has the agent and its queue). Use the gateway's own `SCAN_SCHEDULE` for self-improvement.

## Trade-offs

- `SCAN_DRY_RUN` stays `true` by default, so nothing is sent until it is set to `false`, in either mode.
- The same suggestion keeps the same id (`improve-<fingerprint>`), so the queue treats a repeat as a duplicate. This relies on the agent giving stable fingerprints, which the prompt asks for but cannot enforce; the 90-day scan dedupe is the second line.
- A ticket that arrives during a scan is not blocked; the scan just started first.

## Proved by running it

- Unit tests: `agent-scanner.test.ts` (request shape, parsing, cap, a failed run, a cancelled scan, and an edit in the copy never reaching the repo, with the copy removed); `queue-ticket.test.ts`; `wire.test.ts` (scanner choice, the idle rule); `env.test.ts` (default, bad mode, no personas); the Pipeline model test.
- Mutation checks: running the agent in the repo instead of the copy fails one test; removing the idle rule fails one test.
- A real run through `wire()` and `wireScans()` with a stand-in agent CLI in place of `hermes`: `draft` wrote two ticket files and queued nothing; `auto` queued `improve-probe-greet-test` and `improve-probe-readme` and wrote no ticket file; an agent that edits a file was refused (scan `failed`, nothing queued) and the repo stayed clean.
- That run first found two real defects, fixed here: with personas off the guard did not run at all, and the improver's file policy allowed edits, so the edit reached the repository.
- `npm run ui:check`: the Pipeline screen draws ten stages, and the self-improvement choice writes `SELF_IMPROVE_MODE=auto` then `draft` to the settings file.

## Not covered

- Not run with a real coding agent reading this repository, nor with a real tracker.
