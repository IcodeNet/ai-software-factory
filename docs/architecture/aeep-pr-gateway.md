# AEEP pull-request gateway: the offline core

This page describes the decision logic and ledger state of the single-writer gateway that [ADR 0139](../decisions/0139-aeep-pr-effect-authority-unsupported-on-github.md) calls for. It is the offline part only. It makes no GitHub call, holds no credential, mints no token and uses no network. The effect sits behind a port and the tests use fakes. The provider calls are in a separate adapter (see "The GitHub effect and the switch" below). Nothing mounts the gateway unless the switch `AEEP_PR_GATEWAY_ENABLED` is on, and `blockedAeepPrEffectReceiver` stays the default, so pull-request creation is off.

Code: `src/gateway/aeep-pr-gateway.ts` (`AeepPrGateway`, `AeepRevocationCore`), the fence and effect methods in `src/ledger/job-ledger.ts`, and the tests in `src/gateway/aeep-pr-gateway.test.ts`.

## Terms

- **AEEP.** The Autonomous Engineering Execution Platform: the system that hands engineering work to this gateway and signs the revocations.
- **Lease.** The time-limited right of one worker to act for one task. It carries a generation number, the fence.
- **Fence.** A lease generation number. A holder of an older generation is refused.
- **Nonce.** A single-use value in a revocation message. The ledger remembers it, so a repeat is recognised as a replay.
- **Monotonic.** Only ever rising. The highest generation seen and the highest generation revoked never go down.
- **One-shot marker.** A durable record that a pull-request attempt was reserved for a key. It is written once and never cleared, so a second attempt for the same key never calls again.
- **Read-only observer.** A separate component that only reads the code host. It is the only thing that can show whether a pull request exists and bind it to its dispatch.
- **Dispatch key.** A SHA-256 identity of one task and one generation, so a new generation is a new key.
- **Unresolved.** The outcome is not known. Only the read-only observer, or a person, can settle it. The gateway never reports success: even a clean run ends `unresolved` until the observer binds the pull request.
- **In flight.** A request is sent and its reply is not yet known.

## Order of operations (ADR 0139, Decision 3)

1. **Ready?** The effect port says whether it can act. If not, or if it throws, the result is `blocked`, before anything is recorded.
2. **Authority.** The existing `AeepPrEffectAuthority` check runs first, so an expired lease leaves no marker behind.
3. **Fence check and "started", in one immediate SQLite transaction** (`startAeepPrEffect`). The fence must be neither stale (lower than the highest generation seen) nor revoked. Only then is the one-shot marker reserved with the existing `reserveAeepPrAttempt`, which checks the same fence inside its own immediate transaction and answers `fenced` for a stale or revoked generation, so it is safe to call on its own, and an `aeep_effect` row written with the fence copied in. A refused fence records nothing. A second attempt for the same key finds the marker and ends `unresolved` without a call.
4. **Calls.** The effect port lists its steps (push the ref, open the pull request, read back). Before every call, the first included, the gateway re-checks authority (only an answer of exactly `true` counts), then compares the clock with the limit, then reads the fence, then compares the clock once more, and only then calls the port, with no `await` and no promise chain between the read and the call, so a revocation that lands during the authority check is still seen and a stall inside the fence read cannot let a call start after the limit. A call is made only when the "started" step returned exactly `started`; any other value is `blocked` with no call. A revocation between calls stops the rest and ends `unresolved`. Any throw after "started", from the port or from reading its steps, also ends `unresolved` and ends the row; it never escapes as an exception.
5. **End.** The gateway marks its calls as ended with a fixed reason (`completed`, `revoked`, `deadline`, `failed`, `authority-lost`). This does not say whether the effect landed.

## The monotonic fence

The ledger table `aeep_fence` holds, per task (stored as a hash), the highest generation seen and the highest generation revoked. A grant can raise the highest generation and never lowers it. A revocation of generation N revokes every generation up to N. A late or replayed grant for a revoked or lower generation is refused and clears nothing. The table lives in the same SQLite file, so it survives a restart.

