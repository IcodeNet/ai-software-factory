# 0135. Improvement proposals against the factory definition (part 1)

- **Status:** accepted
- **Date:** 2026-12-15

## Context

Other software factory platforms open "self-improvement" pull requests against their own definition, each linked to the failed runs that motivated it. We had the parts but not the loop: the job ledger stores every failed or held run with a fault code in its result line (`held (AGENT_TIMED_OUT): …`, codes from `src/fault/taxonomy.ts`); the lesson store counts when a lesson's runs were held (`missed_count`, ADR 0117); `factory.json` is the reviewable definition (ADR 0126). The improver persona (ADR 0107) suggests code changes, not definition changes, and nothing read the failures as a whole.

## Decision

1. **One command, `npm run factory -- improve propose [--days N]`** (`--open-pr` is added by the second change, item 5). It reads, for the last N days (default 30, at most 365), the failed and held jobs from the job ledger and the lessons whose runs were held more often than helped, from the gateway's SQLite file (`SQLITE_DB_PATH`, resolved from the package folder as the gateway does). The file is opened read-only, so the report never adds a table or a column. SQLite makes `-wal` and `-shm` side files next to a WAL database it opens, even read-only. While the gateway runs they exist already, and the report reads the file in place. When the file is in WAL mode (byte 18 of its header is 2) and there is no `-wal` file (the gateway is stopped), the report reads a temporary copy instead, so no new file appears next to the gateway's database and none is left owned by another user. A database in DELETE mode never gets those files, so it is read in place. If the copy fails, its temporary folder is removed. A file that is not a SQLite database (wrong header, or SQLite refuses it) gives one Problem line naming the file, with a Fix that sets `SQLITE_DB_PATH`, instead of an unexpected error. Copying is cheap at this size and avoids asking people to run the command as the gateway's user.
2. **Deterministic grouping, no model.** Each run's cause is the fault code its result line names (only a code in the taxonomy's list is trusted), otherwise the taxonomy's reading of the stored error. A cause is "repeated" when it hit at least 3 different tickets (`MIN_REPEATS`). The fault code already is the grouping a model would have to invent, it is the same on every run, it costs nothing, and it needs no untrusted text in a prompt. A model is worth adding only for causes the taxonomy calls `UNCLASSIFIED` (part 2).
3. **Changes come from a rule table, and most causes have no rule.** A rule exists only where the definition has one safe, bounded change for the cause. Part 1 has one: `AGENT_TIMED_OUT` doubles `agents.timeoutMs` (from the definition, or the 15-minute default `DEFAULT_AGENT_TIMEOUT_MS` in `env.ts`), never above 4 hours. The shell and `.env` win over the definition (ADR 0126), so when either sets `AGENT_TIMEOUT_MS` the report names that value and says to change it there, and proposes no change to `factory.json`, which would do nothing. Every other repeated cause (a failing check, the spending limit, a risky change, a hook) is listed with the fault's fixed advice and no change, because each needs a person's judgement. Lessons are not in the definition, so the report lists them by id and counts only.
4. **A report first.** The command prints the report (or one JSON object with `--json`) and changes nothing. Item 5 is the only path that writes, and only when asked.
5. **Second change: `--open-pr` opens one pull request and never merges.** It needs a definition file (`FACTORY_DEFINITION`, or `./factory.json`) checked in to a git repository, and `VCS_PROVIDER` set to a code host. The file's real path must be inside that repository, and the repository named by the path as written (the nearest `.git` above it, not through a link) must be the one git finds; so a link that leads into another repository is refused. The branch is named from a hash of the changes (`factory-improve/<hash>`), so the same proposal always has the same branch. In order:
   - It asks the code host for an open pull request from that branch (`gh pr list --head`, or `az repos pr list --source-branch` for Azure Repos; `createOpenPullRequestFinder` in `src/vcs/pull-request.ts`, next to the opener). If one is open, it reports "already proposed" with its link (Azure Repos gives an id, shown as "pull request 42") and touches nothing.
   - If the branch is on the remote with no open pull request (for example a closed proposal), it refuses. It never force-pushes, because a reviewer may have pushed commits to that branch. The Fix line is the exact command that deletes it, such as `git -C '<repository>' push origin --delete factory-improve/<hash>` with the real hash, after a person checks the branch holds nothing worth keeping.
   - It makes a worktree from the base branch, applies the changes to the base branch's copy of the file, checks the result against the definition schema, refuses if any other file changed, commits, pushes with a plain push, and opens the pull request through the existing `createPullRequestOpener`.
   - The worktree and the local branch are always removed, also when a step fails partway. There is no merge call in the code path.
   - The commit uses `git commit --no-verify`, as every factory commit does (`GitWorkspace.commitAll`), so the target repository's local git hooks do not run. The checks that count are the repository's CI on the pull request and a person's review.
