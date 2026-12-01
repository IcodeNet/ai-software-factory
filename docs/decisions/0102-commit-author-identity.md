# 0102. Commit author identity is a setting

- **Status:** accepted
- **Date:** 2026-10-28

## Context

Every commit the factory made was signed `AI Software Factory <factory@users.noreply.local>`, written as a literal in `src/vcs/git-workspace.ts`. A company could not make the commits show its own bot account, so the code host never linked them to a real user. The pull request was already attributed to the account behind `VCS_TOKEN` (or the `gh`/`az` login); only the git commit identity was fixed.

## Decision

- Two settings, `COMMIT_AUTHOR_NAME` and `COMMIT_AUTHOR_EMAIL`, in `src/config/env.ts`, with the old values as defaults, so a deployment that sets nothing makes the same commits as before.
- The names are not `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL`. Git reads those names from the environment itself, so a factory setting with that name would also change every other git call in the same shell, and the factory's own setting would be shadowed by a value meant for a person.
- `GitWorkspace` takes an optional `author` and passes it as `-c user.name=` and `-c user.email=` on the commit only. Author and committer are both set by that.
- Validation: the name is plain text with no control characters and no `<` or `>` (they would break the `Name <email>` line git writes); the email must look like `name@host` with no spaces or angle brackets. A value is a single argument to git, never shell text, so it cannot become an option.

## Proved by running it

- `src/vcs/git-workspace.test.ts`, against a real git repo: with no author the last commit reads `AI Software Factory <factory@users.noreply.local>`; with an author both author and committer read the given identity. Removing the setting from `commitAll` makes the second test fail (mutation check).
- `src/config/env.test.ts`: defaults, a custom identity, and refusal of an empty name, a name with `<…>`, a name with a newline, and four bad emails.
- `factory config set COMMIT_AUTHOR_EMAIL=--evil` is refused with a Fix line; good values are written to the env file.
- A copy of `scripts/sample-ticket.ts` with the two settings set ran the whole pipeline through `wire()` and pushed a commit signed `Probe Bot <probe@example.test>`. The unchanged `npm run sample:ticket` still runs with the default identity.

## Not covered

- Commit signing (GPG or SSH signatures) is not configured; the commits are unsigned as before.
- Not run against a real code host, so whether GitHub or Azure DevOps links the email to an account was not seen.
