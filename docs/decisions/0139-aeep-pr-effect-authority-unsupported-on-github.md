# 0139. GitHub cannot enforce AEEP pull-request authority in one mutation, so the effect stays blocked

- **Status:** proposed
- **Date:** 2026-12-20

## Context

AEEP is the controller that owns task leases for the factory. Issue #47 (follow-up to #35) asks one question: can the receiving side, where the pull request is created, check all of the following in the same mutation decision?

- **Repository.**
- **Base and head.** The branch the change merges into, and the branch that holds it.
- **Dispatch key.** A stable SHA-256 identity of one task and its original lease generation.
- **Payload digest.** A SHA-256 of the canonical work order.
- **Job id.** The factory ledger's id for the job.
- **Current fenced authority.** A fence is a lease generation number that AEEP can revoke. A stale holder must be refused.
- **Single use.** The effect can happen once.

`AeepPrEffectReceiver.createOnce` in `src/gateway/aeep-pr-creation.ts` has no implementation on purpose. Everything before it is local: the ledger one-shot marker (`reserveAeepPrAttempt`) and the preflight `permitsCreation` check. Both run before the remote call, so they cannot fence it ([aeep-receipt-receiver.md](../architecture/aeep-receipt-receiver.md), [aeep-pr-observer.md](../architecture/aeep-pr-observer.md)). A fence checked, then revoked, then used is the gap.

This record is an analysis. Nothing here was run against a live GitHub account: the issue forbids live credentials and spend. Every claim below comes from the cited GitHub or Git documentation (read 2026-12-20) or is marked **unverified**.

### What GitHub documents

