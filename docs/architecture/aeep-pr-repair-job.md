# AEEP pull-request repair job (decision core)

GitHub cannot refuse a duplicate or stale pull request at creation, so the repository owner allowed creation with three safeguards: the pull request opens as a draft, it cannot merge without the gateway's required check, and a detect-and-repair job finds and closes strays. This page describes the offline decision core of that job. The reasoning is in [ADR 0139](../decisions/0139-aeep-pr-effect-authority-unsupported-on-github.md).

Nothing here runs in production. `src/gateway/aeep-pr-repair.ts` has no network call, no credential and no workflow file. The ledger read, the pull-request listing, the close and flag calls, and the timer are interfaces (`AeepRepairLedgerReader`, `AeepRepairPullRequestSource`, `AeepRepairSink`, `AeepRepairScheduler`). Only test fakes implement them.

## Words used on this page

- **Ledger**: the gateway's record of every pull-request request it has made. Each request has a **key**, a 64-character code that also names the branch, `aeep/<key>`.
- **`started`**: the gateway has asked GitHub to open the pull request and has not yet seen the answer.
- **`unresolved`**: the answer was lost. The read-only observer is meant to find the one open pull request and bind it.
- **`bound`**: the observer matched the key to exactly one genuine pull request, and the ledger holds its number. A bound pull request is the real one and is never closed.
- **`revoked` / `cancelled`**: the key was withdrawn, so a pull request on its branch is a stray.
- **`sinceMs`**: the ledger's timestamp, in milliseconds since 1 January 1970, of the ORIGINAL moment the effect started. It stays the same when the key turns `unresolved` (it is never the time of that change). A key started at minute 0 and unresolved at minute 10 is therefore 15 minutes old at the run at minute 15.
- **Reconcile**: running the observer so that any lost answer is bound before the job repairs anything.

## Timing

- `AEEP_PR_REPAIR_INTERVAL_MS` is 15 minutes, the interval the repository owner chose (ADR 0139, Decision 3).
- `AEEP_PR_UNRESOLVED_WINDOW_MS` is 10 minutes, the owner's limit for an unanswered request. A stray pull request lives for at most this window plus one run: about 25 minutes. This holds while one run can close every eligible stray. Under a backlog of more than 25 eligible drafts the bound becomes 25 minutes plus 15 minutes for each extra batch of 25, and the overflow is flagged to a person at once.
- `AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN` is 25. This is a safety limit set in code, not an owner decision: a plan that closes more is probably a bad read, so the rest are flagged for a person.
- `AEEP_PR_REPAIR_RUN_TIMEOUT_MS` is 10 minutes, less than the interval. A run that has not settled by then counts as failed, is told to stop, and the next tick may start.

`sinceMs` and the job's `nowMs` must be read from one clock (the ledger's), so that clock skew cannot make a pull request look older than it is.

## Who counts as the gateway

The same rule as the [pull-request observer](aeep-pr-observer.md): the numeric id of the gateway App's bot account and the type `Bot`. The login is never read, because a login can be imitated.

## What the plan does with each open pull request

Only open pull requests on `aeep/` heads are considered (the prefix is lower case; `AEEP/` is a different branch name and is left). Each gets one action: `close`, `flag` (a person decides) or `leave`. What a person does with each flag is in the second table.

| Case | Action |
| --- | --- |
| Author is not the gateway bot account, a draft, and its head key is not in the ledger or is revoked or cancelled | close (`foreign-author`), on any base or repository. This is a decision: only the gateway may use `aeep/` heads, so a fork branch named `aeep/...` onto another base is closed too |
| Author is not the gateway bot account, not a draft | flag (`not-a-draft`), as for the gateway |
| Author is not the gateway bot account, a draft, and its head key is in the ledger in any other state | flag (`foreign-author-key-active`). The bot id setting may be wrong and this may be a genuine in-flight pull request |
| Gateway pull request, key bound to a different pull request | close (`duplicate-of-bound`) |
| Gateway pull request, key revoked or cancelled | close (`revoked-or-cancelled`) |
| Gateway pull request, key unresolved for 10 minutes or more, and a reconcile succeeded in this run | close (`unresolved-after-window`). Two gateway pull requests on one such key are both closed, as the observer binds only when exactly one exists |
| The same, but no reconcile succeeded in this run | flag (`reconcile-not-confirmed`) |
| Any close whose number is bound by any ledger job in any state (the key on its head, the bot id, the author and the state are irrelevant) | flag (`bound-elsewhere`) |
| The bound pull request itself (also when it was closed and reopened) | leave |
| Gateway pull request that is no longer a draft | flag (`not-a-draft`); a person may have marked a genuine one ready |
| The bound pull request when its key is also revoked | flag (`bound-but-revoked`) |
| Key started or unresolved inside the window | leave |
| Key started and still open after the window | flag (`started-past-window`) |
| Key unknown to the ledger, ambiguous in the ledger, or time that is missing, not finite, zero, negative or in the future | flag |
| Head commit that is not 40 or 64 lower-case hex characters | flag (`invalid-head-sha`) |
| Wrong base, repository or head shape | flag |
| Same pull request number listed twice | flag (`inconsistent-listing`) |
| A malformed item (for example a null head) | flag (`malformed-pull-request`); the other items are still planned |

## What a person does with each flag

