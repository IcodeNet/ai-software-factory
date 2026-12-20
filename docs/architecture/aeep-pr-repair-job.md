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
- `AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN` is 25. This is a safety limit set in code, not an owner decision: a plan that closes more is probably a bad read, so the rest are flagged for a person. Stray branch deletes share this limit: closes are planned first and a delete uses what is left, so a run never makes more than 25 changes at the code host.
- `AEEP_STRAY_BRANCH_WINDOW_MS` is 25 minutes, the in-flight window plus one run. A key must be this old before its branch is removed. A design default in code, not an owner decision.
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
| `close-unconfirmed` | The job asked for the pull request to be closed but could not confirm the result: the answer to a close request that was sent was lost, or the ledger could not be read straight afterwards. It may be closed. Look at it, and reopen it if it is genuine. After a lost answer the ledger refuses any new close claim for that pull request, so later runs raise the same flag (which is posted once per pull request) instead of closing a second time. If the pull request is still open and is a stray, close it by hand; if it is genuine, bind it |
| `started-past-window` | The gateway never recorded an answer. Look at the gateway log, then close or bind by hand |
| `unresolved-time-unknown`, `invalid-head-sha`, `malformed-pull-request`, `inconsistent-listing` | The data is not trustworthy. Check the ledger and the listing |
| `ledger-unavailable`, `ledger-ambiguous`, `unknown-key`, `unrecognised-head`, `outside-pinned-scope`, `bound-number-missing`, `unknown-state` | The ledger or the branch does not match what the gateway writes. Compare them and decide by hand |
| `close-cap-exceeded` | More than 25 closes were planned in one run. Check for a bad read; the next run continues |

## Fail-safe rules

