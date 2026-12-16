# 0021. Run events and a read-only live stream

- **Status:** accepted
- **Date:** 2026-10-22

## Context

A workflow run can take many minutes and may stop at a human gate. Today the only way to see progress is to read the gateway logs. The planned monitor UI and operators need a live view and a history of runs, and they must not get any way to change a run. Run data can hold secrets or personal data, such as a token in a failing test's output or a reviewer's email address.

## Decision

1. **One small event model.** Six types: `run.started`, `step.started`, `step.finished`, `step.failed`, `gate.waiting`, `run.finished`. Each event has an `id`, `runId`, `workflow`, optional `step`, `outcome` (only on `run.finished`), an ISO `timestamp` and a small `payload`. A zod schema checks every event before it is written. Types live in `src/ports/run-event.ts`.
2. **Redact before storing.** `EventSink.emit` redacts the payload first, then checks it, then writes it. Keys that name a secret (token, password, api key, authorization, cookie, signature, session, email) lose their whole value. Free text is scanned for bearer tokens, `key=value` secrets, signed web tokens, prefixed access tokens, URL credentials, private key blocks, email addresses and long random strings. A `key=value` (or `key: value`) secret is any setting whose name ends in a secret word, with or without a prefix: `VCS_TOKEN=`, `WEBHOOK_SECRET:`, `MODEL_LOW_API_KEY=`, `client_secret=`, and upper-case names ending in `_KEY`, `_PAT` or `_CREDENTIALS`, such as `AZURE_DEVOPS_PAT=`. Known vendor key shapes are masked even when they hold no digit: Anthropic (`sk-ant-`) keys, OpenAI (`sk-`, `sk-proj-`) keys with a long tail (32+ characters holding an upper-case letter or a digit, so a word like `sk-learn-model-selection` stays), GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), Slack tokens (`xoxa-`, `xoxb-`, `xoxp-`, `xoxr-`, `xoxs-`), AWS access key ids (`AKIA…`, `ASIA…`) and Azure DevOps personal access tokens (PATs: the older 52-character lower-case form and the newer 84-character form with `AZDO` in it). Only some of these are also blocked in commits by `.agents/hooks/secret-scan.sh`: `sk-ant-`, `ghp_`, `github_pat_`, the Slack `xox` tokens and `AKIA`. The others are masked here only. A payload key that names a PAT (`AZURE_DEVOPS_PAT`, `adoPat`) loses its whole value too; `path` and `patch` do not. Inside a web address, the path (the part before any `?` or `#`) is masked first, before every other rule, so no other rule can mask the start of a path part and leave its tail visible. A path part looks random when it uses only key characters, mixes at least two of upper case, lower case and digits, and is not a lower-case slug with dashes or a CamelCase name (every capital starting a word of 3 or more letters). Random-looking parts form a core; key-character parts between two of them join it whatever they look like (a base64 key split by `/` can have a piece like `r`, `oo` or `Abcde`). When the core is 20 characters or more, it is masked together with every neighbouring key-character part, because a piece of a key can look like a word. So a webhook link becomes `https://hooks.slack.com/[redacted]` and a key in a path takes the path words around it (`keys`, `webhooks`) with it. A path with no random-looking core, such as `github.com/org/repo/pull/25`, stays readable. Query strings and fragments are not split: a long random value there is masked whole, as before. Text longer than 64 KB is cut before the rules run, so a huge string cannot make them slow. Ordinary words, ticket ids, branch names and short commit hashes are left alone. **Known limits.** A random path core shorter than 20 characters is left visible (it is too short to tell from an id such as `PROJ-1234`). A key in a path whose pieces mostly happen to look like slugs or CamelCase names, so that its random-looking core is under 20 characters, can stay visible. A long value with no digit in a query string or in free text is not masked unless it has a known prefix, as before this change. A seeded probe in `src/events/redact.test.ts` checks a few hundred random 44-character base64 keys with `/` in a path, base64url webhook tokens and 24-letter webhook secrets: none shows 8 characters in a row, and none shows more than the rules before this change did. A full 40-character commit hash is still masked, because it cannot be told apart from an older 40-character hex token. Strings are cut at 500 characters. A payload over 2 KB after redaction is replaced by `{ truncated: true, originalBytes }`.
7. **One masking rule set.** The rules above live in one place, `src/events/redact.ts`, and are exported so the other redactors reuse them instead of keeping their own copies. Shared: private key blocks (up to the end line or, when it is missing, to the end of the text), credentials in web addresses (`user:password@`), the `NAME=value` setting rules with any prefix, the known token shapes (including bare `sk-` and `sk-proj-` keys), signed web tokens and email addresses (the whole local part, however long, read once). Where they are used:
   - **Run events** (`redactText` and `redactPayload` in `src/events/redact.ts`): all of the rules above, plus the bearer/basic/`token` word rule, generic prefixed tokens, long random strings and the web-address path rule, then a 500-character cut.
   - **Hook text** (`redactText` in `src/hooks/redact.ts`; the title and body a hook sees, and the risk and defect workflows' resume copies): the shared rules, plus the review gate's token list (`KEYWORD_SECRET_PATTERNS` in `src/adapters/decision/keyword.ts`) and bearer or basic credentials of 20+ characters. A setting keeps its name (`VCS_TOKEN=[redacted]`). Text over 64 KB is cut and ends with `…`. This cut is new. A ticket's title or body over 64 KB is now cut in `redactWorkEvent`, so hooks see only its first 64 KB. The copy saved as the risk-capture or defect-responder resume point is cut the same way, and a resumed run works from that shorter text.
   - **Diffs for hooks** (`redactDiff` in `src/hooks/redact.ts`, called by `HookRunner.run`): the hook rules over the whole diff, never cut, however long. Each `diff --git a/… b/…` header line is kept exactly as it is, so a hook that reads the changed paths, such as `protected-paths`, sees every path, even one that looks like a token. A private key with no end line is masked only up to the end of its own file's part of the diff; the line breaks around each part are left alone, so the next file's header still starts its own line. If the masked diff ever holds different header lines from the input, the hook gets only the header lines, each with a masked body, so a changed path is never hidden from it. A test in `src/hooks/runner.test.ts` blocks a diff of more than 100,000 characters whose last file is under `infra/`.
   - **Gate and stored text** (`redactGateText` and `redactGatePayload` in `src/gate/redact.ts`; gate payloads, reasons and resume points, lessons, retrieval chunks, ledger errors, dedupe fingerprints, the `factory.json` secret check): the hook rules, a 20,000-character cut, and payload keys that name a secret, including the shared personal access token names (`TRACKER_PAT`, `adoPat`).

   **Prose after a setting name.** The value after `NAME=` or `NAME:` is left as it is when it is a shell command substitution closed in the same word (`$(read-vcs-token)`; `$(vault read x)` with spaces is still masked) or one of a short list of common words (`is`, `required`, `set`, `the`, `your`, `from`, `not`, `optional` and a few more; `isPlainAssignmentValue` in `src/events/redact.ts`). So `WEBHOOK_SECRET: is required` stays readable in every redactor. Any other value is masked, so in prose like `VCS_TOKEN: needs rotating` the next word is still lost. The cost is small: a real secret that is exactly one of those words is left visible, and so is the word after it in `TOKEN: is abc123`.

   **`factory.json` values.** The definition check refuses any value that `redactGateText` would change. After this change, some values that passed before are refused, for example `deploy_token: kept-in-vault` (a prefixed setting name followed by a value that is not on the word list), an `sk-` value of 32+ characters with a digit, a run of exactly 52 lower-case letters and digits 2 to 7, or a `TRACKER_PAT=` text. `factory definition validate` names the field. Rewrite the value, or move it to the shell or `.env`.

   Hook and gate text do not use the generic long-random-string, prefixed-token and web-address path rules, because that text is stored and read back: a commit hash, a job id or a dedupe fingerprint must stay as it is. A test (`src/hooks/redact-parity.test.ts`) runs a few thousand seeded samples of every shape above through both helpers and checks each one hides the secret and never shows more of it than the helper did before this change, and that hostile input returns within a second.
3. **SQLite event log.** A new `run_events` table in the same file as the lesson store (`SQLITE_DB_PATH`). `seq` is an autoincrement key and is the SSE event id. The schema uses `CREATE … IF NOT EXISTS` and future changes are additive only, so older files open without a migration step. `purgeExpired(EVENTS_RETENTION_DAYS)` deletes old rows. It runs at startup in `wireIntakeExtras` and then every `JOB_LEDGER_PURGE_HOURS` (see the amendment below).
4. **Read-only HTTP.** `GET /events` (Server-Sent Events, a one-way HTTP stream the browser reconnects to on its own), `GET /runs` and `GET /runs/:id`. There are no write routes. They are mounted only when `EVENTS_READ_TOKEN` is set. The token is a separate setting from `WEBHOOK_SECRET` (the config rejects them being equal) and must be at least 16 characters. It is sent as `Authorization: Bearer`, never in the URL, so it stays out of access logs; the logger already redacts that header. Both sides are SHA-256 hashed and compared with `timingSafeEqual`, so the check takes the same time whatever the input. Bind address and port are unchanged.
5. **Replay.** A client that reconnects sends `Last-Event-ID`. The server replays every event with a larger `seq`, then switches to live. Replay and subscribe happen in one synchronous block and `emit` is synchronous, so no event can fall in the gap. A client with no `Last-Event-ID` gets only new events. At most 20 stream clients at once; a heartbeat comment every 15 s keeps proxies from closing the connection.
6. **emit never throws.** A rejected event or a failed write is logged as a warning and dropped. A broken event store must not stop a run.

## How the workflow engine emits

The engine is built by another helper. It needs only the port:

```ts
import type { EventSink } from '../ports/run-event';

// one call per lifecycle point; id and timestamp are filled in when omitted
sink.emit({ type: 'step.started', runId, workflow: workflow.id, step: step.id });
sink.emit({ type: 'step.failed', runId, workflow: workflow.id, step: step.id, payload: { reason } });
sink.emit({ type: 'gate.waiting', runId, workflow: workflow.id, step: step.id, payload: { gateId } });
sink.emit({ type: 'run.finished', runId, workflow: workflow.id, outcome: 'succeeded' });
```

- Take an `EventSink` as a dependency. In tests pass `noopEventSink` or a `{ emit: vi.fn() }` fake; use `fanOutSink` to send to several sinks.
- In the gateway pass `wireIntakeExtras(config, logger).eventLog`. It is always built, whether or not the read routes are on.
- `step` is required for `step.*` and `gate.waiting`. `outcome` is required for `run.finished` and banned elsewhere. A malformed event is dropped with a warning, never thrown.
- A step may add fields to its own `step.finished` payload through `eventPayload` (ADR 0073 uses it for `dispatch`).
- Put only small facts in `payload` (ids, counts, a short reason). Never put a diff, a prompt or ticket text there; redaction is a safety net, not a licence.

## Consequences

- The monitor UI can show live runs with no extra service and no write access.
- History survives restarts, and old rows are purged by age.
- Redaction is pattern-based. It will miss secrets with no known shape and will sometimes mask harmless long ids. That is why payloads must stay small and factual.
- Events share the SQLite file with lessons. One file is simpler to back up, but a busy run writes to the same file the lesson search reads. WAL mode (the default) keeps readers and the writer apart.
- SSE is one-way. A client cannot send anything back on the stream, which is the point, but a future "cancel run" button needs a separate, separately authorised route.
- Purge runs at startup and on a timer (amendment below). With `JOB_LEDGER_PURGE_HOURS=0` it runs only at startup, and a gateway that runs for months without a restart keeps more than the retention window until it restarts.
- With one replica the in-process subscriber list is enough. Several replicas would each see only their own live events (replay still works from the shared file, if it is shared).

## Where it lives in code

- `src/ports/run-event.ts`: types, schema, `EventSink`, `RunEventReader`.
- `src/events/redact.ts`, `src/events/sqlite-event-log.ts`, `src/events/http.ts`, `src/events/sink.ts`, `src/events/wire.ts`.
- `src/gateway/app.ts` mounts the router when `AppDeps.events` is set.
- `scripts/sample-events.ts` plays a fake run through the real log and stream.

## Open questions

1. Should purge also run on a timer, not only at startup? Answered: yes. The job ledger and steering notes purge every `JOB_LEDGER_PURGE_HOURS` (ADR 0050 amendment), and run events now do too (amendment below).
2. Does the monitor UI need a per-run stream (`/runs/:id/events`), or is filtering on the client enough?

## Amendment (2026-12-16): run events also purge on a timer

This answers open question 1 for run events. A gateway that ran for weeks without a restart kept run events well past `EVENTS_RETENTION_DAYS`, and those rows can hold masked payloads that the retention promised to delete.

1. **When.** `wireIntakeExtras` (`src/events/wire.ts`) purges at startup, as before, and then every `JOB_LEDGER_PURGE_HOURS` hours (default `6`). `0` keeps the old startup-only behaviour.
2. **One setting, not a new one.** The timer reuses `JOB_LEDGER_PURGE_HOURS` instead of adding an `EVENTS_PURGE_HOURS`. How long rows are kept still has its own setting per store (`EVENTS_RETENTION_DAYS`, `JOB_LEDGER_RETENTION_DAYS`); only how often the cleanup runs is shared, and nobody has needed different cleanup rhythms for stores in the same SQLite file. The setting keeps its name so existing `.env` files keep working; its description now names all three purges. A per-store setting can be added later if a need shows up.
3. **How.** The same pattern as the ledger (ADR 0050 amendment), now one helper, `startPurgeTimer` in `src/lib/purge-timer.ts`: an `unref`'d `setInterval`, so it never holds the process open; a tick that throws is logged at `warn` ("timed run event purge failed") with the error message and the next tick runs. `IntakeExtras` gains `close()`, which stops the timer and then closes the event log; the gateway's shutdown calls it in place of `eventLog.close()`.
4. **Why on by default.** It removes only rows `EVENTS_RETENTION_DAYS` already says are gone, and the next restart would remove them anyway. The purge is one `DELETE` by timestamp.

Tests: `src/events/wire.test.ts` and `src/lib/purge-timer.test.ts` (fake timers).

