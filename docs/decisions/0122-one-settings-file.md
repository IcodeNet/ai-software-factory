# 0122. One settings file: `.env`

- **Status:** accepted
- **Date:** 2026-10-30

## Context

The factory read two settings files. `factory config set`, `config init` and the Setup screen wrote `factory.env`. The gateway read `factory.env` and then `.env`. Most people kept their settings and secrets in `.env`, so a person had two files, and a value in one could hide a value in the other. A stray one-line `factory.env` once stopped the gateway (ADR 0121). The rule that the env file holds no secrets (ADR 0070) also did not match what people did: a git-ignored `.env` holding secrets.

## Decision

1. There is one settings file, `.env` in the folder you run from. The CLI, the Setup screen and the gateway read and write only that file. `--file` and `FACTORY_ENV_FILE` still pick another file, and the shell still wins over the file.
2. `factory.env` is no longer read. If one is left beside the settings file, the gateway logs "factory.env is no longer read" at startup, and `config check` and `doctor` report it. The Fix appends it to `.env`, makes `.env` private and removes it. Appending keeps the old order, because `factory.env` used to win and the last line for a name wins.
3. Secrets may live in `.env`. It is git-ignored and never copied into the image. The factory itself still never writes, prints or shows a secret: `config set`, `unset` and `init` still refuse secret keys. Instead of flagging secrets, `config check` and `doctor` report a settings file that group or other users can read, with the Fix `chmod 600 <file>`.
4. `GATEWAY_URL` in the settings file is accepted by `config check`, because `factory ui` reads it from there.

## Consequences

- One file to look at. The value `config show` prints is the value the gateway uses.
- Settings written to `factory.env` by older versions are ignored until the person runs the Fix. The warning names the file and the Fix, so nothing is lost silently.
- This replaces the "never holds a secret" part of ADR 0070 and the `factory.env` default there. ADR 0070 is kept as the record of the CLI design.

## Proved by running it

- A copy of a real `.env` and `factory.env` in a scratch folder, a clean shell (`env -i`): the built gateway answered `/healthz` ok and logged the warning with the Fix. `config check` listed the readable `.env` and the left-over `factory.env`. Running the Fix line in a clean shell moved the line into `.env`, set mode 600 and removed `factory.env`; `config check` then exited 0.
- Mutation checks: turning off the permission check failed 2 tests, turning off the left-over check failed 3, and making the loader read `factory.env` again failed 1.

## Where it lives in code

- `src/cli/env-file.ts` (`DEFAULT_ENV_FILE`, `settingsEnv`, `retiredEnvFile`, `readableByOthers`)
- `src/lib/load-env.ts`, `src/gateway/index.ts` (startup warning)
- `src/cli/commands/config-check.ts` (`placeProblems`), `src/cli/commands/doctor.ts`