## Revocation

`AeepRevocationCore.revoke` takes a message with the task, the fence, a nonce, an issue time and a signature. It rejects a message that is malformed, fails the authentication check (an interface, faked in tests), or has an issue time more than `AEEP_REVOCATION_MAX_SKEW_MS` (5 minutes, in either direction) from the gateway clock. That value is a design default in the code, not an owner decision. A genuine revocation delayed past it, or sent from a host whose clock is off, stops nothing and must be sent again; `stale-message` is not an acknowledgement. The generation must be between 1 and `AEEP_MAX_FENCE` (2,147,483,647), and the task identity must equal its trimmed form. The dispatch parser and the ledger's reservation apply the same two bounds, so a dispatch that no revocation could name is never reserved. The cap bounds the number only: a correctly signed message at exactly `AEEP_MAX_FENCE` still revokes the task for good, because no later generation can exceed it.

The ledger then raises the revoked generation, spends the nonce and reads the effect state in one immediate transaction. The raise is applied on every authenticated message, because it only ever goes up and repeating it is harmless. The nonce sets only the `replayed` flag, so a nonce reused for another task or generation still revokes. If the ledger is unavailable the answer is `unavailable`, which is not an acknowledgement.

Spent nonces are kept for now. Pruning those older than the message-age limit is owed.

The acknowledgement says `no-effect-started` or `effect-may-be-in-flight`. The ledger keeps one dispatch row per task, so it reads the effect state for the task: an effect started at any generation at or below the revoked generation N counts, because the revocation covers every generation up to N. An effect started above N is not covered by that revocation and is not reported. Either of two records counts as "started": the gateway's effect row, or the one-shot attempt marker reserved by `reserveAeepPrAttempt`. Only the read-only observer can show an effect did not land.

Several processes may share one ledger file. That rests on immediate SQLite transactions plus the 5-second busy timeout; the file-backed tests use two connections in one process. The tests cover concurrent starters on one file-backed ledger, a restart, and the write lock held for the whole start and revoke transactions.

## The in-flight window

The limit is `AEEP_PR_UNRESOLVED_WINDOW_MS`, 10 minutes, defined once in `src/gateway/aeep-pr-repair.ts` and imported here. The repository owner chose it on 20 December 2026 (ADR 0139, "Bounded window"). It is counted from "started" and covers the whole effect. A request, or an authority check, still unanswered then is cancelled (the abort signal fires, and the gateway stops waiting even if the port ignores it), the row is ended and the result is `unresolved`. The limit is also compared with the clock, synchronously, before every fence read and again straight after it, so a held-up event loop cannot let a call start after it. The timer does not keep a process alive, so a short-lived process can exit with the attempt still pending; that leaves "started" without an end, which is the safe side.

The detect-and-repair job runs every `AEEP_PR_REPAIR_INTERVAL_MS`, 15 minutes, also chosen by the owner and defined in the same file. The job's offline decision core exists there (`planAeepPrRepair`, [the repair job page](aeep-pr-repair-job.md)); its schedule, ledger read and code-host calls are built offline (see that page) but not composed into the running gateway. `AEEP_STRAY_PR_WINDOW_MS` (25 minutes) is the sum of the two. The clock is injected (`GatewayClock`), so tests need no real waiting. The composition builds one `nowMs` (the option, or `Date.now`) and gives it to both the gateway effect (through `selectAeepPrEntry`) and the repair job, so the start time the gateway writes and the window and lease the repair job reads come from one clock; a test pins it.

## Failing closed

