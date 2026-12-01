# 0108. Push only what the review approved, and prove it landed

- **Status:** accepted
- **Date:** 2026-10-28

## Context

A gate that checks one thing and then acts on another has a time-of-check to time-of-use gap (the thing changes between the check and the action). The factory never merges, so its gap is between the review and the push. After the review approves a diff, the dispatch step runs the `beforePullRequest` hook, commits, and runs the delivery check commands (ADR 0085). Each of those can change files, and nothing compared the pushed change with the reviewed one. The push also trusted git's exit code alone, so a remote that moved the branch in the same moment would still count as delivered.

A second question was whether the factory ever skips a check because of a remembered pass. We read every place a check can be skipped.

## Decision

- When the review approves, the verify step keeps a SHA-256 hash of the exact diff it saw. Right before the push, dispatch diffs again and hashes it. If the hashes differ, the run stops with a final failure, `the change to push is not the change the review approved`, and the work goes to the quarantine branch. A new fault code, `REVIEWED_CHANGE_MOVED` (retry after a person), names it.
- `GitWorkspace.push` reads the local commit before the push and the remote branch after it (`git ls-remote`). If they differ, the push throws `push check failed: origin/<branch> is at X, not the pushed commit Y`. This covers the work branch and the quarantine branch alike.

## The skip audit

No check is skipped because of an earlier pass:

- Every attempt re-runs `VERIFY_COMMANDS` and the review on a fresh diff (`src/gateway/engine.ts`).
- A resumed ticket skips only the baseline check, because a quarantine branch is red on purpose (ADR 0094). Verify and review still run in full.
- Triage `skip` ends the ticket before any code is changed; nothing is pushed.
- CI (`.github/workflows/ci.yml`) has no path filters or skip conditions. It caches npm packages and Docker layers, never test results.

So no prove-before-skip rule was needed. If a skip is ever added, it must prove the tree is identical (same tree hash as a run that passed in full), and any gap must mean re-run.

## Trade-offs

- The hash covers the staged diff against the base branch, which is what the review reads. A change to the commit message alone does not count as a change.
- A delivery check that legitimately rewrites files (a formatter) now holds the ticket. Such a tool belongs in `VERIFY_COMMANDS`, before the review, so its output is reviewed.

## Proved by running it

- Unit tests in `src/workflows/ticket-to-pr.test.ts`: a file changed by the delivery check holds the ticket and pushes nothing to the work branch; an unchanged change is pushed. Mutation check: disabling the hash comparison fails a test.
- Real git test in `src/vcs/git-workspace.test.ts`: a `post-receive` hook on a bare remote moves the branch back to `main` right after the push, and `push` throws. Mutation check: disabling the read-back fails that test.
- A copy of `scripts/sample-ticket.ts` through the real `wire()`: with a delivery check that appends to `greet.js`, the ticket was quarantined with fault `REVIEWED_CHANGE_MOVED`; with a check that only reads, it ended `branch_pushed`.

## Not covered

- Not run against a hosted git provider.
