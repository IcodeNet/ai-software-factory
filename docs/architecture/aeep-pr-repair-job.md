# AEEP pull-request repair job (decision core)

GitHub cannot refuse a duplicate or stale pull request at creation, so the repository owner allowed creation with three safeguards: the pull request opens as a draft, it cannot merge without the gateway's required check, and a detect-and-repair job finds and closes strays. This page describes the offline decision core of that job. The reasoning is in [ADR 0139](../decisions/0139-aeep-pr-effect-authority-unsupported-on-github.md).

Nothing here runs in production yet. `src/gateway/aeep-pr-repair.ts` has no network call, no credential and no workflow file. The ledger read, the pull-request listing, the close, reopen and flag calls, and the timer are interfaces (`AeepRepairLedgerReader`, `AeepRepairPullRequestSource`, `AeepRepairSink`, `AeepRepairScheduler`). The ledger reader, the tick and the GitHub listing, close, reopen and flag are built (see "The GitHub side and the schedule"); the gateway does not start them yet.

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
| Gateway pull request, key unresolved for 10 minutes or more, and the observer completed a read for that key in this run | close (`unresolved-after-window`). Two gateway pull requests on one such key are both closed, as the observer binds only when exactly one exists |
| The same, but the observer did not complete a read for that key in this run (it was not looked at, the look was refused, failed or inconsistent, or the key only crossed the window or turned `unresolved` after the observer ran) | flag (`reconcile-not-confirmed`) |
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
| `reconcile-not-confirmed` | The observer did not complete a read for this branch's key: it could not read the code host, was denied, found the ledger inconsistent, or never looked at the key. Other keys are not affected. The next run closes the stray if the observer then completes its read and it is still unbound |
| `reopen-failed` | The job closed the pull request, then found it should stay open (it changed, or its number became bound), and could not reopen it. Reopen it by hand if it is genuine |
| `close-unconfirmed` | The job asked for the pull request to be closed but could not confirm the result: the answer to the close request was lost, or the ledger could not be read straight afterwards. It may be closed. Look at it, and reopen it if it is genuine |
| `started-past-window` | The gateway never recorded an answer. Look at the gateway log, then close or bind by hand |
| `unresolved-time-unknown`, `invalid-head-sha`, `malformed-pull-request`, `inconsistent-listing` | The data is not trustworthy. Check the ledger and the listing |
| `ledger-unavailable`, `ledger-ambiguous`, `unknown-key`, `unrecognised-head`, `outside-pinned-scope`, `bound-number-missing`, `unknown-state` | The ledger or the branch does not match what the gateway writes. Compare them and decide by hand |
| `close-cap-exceeded` | More than 25 closes were planned in one run. Check for a bad read; the next run continues |

## Fail-safe rules

- An unreadable ledger is a different value from an empty one. With no readable ledger the plan has no close action: every pull request is flagged.
- The set of every number any ledger job is bound to is built from all jobs, in any state. No `close` survives planning for a number in that set; it is flagged `bound-elsewhere` before the per-run cap is applied.
- Reconcile first, repair second. The `unresolved-after-window` close is valid only for a key the observer looked at, with a completed read, in this run (see Order below). The job takes an optional `reconcile` dependency and runs it first; it returns the set of keys looked at, and a missing reconciler, a throw or anything that is not a set means no key was looked at, so every such stray is flagged. The repair closes only what reconciliation could not bind.
- Close-time ledger re-check (sink contract). Immediately before each close, the job reads the ledger again and refuses with `skipped-changed`, making no provider call, when the ledger cannot be read, the key is ambiguous, the key is no longer in the state and binding the plan saw, or the pull request number is now bound by any job. A binding recorded after planning is therefore seen and refused. The remaining gap between that read and the provider call is closed only by an atomic compare-and-set claim in the ledger; the interface does not offer one yet, so the sink's own checks and the observer cover it.
- A close is requested with the head commit seen at listing and a draft requirement. The sink must refuse (`skipped-changed`) when the pull request changed since: the head moved, it was marked ready, it is already closed, or the expected head is empty. These five cases are exercised by the shared `sinkContract` in the tests, which a GitHub-backed sink must also pass.
- Flags must be idempotent per pull request and reason, because the job runs every 15 minutes.
- A lost answer to a close request, or an unreadable ledger straight after a close, is flagged `close-unconfirmed` and counted as failed, never as a clean close: the pull request may be closed, and closed pull requests are never listed again. A close request whose first read of the pull request fails is flagged the same way, although nothing was closed.
- A failed listing ends the run with no action and is logged by the wiring. A failed close does not stop the other closes, and is logged.
- A run still going when the next tick fires makes that tick a no-op. A run that exceeds the run timeout counts as failed and stops taking actions; a close already in flight is still guarded by the re-check above.

## The GitHub side and the schedule