| Situation | Result |
| --- | --- |
| Effect port not ready or throws on `readiness` | `blocked`, `gateway-not-built` |
| Input, job or head commit invalid, or caller already cancelled | `denied`, `invalid-input` or `cancelled` |
| No matching reservation | `denied`, `not-reserved` |
| Authority answers anything but `true` before "started" | `denied`, `authority-refused` |
| Authority check throws or rejects before "started" | `blocked`, `ledger-unavailable` (the reason name covers any failed check before "started"; no call, nothing recorded) |
| Authority check never settles before "started" | The attempt waits. Nothing is recorded and no call is made, so this is safe |
| Ledger unavailable at "started", or a start result other than the known ones | `blocked`, `ledger-unavailable` (no call was made) |
| Start answers `missing` after the reservation lookup passed (`denied` / `not-reserved`) | `denied`, `not-reserved`, nothing recorded, no call |
| The clock throws before "started" (the start time is read inside the guard) | `blocked`, `ledger-unavailable`, no row, no call |
| Fence stale or revoked at start | `denied`, `fence-refused`, nothing recorded |
| A marker already exists for the key | `conflict` or `already-bound` when it differs or is bound; `unresolved` when it is the same attempt; no call |
| After "started": fence revoked, or a higher generation seen (stale) | `unresolved`, `revoked-before-call` or `revoked-between-calls`, row ended as `revoked` |
| After "started": authority answers anything but `true`, rejects or throws | `unresolved`, `authority-refused`, row ended as `authority-lost` |
| After "started": the limit passes by the timer or by the clock, an authority check never settles, or the caller cancels | `unresolved`, `deadline` or `cancelled`, row ended as `deadline` |
| After "started": fence unreadable, a call failing or throwing, steps throwing, the clock throwing when the timer is set or at any later read, or `after` returning something that is not a cancel function | `unresolved`, `call-failed` (or a clean run for a bad `after`), row ended; the ending write reads the clock defensively and falls back to the last good time |
| After "started", the ending write itself fails | The result above still stands; the row stays open, which is the safe side |
| A clean run | `unresolved`, `calls-finished`, until the observer binds the pull request |

## The GitHub effect and the switch

