# 0137. Protected paths read every path in the diff, and block when one cannot be read

- **Status:** accepted
- **Date:** 2026-12-16

## Context

The `protected-paths` hook (`beforePullRequest`, fail-closed) read changed files with the pattern `diff --git a/\S+ b/(\S+)`. That pattern fails open:

- A name with a space (`diff --git a/infra/my file.bicep b/infra/my file.bicep`) does not match, so the file is skipped.
- Git quotes names with non-ASCII or special characters (`"a/infra/caf\303\251.bicep"`, controlled by `core.quotePath`); those do not match either.
- Only the new (`b/`) side was read, so a rename out of a protected folder was missed.
- Repository config such as `diff.noprefix`, `diff.mnemonicPrefix`, `color.diff` or an external diff changes the header or the whole output, and nothing matched.
- The runner masks the diff before the hook sees it. A masked span (for example a private-key opening line with no end line) can swallow later file sections.

The agent writes the files, so it picks the names. A protected file with a space or a non-ASCII letter in its name escaped the check.

We considered asking git for `git diff --cached --name-only -z` instead of parsing. A hook only gets its read-only `HookContext`; it has no workspace and runs no commands, by design. Adding a workspace call would widen that contract and every caller and mock. The diff the hook sees is the one that is pushed (`diffAgainstBase`), so reading paths from it checks exactly what ships.

## Decision

1. **One parser, `parseDiffPaths` in `src/lib/diff-paths.ts`.** It reads every path in a `git diff`: the `diff --git` header, `rename from/to`, `copy from/to`, and `---`/`+++` lines (skipping `/dev/null`). It reads only the header part of each file section, never hunk lines. It undoes git's C-style quoting (octal escapes decoded as UTF-8, `\t`, `\n`, `\"`, `\\` and the other C escapes), keeps names with spaces whole (an unquoted header with spaces is split where both halves name the same path), drops the tab git adds after a `---`/`+++` name with a space, and accepts CRLF line endings.
2. **Both sides count.** The old and new path of a rename or copy, and the path of a delete, add, binary change or mode-only change, are all checked.
3. **Fail closed.** If any file section cannot be read (an unknown header line, a line after the header that git does not write there (only hunk lines `@@`, space, `+`, `-`, `\` and blank lines after a hunk; nothing after a `Binary files … differ` line; only binary-patch data after `GIT binary patch`), so a `diff --cc` section or a `* Unmerged path` note fails, prefixes other than `a/` and `b/`, a broken quoted name, an unquoted rename with spaces and no rename lines, text before the first section), the result is a failure and the hook blocks with the reason "could not read which files the diff changes, so it is treated as touching protected paths: …".
4. **Paths are read before masking.** The hook runner parses the raw diff and passes the result to hooks as `diffPaths` on the frozen `HookContext`. A path is a repository file name, not ticket text, and the block reason is still masked by the runner. A hook without `diffPaths` (a test) parses `diff` itself.
5. **Fixed diff output.** `diffAgainstBase` runs `git diff --cached --no-ext-diff --no-textconv --no-color --src-prefix=a/ --dst-prefix=b/`, so repository config cannot change the diff the checks read.
6. **The change-risk measure uses the same parser** (ADR 0073): a rename out of a protected folder marks a protected path, and a file section that cannot be read counts as touching one when protected paths are set.

## Consequences

- A protected file with a space, a quoted name, or a rename or delete out of a protected folder now blocks the pull request.
- A diff that is not plain `git diff` output now blocks instead of passing. Test fixtures must be real-looking diffs: a `diff --git` line followed straight by `+x` is no longer accepted; put an `@@` line before the hunk lines.
- Paths are compared by prefix, exactly: case is not folded and Unicode is not normalised. On a case-insensitive file system `Infra/main.bicep` does not match a protected `infra/`, and a name written in decomposed form (`e` plus a combining accent) does not match a prefix written with the composed letter. Write protected paths in the case and form the repository uses.
- The lesson text in `src/memory/reflector.ts` reads its file list with the same parser; a diff it cannot read gives a lesson with no file list.

## Where it lives in code

- `src/lib/diff-paths.ts`: `parseDiffPaths`, `unquoteGitPath`.
- `src/hooks/protected-paths.ts`: the hook.
- `src/hooks/runner.ts`, `src/ports/hook.ts`: `diffPaths` on the hook context.
- `src/vcs/git-workspace.ts`: `diffAgainstBase` output options.
- `src/change-risk/measure.ts`: protected-path flag.
- `src/memory/reflector.ts`: `changedFiles` for lesson text.
