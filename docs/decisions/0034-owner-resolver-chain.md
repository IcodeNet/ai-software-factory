# 0034. Owner resolvers chained first-answer-wins

- **Status:** accepted
- **Date:** 2026-10-22

## Context

A diagnosis should name who to ask. Repos record ownership in different ways: a CODEOWNERS file, commit history, or a team's own service list. `OwnerPort` returns suggestions only.

## Decision

Three resolvers in `src/owner/`, picked and ordered by `OWNER_RESOLVERS` (default `codeowners,git-blame`):

- `codeowners` parses the first CODEOWNERS file found (`.github/`, root, `docs/`) with the standard rules. Patterns are gitignore-style. A leading or middle slash anchors to the root. A trailing wildcard segment matches one level only. The last matching line wins, and a line with no owners clears ownership. `!` and `[...]` lines are reported and skipped.
- `git-blame` runs `git log` through the shared `runCommand` (an argument array, no shell). It ranks recent authors by their share of commits, capped below a CODEOWNERS answer.
- `static` reads a JSON map of path patterns and service names (`OWNER_STATIC_MAP`).

`resolveOwner` asks each in order; the first that returns any suggestion wins. A resolver that throws is logged and skipped. None answering gives `{ status: 'unknown', reason, tried }`. File names come from model output, so each is checked before it is matched or passed to git: repo-relative, no `..`, no leading `-`.

## Consequences

- One clear answer with evidence, not a merged guess.
- An earlier resolver hides a better later one. Order matters and is config.
- Recent authors are not owners; the lower confidence says so.

## Where it lives in code

- `src/owner/codeowners.ts`, `src/owner/resolvers.ts`
