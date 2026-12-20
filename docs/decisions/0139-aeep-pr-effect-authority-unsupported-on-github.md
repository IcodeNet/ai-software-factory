# 0139. GitHub cannot enforce AEEP pull-request authority in one mutation, so creation is allowed only with detect-and-repair safeguards

- **Status:** proposed
- **Date:** 2026-12-20

## Context

The repository owner took the decision on 20 December 2026 (see Decision 1). The offline decision cores of the three safeguards are built and merged (pull requests 52 to 58, listed in Decision 8), but none is wired to a real code host and creation is off, so the record stays proposed until the live parts are built and in use. Progress is listed in Decisions 6 and 8.

AEEP is the controller that owns task leases for the factory. The tracked question (the [issue on resource-side atomic authority for AEEP pull-request effects](https://github.com/IcodeNet/ai-software-factory/issues/47), a follow-up to the [issue on fenced idempotent ingestion](https://github.com/IcodeNet/ai-software-factory/issues/35)) is: can the receiving side, where the pull request is created, check all of the following in the same mutation decision?

A **mutation decision** is the single moment at which the receiving system accepts or rejects a change.

- **Repository.**
- **Base and head.** The branch the change merges into, and the branch that holds it.
- **Dispatch key.** A stable SHA-256 identity of one task and its original lease generation.
- **Payload digest.** A SHA-256 of the canonical work order.
- **Job id.** The factory ledger's id for the job.
- **Current fenced authority.** A **fence** is a lease generation number that AEEP can revoke. "Fenced authority" means the caller still holds the newest generation. A stale holder must be refused.
- **Single use.** The effect can happen once.

`AeepPrEffectReceiver.createOnce` in `src/gateway/aeep-pr-creation.ts` has no GitHub implementation. The only implementation is `blockedAeepPrEffectReceiver`, whose `createOnce` throws. Everything before it is local: the ledger one-shot marker (`reserveAeepPrAttempt`) and the preflight `permitsCreation` check. Both run before the remote call, so they cannot fence it ([aeep-receipt-receiver.md](../architecture/aeep-receipt-receiver.md), [aeep-pr-observer.md](../architecture/aeep-pr-observer.md)). A fence checked, then revoked, then used is the gap.

This record is an analysis. Nothing here was run against a live GitHub account: live credentials and spend are out of scope. Every claim below comes from the cited GitHub or Git documentation (read 2026-12-20) or is marked **unverified**.

Terms used below:

- **Compare-and-swap.** An update that succeeds only if the value is still the one the caller expects.
- **Precondition.** A condition the receiver checks before it applies a request.
- **Fast-forward.** A ref update where the new commit contains the old one.
- **In flight.** The request is sent and the reply is not yet known.
- **Read-back.** Reading the result from GitHub afterwards to confirm what happened.
- **Compensation.** Undoing an effect after the fact, for example closing a pull request.
- **Ruleset.** GitHub's named set of branch rules, with a list of actors (bypass actors) allowed to ignore them.
- **Installation token.** A one-hour credential that GitHub issues to an installed GitHub App. Since 2 October 2026 new ones use a **stateless format**: the token is self-contained, so GitHub need not look anything up per token ([changelog](https://github.blog/changelog/2026-10-02-stateless-github-app-installation-tokens-rolled-out/)).
- **fnmatch.** Shell-style name patterns such as `aeep/**/*`.
- **Status codes.** 201 created, 403 forbidden, 409 conflict, 422 request not processable (validation failed), 204 done with no body.
- **`Contents: write` and `Pull requests: write`.** Names of GitHub App permissions.

### What GitHub documents

| Mechanism | What the documentation says | What it does not say |
| --- | --- | --- |
| [REST: create a reference](https://docs.github.com/en/rest/git/refs) | Takes a full ref name and a commit SHA. Status codes: 201, 409, 422. | Nothing says the call fails when the ref exists. The 409 and 422 texts are "Conflict" and "Validation failed, or the endpoint has been spammed". No precondition field. |
| [REST: update a reference](https://docs.github.com/en/rest/git/refs) | `sha` and `force`. With `force` false it must be a fast-forward. | No expected-old-SHA parameter. **REST has no compare-and-swap on a ref.** |
| [GraphQL: `updateRefs`](https://docs.github.com/en/graphql/reference/git) | "Creates, updates and/or deletes multiple refs". All updates are atomic: if one is rejected, no other ref changes. `RefUpdate.beforeOid` is the value the ref must hold before the update. Forty zeros verify that the ref must not exist. | Not run live, so refusal status and message are **unverified**. It covers refs only. |
| [GraphQL: `createCommitOnBranch`](https://docs.github.com/en/graphql/reference/commits) | `expectedHeadOid` is the head the branch must still have. | Same: documented, not tested. |
| [Create a pull request](https://docs.github.com/en/rest/pulls/pulls) (REST and [GraphQL](https://docs.github.com/en/graphql/reference/pulls)) | `head` and `base` are branch names. REST status codes: 201, 403, 422. Needs `Pull requests: write`. | No SHA for base or head, no precondition, no idempotency key. Nothing about a second pull request for the same head and base. Nothing says the `head` branch must exist at that moment: **unverified**. |
| [Merge a pull request](https://docs.github.com/en/rest/pulls/pulls) | `sha` is "SHA that pull request head must match to allow merge"; 409 on mismatch. | A head check at merge only. Nothing similar at creation. |
| [Rulesets: available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) | "Restrict creations", "Restrict updates", "Restrict deletions" and "Block force pushes" apply to branches or tags by name pattern, for everyone except bypass actors. Required status checks gate changes to the targeted branch. | No rule covers opening a pull request. No rule reads a dispatch key, digest, job id or fence. |
| [Creating rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository) | A GitHub App can be a bypass actor, and so can repository admins, organisation owners and enterprise owners. fnmatch patterns work. | Nothing about ordering against in-flight requests. Admins can edit or delete the ruleset. |
| [Installation access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) | Expires after one hour. At creation it can be limited with `repositories` or `repository_ids` and `permissions`. | No lifetime parameter is documented (so none is assumed). No per-ref or per-pull-request scope. |
| [Revoke an installation token](https://docs.github.com/en/rest/apps/installations) | "Revokes the installation token you're using to authenticate as an installation and access this endpoint." | Only the holder of a token revokes it. Whether revocation of a stateless token is immediate is **unverified**. |
| [Suspend an app installation](https://docs.github.com/en/rest/apps/apps) | Blocks the App from reaching the account's resources. Called with the App's own signed JWT (a short-lived signed token made from the App's private key), not with the token to revoke. An organisation owner can do it by hand. | All-or-nothing, not per effect. Whether it stops an already-minted stateless token at once is **unverified**. |
| [Check runs](https://docs.github.com/en/rest/checks/runs) and [commit statuses](https://docs.github.com/en/rest/commits/statuses) | Attached to a commit SHA. Check runs are created by GitHub Apps only. | No conditional write. |
| [Git push `--force-with-lease=<ref>:<expect>`](https://git-scm.com/docs/git-push) | An empty `<expect>` means "the named ref must not already exist". | A Git protocol behaviour; GitHub's pages do not state it, and the repository's existing test uses a local bare remote only. **Unverified** for GitHub. |
| [Pre-receive hooks](https://docs.github.com/en/enterprise-server@latest/admin/enforcing-policies/enforcing-policy-with-pre-receive-hooks/about-pre-receive-hooks) | Scripts that run on the GitHub Enterprise Server appliance and reject a push by exit status. | Not offered on GitHub.com per the page. |

### GraphQL does not rescue the effect

The REST API has no compare-and-swap on a ref, but GraphQL documents one (`updateRefs` with `beforeOid`). That makes a create-only ref and an atomic head-plus-marker ref pair a documented route, subject to a live test. It does not make the pull-request effect safe: `createPullRequest` is a separate call with no precondition field, and nothing on GitHub's side reads the fence, digest or job id. The decision taken is to allow creation with the three safeguards (see Decision 1), and creation stays off in code until the gateway exists.

### Why one mutation decision is impossible

1. Opening a pull request and moving refs are separate calls. GitHub documents no transaction across them.
2. The pull-request call has no field for the dispatch key, digest, job id or fence, and no precondition.
3. The checks GitHub does document on the receiving side are on names and the credential (repository, permission, expiry). Ref preconditions exist only in GraphQL, and only for refs.

### Mechanisms considered and rejected

- **Custom deployment protection rules.** A GitHub App can approve or reject an Actions job that uses a protected environment ([docs](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/create-custom-protection-rules)). It is check-then-act (the job runs after approval), it is in public preview, and private repositories need GitHub Enterprise.
- **Metadata restrictions** (branch-name and commit-metadata rules). They check format at push time, not AEEP state, and need an Enterprise plan.
- **Signed commits.** They limit who can produce accepted commits on `aeep/**` and say nothing about the fence.
- **Merge queue, required checks pinned to the gateway App, and `sha` on merge.** These gate merge, not creation, so they do not close the gap. They do make an in-flight pull request harmless, so they are a required property of the design below.
- **`git push --atomic` and push options.** Push options reach hooks only, so they help on Enterprise Server alone.

## Decision

1. **Outcome: unsupported on GitHub; allowed with safeguards.** GitHub offers no supported mechanism that binds the seven items in one mutation decision. The repository owner decided on 20 December 2026 that pull-request creation is allowed anyway, with a short, bounded window in which a duplicate or stale pull request can appear. This is detect and repair, not prevention. A preflight query is never described as atomic. Three safeguards are a condition of the decision:
   - **Draft.** Every pull request opens as a draft. The effect port now has a GitHub implementation (`src/adapters/vcs/github-aeep-pr-effect.ts`) behind the off switch `AEEP_PR_GATEWAY_ENABLED`; the switch must stay off until the required check and the ruleset exist.
   - **Cannot merge.** It cannot merge without the gateway's required check (see Merge safety below).
   - **Repaired automatically.** A duplicate or stale pull request is found and closed automatically by a detect-and-repair job, not by hand.

   Creation stays off in code unless `AEEP_PR_GATEWAY_ENABLED` is on, and the switch stays off until the required check and the ruleset exist. `AeepPrEffectReceiver` has no GitHub implementation, and no generic pull-request opener goes behind that port. The gateway's own effect port (`AeepEffectPort`) does have one, `src/adapters/vcs/github-aeep-pr-effect.ts`, built only when the switch is on. `AeepPrCreation` is not mounted in production: it is built only in tests, and nothing in production calls it. With the switch off, callers pass `blockedAeepPrEffectReceiver`. `AeepPrCreation.attempt` returns `blocked` (reason `gateway-not-built`) only when it is given a receiver that is not ready (a receiver that throws from `readiness()`, or whose `ready` is anything but `true`, counts as not ready), and it does so before any authority check or ledger reservation, so the one-shot marker is not spent.
2. **Verdicts per binding** (next section): repository is scoped by the credential; head, dispatch key and single use are documented-but-untested through GraphQL ref preconditions, and cover refs only; base commit, digest, job id and the current fence are not enforceable by GitHub at all.
3. **What would close the gap** is a single-writer gateway: a service that holds the write credential and is itself the receiving resource. It does not make GitHub atomic. It moves the decision to a place that can read the fence. Required properties:
   - **Credential.** The gateway is a separate process from agent runs. The long-lived secret is the GitHub App's private key, not the token: whoever holds it can mint tokens outside the gateway. It lives where neither AEEP nor an agent run can read it. Agents hold read-only credentials.
   - **Single use rests on the ledger, not the ruleset.** No ruleset rule covers opening a pull request, and other writers exist (people with the write role, repository admins, other installed Apps, deploy keys, the Actions `GITHUB_TOKEN`, and forks, since this repository is public). Admins can also edit rulesets. So the gateway ledger decides single use, and the observer accepts only a pull request authored by the gateway App whose head is exactly `aeep/<key>` in the pinned repository. A ruleset limiting `aeep/**` to the App as bypass actor is defence in depth.
   - **Binding.** It binds repository, base, head, key, digest and job id in one local transaction in the existing SQLite ledger, and rejects a conflicting digest for a known key. This extends `reserveAeepPrAttempt`; no second ledger and no second scheduler.
   - **Fence.** AEEP writes revocation to the gateway, and the acknowledged write copies the fence into that ledger (no ledger move). The gateway stores the highest generation seen and refuses anything lower. A replayed or late grant never clears a revocation. The revocation endpoint is a new inbound mutating route: it needs authenticated, replay-protected messages and the same machine-identity checks as the receipt host. Whether the gateway is the existing factory process or a new one sharing the ledger is an open question.
   - **Started, then mint.** It records "effect started" in a local immediate transaction only if the fence is not revoked, then mints a fresh installation token limited to one repository and the narrowest permissions. The token is held in memory only and never stored or logged. Revoking it straight after is not counted as a control until tested for stateless tokens.
   - **Acknowledgement content.** Revocation is complete only when the gateway acknowledges it, and the acknowledgement says either "no effect started" or "an effect may be in flight" for that key. AEEP never reissues a task while an effect may be in flight. One effect per key is not one per task, because the key includes the lease generation: a new generation is a new key.
   - **Several calls.** The effect is several calls (push the ref, open the pull request, read back). The fence is re-read before each call. Revocation between calls stops the rest and ends `unresolved`.
   - **Acknowledgement rule.** The acknowledgement reads the whole task at or below the revoked generation N, because a revocation of N covers every generation up to N. Any "started" record counts as "an effect may be in flight": the gateway's effect row, or the one-shot attempt marker. An effect above N is not covered and is not reported.
   - **Bounded window.** The repository owner chose both values on 20 December 2026. A request still unanswered after **10 minutes** is cancelled and counts as `unresolved`. The detect-and-repair job runs every **15 minutes**. So a stray draft pull request exists for at most about **25 minutes**: the in-flight limit plus one run of the job. The window is stated to reviewers as that sum. The deadline is checked by the clock as well as by a timer, and it runs across the whole effect, from "started" to the end of the last call: it is compared before every fence read and again straight after it, so a held-up event loop or a stalled read cannot let a call start after the limit. The bound assumes the repair job runs on time: a late or failed run extends it, and the stray draft still cannot merge. A cap of 25 closes per run is a safety limit set in code, not an owner decision. While one run can close every eligible stray, a stray lives about 25 minutes. Under a backlog the bound is 25 minutes plus 15 minutes for each extra batch of 25, and the overflow is flagged to a person at once. An aborted call is still `unresolved`.
   - **Failing closed.** If the gateway is unreachable, AEEP does not proceed and does not reassign. The fallback is to suspend the App installation (coarse, all-or-nothing, effect on minted tokens unverified).
   - **Merge safety.** Pull requests are opened as drafts, and a required check pinned to the gateway App must pass before merge, so a stale in-flight pull request exists but cannot merge. Merge uses `sha`.
   - Any outcome other than a confirmed read-back stays `unresolved`. Reconciliation is read-only, as today. Retry is never automatic.
4. **What this still cannot do.** Revocation can arrive in three places the gateway cannot recall: while the GitHub call is in flight; after "started" is recorded but before the call is sent (the transaction stops a new started mark after acknowledgement, not an admitted request that has not yet gone out); and between the calls of the multi-call effect, bounded by the re-read. The guarantee is: no new effect starts after revocation is acknowledged. An admitted or in-flight effect ends `unresolved` and is handled by the read-only observer and an authorised compensation (close the pull request, delete the head branch). That compensation is automatic when the pull request is a stray draft on an `aeep/**` head, because the repair job closes it. A person is needed only when the job cannot decide: a pull request that is no longer a draft, one the gateway did not open that the job declines to close, or a job that has failed or stopped running. The owner accepts that residual window. This is detection and repair, not prevention. "Cannot interleave" holds only for one gateway instance on one ledger with immediate transactions.
5. **Not adopted for now.** A "head branch as fence" idea: revoking by deleting the head branch might make GitHub refuse the create. GitHub documents no ordering between a delete and a concurrent create, and does not state that creation needs the head to exist. It stays **unverified** and needs an approved live experiment. Check runs and statuses can show fence state on the commit and gate merge, but they do not gate creation.
6. **Done and still owed.** This list lives in the proposed record, and moves to the tracked issue when the record is accepted, because an accepted body is not rewritten.
   - **Done.** The effect wiring: the GitHub effect, the off-by-default switch and the entry that makes the gateway the receiver. A ledger test that `sinceMs` is kept across the move to `unresolved`. The explicit blocked outcome in code (`blocked`, reason `gateway-not-built`). The offline tests for restart on a file-backed ledger, a mismatched payload digest, the pull-request acceptance rules (author, head, repository, base, state) and the blocked outcome. The offline cores listed in Decision 8.
   - **Done: repair wiring.** The repair job rides the factory's one 15-minute tick, with a ledger read, a GitHub listing, close, reopen and flag, an enable switch (`AEEP_PR_GATEWAY_ENABLED`), a reconcile step that returns the set of ledger keys it looked at with a completed read, so the plan closes an `unresolved` stray only for a key in that set and flags every other key (`reconcile-not-confirmed`), even when the key crosses the 10-minute window, or turns `unresolved`, between the observer's read and the plan; a flag, not a clean close, when the answer to a close request is lost or the ledger cannot be read straight after a close (`close-unconfirmed`); and a log of a failed listing. The shared `sinkContract` runs against the GitHub-backed sink over a fake HTTP layer. The race tests of the table below are written. Nothing in the gateway starts the job yet.
   - **Owed: wiring and live parts.** The revocation route (the new authenticated, replay-protected inbound route in Decision 3) and the real authentication check. Composing the repair job in the gateway, with its credential and the source of pending dispatches, passing one `gatewayAuthorId` to the gateway, the observer, the repair adapter and the repair policy, and checking at start-up that the repair credential belongs to the account with that id; its decision core also checks that a pull request is a draft, because the observer does not read the draft flag. The required check pinned to the gateway App. The ruleset limiting `aeep/**` to the App. Recording of rejected observations, so a wrong `gatewayAuthorId` is visible and not silent.
   - **Owed: a stray branch with no pull request.** If the fence is revoked after the branch `aeep/<key>` is pushed and before the draft pull request is opened, the branch stays. The repair job lists only open pull requests, so it never sees it. Removing such a branch is not built.
   - **Owed: many open pull requests by others on an `aeep/` head.** A full page makes the observer unresolved, so someone can keep a genuine pull request unbound by opening many pull requests on one `aeep/<key>` head. The ruleset limiting `aeep/**` to the App, and the repair job closing `aeep/**` pull requests the gateway did not open, are what clear them. Until both exist, such a head stays unresolved and needs a person.
   - **Owed: hardening named by the reviews.** A compare-and-set close claim in the ledger, to close the gap between the close-time re-check and the provider call. Pruning of spent revocation nonces older than the message-age limit.
   - **Owed: decisions and experiments.** The live experiments for the **unverified** items (see Open questions), which need owner-approved credentials and a scratch repository. The 10-minute and 15-minute values are chosen; building the cancellation and the job to those values is owed.
   - **Done: tests in the table below.** Fence revoked between check and effect. Concurrent duplicate calls. Changed base or head (base moved). Lost acknowledgement. Expired authority. They are in `src/gateway/aeep-pr-race.test.ts`, against the real gateway, a file ledger and a fake code host.
   The tracked issue stays open.

7. **Accepted pull request.** The observer binds a pull request only if exactly one open pull request for the head was authored by the gateway App's bot account (numeric id, type `Bot`), its head is exactly `aeep/<key>`, its base is the approved base branch, and it is in the pinned repository (same numeric repository id, base and head). The observer asks the provider only for open pull requests on the approved base with this exact head, one page of at most 10. Pull requests by other authors are ignored, and so are entries that fail to parse and would not be selected anyway; only the one selected pull request is validated strictly. Closed pull requests are never read. GitHub allows one open pull request per head and base pair, so the query normally returns one entry. A full page (10) means the list may be cut off, so the observer cannot tell and fails closed: the job stays unresolved. It does not page. Anything else is rejected: the job stays unbound and unresolved. The observer does not read the draft flag; the detect-and-repair job checks it, because a person may legitimately mark a genuine pull request ready.

8. **Built so far, offline (pull requests 52 to 58).** Everything below is decision logic and ledger state, tested with fakes. No code-host call, credential or network is used, and nothing is mounted in production. This record stays proposed; accepting it is an owner decision.
   - **Observer.** It binds only an open pull request authored by the gateway bot (by numeric id and type `Bot`) on the approved base, with the exact head `aeep/<key>` in the pinned repository (Decision 7).
   - **Reconcile first, then repair.** The repair job runs the observer first and repairs second. It closes only unbound pull requests. An "unresolved after the window" close needs a successful reconcile in the same run; without one the pull request is flagged. Immediately before each close the job re-reads the ledger and refuses if anything changed.
   - **`foreign-author-key-active`.** A draft by another author whose key the ledger still treats as live (`started`, `unresolved` or `bound`) is flagged and never closed, because the bot id setting may be wrong. A draft by another author with an unknown, revoked or cancelled key is closed.
   - **Revocation message age.** A revocation message is refused when its timestamp differs from the gateway clock by more than 5 minutes in either direction (`AEEP_REVOCATION_MAX_SKEW_MS`). This is a design default, not an owner decision. A delayed revocation stops nothing and must be resent; the refusal is not an acknowledgement.
   - **Ledger tables.** `aeep_fence` (highest generation seen and highest revoked, per task), `aeep_revocation_nonce` (spent nonces) and `aeep_effect` (one row per started effect, with the fence copied in and how it ended). `reserveAeepPrAttempt` checks the same fence in its own immediate transaction, so a marker cannot be written for a generation a revocation already covers.
   - **Cap versus bound, acknowledgement rule, deadline and `sinceMs`.** As in Decision 3: the 25-close cap against the 25-minute bound; the acknowledgement reads the whole task at or below N and counts any "started" record; the deadline is checked by the clock and runs across the whole effect. The repair job's input requires `sinceMs` to be the original effect start time, kept when the key turns `unresolved`. The ledger does not expose `sinceMs` yet; that part is owed (see the owed list).
   - **Code and pages.** `src/gateway/aeep-pr-gateway.ts`, `src/gateway/aeep-pr-repair.ts`, `src/gateway/aeep-pr-binding.ts`; [the gateway page](../architecture/aeep-pr-gateway.md), [the repair job page](../architecture/aeep-pr-repair-job.md) and [the observer page](../architecture/aeep-pr-observer.md).

## Verdict per binding

"Atomically" means GitHub itself rejects the effect, inside the same request, when the binding does not hold.

| Binding | Verdict | Why |
| --- | --- | --- |
| Repository | **Scoped, by the credential.** | The request path names one repository, and the installation token can be limited to listed repositories. This is an authorisation scope checked per request, not a per-effect decision, and other credentials reach the same repository. |
| Head branch | **Partly, unverified.** | The `head` is a name. GraphQL `updateRefs` and `createCommitOnBranch` document expected-value preconditions, so the head ref and a marker ref can be created in one atomic call, each with a must-not-exist precondition. A live test is needed. The pull-request call itself pins no commit. |
| Base | **Not at all.** | `base` is a branch name. No expected base SHA exists. The base can move between the gateway's read and GitHub's create. The existing observer treats a moved base as `unresolved`. |
| Dispatch key | **Partly, documented, live test needed.** | A create-only ref named from the key, via `updateRefs` with an all-zeros `beforeOid`, gives name uniqueness. It guards the ref name, not the pull-request effect. |
| Payload digest | **Not at all.** | No GitHub field takes or checks it. Digest conflict detection stays in the ledger. |
| Job id | **Not at all.** | Same as the digest. |
| Current fenced authority | **Not at all.** | GitHub cannot read AEEP's fence. Token expiry (one hour) and holder-only revocation are the only authority controls, and neither is a per-effect check. Suspending the installation is a coarse emergency stop. |
| Single-use effect | **Partly, documented for refs only.** | A create-only marker ref can give single use for callers who go through it. The docs do not describe duplicate pull-request refusal for the same head and base, and a closed pull request can in principle be followed by another. Other writers bypass any marker; see Decision 3. |

Result: no binding except repository is enforced at pull-request creation by GitHub, and the combination is not. The ref-level preconditions in GraphQL do not change that.

## Adversarial tests

These are the tests the tracked issue requires. The restart, mismatched-digest and blocked-outcome tests are written; the other five rows (fence revoked between check and effect, concurrent duplicate calls, changed base, lost acknowledgement, expired authority) are written in `src/gateway/aeep-pr-race.test.ts`. Each runs offline against an in-process fake of the receiving side and the existing ledger. A fake encodes our assumptions about GitHub; it proves our code's behaviour, not GitHub's. A live run needs approved credentials and is out of scope for this increment.

| Test | Offline model test | Against real GitHub |
| --- | --- | --- |
| Fence revoked between check and effect (written, gateway model) | Inject revocation after the final check and before the fake call. Revocation acknowledged before "started" means no call. Revocation after "started" and before send, or during the call, ends `unresolved` and flags compensation. **Cannot pass as "no effect"**. The existing test `should refuse another attempt after authority is revoked after reservation` covers only the local check. | **Cannot pass.** GitHub has no fence check. |
| Concurrent duplicate calls (written) | Two simultaneous attempts on one file-backed ledger: exactly one `reserved`, the other `uncertain`; the fake receives at most one call. | Duplicate refusal by GitHub is unverified. The gateway transaction is the control. |
| Changed base or head (written) | Head changed: the attempt hash includes both SHAs, so a different head returns `conflict` (covered). Base moved: the fake advances the base after the read; the result is `unresolved` and the observer refuses to bind. | **Cannot pass for base.** GitHub has no expected-base field. |
| Lost acknowledgement (written) | The fake commits a pull request, then drops the response. Assert `unresolved`, no second call, and that a later read-only observation binds. The existing test `should leave a failed request unresolved and never retry it` only rejects `createOnce` and checks there is no retry; it does not commit a fake pull request or check the later binding. | Passes as policy: observation, not resend, recovers it. |
| Restart (written) | Reopen a file-backed ledger after a reservation; the next attempt is `unresolved` and the fake gets no call. Current tests use an in-memory ledger, so this is new. | Passes as policy. |
| Mismatched digest (written) | Same key, different digest, before any call: a dispatch whose digest does not match its own work order is `unresolved` (it fails to parse); a self-consistent order whose digest differs from the one stored for the key is `denied`. | **Cannot pass at GitHub.** The ledger and gateway check it. |
| Expired authority (written) | Authority returns false or the lease expired: no token minted, no call. A token minted earlier is revoked by the gateway on denial. | An already-minted token stays valid until expiry or the gateway's own revoke. |

## Consequences

- The factory states plainly that GitHub-side atomic authority is unavailable, even with GraphQL ref preconditions, so no later change can quietly depend on it.
- The one-shot ledger, preflight authority and read-only observation remain the only controls. They reduce risk but do not make the effect safe against a revocation race.
- Pull-request creation by the factory stays disabled in code until the gateway above is built and independently reviewed. Nothing in production mounts `AeepPrCreation` today. The owner has accepted the residual window, on condition of the three safeguards: draft, cannot merge without the required check, and automatic repair.
- A GitHub Enterprise Server deployment could use pre-receive hooks to check the fence on the ref push. That covers the push, not the pull-request call.
- A live experiment is needed for the unverified items. It needs owner-approved credentials and a scratch repository.

## Open questions

- Can the gateway read the fence only through AEEP's API (the design above copies it into the SQLite ledger by the acknowledged write), or is a shared store wanted? Moving the ledger breaks the "preserve existing ledger" requirement.
- Is the gateway the existing factory process or a new service sharing the SQLite file? The first puts the write credential beside agent runs.
- Does `updateRefs` with an all-zeros `beforeOid` refuse an existing ref, and with which error? Does the head-branch-as-fence idea hold under concurrent delete and create?
- Do stateless installation tokens revoke immediately, and does suspending the installation stop a token already minted?
- Who applies the rulesets (an organisation owner), and on which repositories? Where does the App private key live?

## Where it lives in code

- `src/gateway/aeep-pr-creation.ts`: `AeepPrEffectReceiver` (no GitHub implementation by design), `blockedAeepPrEffectReceiver` and `AeepPrCreation`.
- `src/gateway/aeep-pr-creation.test.ts`: the one-shot, cancellation, blocked, restart and digest tests.
- `src/ledger/job-ledger.ts`: `reserveAeepPrAttempt`, `isAeepPrAttemptPending`, `bindAeepPullRequest`.
- `src/gateway/aeep-pr-binding.ts`, `src/adapters/vcs/github-aeep-pr-observer.ts`: read-only reconciliation, and the author, head and repository acceptance rules (tested in `github-aeep-pr-observer.test.ts`).
- `src/vcs/git-workspace.ts`: `publishAeepCreateOnly`, the create-only ref push with an empty expected value.
- `docs/architecture/aeep-receipt-receiver.md`, `docs/architecture/aeep-pr-observer.md`: the existing boundary descriptions.
