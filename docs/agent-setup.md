# Set the project up as a coding agent

This is the exact procedure an AI coding agent (or a person) follows to set this project up. It uses only the `factory` commands. Each step has a **Check** line that says what proves it worked.

Rules while you do it:

- Never write a secret into a file for the person, and never print one. Secrets live in the shell for the session, a secret store, or a private `.env` the person fills in. The tool names them; it never shows their values.
- Apply settings for this session only: the env file in your working folder, or a variable on the command line. Do not change global config.
- Every command takes `--json`, and exits `0` when all is well, `1` when it found problems, `2` when the command itself was typed wrong.
- Run from the repo root. Node 22 must be first on `PATH` (`node -v` prints `v22.x`).

## 1. Install and see the commands

```sh
npm ci
npm run factory -- help
```

**Check:** `help` exits 0 and lists `doctor`, `config show|check|schema|init|set|unset` and `demo`.

## 2. Prove the pipeline runs offline

```sh
npm run factory -- demo
```

This runs the same sample ticket as `npm run sample:ticket`: no network, no keys.

**Check:** exit 0, a line `result: branch_pushed`, and three `See the result:` commands. Run the first one; it prints the sample commit on `ai-factory/sample-1`.

## 3. Read the settings

```sh
npm run factory -- config schema --json
```

**Check:** exit 0. `data.settings` has one entry per setting with `name`, `type`, `default`, `description`, `secret` and `required`. Plan your values from this list, not from memory.

## 4. Write a starter env file (non-secret values only)

```sh
npm run factory -- config init --runner scripted --vcs none --set AGENT_RUNNER_SCRIPT_DIR=./data/attempts
```

The default file is `./.env`, the one settings file the factory reads (ADR 0122). Use `--file <path>` or `FACTORY_ENV_FILE` for another one. (Node itself takes `--env-file`, so the tool uses `--file`.) `config init` writes a comment line for each secret, naming it and saying how to set it; it never writes a secret's value.

**Which value wins.** The shell first, then `.env`. A name already in the shell is never replaced. A git-ignored `.env` may hold a secret you add yourself, if only you can read it (`chmod 600 .env`; `config check` warns otherwise). `factory config` itself never writes a secret. An old `factory.env` is no longer read: `config check` gives the Fix that moves it into `.env`.

**Check:** exit 0 and `wrote .../.env`. Running `config init` again exits 1 with `already exists`. Add `--force` only when you mean to replace the file.

## 5. Change one setting at a time

```sh
npm run factory -- config set LOG_LEVEL=warn
npm run factory -- config unset LOG_LEVEL
```

**Check:** `set LOG_LEVEL=warn in ...` and `removed LOG_LEVEL from ...`, both exit 0. A bad value exits 1 with a `Fix:` line. A secret key is always refused:

```sh
npm run factory -- config set WEBHOOK_SECRET=anything   # exit 1: "WEBHOOK_SECRET is a secret ..."
```

## 6. Set the secrets in the shell, for this session

`config check` prints the line for each missing secret. For the one required secret:

```sh
export WEBHOOK_SECRET="$(openssl rand -hex 32)"
```

For a secret that an outside service gives you, read it without echo:

```sh
read -rs VCS_TOKEN && export VCS_TOKEN
```

**Check:** `npm run factory -- config show` lists the secret as `set`, never its value.

## 7. Validate everything

```sh
npm run factory -- config check
```

This runs the gateway's own `loadConfig` over the env file plus the shell. Shell variables win over the file.

**Check:** exit 0 and `ok: loadConfig accepted all N settings`. Otherwise each problem prints `FAIL <reason>` and then `Fix: <command>`. Run the fix and check again.

## 8. Check the tools

```sh
npm run factory -- doctor
```

**Check:** exit 0, and every line starts with `ok`. If `PREPARE_COMMANDS` or `VERIFY_COMMANDS` start with a program that is not on PATH, the line for `prepare-commands` or `verify-commands` says which one. Each `FAIL` line is followed by a `Fix:` line.

## 9. Optional: the local page

A person can do steps 3 to 8 in a browser instead:

```sh
npm run build:ui
npm run factory -- ui          # prints a private link; Ctrl+C stops it
```

**Check:** the command prints a link like `http://127.0.0.1:4317/#t=...`. Give the whole link to the person. Do not log it or paste it elsewhere: it is the page's password for this run. The Monitor tab needs a running gateway and the SAME `EVENTS_READ_TOKEN` in the shell that starts the gateway and in the shell that starts the ui. Paste the line the page shows in both shells. It makes the value the first time, keeps it in `~/.config/ai-software-factory/events_read_token` (readable only by you), and reads it back every time after, so both shells get the same value. Running `openssl rand -hex 32` separately in each shell gives a different value in each and `401 invalid or missing read token`.

## 10. Optional: continue a quarantined ticket

When a ticket ended in quarantine and a person has fixed its `quarantine/<ticket>` branch:

```sh
npm run factory -- resume --ticket ./ticket.json
```

`ticket.json` holds `id`, `title`, `description` and `acceptanceCriteria`, and nothing else. **Check:** exit 0 and `outcome: pr_created` or `outcome: branch_pushed`. Exit 1 prints the reason and a Fix line. With the job ledger on, the result is recorded under the ticket id, which clears the ticket's "Waiting on you" item. A ticket id with characters a job key cannot hold (only letters, digits and `._:/-` are allowed, with no leading dash) is resumed but not recorded, and the command prints a note saying so; pass `--job <job key>` to record it. For a job that came in as a source event, add the `--job <job key>` shown on that item.

## 11. Hand off

Report what you ran and the exit codes. Paste `npm run factory -- config show --json` if someone needs the settings. It is safe to share, because secrets appear only as `set` or `not set`.

## When something goes wrong

| You see | Do this |
| --- | --- |
| exit 2 | You typed the command wrong. Run `npm run factory -- help`. |
| `node: ...: not found` with exit 9 | You passed `--env-file`; Node took it. Use `--file`. |
| `... can be read by other users on this machine, and it may hold secrets` | Run the printed `chmod 600 '<file>'` (the path is in single quotes, so it pastes as one argument). |
| `.../factory.env is no longer read` | Run the printed Fix: it appends `factory.env` to `.env`, makes `.env` private and removes `factory.env`. |
| `is not a setting the gateway reads; did you mean ...` | Use one of the names shown. |
