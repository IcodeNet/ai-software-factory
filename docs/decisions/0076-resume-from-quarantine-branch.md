# 0076. Resume a quarantined ticket from its branch

- **Status:** accepted
- **Date:** 2026-10-24

## Context

A ticket that ends in quarantine leaves its work on a `quarantine/<ticket>` branch for a person. After the person fixes the branch, the only way to continue was to run the whole ticket again. That repeats triage, throws away the person's fix by resetting the work branch to the base, and spends a first agent run that the fix made unnecessary.

## Decision

- The quarantine branch is the saved state. The gateway already pushes it whenever a run is quarantined or blocked, so no new table, snapshot or ref is added.
- `factory resume --ticket FILE [--from BRANCH]` continues a ticket. `FILE` holds one JSON object: `id`, `title`, `description`, `acceptanceCriteria`, with no other field. `--from` defaults to `quarantine/<id in lower case>`. A branch name must use only letters, digits and `._/-`, must not start with a dash and must not contain `..`; anything else is refused with exit 2 before git is touched.
- A resumed run builds its worktree from that remote branch. It makes no triage call and no first agent run. The prepare step, verify, heal, review, change risk, the hooks and the pull request all run as for a new ticket. A resume can therefore never skip verification or review.
- Attempts start again at one, so the cap of three still applies to the resumed run.
- If the branch holds work that is already committed and nothing is uncommitted, the run still pushes the work branch and opens the pull request. Before this change, a clean tree meant "no changes", which was wrong for a resumed branch. A normal run still reports no changes in that case. A resumed branch identical to the base also reports no changes.
- A branch missing on the remote stops the run before any worktree exists. The command exits 1 and prints the `git ls-remote` line that checks it.
- The command starts `scripts/resume-ticket.ts` with the merged settings, the same way `factory demo` starts the sample script. The CLI module therefore never imports the gateway or its `.env` loader. The last line the script prints is the ticket outcome, and the command reads only that line.

## Consequences

- A resumed run does not write run events to the live stream, because it runs in the CLI process and not in the gateway. It does write the run's normal log lines. Sending resumed runs through the gateway is not built.
- The settings used for a resume are the ones read when the command runs, not the ones of the failed run.
- If the gateway is running at the same time, a resume of the same ticket could race with a new webhook for it. There is no lock. Resume when the ticket is not queued.
- The prepare commands run again, so they must be safe to run twice.
- The resumed run's worktree is removed when it ends, as for any run. The quarantine branch stays on the remote.
- Verified by a real run on a throwaway repository with a local remote (see Step 28e in `docs/build-this.md`). Not verified: a resume against a hosted remote with a pull request provider.
