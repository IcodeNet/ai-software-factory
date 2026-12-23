# 0143. The factory gateway is the receiving resource for AEEP pull requests; the code host's own refusals are only a backstop

- **Status:** proposed
- **Date:** 2026-12-22

## Context

AEEP is the Autonomous Engineering Execution Platform (IcodeNet/icode-aeep): it keeps engineering work running and hands pull-request work to this factory.

The [issue on resource-side atomic authority](https://github.com/IcodeNet/ai-software-factory/issues/47) asks for a receiver that binds seven things in the same mutation decision: the repository, the base and head, the stable dispatch key, the payload digest, the job id, the current fenced authority and a single-use effect. If the resource cannot do that, the receiver must say so with an explicit unsupported or blocked outcome.

[ADR 0139](0139-aeep-pr-effect-authority-unsupported-on-github.md) records that GitHub cannot. Its pull-request call takes branch names only and has no field for a fence, a digest or a job id, and no precondition. ADR 0139 Decision 3 therefore moves the decision into a single-writer gateway, and the offline core of that gateway is built (`src/gateway/aeep-pr-gateway.ts`).

Two questions were still open in writing:

1. Which component counts as "the resource" in the issue's sense?
2. What does the gateway do with the code host's own duplicate refusals and with a reply that arrives late? People often cite GitHub's refusal of a second open pull request for the same head and base (HTTP 422, "A pull request already exists") and its refusal to create a branch that exists as if they were the safety mechanism.

Terms:

- **Mutation decision.** The single moment at which a system accepts or refuses a change.
- **Immediate transaction.** A SQLite transaction that takes the write lock at its start, so two writers cannot interleave.
- **Backstop.** A second line of defence that catches a mistake the first line should never let through. Safety does not rest on it.
- **Unresolved.** The outcome is not known. Only the read-only observer, or a person, can settle it.
- **Reconciliation.** Reading the code host afterwards (the observer in `src/gateway/aeep-pr-binding.ts`) to bind exactly one pull request to the job, or to leave it unbound.

## Decision

The receiving resource is the factory gateway, not GitHub. The gateway is the only holder of the write credential. Its mutation decision is the immediate ledger transaction `startAeepPrEffect` in `src/ledger/job-ledger.ts`. In that one transaction it finds the reservation by dispatch key, payload digest and job id; a payload digest that differs from the one stored for the key finds no reservation, and the answer is `denied` (`not-reserved`). On the first attempt for a key it **records** a digest of the supplied repository, base commit and head commit; on any later attempt it **compares** against that record, and a different base or head is `conflict`. The repository, base and head themselves come from the gateway, which reads the head and checks authority before the transaction. It also checks the fence against the generations **this ledger has recorded** (the highest grant seen and the highest revocation), so a generation below either is `fenced`. It does not ask AEEP for the current fence: a newer grant that AEEP issued but the ledger has not yet recorded is not seen. Last, it checks that no attempt exists for the key (otherwise `uncertain`, `conflict` or `already-bound`). Only then does it write the one-shot "started" record.

Authority is checked just before that transaction. Before every code-host call, the authority is checked again, then the fence is read, with nothing awaited between the read and the call. The head branch name is fixed by the key (`aeep/<dispatch key>`).

The code host's refusals are a backstop only. GitHub refuses a branch that exists, so a second effect for the same key stops at `push-ref` and opens nothing. It also refuses a second open pull request for the same head and base. Both refusals are **unverified** in GitHub's documentation (ADR 0139 found neither described), and the gateway's safety does not depend on them.

A refusal, a failed call, a lost reply and a reply after the 10-minute deadline are all read the same way. The attempt ends `unresolved`. It is never read as success, and never as permission to retry. A late reply is thrown away. The effect may still have landed, so reconciliation reads it back and binds it, or the repair job closes it as a stray draft. Where the switch `AEEP_PR_GATEWAY_ENABLED` is off, or the effect port is not ready, the answer is the explicit `blocked` (reason `gateway-not-built`), with no ledger write and no call.

### What is atomic and what is not

| Step | Atomic? | Why |
| --- | --- | --- |
| Record (first attempt) or compare (later attempts) the repository, base and head digest, check the fence against the generations the ledger has recorded, and write "started" | **Yes, inside the ledger.** | One immediate SQLite transaction on one ledger file. A second caller waits for the lock and then sees the attempt. The fence check is only as current as the ledger's record of grants and revocations. The authenticated grant intake (`AeepGrantIntakeCore` in `src/gateway/aeep-grant-intake.ts`) records AEEP's grants with `observeAeepGrant`, so a newer grant makes an older generation stale at once; the inbound route in `src/gateway/aeep-inbound-http.ts` carries AEEP's grants and revocations to it. The route is mounted only behind the switch, and production passes no host, so it is mounted nowhere yet; the grant signature check (`Ed25519GrantAuthenticator`) matches AEEP's sender, which is built offline in IcodeNet/icode-aeep; the machine identity provider, the revocation signature check and the host's copy of AEEP's public key are owed ([issue #105, "AEEP PR gateway: what must exist before the switch is turned on"](https://github.com/IcodeNet/ai-software-factory/issues/105)). |
| Revocation against "started" | **Yes, inside the ledger.** | `revokeAeepFence` runs in its own immediate transaction. Either the start wins and the acknowledgement says "an effect may be in flight", or the revocation wins and the start is refused. |
| Fence read against the next code-host call | **No.** | The read and the call are back to back with no await between them, but the call leaves the process. A revocation that lands after the read and before GitHub acts is not stopped. |
| The code-host effect itself (branch, then draft pull request) | **No.** | These are separate calls with no transaction across them, and GitHub reads no fence. A stop between them leaves a stray branch, which the repair job removes. |
| One branch per key, one open pull request per head and base | **Backstop, unverified.** | Assumed code-host behaviour. It is modelled in the test fake, and safety does not depend on it. |
| Binding the pull request to the job | **Yes, inside the ledger.** | `bindAeepPullRequest` uses an immediate transaction and a unique index, so one pull request binds to one dispatch only. |

The guarantee is therefore: **no new effect starts after a revocation is acknowledged, and at most one effect starts per dispatch key on one ledger**. An effect that was admitted or in flight when authority changed ends `unresolved`. The draft pull request cannot merge without the gateway's required check. The repair job closes it if it is not bound; a pull request that is already bound to its job is never closed automatically, even when its key is later revoked. The repair plan flags it `bound-but-revoked` and a person decides (ADR 0139, Decisions 3 and 4). That is the strongest honest claim. The receiver does not claim that GitHub enforces the fence.

## Consequences

- **A reassignment hold is settled from evidence or by a person.** When an attempt has recorded "started" and its fence is then revoked, the revocation's acknowledgement says that an effect may be in flight. The lookup and status reads now carry `revokedEffect`: `effect-may-be-in-flight` until the hold is settled, then `did-not-land` or `closed-by-repair` when the ledger recorded the read-only observer's settlement read of the whole head (the repair job takes it after its own close), or `cleared-by-operator` when a person cleared it with `npm run factory -- aeep clear-hold` and a reason. A pull request bound to the revoked key reads as `landed-and-bound`, and later evidence of a pull request on a key that evidence had settled reads as `landed-after-settlement` (the first record is kept, and a warning is logged); in both the hold stands. The repair job's own listing of an open pull request on a settled key counts as such evidence and is recorded before it closes anything. After a person clears the hold, an open pull request listed later (other than the bound one) brings it back again, and the person may clear it again. The settlement is one immediate SQLite transaction, like the start, and the first one is never overwritten ([the gateway page](../architecture/aeep-pr-gateway.md#reassignment-hold-settlement-and-operator-recovery)). The recovery route is not mounted yet and the settlement read has no caller for a key the repair job did not close, so until both are wired a hold that the repair job does not settle stays set ([issue #105, "AEEP PR gateway: what must exist before the switch is turned on"](https://github.com/IcodeNet/ai-software-factory/issues/105)).

- The issue's bar is met where it can be met, in the ledger transaction, and the rest is stated plainly as not atomic. No later change can describe the code host's refusals as the control.
- AEEP reads every answer other than `denied` and `blocked` as "do not resend". It settles the outcome by the read-only lookup, never by sending again.
- Two gateways on two ledgers are a misconfiguration that this design does not support. In that case only the backstop stands between them and a second pull request, and a test shows that it holds in the fake.
- We must watch whether GitHub's duplicate refusals behave as assumed. That needs the live experiment that ADR 0139 keeps open, with owner-approved credentials and a scratch repository.

## Where it lives in code

- `src/ledger/job-ledger.ts`: `startAeepPrEffect`, `readAeepFence`, `revokeAeepFence`, `bindAeepPullRequest`.
- `src/ledger/job-ledger.ts` and `src/gateway/aeep-settlement.ts`: `settleAeepEffect` and `clearAeepHold`, the settlement of a reassignment hold.
- `src/gateway/aeep-pr-gateway.ts`: `AeepPrGateway.attempt`, the per-call checks and the deadline.
- `src/gateway/aeep-pr-entry.ts`: the explicit `blocked` path when the switch is off.
- `src/gateway/aeep-inbound-http.ts`: the authenticated inbound route for revocations and grants, mounted only behind the switch.
- `src/adapters/vcs/github-aeep-pr-effect.ts`: the four calls, with the head branch named from the key.
- `src/gateway/aeep-pr-race.test.ts`: the adversarial tests, including a slow reply after the deadline, a refused second pull request and two gateways on separate ledgers.
- `src/ledger/job-ledger-claim-processes.test.ts`: two real processes on one ledger file show that `startAeepPrEffect` takes the write lock before it reads. A start that waits on a revocation answers `fenced` instead of failing with "database is locked".
- `src/gateway/__mocks__/makeMockAeepWiring.mock.ts`: the fake code host. It refuses an existing branch and a second open pull request, and can lose or delay the reply.
