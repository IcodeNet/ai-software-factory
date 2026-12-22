# Chaos testing

- **Status:** built for the model call, the webhook door and startup. Other links are listed as not tested.
- **Code:** `src/chaos/` (the fault server and the tests), `src/lib/http.ts` (`describeCallFailure`), `src/lib/explain-error.ts`
- **Decision:** [ADR 0080](../decisions/0080-chaos-testing.md)

Chaos testing means breaking each link on purpose and checking what the program says. A person judges the factory by its last line when something goes wrong, so each failure is caused for real and three things are checked: the exit code or status, the last line (does it say what is wrong and what to do), and that no stack trace, parser message or secret shows.

## Rules

1. Cause the failure. Do not mock the program's own functions. The fault server is a real HTTP server on a real socket, and the startup tests start the real gateway process.
2. Map every low-level code to one plain sentence with the way out (`explainSystemError`, `describeCallFailure`). The sentence is built from fixed text and never contains the original message, so a path or key inside it cannot leak.
3. Plant a marker value as a key and search every output for it. Keep a control test that shows the search can find a marker.
4. Prove each test can fail: put the old behaviour back (a mutation) and see the test break.
5. Write down what was not tested.

## What is tested

| Link | Faults caused | Test file |
|---|---|---|
| Model server (OpenAI-compatible and Anthropic adapters) | 401, 403, 404, 429, 500; a web page instead of JSON; cut-off JSON; empty body; JSON of the wrong shape; no choices; connection reset; nothing listening; no answer at all; headers then a stalled body | `src/chaos/model-chaos.test.ts` |
| Outgoing call helper | non-JSON 2xx body, timeout, abort, failed connection, unknown error text | `src/lib/http.test.ts` |
| Webhook door | no signature; invalid JSON; wrong shape; body over the limit; wrong method; `//` path; unknown source; encoded junk path; 300 half-open connections; 1000 requests at once | `src/chaos/webhook-chaos.test.ts` |
| Startup against the disk | database in a read-only folder; a file where a folder should be; a folder under a read-only parent; the database path is a folder; a path below a file used as a folder. The read-only cases are skipped as root, which ignores folder permissions; the last two cover the same behaviour (a plain line, exit 1) for every user | `src/chaos/startup-chaos.test.ts` |
| Startup against a full disk | a real 64 KB tmpfs filled to the brim: `SQLITE_FULL` with a plain line (run by hand, see below) | by hand |
| System error table | ENOSPC, EROFS, EACCES, EEXIST, SQLITE_CANTOPEN, SQLITE_BUSY and others | `src/lib/explain-error.test.ts` |

The full-disk case needs a mount in a user namespace (`unshare -rm`), which not every machine allows, so it is a documented manual check and not part of `npm test`:

```sh
unshare -rm sh -c 'mkdir -p /tmp/tiny && mount -t tmpfs -o size=64k tmpfs /tmp/tiny && dd if=/dev/zero of=/tmp/tiny/filler bs=1k count=60; SQLITE_DB_PATH=/tmp/tiny/m.db npx tsx src/gateway/index.ts'
```

**Check it worked:** the last line is `could not start: SQLITE_FULL: the disk is full, so the database cannot grow. Free some space, then start again.` and the exit code is 1.

## What was found and fixed

- A 2xx reply that was not JSON showed the parser's own text (`Unexpected token '<'`). It now says `the reply was not JSON (the address may point at a web page)`.
- A refused or reset connection showed `fetch failed`. It now says to check the address and that the server is running.
- A timeout showed `The operation was aborted due to timeout`. It now says `no complete answer before the time limit`. A server that sends headers and then stalls the body gets the same sentence, because the body is read inside the time limit.
- Starting against a bad database path crashed with a raw `SqliteError` or `EEXIST` or `EACCES` and a stack trace. It now prints one plain line and exits 1.

## Not tested

- A server that sends one byte every few seconds, just under the per-call time limit. The limit covers the whole call, so it should stop, but this was not run.
- Low memory.
- A run killed with SIGKILL in the middle of a write to the database, then restarted. SQLite journaling should cover it; not run.
- The agent program failing mid-run (a coding agent that crashes, hangs or fills the disk). The runner tests cover exit codes and timeouts with fakes, not a real agent.
- The Git commands failing for real: a remote that refuses a push, a full disk during a commit, a corrupt repository.
- The pull request step against a hosted service that answers 5xx or 429.
- The SSE (live event stream) endpoint under many slow clients.
- Docker and Azure level failures (a container killed, a volume lost).