| Flag | Meaning and next step |
| --- | --- |
| `not-a-draft` | Someone marked it ready. Check whether it is the genuine pull request; close it by hand if it is a stray |
| `bound-elsewhere`, `bound-but-revoked` | The ledger says this is a real pull request. Check the ledger and the bot id setting; nothing was closed |
| `foreign-author-key-active` | A pull request by another author carries a key the ledger still treats as live. First check the gateway bot id setting: if it is wrong, fix it, and nothing was closed. If the id is right, the pull request is a stray: close it by hand, or revoke the key so the next run closes it. While its key is live in the ledger, the pull request is a draft and the ledger is readable, a bound pull request opened under a wrong bot id is reported as this flag, not as `bound-elsewhere`. Otherwise the report is `ledger-unavailable`, `not-a-draft`, `ledger-ambiguous`, or `bound-elsewhere` (when a foreign-author close is turned away because the number is bound) |
| `reconcile-not-confirmed` | The observer did not run successfully. Fix it; the next run closes the stray if it is still unbound |
| `started-past-window` | The gateway never recorded an answer. Look at the gateway log, then close or bind by hand |
| `unresolved-time-unknown`, `invalid-head-sha`, `malformed-pull-request`, `inconsistent-listing` | The data is not trustworthy. Check the ledger and the listing |
| `ledger-unavailable`, `ledger-ambiguous`, `unknown-key`, `unrecognised-head`, `outside-pinned-scope`, `bound-number-missing`, `unknown-state` | The ledger or the branch does not match what the gateway writes. Compare them and decide by hand |
| `close-cap-exceeded` | More than 25 closes were planned in one run. Check for a bad read; the next run continues |

## Fail-safe rules

- An unreadable ledger is a different value from an empty one. With no readable ledger the plan has no close action: every pull request is flagged.
- The set of every number any ledger job is bound to is built from all jobs, in any state. No `close` survives planning for a number in that set; it is flagged `bound-elsewhere` before the per-run cap is applied.
- Reconcile first, repair second. The `unresolved-after-window` close is valid only when the observer ran successfully in this run before the ledger was read. The job takes an optional `reconcile` dependency and runs it first; missing, false or a throw means a flag. The repair closes only what reconciliation could not bind.
- Close-time ledger re-check (sink contract). Immediately before each close, the job reads the ledger again and refuses with `skipped-changed`, making no provider call, when the ledger cannot be read, the key is ambiguous, the key is no longer in the state and binding the plan saw, or the pull request number is now bound by any job. A binding recorded after planning is therefore seen and refused. The remaining gap between that read and the provider call is closed only by an atomic compare-and-set claim in the ledger; the interface does not offer one yet, so the sink's own checks and the observer cover it.
- A close is requested with the head commit seen at listing and a draft requirement. The sink must refuse (`skipped-changed`) when the pull request changed since: the head moved, it was marked ready, it is already closed, or the expected head is empty. These five cases are exercised by the shared `sinkContract` in the tests, which a GitHub-backed sink must also pass.
- Flags must be idempotent per pull request and reason, because the job runs every 15 minutes.
- A failed listing ends the run with no action. A failed close does not stop the other closes.
- A run still going when the next tick fires makes that tick a no-op. A run that exceeds the run timeout counts as failed and stops taking actions; a close already in flight is still guarded by the re-check above.

## The GitHub side and the schedule

- **Schedule.** The Factory has no general scheduler: each background job owns a timer. The only 15-minute one is the shared check in `src/scan/wire.ts` (`CHECK_EVERY_MS`). The repair job rides it: `wireAeepRepair` (`src/gateway/aeep-pr-repair-wiring.ts`) registers the job on a tick adapter, and `wireScans` calls it through `parts.everyTick`. It runs whether or not scans are on, and is not skipped while a ticket is busy. The adapter refuses an interval that is not the tick's, so no second timer exists. A test pins `CHECK_EVERY_MS` to `AEEP_PR_REPAIR_INTERVAL_MS`.
- **Order.** Each tick reconciles first (the observer binds any pull request whose answer was lost), then reads the ledger and repairs. The reconcile step counts as done when every pending dispatch was looked at (including one where the observer found nothing). A denied or failed look, or a source that cannot list its dispatches, makes it not confirmed, and the job flags instead of closing. The ledger keeps only hashes of the order and head commit, so the host that holds the orders supplies the pending list.
- **Ledger read.** `listAeepRepairJobs` keeps `sinceMs` as the original start time and carries the bound pull request number.
- **Code host.** `src/adapters/vcs/github-aeep-pr-repair.ts` lists open pull requests on `aeep/` heads (up to 1,000; more than that fails the run with no action), closes strays and posts flag comments once per pull request and reason (a hidden marker in the comment is checked first).
- **Close claim.** The close re-reads the pull request and refuses if it is not open, the head commit differs or (for a draft requirement) it is no longer a draft. After the close it checks the answer again; if the head or draft state changed in the gap, it reopens and reports `skipped-changed`. GitHub has no atomic "close only if unchanged", so this narrows the gap to one request and does not remove it. The shared `sinkContract` suite (`src/gateway/__mocks__/aeepSinkContract.mock.ts`) runs against this sink over a fake HTTP layer.
- **Races tested.** `src/gateway/aeep-pr-race.test.ts` covers the cases of issue 47 with the real gateway, a file ledger and fakes: fence revocation between check and effect, concurrent duplicate calls (also from two connections), a changed base or head, a lost acknowledgement, a restart, a mismatched digest and expired authority.

## Not built yet

Nothing in `src/gateway/index.ts` calls `wireAeepRepair` or builds the pinned provider settings, so the job does not run in the gateway. That composition, the credential, the source of pending dispatches for reconcile, and an atomic claim in the ledger for the close are still owed.
