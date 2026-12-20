# AEEP pull-request repair job (decision core)

GitHub cannot refuse a duplicate or stale pull request at creation, so the repository owner allowed creation with three safeguards: the pull request opens as a draft, it cannot merge without the gateway's required check, and a detect-and-repair job finds and closes strays. This page describes the offline decision core of that job. The reasoning is in [ADR 0139](../decisions/0139-aeep-pr-effect-authority-unsupported-on-github.md).

Nothing here runs in production. `src/gateway/aeep-pr-repair.ts` has no network call, no credential and no workflow file. The ledger read, the pull-request listing, the close and flag calls, and the timer are interfaces (`AeepRepairLedgerReader`, `AeepRepairPullRequestSource`, `AeepRepairSink`, `AeepRepairScheduler`). Only test fakes implement them.

## Timing

- `AEEP_PR_REPAIR_INTERVAL_MS` is 15 minutes, the interval the repository owner chose (ADR 0139, Decision 3).
- `AEEP_PR_UNRESOLVED_WINDOW_MS` is 10 minutes, the owner's limit for an unanswered request. A stray pull request lives for at most this window plus one run: about 25 minutes.
- `AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN` is 25. This is a safety limit set in code, not an owner decision: a plan that closes more is probably a bad read, so the rest are flagged for a person.

## Who counts as the gateway

The same rule as the [pull-request observer](aeep-pr-observer.md): the numeric id of the gateway App's bot account and the type `Bot`. The login is never read, because a login can be imitated.

## What the plan does with each open pull request

Only open pull requests on `aeep/` heads are considered. Each gets one action, `close`, `flag` (a person decides) or `leave`.

| Case | Action |
| --- | --- |
| Author is not the gateway bot account | close (`foreign-author`); flag if the ledger could not be read |
| Gateway pull request, key bound to a different pull request | close (`duplicate-of-bound`) |
| Gateway pull request, key revoked or cancelled | close (`revoked-or-cancelled`) |
| Gateway pull request, key unresolved for 10 minutes or more | close (`unresolved-after-window`) |
| The bound pull request itself (also when it was closed and reopened) | leave |
| Gateway pull request that is no longer a draft | flag (`not-a-draft`); a person may have marked a genuine one ready |
| The bound pull request when its key is also revoked | flag (`bound-but-revoked`) |
| Key started or unresolved inside the window | leave |
| Key started and still open after the window | flag |
| Key unknown to the ledger, ambiguous in the ledger, or no usable time | flag |
| Wrong base, repository or head shape | flag |
| Same pull request number listed twice | flag |

## Fail-safe rules

- An unreadable ledger is a different value from an empty one. With no readable ledger the plan has no close action: every pull request is flagged.
- A close is requested with the head commit seen at listing and, for gateway pull requests, a draft requirement. The sink must refuse (`skipped-changed`) when the pull request changed since, for example when a person marked it ready between listing and closing.
- Flags must be idempotent per pull request and reason, because the job runs every 15 minutes.
- A failed listing ends the run with no action. A failed close does not stop the other closes.
- A run still going when the next tick fires makes that tick a no-op.

## Not built yet

The GitHub-backed listing and sink, the ledger reader over the SQLite ledger, the real scheduler, and any workflow. The ledger would also need to record when an effect started so that `sinceMs` can be supplied.
