# 0085. A delivery check runs before anything is pushed

- **Status:** accepted
- **Date:** 2026-10-25

## Context

Verify proves the change passes the project's own tests. A team often has one more rule that lives outside the repository's tests: a licence scan, a size limit, a company policy tool. Today the only place for it is `VERIFY_COMMANDS`, where a failure makes the agent try to "repair" a problem it did not cause, and uses up attempts.

## Decision

- `DELIVERY_CHECK_COMMANDS` is a list in the same `;` format as `VERIFY_COMMANDS`. It is empty by default, which means no check.
- The commands run once, in the worktree, after the change is committed and before the branch is pushed. They run in the same stripped environment as verify, so they get no gateway secrets.
- A failure does not call the agent again and does not use an attempt. The ticket goes to quarantine with the check output as the reason, the same way a failed prepare step does. Nothing is pushed and no pull request is opened.
- `DELIVERY_CHECK_TIMEOUT_MS` (default 300000) limits each command.
- A change with nothing to commit skips the check, because there is nothing to deliver.
- The Doctor lists the check commands and shows whether each program can be found, like the verify and prepare commands.

## Consequences

- The check sees exactly what would be pushed, so it can read the diff against the base branch.
- The check does not repair anything. A person fixes the cause on the quarantine branch and runs `factory resume`; the check runs again then.
- Output is trimmed to its head and tail, as for verify, and masked before it is logged or stored.
- Not covered: a check that needs secrets or network access to a service the gateway does not hold, and a check that runs after the pull request exists (that needs a hosted provider and is idea 11).