- **Effect.** `src/adapters/vcs/github-aeep-pr-effect.ts` implements the effect port with the `gh` command, as the read-only observer does. Its four steps are: read the approved base branch and refuse if it is no longer at the order's base commit (`read-base`), create the branch `aeep/<key>` at the approved head commit (`push-ref`), open a **draft** pull request onto the approved base, and read it back. Each is its own step, so before every call, the base read included, the gateway re-checks authority, the deadline and the fence, and the adapter checks the cancel signal immediately before each request that changes anything. A cancel, a revocation or the deadline that lands during the base read therefore stops the branch from being created. The body carries a marker with the dispatch key, the payload digest and the job id. It never retries, never moves an existing branch and never opens a pull request that is not a draft. Any mismatch (digest, key, repository, job id, base or head commit) throws before a call is sent, and the gateway records the attempt as unresolved.
- **Pull request text.** The title says it is a draft opened by the AEEP gateway, and the body links to this page. The body says what the required gateway check will enforce once it is added; it does not claim the check exists.
- **Composition.** `src/gateway/aeep-pr-composition.ts` (`composeAeepPrGateway`) is called from `src/gateway/index.ts`. With the switch off (the default) it returns at once: nothing is built, no ledger or provider call is made and no periodic task is passed to the tick, so behaviour is unchanged. With the switch on it needs the author id, the job ledger and a host that supplies three credentials (effect, observer, repair), the two authority checks and the store of orders. If any piece is missing it logs which and registers nothing (fail closed). Otherwise it builds the entry with `selectAeepPrEntry` and registers the repair job with `wireAeepRepair`, but only after the start-up check below. **The production gateway passes no host yet, so with the switch on today it only logs what is missing.** The switch stays off.
- **Start-up check.** On the first tick the repair credential's account id is read and must equal `AEEP_GATEWAY_AUTHOR_ID`. If it differs or cannot be read, the repair job is not registered and the entry returns `blocked` with no ledger write and no provider call, because a gateway that cannot repair strays must not create them. A mismatch (the account is readable and is not the configured one) is permanent: it is logged once, with both ids and the fix, and never retried. An unreadable account (a failed or thrown read) may be transient, so it is read again, 3 attempts in all, waiting 5 and then 30 seconds, in the background: creation and repair stay blocked while it retries and no caller waits for it. If every read fails, one error says the gateway must be restarted, or the credential fixed, and that result stands until a restart. A stop before the first check, or while a retry waits, registers nothing.
- **A stray branch with no pull request is not removed (owed).** If the fence is revoked after `push-ref` and before the pull request is opened, the branch `aeep/<key>` stays. The repair job lists only open pull requests, so it never sees it, and nothing else deletes it. Removing it is owed (ADR 0139, Decision 6).
- **One bot id, set once.** `AEEP_GATEWAY_AUTHOR_ID` is read once and the composition passes the same value to the observer, the repair adapter and the repair policy. It is the numeric id of the bot account, not its login, the App id or the installation id.
- **Pending dispatches.** The repair job's reconcile step looks again at dispatches the ledger shows as `unresolved`. A dispatch still marked `started` is left out, because its calls may still be running. The ledger keeps only hashes, so the host's order source supplies each order; a key with no order is not looked at, and the repair job then flags it instead of closing it.
- **The switch stays off until the safeguards exist.** `AEEP_PR_GATEWAY_ENABLED` must stay `false` until the required gateway check and the ruleset that limits `aeep/**` branches exist. That is one of the owner's three conditions (ADR 0139 Decision 1), and both are still owed.
- **Base moves after the check.** The base read is a check, not a lock, and the read-back does not compare the base commit. The observer binds only when the pull request's base commit still equals the order's. If the base branch moves before the next reconcile, a genuine draft stays unbound and the repair job closes it.
- **Branch prefix.** Once the repair job runs, any draft pull request by a person from an `aeep/` branch is closed as `foreign-author` (a pull request on an `aeep/` branch that the gateway did not open). Use another prefix for human development branches.
- **Entry.** `src/gateway/aeep-pr-entry.ts` (`selectAeepPrEntry`) returns the blocked path when `AEEP_PR_GATEWAY_ENABLED` is off (the default) and builds no provider adapter. When it is on, the gateway is the entry point. It is not placed behind `AeepPrCreation`, because that class writes the one-shot marker first and the gateway would then see an existing attempt and make no call. The gateway's ledger type has no `reserveAeepPrAttempt`, so every attempt starts through `startAeepPrEffect`.
- **Link to the job.** When the observer binds a pull request, the ledger stores its number on the job (`dispatch_pr_number`, an additive column). `lookupAeepDispatch` and `statusAeepDispatch`, and so the receipt read, return it as `pullRequestNumber`. A binding made before the column existed is filled in the next time the observer confirms it.
- **Close claim.** Table `aeep_close_claim` (one row per key and pull request: generation, state `held`, `closing`, `completed`, `released`, `voided` or `unconfirmed`, and times). `claimAeepClose` takes the claim in one immediate transaction, and on a takeover voids every other `held` row for the key; `beginAeepClose` moves `held` to `closing` just before the close request; a bind (`bindAeepPullRequest`) voids a held claim in its own transaction; a `held` claim older than the run timeout is dead and may be taken over, while a `closing` one is never taken over and counts as an unconfirmed close. A test with two real processes on one ledger file pins the immediate transaction. How the repair job uses it is on [the repair job page](aeep-pr-repair-job.md).
- **Repair view.** `listAeepRepairJobs` reads every dispatch for the repair job: `bound`, `revoked`, `started` (calls still open) or `unresolved`, with `sinceMs` the original start time. It does not move when the key turns unresolved.

## What is not built

Token minting, the HTTP route for revocation, the real authentication check, the host that supplies real credentials, authority checks and orders, the required check and the ruleset are all still owed (ADR 0139, Decision 6). The switch must stay off until they exist.
