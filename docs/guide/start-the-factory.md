# Start the factory: install, run, set up and check

This page shows how to install the factory, start it, and use the setup page and the checking commands.

## What it is for

The factory has two programs. The gateway (the server that receives tickets) does the work. The local console (a web page on your own computer) helps you set it up and watch it. This page covers the first run: install, start, fill in the settings, and check that everything is ready.

## How to turn it on

It is always on. There is no switch. Follow these steps once.

1. Use Node 22.12 or newer, but not Node 23. The file `.nvmrc` holds the version, and `package.json` sets the range. Run `nvm use`, or put Node 22 first on your `PATH`. On an older Node the factory prints one line saying which Node it needs and stops.
2. Install the packages: `npm ci`.
3. Make a settings file by copying the example: `cp .env.example .env`.
4. Set the one required secret, `WEBHOOK_SECRET` (at least 16 characters). The factory never writes a secret to a file for you. Put it in your shell: `export WEBHOOK_SECRET="$(openssl rand -hex 32)"`. This lasts for that shell only. Or add a `WEBHOOK_SECRET=` line to `.env` yourself.
5. Build the gateway: `npm run build`.
6. Start the gateway: `npm start`. It reads `.env`, the one settings file. A value already in your shell wins over the file.
7. Check that it answers: `curl localhost:3000/healthz`. It replies `{"status":"ok"}`. Port `3000` is the default `PORT`.
8. Optional: open the local console with `npm run ui` (see below).

## What happens, step by step

1. **`npm start`** runs `node dist/gateway/index.js`. If the settings are wrong, it prints the problems and stops with exit code 1. If it can start, it logs `gateway listening` with the port.
2. **`npm run ui`** builds the page files (`npm run build:ui`) and then runs `factory ui`. You can also run `npm run factory -- ui --port 4400` to pick another port. The default port is `4317`.
3. **The console prints a link.** The text says: "Open this link in your browser (valid until you stop this command, on this machine only)". The link ends in `#t=` and a long code. That code is the private key to the page. Anyone with the link can use the page, so do not share it.
4. **The console only listens on your own computer** (`127.0.0.1`). The shell variable named GATEWAY_URL (it is not a factory setting, so you set it with `export`) says where the gateway is. It defaults to `http://127.0.0.1:3000`. It must point at this machine, or the command refuses to start. When the command starts, it prints a `gateway:` line with that address, and the sidebar shows it too; both leave out any user name, password, query (`?…`) and fragment (`#…`) written into it. GATEWAY_URL may hold a path prefix (`http://127.0.0.1:3000/factory`); the console sends each request under it. It never sends a user name, password, query or fragment written into the address to the gateway.
5. **If the page files are missing**, the command stops and says to run `npm run build:ui`. A plain `npm run build` wipes them.
6. **Setup screen.** The first screen is Setup. It is a wizard (a set of steps, one question per screen) with these steps: Tickets, Repository, Checks, Agent, Models, Pull requests, Scans, and Final check. The Tickets and Agent steps are required. The others can be skipped. Every answer is saved at once to the settings file (`.env` by default). Press **All settings** for the full table.
7. **Secrets are never typed into the page.** A secret row shows **How to set**. It gives you a shell line to run, and you then start the console again from that shell.
8. **Final check.** The last step has a **Run the final check** button. It lists each problem with a Fix. With no problems it says "Everything is ready. The factory can start."
9. **Doctor screen.** Doctor checks the tools your settings need, one row per check (for example `git`, `sqlite-fts5`, `repository`, and the agent runner). It shows a pass or fail for each, with a Fix for a failure. **Re-run** runs it again.
10. **Start the gateway from the page.** The Dashboard has a Services panel with **Start**, **Stop**, **Restart** and **Show log** buttons for the gateway. A gateway that you started outside the page shows as "Running (started outside this page)".

The same checks exist as commands. Each one starts with `npm run factory --`:

