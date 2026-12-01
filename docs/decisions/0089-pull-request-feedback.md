# 0089. The factory reads a pull request and answers its failures

- **Status:** accepted
- **Date:** 2026-10-25

## Context

The factory ends at "pull request opened". If a check fails there, or a reviewer asks for changes, a person has to read the result and start a repair by hand.

## Decision

- `factory pr status --pr N` reads one GitHub pull request with `gh pr view --json state,reviewDecision,statusCheckRollup` and prints each check as passed, failed, pending or skipped, the review state, and one plain summary. It changes nothing.
- `factory pr fix --ticket FILE --pr N` reads the same data. Only when the pull request is open and a check failed, or a reviewer asked for changes, it starts a resume on the ticket's branch (`ai-factory/<ticket>`). The first agent run is one repair whose prompt is the summary. The usual verify, review and delivery check run after it, with a fresh attempt count. The result is pushed to the same branch, so the same pull request updates. No second pull request is opened.
- A merged or closed pull request, or one with nothing wrong, runs no agent.
- `N` must be a number or a `https://host/owner/repo/pull/N` link. Anything else is refused before `gh` runs, so it can not be read as an option.
- The prompt carries the factory's own summary (check names and counts), not raw CI logs, so build output and any secret in it never reach the agent.
- Only `VCS_PROVIDER=github` is supported. Azure Repos answers that it is not supported yet.
- The reader and the parser are a pure function plus a thin `gh` call (`src/vcs/pull-request-status.ts`), so another provider can add its own reader.

## Consequences

- It is a command, not a watcher. A person (or a schedule they own) decides when to run it.
- The agent sees which checks failed but not why. A later step may add the failed log, after redaction.
- Real `gh` output for a merged pull request and an open one with failing checks is stored, with names removed, in `src/vcs/__fixtures__/`.
