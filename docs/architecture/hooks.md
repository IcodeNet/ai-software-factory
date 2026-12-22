# Hooks

- **Status:** built (see the status line in each section)
- **Types:** `src/ports/hook.ts`

There are two kinds of hook. They are separate and must not be confused.

## 1. Pipeline hooks (inside the gateway)

Implementation status: built. `src/hooks/runner.ts` runs them; `ticket-to-pr` raises all seven points. One built-in hook ships: `protected-paths` (`createProtectedPathsHook`, fail-closed, `beforePullRequest`). None is on by default.

Built-in hooks are switched on by config, read in `src/gateway/personas-hooks.ts`:

- `HOOKS_ENABLED`: comma-separated built-in hook ids. Only `protected-paths` exists. An unknown id stops startup.
- `HOOK_PROTECTED_PATHS`: comma-separated paths the hook blocks a pull request on. The hook matches by path prefix, so only `dir/**` (read as the prefix `dir/`) or a plain path is accepted. Anything else, such as `**/*.pem`, stops startup rather than being half honoured. Turning the hook on with no paths also stops startup.
- **How the hook reads changed paths** ([ADR 0137](../decisions/0137-protected-paths-read-every-diff-path.md)): `src/lib/diff-paths.ts` (`parseDiffPaths`) reads every path in the diff from the `diff --git` header, the `rename from/to` and `copy from/to` lines and the `---`/`+++` lines (`/dev/null` is skipped), undoes git's quoting (octal escapes decoded as UTF-8, `\t`, `\n`, `\"`, `\\`), and keeps names with spaces whole. Both sides count, so a file renamed or copied out of a protected folder, or deleted from it, blocks as well as one added, changed, renamed in or changed only in mode. The runner reads the paths from the diff before masking and passes them as `diffPaths`, so a masked span cannot hide a file. If any file section cannot be read (an unknown header line, a line after the header that is not hunk or binary-patch data, other prefixes than `a/` and `b/`, a broken quoted name, text before the first section), the hook blocks with the reason "could not read which files the diff changes". `diffAgainstBase` asks git for fixed output (`--no-ext-diff --no-textconv --no-color --src-prefix=a/ --dst-prefix=b/`), so repository config cannot change what the hook reads. Prefixes match exactly: case is not folded and Unicode is not normalised.

With `HOOKS_ENABLED` blank, no hook runner is built and runs behave exactly as before.

A pipeline hook is a small check the gateway calls at a fixed point in a run. It can let the run go on, block it, or add a note. It can never change the run's data.

The seven hook points:

| Point | When | Example use |
| --- | --- | --- |
| `beforeTriage` | an event arrives | drop events from a paused service |
| `afterTriage` | routing is known | block high-tier work out of hours |
| `beforeAgentRun` | before any agent starts | check the prompt for leaked secrets |
| `afterVerify` | tests and build ran | require a coverage number |
| `beforeReview` | before the review gate | add a note about risky paths |
| `beforePullRequest` | before a PR opens | block PRs touching `infra/` |
| `afterOutcome` | the run ended | send a metric |

Rules:

- **`HookContext` is read-only and already redacted.** No tokens, no raw payload. The runner drops `raw`, masks emails, `key=value` secrets and token shapes in the title, body, diff and notes with the shared rules ([ADR 0021](../decisions/0021-run-events-and-live-stream.md), item 7), and freezes the context. The diff is never cut, and its `diff --git` header lines are kept whole, so a hook that checks changed paths sees every one. A title or body over 64 KB is cut.
- **`HookResult`** is `continue`, `block(reason)` or `annotate(note)`. Notes go into the PR body or the log. Hooks run in order; the first block wins and later hooks at that point are skipped.
- **Failure mode.** Each hook says `fail-open` (an error or timeout lets the run go on) or `fail-closed` (it blocks the run). Safety checks must be `fail-closed`. Every hook failure is logged. A result that is not a valid `HookResult` counts as a failure.
- **`timeoutMs`.** The gateway aborts a slow hook and then applies its failure mode. The runner stops waiting at the deadline even if the hook ignores its signal. Allowed range: 1 to 60,000 ms.
- **`afterOutcome` cannot block.** The run has ended, so a block there is logged and ignored.

## 2. Agent-side hooks (for coding agents working on this repo)

Implementation status: built. `.agents/hooks/` holds `secret-scan.sh` (with its cases in `secret-scan.test.sh`), `vendor-name-check.sh`, `docs-sync-check.sh`, `pre-commit-check.sh` and the git hooks; `npm run hooks:install` points git at them. It has not been run against a real hooks path here, because that changes git config for good.

These are not part of the gateway. They are the hook features of coding-agent CLIs (for example a pre-tool-use check in Claude Code) used by people and agents while they edit *this* repo. Examples: run `tsc` after an edit, refuse writes to `.env`. They live in each tool's own config, not in `src/`.

## Open questions

1. Are pipeline hooks loaded from code only, or also from a config file? Hook code lives in the repo; env settings only switch built-in hooks on. No hook code is loaded from outside.
2. Can a hook run as a separate process, for isolation?
3. Which agent-side hooks should the repo ship, and for which tools?
4. ~~Should `afterOutcome` hooks be allowed to block?~~ No; a block there is logged and ignored.
