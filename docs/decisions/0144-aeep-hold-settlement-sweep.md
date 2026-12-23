# 0144. A reassignment hold the repair job did not close is settled by a sweep of the whole head, never by a timeout

- **Status:** proposed
- **Date:** 2026-12-23

## Context

AEEP (the Autonomous Engineering Execution Platform, IcodeNet/icode-aeep) must not reassign a task while a revoked attempt might still land a pull request ([ADR 0139](0139-aeep-pr-effect-authority-unsupported-on-github.md) Decision 3). After a revoked "started" attempt the lookup and status reads report `effect-may-be-in-flight`. That is the **reassignment hold**.

Issue #105 ("AEEP PR gateway: what must exist before the switch is turned on") asks for a way to clear it. Two paths existed already: the repair job settles a key after it closes that key's pull request itself, and a person can clear a hold with `aeep clear-hold`, which records who, when and why. A key the repair job never closed had no settlement path except a person. That is the common case: a revocation lands after the push and before the pull request, or before the push at all, so there is nothing to close. The observer's settlement read existed (`AeepSettlementCore.settleFromObserver`) but nothing called it.

Terms:

- **Head.** The branch `aeep/<key>` that the gateway's pull request would come from. One per dispatch key.
- **Settlement read.** The read-only observer's list of every pull request on one head, in any state, by any author and onto any base (`listForSettlement`).
- **Quiet period.** `AEEP_SETTLEMENT_QUIET_MS`, 10 minutes after the gateway's calls ended. A list taken sooner may miss a pull request that a late reply created.

## Decision

The repair job's tick (one 15-minute tick) runs a **settlement sweep** after each repair run (`createAeepSettlementSweep`). The sweep picks every key whose hold still reads `effect-may-be-in-flight`, whose gateway calls have ended, and whose end is at least the quiet period ago. It reads at most 10 a run, least recently read first (a key never read comes first, then the oldest attempt), so a key refused for a lasting reason moves behind the others and cannot starve newer ones. It skips a key with an open close claim, because the repair job may be closing a pull request on it. For each key it takes the settlement read of the head in the one repository every effect is pinned to, and hands the list to the ledger's existing settlement step (`settleAeepEffect`). The ledger alone decides. It records `did-not-land` for an empty list and `closed-by-repair` when every listed pull request is closed and was closed by the repair job. It refuses everything else and writes nothing.

The sweep never settles on a timeout or a missing answer. An unreadable read, a failed read, a run that times out (`AEEP_PR_REPAIR_RUN_TIMEOUT_MS`, 10 minutes, including a read that answers only after it) and a ledger that throws all leave the hold standing.

No list is trusted without a positive control. The settlement read first reads the repository itself and requires its numeric id and full name to equal the pinned `repositoryId` and `repository`; every listed pull request must target that repository too. After an empty list the repository is read again and must still match, so a transfer that completes between the two reads cannot pass as an empty list. Otherwise the answer is `unreadable`. This matters because the code host answers a head filter whose owner does not own the head (an owner renamed, a repository transferred, while the old path still redirects) with an empty list and no error, which would otherwise read as `did-not-land` for every held key. A key whose calls never ended (the process stopped mid-call), or that has only a one-shot marker, is never swept, because no list can be dated after its end; only a person clears it, with a recorded reason. A hold that came back (`landed-and-bound`, `landed-after-settlement`) is left for a person too.

## Consequences

