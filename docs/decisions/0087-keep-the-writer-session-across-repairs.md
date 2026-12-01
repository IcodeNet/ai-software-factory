# 0087. Repairs continue the first edit's agent session

- **Status:** accepted
- **Date:** 2026-10-25

## Context

The first edit and each repair are separate agent runs. A repair starts cold: it must read the same files again and has forgotten why it made its choices. That costs time and tokens, and a cold agent can undo what it did on purpose.

## Decision

- `AGENT_REUSE_SESSION` (default `false`) turns on session reuse.
- When on, the first edit starts a named session (a fresh UUID made by the factory). Each repair and each review-driven refinement of that ticket resumes it.
- Only the `claude-code` runner can name a session (`--session-id` to start, `--resume` to continue). Configuration is refused unless `claude-code` runs both the first edit and the repairs (`AGENT_RUNNER`, or `AGENT_RUNNER_IMPLEMENT` and `AGENT_RUNNER_REPAIR`). The message names the setting to change.
- Reviewer runs never join the session. A reviewer must not share the writer's memory.
- Other runners ignore the request, so turning the setting on can not change them.
- The session id lives in memory for one run. It is not stored, so `factory resume` from a quarantine branch starts a new session.

## Consequences

- The persona guard and the changed-file check apply as before, because the repair is still a normal agent request.
- A repair can carry stale ideas from the first edit. Turn the setting off if repairs keep repeating a wrong plan.
- Not covered: `codex` also has `exec resume`, but it picks its own session ids, so the factory can not name one up front. That needs reading the id from its output and is left out.
