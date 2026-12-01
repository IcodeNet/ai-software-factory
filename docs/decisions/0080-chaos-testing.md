# 0080. Chaos testing: break each link for real and check the last line

- **Status:** accepted
- **Date:** 2026-10-24

## Context

The factory talks to model servers, ticket tools, git, the disk and the network. Users judge it by what it says when one of them fails. Tests that mock the program's own functions cannot show that. A first real run against a misbehaving model server showed five failure cases with raw parser text or a bare `fetch failed`, and starting against a bad database folder printed a stack trace.

## Decision

- Failures are caused for real: a tiny local server that misbehaves on purpose (`src/chaos/chaos-server.ts`), real sockets, the real gateway process, and real read-only folders.
- `describeCallFailure` (in `src/lib/http.ts`) turns any failure of an outgoing call into one fixed sentence. `explainSystemError` (in `src/lib/explain-error.ts`) does the same for system and SQLite error codes. Neither copies the original message.
- A 2xx reply that is not JSON throws `BadBodyError`, which carries only the URL. The body is read inside the same time limit as the request, so a stalled body is a timeout and not a bad body.
- The gateway prints `could not start: <code>: <advice>` and exits 1 for a known system error at startup.
- The tests cover the model adapters, the outgoing call helper, the webhook door and startup. The full-disk case is a documented manual check because it needs a mount in a user namespace.
- Every chaos test was checked by a mutation: the old behaviour put back, the test seen to fail.
- The list of what is not tested lives in [chaos-testing.md](../architecture/chaos-testing.md) and is kept up to date.

## Consequences

- Test files that start the real gateway take about a second each and need a free port, so they use a fixed port.
- Messages for HTTP statuses stay short (`HTTP 401`). Telling a person which key to check is not done in the adapters yet.
- A new outgoing call must use `describeCallFailure`. Nothing yet stops a new adapter from printing a raw error.