| Mechanism | What the documentation says | What it does not say |
| --- | --- | --- |
| [Create a reference](https://docs.github.com/en/rest/git/refs) | Takes a full ref name and a commit SHA. The name must start with `refs` and have at least two slashes. Status codes: 201, 409, 422. | Nothing says the call fails when the ref exists. The 409 and 422 texts are "Conflict" and "Validation failed, or the endpoint has been spammed". No precondition field. |
| [Update a reference](https://docs.github.com/en/rest/git/refs) | `sha` and `force`. With `force` false it must be a fast-forward. | **No expected-old-SHA parameter.** The REST API has no compare-and-swap on a ref. |
| [Create a pull request](https://docs.github.com/en/rest/pulls/pulls) | `head` and `base` are branch names. Status codes: 201, 403, 422. Needs `Pull requests: write`. | No SHA for base or head. No idempotency key. Nothing about a second pull request for the same head and base. The [creating a pull request guide](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/creating-a-pull-request) only says pull requests need two different branches. |
| [Merge a pull request](https://docs.github.com/en/rest/pulls/pulls) | `sha` is "SHA that pull request head must match to allow merge"; 409 on mismatch. | This is a head check at merge. Nothing similar exists at creation, and there is no base check at all. |
| [Rulesets: available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) | "Restrict creations", "Restrict updates", "Restrict deletions" and "Block force pushes" apply to branches or tags by name pattern, for everyone except bypass actors. Required status checks gate changes to the targeted branch. | Nothing says a rule runs when a pull request is opened. No rule reads a dispatch key, digest, job id or fence. |
| [Creating rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository) | A GitHub App can be a bypass actor. Name patterns use fnmatch, so `aeep/**/*` is expressible. | Nothing about ordering against in-flight requests. |
| [About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) | Required checks "must pass before collaborators can merge". | Nothing says protections apply when a pull request is created. |
| [Installation access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) | A token expires after one hour. At creation it can be limited with `repositories` or `repository_ids` and `permissions`. | The lifetime cannot be set shorter. No per-ref or per-pull-request scope. |
| [Revoke an installation token](https://docs.github.com/en/rest/apps/installations) | "Revokes the installation token you're using to authenticate as an installation and access this endpoint." | Only the holder of the token revokes it. AEEP cannot revoke a token it does not hold. Since April 2026 new tokens use a stateless format (see the [REST description](https://github.com/github/rest-api-description)); how that affects revocation timing is **unverified**. |
| [Check runs](https://docs.github.com/en/rest/checks/runs) and [commit statuses](https://docs.github.com/en/rest/commits/statuses) | Attached to a commit SHA. Check runs are created by GitHub Apps only. | No conditional write or compare-and-swap. |
| [Git push `--force-with-lease=<ref>:<expect>`](https://git-scm.com/docs/git-push) and the [pack protocol](https://git-scm.com/docs/pack-protocol) | An empty `<expect>` means "the named ref must not already exist". The server validates that the ref still holds the old id when the update is applied. | This is the Git protocol, not a GitHub guarantee. GitHub's own page does not state it, and the repo's existing test uses a local bare remote only. **Unverified** for GitHub. |
| [Pre-receive hooks](https://docs.github.com/en/enterprise-server@latest/admin/enforcing-policies/enforcing-policy-with-pre-receive-hooks/about-pre-receive-hooks) | Scripts that run on the GitHub Enterprise Server appliance and reject a push by exit status. | The page does not offer them on GitHub.com. |

The exact request fields and status-code texts above are also in GitHub's published REST description, from which the reference pages are built.

### Why one mutation decision is impossible

1. Opening a pull request and creating a ref are two separate calls. GitHub documents no transaction across them.
2. The pull-request call has no field for the dispatch key, digest, job id or fence, and no precondition header.
3. The only receiving-side checks are on names (branch exists, ref name free) and on the credential (repository, permission, expiry).

## Decision

1. **Outcome: unsupported and blocked.** GitHub offers no supported mechanism that binds the seven items in one mutation decision. `AeepPrEffectReceiver` gets no GitHub implementation. No generic pull-request opener goes behind the port. A preflight query is never described as atomic.
2. **Verdicts per binding** (details in the next section): repository is enforced by the credential; the head branch name and the key-in-a-ref-name uniqueness are partly enforceable; base commit, digest, job id and the current fence are not enforceable by GitHub at all.
3. **What would close the gap** is a single-writer gateway: one service that holds the only GitHub write credential and is itself the receiving resource. It does not make GitHub atomic. It moves the decision to a place that can read the fence. Required properties:
   - It is the only holder of `Contents: write` and `Pull requests: write`. A ruleset limits creation, update and deletion of `aeep/**` branches to this App as the sole bypass actor. Everyone else, including agents, holds read-only credentials.
   - It binds repository, base, head, key, digest and job id in one local transaction in the existing ledger, and rejects a conflicting digest for a known key. This extends `reserveAeepPrAttempt`; no second ledger and no second scheduler.
   - It records "effect started" in that same transaction only if the fence is not revoked. Revocation is a write AEEP makes to the gateway, and AEEP treats revocation as done only after the gateway acknowledges it. The gateway ledger holds the revoked flag, so the check and the "started" mark cannot interleave with revocation. This needs one open choice (see open questions) about where the fence is read.
   - It mints a fresh installation token per effect, limited to one repository and the narrowest permissions, and revokes it itself straight after.
   - Any outcome other than a confirmed read-back stays `unresolved`. Reconciliation is read-only, as today. Retry is never automatic.
4. **What this still cannot do.** If revocation arrives while the GitHub call is in flight, the gateway cannot recall the call. The honest guarantee is: no new effect starts after revocation is acknowledged; at most one effect is in flight per key; an in-flight effect ends `unresolved` and is handled by the read-only observer and a human or authorised compensation (close the pull request, delete the head branch). That is detection and repair, not prevention.
5. **Not adopted for now.** A "head branch as fence" idea: pull-request creation needs the head branch to exist, so revoking by deleting the branch might make GitHub refuse the create. GitHub documents no ordering between a delete and a concurrent create. It stays **unverified** and needs an approved live experiment before anyone relies on it. Check runs and statuses can show fence state on the commit and can gate merge through required checks, but they do not gate creation and are stale as soon as the fence changes.
6. No code changes in this record. Implementation of the gateway is a later, separately reviewed increment.

## Verdict per binding

"Atomically" means GitHub itself rejects the effect, inside the same request, when the binding does not hold.

| Binding | Verdict | Why |
| --- | --- | --- |
| Repository | **Enforced, by the credential.** | The request path names one repository, and the installation token can be limited to listed repositories ([token docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)). This is scope, not a per-effect decision. |
| Head branch | **Partly.** | The `head` name is checked to exist. The commit it points to is not pinned at creation. A ruleset that restricts updates and force pushes on `aeep/**` can keep the head commit fixed, if the gateway is the only bypass actor. That relies on ruleset enforcement, which the docs do not tie to in-flight requests. |
| Base | **Not at all.** | `base` is a branch name. No expected base SHA exists. The base branch can move between the gateway's read and GitHub's create. The existing observer treats a moved base as `unresolved`. |
| Dispatch key | **Partly, unverified.** | A create-only ref named from the key would give name uniqueness, but the documentation does not say that creating an existing ref fails. It lists 409 and 422 without a reason. A live test must confirm it before any reliance. Even then it guards the ref name, not the pull-request effect. |
| Payload digest | **Not at all.** | No GitHub field takes or checks it. It could appear in a ref name or tag message, but GitHub validates neither. Digest conflict detection stays in the ledger. |
| Job id | **Not at all.** | Same as the digest. |
| Current fenced authority | **Not at all.** | GitHub cannot read AEEP's fence. Token expiry (one hour, not shortenable) and holder-only revocation are the only authority controls, and neither is a per-effect check. No reviewed mechanism lets AEEP revoke a token it does not hold. |
| Single-use effect | **Partly, unverified.** | A create-only marker ref can give single use for callers who go through it. The docs do not describe duplicate pull-request refusal for the same head and base, so that is not relied on. A closed pull request can in principle be followed by another one; the docs do not rule it out. Other write credentials bypass any marker. |

Result: no binding except repository is atomically enforced by GitHub, and the combination is not. Atomicity is claimed nowhere in the code or docs.

## Adversarial tests

These are the tests the issue requires. Each gets a "model" run offline against an in-process fake of the receiving side and the existing ledger. A fake encodes our assumptions about GitHub; it proves our code's behaviour, not GitHub's. A "live" run needs approved credentials and is out of scope for this increment.

| Test | Offline model test | Against real GitHub |
| --- | --- | --- |
| Fence revoked between check and effect | Gateway design: inject revocation after the final check and before the fake call. Assert that revocation acknowledged before "started" means no call, and that revocation during the call ends `unresolved` and flags compensation. **Cannot pass as "no effect"**: the in-flight case is documented, not prevented. The existing test `should refuse another attempt after authority is revoked after reservation` covers only the local check. | **Cannot pass.** GitHub offers no fence check. Blocked until the gateway exists, and even then only the "before started" half holds. |
| Concurrent duplicate calls | Two simultaneous attempts on one file-backed ledger: exactly one `reserved`, the other `uncertain`; the fake receives at most one call. Passes with the existing transaction. | Duplicate refusal by GitHub is unverified. The gateway's own transaction is the control. A live run would also confirm create-ref conflict behaviour. |
| Changed base or head | Head changed: the attempt hash includes both SHAs, so a different head returns `conflict` (covered). Base moved: the fake advances the base after the read; assert the result is `unresolved` and the observer refuses to bind. | **Cannot pass for base.** GitHub has no expected-base field. Head passes only with the ruleset in place; unverified. |
| Lost acknowledgement | The fake commits, then drops the response. Assert `unresolved`, no second call, and that a later read-only observation binds. Covered by the existing failed-request test. | Passes as policy. Observation, not resend, recovers it. |
| Restart | Reopen a file-backed ledger after a reservation. Assert the next attempt is `unresolved` and the fake gets no call. The current tests use an in-memory ledger, so a file-backed test is new. | Passes as policy, same as above. |
| Mismatched digest | Same key with a different digest: assert `denied` or `conflict` before any call. A direct test is new; the current tests cover a foreign job id only. | **Cannot pass at GitHub.** GitHub has no digest field. The ledger and gateway check it. |
| Expired authority | Authority returns false, or an expired lease: assert no token is minted and no call. Add: a token minted earlier is revoked by the gateway on denial. | Token expiry is one hour and holder-revoked only. An already-minted token stays valid until expiry or the gateway's own revoke. |

## Consequences

- The factory states plainly that GitHub-side atomic authority is unavailable, so no later change can quietly depend on it.
- The one-shot ledger, preflight authority and read-only observation remain the only controls. They reduce risk but do not make the effect safe against a revocation race.
- Pull-request creation by the factory stays disabled until either the gateway above is built and independently reviewed, or the owner accepts the in-flight window with compensation.
- A GitHub Enterprise Server deployment could use pre-receive hooks to check the fence on the ref push. That covers the push, not the pull-request call, and is not available on GitHub.com per the page read.
- A live experiment is needed for the unverified items. It needs owner-approved credentials and a scratch repository.

## Open questions

- Is the AEEP fence readable by the gateway in the same database transaction (the same PostgreSQL), or only through AEEP's API? The first makes the check and the "started" mark atomic without an acknowledgement protocol.
- Does the owner accept the in-flight window (detect and compensate) as the maximum guarantee, or is "no pull-request creation without an atomic fence" required?
- Does create-ref fail on an existing name, and with which status? Does the head-branch-as-fence idea hold under concurrent delete and create? Both need an approved live test.
- Do stateless installation tokens revoke immediately?
- Who applies the rulesets (an organisation owner), and on which repositories?

## Where it lives in code

- `src/gateway/aeep-pr-creation.ts`: `AeepPrEffectReceiver` (no implementation by design) and `AeepPrCreation`.
- `src/gateway/aeep-pr-creation.test.ts`: the existing one-shot and cancellation tests.
- `src/ledger/job-ledger.ts`: `reserveAeepPrAttempt`, `isAeepPrAttemptPending`, `bindAeepPullRequest`.
- `src/gateway/aeep-pr-binding.ts`, `src/adapters/vcs/github-aeep-pr-observer.ts`: read-only reconciliation.
- `src/vcs/git-workspace.ts`: `publishAeepCreateOnly`, the create-only ref push with an empty expected value.
- `docs/architecture/aeep-receipt-receiver.md`, `docs/architecture/aeep-pr-observer.md`: the existing boundary descriptions.