- **Schedule.** The Factory has no general scheduler: each background job owns a timer. The only 15-minute one is the shared check in `src/scan/wire.ts` (`CHECK_EVERY_MS`). The repair job rides it: `wireAeepRepair` (`src/gateway/aeep-pr-repair-wiring.ts`) registers the job on a tick adapter, and `wireScans` calls it through `parts.everyTick`. It runs whether or not scans are on, and is not skipped while a ticket is busy. The adapter refuses an interval that is not the tick's, so no second timer exists. A test pins `CHECK_EVERY_MS` to `AEEP_PR_REPAIR_INTERVAL_MS`.
- **Order.** Each tick reconciles first (the observer binds any pull request whose answer was lost), then reads the ledger and repairs. The reconcile step returns the set of ledger keys it looked at, and the plan closes `unresolved-after-window` only for a key in that set. A key is in the set when its look completed a read. The observer tells "could not read" (`unreadable`: a failed request, an expired credential, a timeout, a full page, an unparseable answer, or a read still pending from the last tick) apart from "read, and nothing matched" (`unresolved`); only the second counts as a look. A `denied` look, a throw or an unknown answer leaves its key out, and so do `conflict` (a match the ledger refused to record) and `missing` (no such job in the ledger), which mean something is inconsistent. The check is per key and made when the plan is built, so it holds however the clock or the ledger moves after the observer ran: a key that crosses the 10-minute window, or moves from `started` to `unresolved`, between the observer's read and the plan was not looked at and is flagged `reconcile-not-confirmed`, never closed. An empty or incomplete pending list therefore closes nothing it did not cover, a source that cannot list its dispatches closes nothing, and one refused look no longer stops closes for the other keys. The ledger keeps only hashes of the order and head commit, so the host that holds the orders supplies the pending list.
- **Ledger read.** `listAeepRepairJobs` keeps `sinceMs` as the original start time and carries the bound pull request number.
- **Code host.** `src/adapters/vcs/github-aeep-pr-repair.ts` lists open pull requests on `aeep/` heads (up to 1,000; more than that fails the run with no action, and the wiring logs it), closes strays and posts flag comments once per pull request and reason. An entry on an `aeep/` head that cannot be read (for example one with no author) is listed as malformed and flagged `malformed-pull-request`; it does not fail the listing. A hidden marker in the comment is checked first, and counts only when the gateway bot account wrote the comment (`gatewayAuthorId`), because the repository is public and anyone can type the marker. The repair credential must act as that account, or the flag is posted again each run. A pull request with more than 1,000 comments cannot be checked, so its flag fails for that run and is logged, instead of repeating on every run. Each flag comment gives the reason, its meaning in plain English and a link (`flagGuideUrl`) to the flag table below.
- **Close claim.** The close re-reads the pull request and refuses if it is not open, the head commit differs or (for a draft requirement) it is no longer a draft. After the close it checks the answer again; if the head or draft state changed in the gap, it reopens and reports `skipped-changed`. If the reopen fails, or the answer does not show the pull request open, the pull request is flagged `reopen-failed`, because a closed pull request is never listed again. GitHub has no atomic "close only if unchanged", so this narrows the gap to one request and does not remove it. A reopen can also undo a person's close made in that same gap. After a close the job reads the ledger again; if the number is now bound, it reopens the pull request (and flags `reopen-failed` if that fails), which narrows the ledger gap until the ledger has an atomic claim. If that read fails, or the answer to the close request is lost, the job flags `close-unconfirmed` and records no clean close. The shared `sinkContract` suite (`src/gateway/__mocks__/aeepSinkContract.mock.ts`) runs against this sink over a fake HTTP layer.
- **Switch.** `wireAeepRepair` takes `enabled`, which the composition (`src/gateway/aeep-pr-composition.ts`) sets from `AEEP_PR_GATEWAY_ENABLED` (off by default). With the switch off the composition does not call it and passes no task to the tick. Off registers no task on the tick, so the job never runs and no provider call is made. The scan switch `SCAN_ENABLED` does not gate it; a test proves that a tick with scans off runs the repair task and no scan.
- **Races tested.** `src/gateway/aeep-pr-race.test.ts` covers the cases of issue 47 with the real gateway, a file ledger and fakes: fence revocation between check and effect, concurrent duplicate calls (also from two connections), a changed base or head, a lost acknowledgement, a restart, a mismatched digest and expired authority. It also runs the repair job end to end: an observer that could not read (the real reconciliation host with a failing runner), an empty pending list and a key missing from it each leave the genuine pull request open and flag `reconcile-not-confirmed`.

## Not built yet

`src/gateway/index.ts` now composes the job behind the switch (`src/gateway/aeep-pr-composition.ts`). It passes one `gatewayAuthorId` (`AEEP_GATEWAY_AUTHOR_ID`) to the observer, the repair adapter and the repair policy, checks at start-up that the repair credential acts as that account (if not, the job is not registered and a clear error is logged), and builds the pending source from the ledger, taking only `unresolved` dispatches and leaving out any still `started`. A missing piece fails closed. The production gateway passes no host yet, so the job does not run there: the real credential, the real authority checks and the store of orders are still owed, as is an atomic claim in the ledger for the close. A stray `aeep/<key>` branch left with no pull request (see the gateway page) is not removed by this job, which lists only open pull requests.
