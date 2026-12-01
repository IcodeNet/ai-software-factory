# 0070. A setup CLI over the config schema

- **Status:** accepted
- **Date:** 2026-10-23

## Context

Setting the project up meant copying `.env.example`, editing it by hand and running the doctor. A person or a coding agent could not ask which settings exist or which are secret. It could not check a file before startup, either. Hand edits also put secrets in files. A later local web UI needs the same operations, so they must live in functions it can call, not in printed text.

## Decision

- Add `factory`, run as `npm run factory -- <command>`, with a `bin` entry for the built file. The commands are `doctor`, `config show|check|schema|init|set|unset`, `demo`, `ui` and `help`. `ui` is described in [ADR 0071](0071-local-setup-ui.md).
- Each command is a function in `src/cli/commands/` that returns `{ command, exitCode, data, problems }` and prints nothing. `src/cli/format.ts` turns a result into text, and `src/cli/output.ts` is the only file that writes to stdout. `--json` prints the result object.
- Exit codes are 0 for ok, 1 for problems found, and 2 for bad usage. Every problem carries one pasteable `Fix:` line.
- The setting list is read from the schema, not copied. The keys come from watching which variables `loadConfig` reads. Defaults come from parsing an empty env. Allowed values come from the schema's own error. `config check` calls `loadConfig` itself.
- `env.ts` has no group, description or secret flag. These live in `src/cli/settings-meta.ts`, and a test fails when that table and the schema drift apart.
- Secrets are never written or shown. `config set`, `unset` and `init` refuse any key marked secret, or any key whose name ends in `_API_KEY`, `_TOKEN`, `_SECRET` or `_SECRETS`. They print the shell line that sets the secret for the session. `config show` prints `set` or `not set`.
- The env file defaulted to `./factory.env` (now `./.env`, ADR 0122), with `--file` or `FACTORY_ENV_FILE` to override. Shell variables win over the file. Writes are atomic (a temp file, then rename) with mode 600.
- `demo` runs `scripts/sample-ticket.ts` through `runCommand` (execFile, no shell).
- No new dependencies: `node:util` `parseArgs` and the `dotenv` parser the gateway already uses.

## Consequences

- An agent can set the project up with commands only (see `docs/agent-setup.md`), and a UI can call the same functions.
- A new setting needs a row in `settings-meta.ts`, or the test suite fails.
- Reading keys by watching `loadConfig` depends on zod reading every key. If the schema changes in a way that breaks this, the drift test catches it.
- `--env-file` cannot be used as a flag name, because Node 22 takes it first.
- The gateway still reads `.env` through `dotenv/config`. Pointing it at `factory.env` with `DOTENV_CONFIG_PATH=factory.env` should work, because dotenv reads that variable; this is **unverified**. This ADR does not change the gateway.
- `demo` needs the dev dependencies (`tsx`), so it works in a checkout, not in the runtime image.

## Where it lives in code

- `src/cli/index.ts`, `src/cli/run.ts`, `src/cli/commands/*.ts`
- `src/cli/settings.ts`, `src/cli/settings-meta.ts`, `src/cli/env-file.ts`, `src/cli/fixes.ts`, `src/cli/format.ts`, `src/cli/output.ts`
- `package.json` (`bin.factory`, `scripts.factory`)
- `docs/agent-setup.md`, `.agents/skills/factory-setup/SKILL.md`