- An unreadable ledger is a different value from an empty one. With no readable ledger the plan has no close action: every pull request is flagged.
- The set of every number any ledger job is bound to is built from all jobs, in any state. No `close` survives planning for a number in that set; it is flagged `bound-elsewhere` before the per-run cap is applied.
- Reconcile first, repair second. The `unresolved-after-window` close is valid only for a key the observer looked at, with a completed read, in this run (see Order below). The job takes an optional `reconcile` dependency and runs it first; it returns the set of keys looked at, and a missing reconciler, a throw or anything that is not a set means no key was looked at, so every such stray is flagged. The repair closes only what reconciliation could not bind.
- Close-time ledger re-check (sink contract). Immediately before each close, the job reads the ledger again and refuses with `skipped-changed`, making no provider call, when the ledger cannot be read, the key is ambiguous, the key is no longer in the state and binding the plan saw, or the pull request number is now bound by any job. A binding recorded after planning is therefore seen and refused. For a stray that is `unresolved` past the window, the remaining gap between that read and the provider call is narrowed by the atomic close claim (next bullet). The other close reasons take no claim. `foreign-author` and `duplicate-of-bound` are safe without one, because the observer never binds another author's pull request and a key that is already bound cannot be bound again. `revoked-or-cancelled` relies on this re-read, the sink's own checks and, after the close, the re-read and the reopen: the ledger still allows a bind on a revoked key, so two overlapping runs could close a pull request as `revoked-or-cancelled` while the other binds it. The read after the close then reopens it, and the next run flags `bound-but-revoked` for a person.
- Atomic close claim (`unresolved-after-window` only). Before the close request the job takes a claim on the key and pull request in the ledger (`claimAeepClose`, table `aeep_close_claim`). In one immediate SQLite transaction the ledger checks that the key has an attempt, is not bound, is not revoked, has ended its calls and is at least 10 minutes old, that the pull request number is not bound to any job, and that no live claim exists, and records the claim with the next generation for the key. Only the holder of that generation may close. Just before the request the job asks the ledger to begin the close (`beginAeepClose`). That one transaction checks that the claim is still held, inside its lease, and that nothing has been bound since (a bind that landed after the claim has voided it, in the bind's own transaction), and moves the claim from `held` to `closing`. If it fails, no close is made. Afterwards the claim is **completed** when the close was made, **released** when the provider refused or when the sink says nothing was sent, and marked **unconfirmed** when the request was sent and the answer was lost, which is flagged `close-unconfirmed` and blocks any new claim for that pull request, so it is not closed again unseen. Each settling write is tried twice. A claim left `held` by a crash is dead after the run timeout (10 minutes); a later run then takes it over with a higher generation, and in the same transaction every other `held` row for that key is voided, so the old holder is refused on every pull request, not only on the one it claimed. A `closing` claim is never taken over: inside its lease it blocks the key like a held claim, and past its lease it counts as an unconfirmed close for that pull request (flagged `close-unconfirmed`, closed by a person). That is the case where the process stopped, or every settling write failed, after the request may have been sent, so a close is never repeated unseen. Two strays on one key are claimed one after the other. A job given no claim store skips every `unresolved-after-window` close. The provider call itself is outside the database, so a bind between the confirmation and the provider's close is still caught only by the read after the close, which reopens the pull request.
- A close is requested with the head commit seen at listing and a draft requirement. The sink must refuse (`skipped-changed`) when the pull request changed since: the head moved, it was marked ready, it is already closed, or the expected head is empty. These five cases are exercised by the shared `sinkContract` in the tests, which a GitHub-backed sink must also pass.
- Flags must be idempotent per pull request and reason, because the job runs every 15 minutes.
- A lost answer to a close request, or an unreadable ledger straight after a close, is flagged `close-unconfirmed` and counted as failed, never as a clean close: the pull request may be closed, and closed pull requests are never listed again. A close that fails before the request is sent (the sink's read of the pull request failed, so it throws `AeepNothingSentError`) is different: nothing changed at the code host, so the job releases the claim, raises no flag and counts the pull request as failed for this run, and the next run tries again. Only a failure after the request was sent counts as a lost answer.
- A failed listing ends the run with no action and is logged by the wiring. A failed close does not stop the other closes, and is logged.
- A run still going when the next tick fires makes that tick a no-op. A run that exceeds the run timeout counts as failed and stops taking actions; a close already in flight is still guarded by the re-check above.

## Stray branches with no pull request

If the fence is revoked after the gateway pushes `aeep/<key>` and before it opens the pull request, the branch stays, and the listing of open pull requests never shows it. After the pull request step, the job lists the branches under `aeep/` and plans each one (`planAeepStrayBranches`). It deletes a branch only when every row below holds. The first row that does not hold decides.

| Guard | If it fails |
| --- | --- |
| The name is exactly `aeep/` and a 64-character lower-case key, and is not the base branch | flag `unrecognised-branch`, or `protected-branch` for the base branch |
| No open pull request listed in this run has it as its head, whoever opened it | leave (`has-open-pull-request`) |
| The ledger is readable, knows the key, and holds one entry for it | flag `ledger-unavailable`, `unknown-key` or `ledger-ambiguous` |
| The key is not bound to a pull request | leave (`bound-genuine`) |
| The key is not `started` inside the window | leave (`in-flight-window`); flag `started-past-window` after it |
| The key is revoked, cancelled or `unresolved`, with a usable start time | flag `unresolved-time-unknown` |
| The key is at least 25 minutes old, on the ledger clock | leave (`within-stray-window`) |
| This run's reconcile step succeeded, and for an `unresolved` key the observer completed a read for it | flag `reconcile-not-confirmed` |
| The head is a full commit id | flag `invalid-head-sha` |
| The head is the commit the order approved, or the code host's push record shows only pushes by the gateway account, the last leaving the branch at this head | flag `head-evidence-missing` (no proof yet) or `head-not-pushed-by-gateway` |
| The run has delete budget left (shared with closes, 25) | flag `delete-cap-exceeded` |

The push record is the code host's activity list for the ref, which names the account that made each push. It is not the commit author, which anyone can write. The job reads it only for a branch that has passed every other guard, at most 25 a run, and skips it when the order's approved head already matches. The id and type are compared, never a login.

Just before each delete the job reads the ledger again and skips the delete if the key changed or is now bound. The adapter then checks again, in this order, that the name is a gateway branch, the branch is not the repository's default branch, is not protected, still points at the listed commit and has no open pull request, and only then sends one `DELETE` on the ref. GitHub has no "delete only if unchanged", so a push or a new pull request in the last gap before the delete is not caught. The gateway checks its fence before every call, so a revoked key opens no new pull request.

A flagged branch has no pull request to comment on, so a person is told by a warning in the gateway log on every run, with the plain-English meaning of each reason, until the branch is dealt with. A durable notice (for example an issue) is not built. A branch whose pull request the job closed in this run is left until the next run, because it was open when the list was read.

| Branch flag | What a person does |
| --- | --- |
| `unrecognised-branch`, `unknown-key`, `ledger-ambiguous` | The branch does not match what the gateway writes. Check where it came from, and delete it by hand if it is a leftover |
| `protected-branch` | The branch is the base branch. Nothing was touched; check the setting |
| `started-past-window` | The gateway never recorded an answer. Look at the gateway log, then delete or bind by hand |
| `reconcile-not-confirmed`, `ledger-unavailable`, `unresolved-time-unknown`, `invalid-head-sha` | The data or the check was not trustworthy this run. The next run tries again |
| `head-evidence-missing`, `head-not-pushed-by-gateway` | The job cannot show the gateway made this head, so someone else may have used the branch. Look before deleting |
| `delete-cap-exceeded` | More changes were planned than the 25-a-run limit. The next run continues |

## Housekeeping

At the start of each run, before the reconcile step, the job prunes two ledger tables with the injected clock, at most 500 rows each, oldest first. A failed prune is ignored and does not stop the run.

- **Spent revocation nonces** (`aeep_revocation_nonce`) are deleted once the ledger first saw them more than twice the message-age limit ago (10 minutes). Twice, because a message is accepted while its issue time is within the limit of the gateway clock, so it may first be accepted one limit before its issue time and replayed one limit after it. A nonce inside that window is never deleted, so a replay in it still reads as a replay. See [the gateway page](aeep-pr-gateway.md#revocation).
- **Settled close claims** (`aeep_close_claim`) in a final state (`completed`, `released` or `voided`) are deleted seven days after they settled (a `voided` one counts from when it was claimed). A `held`, `closing` or `unconfirmed` claim is never deleted: the first two may be in use, and `unconfirmed` blocks a second close of that pull request until a person deals with it. A final claim can be claimed again anyway, so deleting one changes no decision.

## The GitHub side and the schedule

- **Schedule.** The Factory has no general scheduler: each background job owns a timer. The only 15-minute one is the shared check in `src/scan/wire.ts` (`CHECK_EVERY_MS`). The repair job rides it: `wireAeepRepair` (`src/gateway/aeep-pr-repair-wiring.ts`) registers the job on a tick adapter, and `wireScans` calls it through `parts.everyTick`. It runs whether or not scans are on, and is not skipped while a ticket is busy. The adapter refuses an interval that is not the tick's, so no second timer exists. A test pins `CHECK_EVERY_MS` to `AEEP_PR_REPAIR_INTERVAL_MS`.
- **Order.** Each tick reconciles first (the observer binds any pull request whose answer was lost), then reads the ledger and repairs. The reconcile step returns the set of ledger keys it looked at, and the plan closes `unresolved-after-window` only for a key in that set. A key is in the set when its look completed a read. The observer tells "could not read" (`unreadable`: a failed request, an expired credential, a timeout, a full page, an unparseable answer, or a read still pending from the last tick) apart from "read, and nothing matched" (`unresolved`); only the second counts as a look. A `denied` look, a throw or an unknown answer leaves its key out, and so do `conflict` (a match the ledger refused to record) and `missing` (no such job in the ledger), which mean something is inconsistent. The check is per key and made when the plan is built, so it holds however the clock or the ledger moves after the observer ran: a key that crosses the 10-minute window, or moves from `started` to `unresolved`, between the observer's read and the plan was not looked at and is flagged `reconcile-not-confirmed`, never closed. An empty or incomplete pending list therefore closes nothing it did not cover, a source that cannot list its dispatches closes nothing, and one refused look no longer stops closes for the other keys. The ledger keeps only hashes of the order and head commit, so the host that holds the orders supplies the pending list.
- **Ledger read.** `listAeepRepairJobs` keeps `sinceMs` as the original start time and carries the bound pull request number.
- **Code host.** `src/adapters/vcs/github-aeep-pr-repair.ts` lists open pull requests on `aeep/` heads (up to 1,000; more than that fails the run with no action, and the wiring logs it), closes strays and posts flag comments once per pull request and reason. An entry on an `aeep/` head that cannot be read (for example one with no author) is listed as malformed and flagged `malformed-pull-request`; it does not fail the listing. A hidden marker in the comment is checked first, and counts only when the gateway bot account wrote the comment (`gatewayAuthorId`), because the repository is public and anyone can type the marker. The repair credential must act as that account, or the flag is posted again each run. A pull request with more than 1,000 comments cannot be checked, so its flag fails for that run and is logged, instead of repeating on every run. Each flag comment gives the reason, its meaning in plain English and a link (`flagGuideUrl`) to the flag table below.
- **Close at the provider.** The close re-reads the pull request and refuses if it is not open, the head commit differs or (for a draft requirement) it is no longer a draft. After the close it checks the answer again; if the head or draft state changed in the gap, it reopens and reports `skipped-changed`. If the reopen fails, or the answer does not show the pull request open, the pull request is flagged `reopen-failed`, because a closed pull request is never listed again. GitHub has no atomic "close only if unchanged", so this narrows the gap to one request and does not remove it. A reopen can also undo a person's close made in that same gap. After a close the job reads the ledger again; if the number is now bound, it reopens the pull request (and flags `reopen-failed` if that fails), which covers a bind that lands after the ledger's own claim and confirmation. If that read fails, or the answer to the close request is lost after it was sent, the job flags `close-unconfirmed` and records no clean close. The shared `sinkContract` suite (`src/gateway/__mocks__/aeepSinkContract.mock.ts`) runs against this sink over a fake HTTP layer.
- **Switch.** `wireAeepRepair` takes `enabled`, which the composition (`src/gateway/aeep-pr-composition.ts`) sets from `AEEP_PR_GATEWAY_ENABLED` (off by default). With the switch off the composition does not call it and passes no task to the tick. Off registers no task on the tick, so the job never runs and no provider call is made. The scan switch `SCAN_ENABLED` does not gate it; a test proves that a tick with scans off runs the repair task and no scan.
- **Races tested.** `src/gateway/aeep-pr-race.test.ts` covers the cases of issue 47 with the real gateway, a file ledger and fakes: fence revocation between check and effect, concurrent duplicate calls (also from two connections), a changed base or head, a lost acknowledgement, a restart, a mismatched digest and expired authority. It also runs the repair job end to end: an observer that could not read (the real reconciliation host with a failing runner), an empty pending list and a key missing from it each leave the genuine pull request open and flag `reconcile-not-confirmed`.

## Not built yet

`src/gateway/index.ts` now composes the job behind the switch (`src/gateway/aeep-pr-composition.ts`). It passes one `gatewayAuthorId` (`AEEP_GATEWAY_AUTHOR_ID`) to the observer, the repair adapter and the repair policy, checks at start-up that the repair credential acts as that account (if not, the job is not registered and a clear error is logged; an unreadable account is read again, up to 3 attempts in all, waiting 5 and then 30 seconds, while creation and repair stay blocked, and a mismatch is never retried; if every read fails the log says the gateway must be restarted, or the credential fixed), and builds the pending source from the ledger, taking only `unresolved` dispatches and leaving out any still `started`. A missing piece fails closed. The production gateway passes no host yet, so the job does not run there: the real credential, the real authority checks and the store of orders are still owed. A stray `aeep/<key>` branch with no pull request is removed as described above, but only against fakes: it has not been run against a real code host, and the code host's activity list as the record of who pushed a branch is not yet checked live. A flagged branch is logged each run; a durable notice is owed.
