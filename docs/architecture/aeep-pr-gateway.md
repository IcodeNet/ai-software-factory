# AEEP pull-request gateway: the offline core

This page describes the decision logic and ledger state of the single-writer gateway that [ADR 0139](../decisions/0139-aeep-pr-effect-authority-unsupported-on-github.md) calls for. It is the offline part only. It makes no GitHub call, holds no credential, mints no token and uses no network. The effect sits behind a port and the tests use fakes. Nothing in production mounts it, and `blockedAeepPrEffectReceiver` stays the only real receiver, so pull-request creation is still off.

Code: `src/gateway/aeep-pr-gateway.ts` (`AeepPrGateway`, `AeepRevocationCore`), the fence and effect methods in `src/ledger/job-ledger.ts`, and the tests in `src/gateway/aeep-pr-gateway.test.ts`.

## Terms

- **Fence.** A lease generation number. A holder of an older generation is refused.
- **Dispatch key.** A SHA-256 identity of one task and one generation, so a new generation is a new key.
- **Unresolved.** The outcome is not known. Only the read-only observer, or a person, can settle it. The gateway never reports success: even a clean run ends `unresolved` until the observer binds the pull request.
- **In flight.** A request is sent and its reply is not yet known.

## Order of operations (ADR 0139, Decision 3)

1. **Ready?** The effect port says whether it can act. If not, or if it throws, the result is `blocked`, before anything is recorded.
2. **Authority.** The existing `AeepPrEffectAuthority` check runs first, so an expired lease leaves no marker behind.
3. **Fence check and "started", in one immediate SQLite transaction** (`startAeepPrEffect`). The fence must be neither stale (lower than the highest generation seen) nor revoked. Only then is the one-shot marker reserved with the existing `reserveAeepPrAttempt`, and an `aeep_effect` row written with the fence copied in. A refused fence records nothing. A second attempt for the same key finds the marker and ends `unresolved` without a call.
4. **Calls.** The effect port lists its steps (push the ref, open the pull request, read back). Before every call, the first included, the gateway re-reads the fence and re-checks authority. A revocation between calls stops the rest and ends `unresolved`.
5. **End.** The gateway marks its calls as ended with a fixed reason (`completed`, `revoked`, `deadline`, `failed`, `authority-lost`). This does not say whether the effect landed.

## The monotonic fence

The ledger table `aeep_fence` holds, per task (stored as a hash), the highest generation seen and the highest generation revoked. A grant can raise the highest generation and never lowers it. A revocation of generation N revokes every generation up to N. A late or replayed grant for a revoked or lower generation is refused and clears nothing. The table lives in the same SQLite file, so it survives a restart.

## Revocation

`AeepRevocationCore.revoke` takes a message with the task, the fence, a nonce, an issue time and a signature. It rejects a message that is malformed, fails the authentication check (an interface, faked in tests), or has an issue time more than `AEEP_REVOCATION_MAX_SKEW_MS` from the gateway clock. It then spends the nonce, raises the revoked generation and reads the effect state in one transaction. A repeated nonce changes nothing (replay protection). If the ledger is unavailable the answer is `unavailable`, which is not an acknowledgement.

The acknowledgement says `no-effect-started` or `effect-may-be-in-flight` for that key. Any "started" marker counts as "may be in flight", because only the read-only observer can show an effect did not land.

## The in-flight window

`AEEP_IN_FLIGHT_LIMIT_MS` is 10 minutes. The repository owner chose it on 20 December 2026 (ADR 0139, "Bounded window"). It is counted from "started" and covers the whole effect. A request still unanswered then is cancelled (its abort signal fires, and the gateway stops waiting even if the port ignores the signal) and the result is `unresolved`. The detect-and-repair job interval, 15 minutes, is also chosen by the owner; the job is not built, and `AEEP_STRAY_PR_WINDOW_MS` (25 minutes) states the sum. The clock is injected (`GatewayClock`), so tests need no real waiting.

## Failing closed

| Situation | Result |
| --- | --- |
| Effect port not ready or throws | `blocked` |
| Ledger unavailable before "started" | `blocked` (no call was made) |
| Fence refused | `denied`, nothing recorded |
| Ledger fails or fence unreadable after "started" | `unresolved` |
| Any other end | `unresolved` |

## What is not built

The GitHub effect, token minting, the HTTP route for revocation, the real authentication check, the detect-and-repair job, the required check and the ruleset are all still owed (ADR 0139, Decision 6).