- The common case settles without a person: a revoked attempt that never opened a pull request reads `did-not-land` within one 15-minute tick after the quiet period, when the backlog is under 10 keys.
- A close the repair job made inside the quiet period now settles on a later tick, where before it waited for a person.
- Every settlement is in the ledger table `aeep_settlement`: the outcome, the evidence kind (`observer`), when the list was taken and when it was recorded. The first settlement stands. A second sweep reads nothing for a settled key, so a repeat is idempotent. Later evidence that contradicts it is kept as before (`aeep_settlement_contradiction`).
- The settlement does not record whether the sweep or the repair job's closing record wrote it. Both use the same read and the same ledger step, so the evidence is the same.
- The `repository` setting must match the code host's spelling, letter case included. A lasting mismatch (a rename, a transfer, or a setting that differs only in letter case) makes every read `no-evidence`, which is safe but stalls every hold. When every read in a run is `no-evidence`, the sweep logs a warning that names the repository, on every such run, so the stall is not silent. A code host that is unavailable for a whole run, or a head with a full page of pull requests (10 or more on one head, `maxObservations` in `src/adapters/vcs/github-aeep-pr-observer.ts`), gives the same warning (issue [#128](https://github.com/IcodeNet/ai-software-factory/issues/128), "AEEP settlement sweep: follow-ups from the security re-review of #126").
- Each read costs two code-host calls (the repository, then the list), and three when the list is empty (the repository is read again). The cap of 10 keys a run bounds that. Keys above the cap are logged as `deferred`, and the least-recently-read order reaches every held key in turn, so a backlog of N keys is read once every N / 10 ticks, rounded up. The order lives in memory; after a restart it starts again from the oldest attempt. Keys refused for a lasting reason (a pull request a person closed, one only flagged, `contradicts-completed-effect`, a full page) are read again in their turn until a person clears them. A key that leaves the held set (because it has an open close claim) and comes back counts as never read, so it goes to the front each time; if 10 or more keys did that every other run, they could take every read of a run (`AEEP_SETTLEMENT_SWEEP_MAX_PER_RUN` is 10) and hold the others back. That is unlikely, and it delays reads but never settles anything wrongly.
- The `did-not-land` check rests on the pull-request list only, not on the branch. A pushed branch with no pull request is not a landed effect, the repair job removes such stray branches, and a later pull request on the head is caught as a contradiction by the next list.
- Assumptions, **unverified** against a live code host (ADR 0139 lists the live experiments still owed):
  - The 10-minute quiet period is longer than any delay between the code host accepting a pull request and showing it in the list.
  - The quiet period is measured on the gateway's wall clock. A forward clock step between the end of the calls and the sweep shortens it by that step.
  - A pull request whose head branch was renamed after it was opened, or one opened from a fork's `aeep/<key>` branch, is not in the list. The gateway does neither, but the ruleset that keeps people off `aeep/**` is still owed.
- Ordering: the sweep runs after the repair run, but a repair run that timed out may still be working beside it. The ledger's checks make that safe (a list taken before a close shows the pull request open; one taken after a close that was not recorded is `closed-elsewhere`), not the order.
- Accepted window, as for the closing record: a pull request opened between the sweep's read and its ledger write leaves the hold settled while that pull request is open. The repair job's next listing of the head brings the hold back (`landed-after-settlement`).
- The sweep runs only where the repair job runs: behind `AEEP_PR_GATEWAY_ENABLED`, with a complete host. Production passes no host, so it runs nowhere today.

## Still owed

From issue [#128](https://github.com/IcodeNet/ai-software-factory/issues/128) (the security re-review of pull request #126, which added the sweep). The re-review found four mutations that survived (small deliberate changes to the code that no test caught). Tests now catch three of them: the exit-code check on the repository read; the name half of the check that each listed pull request targets the pinned repository; and the step that forgets the read counts of keys no longer held. That last step changes the order: a key that leaves the held set for a run (for example while a close claim is open on it) and comes back counts as never read, so it is read first again. The fourth still survives. It looks like an equivalent mutation, which changes no behaviour, so no test was added for it:

- Dropping the `state !== 'revoked'` filter in the sweep's choice of keys. The receipt reads `effect-may-be-in-flight` only for a revoked key that started, so the later check on the receipt already leaves out every key the filter would. Dropping it costs only a few extra ledger reads.

## Where it lives in code

- `src/gateway/aeep-settlement-sweep.ts`
- `src/gateway/aeep-settlement.ts` (`settleHeadFromObserver`, shared with the closing record)
- `src/adapters/vcs/github-aeep-pr-observer.ts` (`createGitHubAeepSettlementObserver`: the repository read before the list, and again after an empty one)
- `src/gateway/aeep-pr-repair-wiring.ts` (`wireAeepRepair` runs the sweep after the repair run)
- `src/ledger/job-ledger.ts` (`settleAeepEffect`, unchanged)
- `src/gateway/aeep-settlement-sweep.test.ts`, `src/gateway/aeep-pr-repair-wiring.test.ts`, `src/adapters/vcs/github-aeep-pr-observer.test.ts`
