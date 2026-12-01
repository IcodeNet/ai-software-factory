---
name: factory-setup
description: Use when setting up, configuring or checking this project with the `factory` CLI, or when changing src/cli.
---

# Set up with the factory CLI

`factory` configures and checks the gateway. It never writes or prints a secret. It reads settings from `src/config/env.ts` through `loadConfig`, so it can never disagree with the gateway at startup. The full step-by-step is [docs/agent-setup.md](../../../docs/agent-setup.md).

## Steps

1. `npm run factory -- help`, to see the commands.
2. `npm run factory -- demo`. Check: `result: branch_pushed`.
3. `npm run factory -- config schema --json`, to see every setting.
4. `npm run factory -- config init --runner <id> --vcs <id> --set KEY=VALUE`. This writes `./.env` (the one settings file) with non-secret values only.
5. `npm run factory -- config set KEY=VALUE` or `config unset KEY`, one key at a time.
6. Export each secret in the shell, for the session. `config check` prints the line to use.
7. `npm run factory -- config check`, then `npm run factory -- doctor`. Both must exit 0.

## Files

- `src/cli/index.ts`: the entry point; it prints and sets the exit code.
- `src/cli/run.ts`: argument parsing (`node:util` `parseArgs`) and the command table.
- `src/cli/commands/*.ts`: one function per command. Each returns `{ command, exitCode, data, problems }` and does no printing, so a web UI can call it.
- `src/cli/settings.ts` and `settings-meta.ts`: the setting list, read from the schema, plus group, description and the secret flag.
- `src/cli/format.ts` and `output.ts`: text output. `output.ts` is the only file that writes to stdout.

## Pitfalls

- A new setting in `env.ts` makes `settings.test.ts` fail until it gets a row in `settings-meta.ts`. Mark it `secret: true` if it holds a key or token.
- Do not add a `--env-file` flag. Node 22 takes it even after the script name, and exits 9.
- Run commands with `npm run factory -- ...`. `npm run` changes into the package folder, so the CLI resolves paths against `INIT_CWD` (the folder you typed in).
- Every `Fix:` must be one line you can paste. Secret fixes never contain a value.
- Never read or print a key or token file. Name the variable or the path only.

## Verify

```sh
npx tsc --noEmit
npx vitest run src/cli
npx oxlint src
```
