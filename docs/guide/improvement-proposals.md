# Improvement proposals: the factory suggests changes to its own definition

When the same kind of failure keeps happening, the factory says so, shows you the runs, and proposes a change to its definition file (`factory.json`).

## What it is for

Every failed or held run is stored with a fault code: a short name for why it stopped, such as AGENT_TIMED_OUT (the coding agent ran out of time). One failure says little. The same cause on three or more tickets says the factory's setup may be wrong. This command finds those repeats and proposes a fix you can review, with the runs that led to it as evidence. It never changes anything on its own.

## How to turn it on

1. Run the gateway with the job ledger on (it is on by default; the setting is `JOB_LEDGER_ENABLED`), so failed runs are stored.
2. Read the report. Nothing is changed:

   ```sh
   npm run factory -- improve propose
   ```

   Add `--days 7` to read only the last week (default 30 days, at most 365), or `--json` for one JSON object.
3. To compare against your own definition, set `FACTORY_DEFINITION` to it, or run the command in the folder that holds `factory.json`.

## What happens, step by step

1. The command opens the gateway's database file (`SQLITE_DB_PATH`) read-only and reads the failed and held runs from the window, and the lessons whose runs were held more often than they helped. When the gateway is stopped it reads a temporary copy, so the only files SQLite may add next to the database (`-wal` and `-shm`) are ones the running gateway has anyway.
2. It puts each run under its fault code and counts different tickets, so a ticket that failed twice counts once.
3. A cause on 3 or more tickets is "repeated". For each one the report shows what the code means and every run behind it: the job id, the ticket, when, and the branch where the work was kept.
4. Where the definition has one safe change for the cause, the report proposes it. Today there is one: when agents keep running out of time, the agent time limit (`agents.timeoutMs` in `factory.json`) is doubled, up to 4 hours. If your shell or `.env` sets `AGENT_TIMEOUT_MS`, that value wins over `factory.json`, so the report shows it and tells you to change it there instead. Every other cause, such as failing checks or the spending limit, gets advice only, because a person must decide.
5. You apply a change you agree with by editing `factory.json` through a pull request, and check it with `npm run factory -- definition validate`. Opening that pull request for you is the next step of this feature.

## Where you see the result

- In the terminal: the report. Evidence lines hold only values the factory made itself (fault codes, job ids, ticket ids in branch-safe form, branch names). A branch-safe ticket id is lower case with odd characters replaced: `ACME-42` shows as `acme-42`, and `jira:SHOP-1` as `jira-shop-1-14f1682a`, where the last part is a short code that keeps two similar ids apart., never the run's own reason text, which can quote a ticket.
- A job id matches a row on the console's Dashboard.

## How to turn it off

1. It only runs when you type the command, and it changes nothing. There is nothing to turn off.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `FACTORY_DEFINITION` | (blank) | The definition file to compare against; without it, `./factory.json` is used when it exists. |
| `AGENT_TIMEOUT_MS` | `900000` (15 minutes) | The agent time limit. When the shell or `.env` sets it, the report advises changing it there. |
| `SQLITE_DB_PATH` | `./data/factory-memory.db` | Where the runs and lessons are read from. |

Technical record: ADR 0135, linked as [`../decisions/0135-improvement-proposals-against-the-definition.md`](../decisions/0135-improvement-proposals-against-the-definition.md).