| Command | What it does |
|---|---|
| `doctor` | Runs the same checks as the Doctor screen. Exit code 1 means a required check failed. |
| `config check` | Checks the settings the gateway would see, with the shell on top of the file. Each problem has a Fix line. |
| `config show` | Lists every setting with its value, where the value came from (`shell`, `file`, `definition` for the factory definition named by `FACTORY_DEFINITION`, or `default`), and whether it is required. A secret only shows `set` or `not set`. User names, passwords, queries and fragments of addresses show as `***` here, in what `config set` prints, and on the console's Setup page; [How setting values are shown](settings-masking.md) gives the rules and says what is not hidden. Saving a shown value back unchanged writes nothing when the shown value holds `***` (a value with nothing hidden is written as usual), and a changed value that still holds `***` is refused only when the current value has hidden parts. If `HOOKS_ENABLED` lists a hook the factory does not know (for example `HOOKS_ENABLED=other`), a `NOTE` line names the unknown hooks and the known ones, and its Fix line keeps only the known hooks: `unset HOOKS_ENABLED` or `export HOOKS_ENABLED=…` in the shell, or `config set` / `config unset` for the settings file. Hook names must match exactly, capital letters included, so `PROTECTED-PATHS` counts as unknown; the note says it is written `protected-paths`, and the Fix line sets that name (for example `export HOOKS_ENABLED=protected-paths`). The gateway refuses to start until it is fixed. With `--json`, that row also gets `unknown` and `allowed` lists. |
| `config set KEY=VALUE` | Saves one non-secret setting into the settings file. It refuses a secret or a bad value. It reads the file the way the gateway does: when the file has two lines for one setting (`KEY=value` or `KEY: value`), it changes the last one, which is the one the gateway reads, and a line inside another setting's quoted value that runs over several lines is left alone. The comment lines and blank lines around the setting stay as they are. A file with tens of thousands of blank lines after its last setting and a comment is slow to read (about 5 seconds for 40,000 such lines, for `config show`, `config set` and the gateway alike), because the library that reads the file takes time that grows with the square of that run; delete the extra blank lines to make it quick again. |
| `config unset KEY` | Removes one non-secret setting from the settings file. |
| `config init` | Writes a starter settings file. If the file exists it refuses, unless you add `--force`, which keeps the old file as `<file>.bak`. |
| `help` | Lists all commands. |

The settings file is `.env` in your folder. Keep it private (`chmod 600 .env`), because it may hold secrets; `config check` warns when other users can read it. An old `factory.env` is no longer read, and `config check` gives the Fix that moves it into `.env`. Add `--file PATH` to use another file. A Fix line that names a file or folder puts its path in single quotes, so a path with a space, a quote or `$` in it pastes as one argument and runs nothing. You can also set the shell variable `FACTORY_ENV_FILE`. Exit codes are 0 for ok, 1 for problems found, and 2 for bad usage.

## Where you see the result

- The console's sidebar shows "Gateway" with `running`, `unhealthy` or `down`.
- The Setup screen shows each step as done, to do, or optional.
- The Doctor screen shows a table of checks.
- On the command line, `doctor` prints one line per check, starting `ok` or `FAIL`. `config check` prints `ok: loadConfig accepted all` and a count when the settings are fine, or `FAIL` lines with a `Fix:` line under each.

## How to turn it off

1. Stop the console: press Ctrl+C in the shell that runs it. A gateway that you started from the console stops with it.
2. Stop the gateway: press Ctrl+C in the shell that runs `npm start`. It finishes the ticket in progress, up to `SHUTDOWN_TIMEOUT_MS`, and then exits.
3. If a stuck process holds a port, `npm run ui:stop` force-kills whatever listens on port `4317` (the console) and on the gateway port (the `PORT` in your shell, or `3000`). Use it only as a last step, because it ends the process at once.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `WEBHOOK_SECRET` | none, required | The key that signs tickets. At least 16 characters. Shell or `.env` only. |
| `PORT` | `3000` | The port the gateway listens on. |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | How long the gateway waits for the running ticket when it stops. |
| `AGENT_RUNNER` | `codex` | The coding agent the Agent step picks. |
| `REPO_PATH` | the factory's own folder | The repository the factory works in. |
| `REPO_URL` | not set | An address to clone the repository from when `REPO_PATH` is missing. |

Technical record: [ADR 0070](../decisions/0070-setup-cli.md), [ADR 0071](../decisions/0071-local-setup-ui.md), [ADR 0081](../decisions/0081-ui-shell-tokens-and-config-page.md), [ADR 0093](../decisions/0093-start-services-from-the-ui.md), [ADR 0091](../decisions/0091-default-repository-is-the-factory-itself.md).
