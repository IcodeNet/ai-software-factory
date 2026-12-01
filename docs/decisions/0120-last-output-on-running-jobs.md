# 0120. Show when a running job last made progress

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The engine already resets an idle timer on every agent output chunk and every finished call (the heartbeat), but nothing stored the time. A person looking at a running job could not tell a busy agent from a stuck one until the idle limit fired.

## Decision

- The run registry keeps the time of each live run's last heartbeat; the engine notes it on every heartbeat, whether or not an idle limit is set. Memory only.
- `GET /jobs` adds `lastOutputAt` to running jobs, matched by job key to the event id in the run id (`<workflow>:<event id>:<suffix>`; keys with colons work).
- The Dashboard shows "Last output N s ago" (minutes after 2 minutes) under a running job.

## Proved by running it

- `run-registry.test.ts`, `engine.test.ts` (a step heartbeat moves the progress time; mutation check: not noting it fails the test), `http.test.ts` (`withLastOutput` match, including a key with colons), `jobs.test.ts` (wording).
- A real gateway with a stand-in agent CLI that printed twice and then went quiet for 8 s: `/jobs` read "running, last output 1 s ... 7 s ago", reset to 0 s when verify ran, and dropped the field when the job was done.
