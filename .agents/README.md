# .agents

Skills and hooks for coding agents (and people) working on this repo. Nothing here runs inside the gateway.

## Skills

Each skill is `skills/<name>/SKILL.md`: when to use it, steps, files, commands, pitfalls and how to verify.

- `add-model-adapter`, `add-decision-adapter`, `add-agent-runner`: put a new provider behind a port.
- `add-env-setting`: a new variable, through schema, `.env.example`, README, compose and Bicep.
- `write-adr`: record a decision in `docs/decisions/`.
- `triage-quarantined-branch`: handle a `quarantine/<ticket>` branch.
- `factory-setup`: set up and check the gateway with the `factory` command (`npm run factory -- doctor`).

## Hooks

Plain POSIX shell. Run each from the repo root.

| Script | What it does | Exit codes |
| --- | --- | --- |
| `hooks/pre-commit-check.sh` | `npx tsc --noEmit`, then `npx vitest run`. | 0 pass, 1 blocked |
| `hooks/secret-scan.sh` | Scans staged files for private keys, known token shapes, bearer tokens and long key assignments (a key name such as `token`, `apiKey`, npm's `_authToken` and `_auth`, or Yarn's `npmAuthToken` and `npmAuthIdent`, followed by `:` or `=` and a value of 20 or more characters). So an `.npmrc` line such as `//registry.npmjs.org/:_authToken=<value>` or a `.yarnrc.yml` line such as `npmAuthToken: <value>` or `npmAuthIdent: <base64 user:password>` (when the encoded value is 20 or more characters) is blocked, while a plain `registry=` line or one that reads `${NPM_TOKEN}` or `${NPM_AUTH_IDENT}` passes. An `npmAuthIdent` written as plain `user:password` rather than base64 is caught only when the part before the `:` is 20 or more characters, because `:` ends the value the scan measures. In source-code files (`.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`), an unquoted value that is a name or a dotted property path, such as `token: host.credentials.observer` or `password: process.env.DB_PASSWORD`, is code and passes, unless part of it looks random (16 or more letters and digits in a row with at least two digits). Quoted values are always checked, and in every other file (YAML, shell, `.properties`, `.npmrc`) an unquoted value is treated as the literal secret and checked too. Blocks staged `.env` files. Paths in `hooks/secret-allowlist.txt` are skipped (see below). | 0 clean, 1 blocked |
| `hooks/secret-scan.test.sh` | Runs `secret-scan.sh` on invented lines in a throwaway repo and checks which are blocked. CI does not run it; run it after changing the scan. | 0 pass, 1 a case failed |
| `hooks/vendor-name-check.sh` | Lists vendor names outside the globs in `hooks/vendor-allowlist.txt`. Informational. | 0, or 1 with `--strict` and any hit |
| `hooks/docs-sync-check.sh` | Warns when staged `src/` changed but no doc did. `--against <ref>` checks a branch instead. | 0, or 1 with `--strict` and a warning |

### The secret allowlist

`hooks/secret-allowlist.txt` lists files the scan skips, one repo-relative path per line; a line starting with `#` is a comment. Keep it short: an ordinary source file never goes on it. Change an invented value so it holds `test-` or `fake` instead, and the scan passes it.

- **Test fixtures.** Files that hold deliberate fake secrets in a shape the scan cannot tell from a real one, such as `src/ui/server.test.ts` and `scripts/standins.ts`.
- **The scan's own files.** `.agents/README.md`, `hooks/secret-scan.sh` and `hooks/secret-scan.test.sh` hold the scan's patterns and the invented lines its test feeds in, so the scan would otherwise block itself.
- **Redaction tests.** `src/hooks/redact.test.ts` and `src/risk/privacy.test.ts` need a bearer token (`Bearer` followed by 20 or more characters) that the redactor masks. The scan's bearer rule has no test-word exemption, so any value the redactor masks is also flagged. The values are invented.

CI runs the scan over every tracked file, not only staged ones, in the `build-and-test` job of `.github/workflows/ci.yml`. It copies the tracked files into a throwaway repository, stages them all, and runs `secret-scan.sh` there. So a pull request that adds a value the scan blocks fails CI, even when the commit skipped the hook.

The token patterns in `secret-scan.sh` copy `KEYWORD_SECRET_PATTERNS` from `src/adapters/decision/keyword.ts`. Keep them in step.

`vendor-name-check.sh` reports many hits today. That is expected: moving vendor names into `src/adapters/**` is not finished. Use `--strict` once the count is zero.

### Install as a git hook

```sh
npm run hooks:install
```

This sets `core.hooksPath` to `.agents/hooks/git`. The `pre-commit` there runs the secret scan and the type check plus tests (both block), then the vendor and docs checks (both only report). With no `.git` folder it prints a message and exits 0.

- Skip once: `git commit --no-verify`.
- Undo: `git config --unset core.hooksPath`.

### Claude Code example (unverified)

This was not run; the tool was not exercised here. A `.claude/settings.json` that calls the same scripts could look like this:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "sh .agents/hooks/secret-scan.sh" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "sh .agents/hooks/pre-commit-check.sh" }] }
    ]
  }
}
```

Other agent tools can call the same scripts from their own hook config.