6. **Untrusted text stays out (ADR 0127).** No text from a run is given to an agent in part 1. The evidence lines, and the pull request body of item 5, hold only factory-made values: fault codes with the taxonomy's fixed sentence, job ids, ticket ids in their branch-safe form (`ticketSlug`: `ACME-42` stays `acme-42`, `jira:SHOP-1` becomes `jira-shop-1-14f1682a`), times and kept branch names matched by a strict pattern. Reason lines can quote check output or ticket text, so they are never copied into evidence or a pull request; a person reads them on the Dashboard. When part 2 gives run text to a model, it must wrap it with `untrustedBlock` under a new source label.

## Consequences

- A person can see in one report which failures repeat and what the factory would change, and open the change as a reviewable pull request.
- With only one rule, most reports give advice rather than a change. That is deliberate: a wrong automatic change to the definition is worse than none.
- A ticket that failed twice counts once, so a single stubborn ticket cannot drive a change.
- Evidence links are job ids and branch names, not web links, because the factory does not know the code host's web address for a branch without vendor-specific code.

## Not covered (part 2)

- Running it on a timer, or from the gateway after a run is held.
- A model for `UNCLASSIFIED` causes, and changes to personas or workflows.
- Linking the pull request back from the runs (a comment on the quarantine branch or ticket).

## Proved by running it

- `src/improve/propose.test.ts`: grouping, the 3-ticket threshold, the cap, advice-only causes, a made-up code in a result line ignored.
- `src/improve/evidence.test.ts` on real SQLite files: rows in the window, retired lessons, a missing file not created, no table added to an empty file, no `-wal` or `-shm` file left next to a stopped WAL database (reading in place fails this test); a DELETE-mode database read in place; a file that is not a database refused with `EvidenceFileError`; the temporary folder removed when the copy fails.
- `propose.test.ts` and `improve.test.ts`: `AGENT_TIMEOUT_MS` set in the shell or `.env` gives advice naming its value and no change; a blank line does not count.
- `src/improve/open-pr.test.ts` with a fake code host: only the field changes; an open pull request for the branch gives "already proposed" and no branch is made or pushed; a leftover remote branch is refused before anything is made; another changed file and an invalid base copy are refused before any push; the worktree and local branch are removed even when making the worktree fails.
- `src/vcs/pull-request.test.ts`: the open pull request lookup's command line, and no result when the host lists none.
- `src/cli/commands/improve.test.ts`: the report text, an invalid `factory.json`, a bad `--days`; `--open-pr` through the fake, `VCS_PROVIDER=none` refused, nothing opened when nothing repeats, a pull request body that does not quote the run's reason, "already proposed" through the command, and a definition reached through a link into another folder or another repository refused; an Azure Repos id shown as "pull request 42"; the leftover-branch Fix naming the real branch; a non-database `SQLITE_DB_PATH` as a plain Problem.
- A run of `npm run factory -- improve propose` against a seeded SQLite file printed the report with the proposed change and listed a single held ticket (whose reason held an instruction) as rare, without its text.
- `--open-pr` with real git against a local bare repository and a stand-in `gh` on `PATH`: the branch `factory-improve/<hash>` reached the remote holding only the changed `factory.json` (`timeoutMs` 1800000), the stand-in received the title and body, and the worktree and local branch were removed. With a stand-in `gh` that lists the open pull request and refuses a second one, a second run reported "already proposed" and pushed nothing; after the pull request was closed, a third run refused the leftover branch; after the branch was deleted on the remote, a fourth run opened a new pull request. A `FACTORY_DEFINITION` reached through a link into a second repository was refused. Not run against a real code host, and the Azure Repos lookup was not run at all.

## Where it lives in code

- `src/improve/evidence.ts`: `readEvidence`, the read-only SQLite reader.
- `src/improve/propose.ts`: `groupFailures`, `buildProposal` and the rule table.
- `src/improve/open-pr.ts`: `openProposalPr`, `gitProposalVcs`.
- `src/vcs/pull-request.ts`: `createOpenPullRequestFinder`.
- `src/cli/commands/improve.ts`: the command, its report and the pull request body.
- `src/fault/taxonomy.ts`: `faultForCode`.
