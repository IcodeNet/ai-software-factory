# Benchmarks

Run the same five practice tickets under different factory setups and compare the results side by side.

## What it is for

Before you change how the factory decides (how many tries it gets, how strict it is about risky changes, which hooks run), you want to know what the change does. A benchmark runs a fixed set of invented tickets, the golden tickets, once with the defaults and once per setup you name, and prints one row per setup. It runs offline: no model, no agent, no network and no money spent.

## How to turn it on

Nothing to turn on. Run one of these from the factory folder:

1. `npm run factory -- bench` runs the defaults only, as a baseline. The defaults row uses the factory's built-in defaults, not your `.env` or shell: to try a value such as your own price list (`COST_PRICING_PATH`), pass it with `--overlay` or put it in a `--definition` file.
2. `npm run factory -- bench --definition factory.json` adds a row for a factory definition file ([ADR 0126](../decisions/0126-factory-definition.md)). Repeat `--definition` to compare several files.
3. `npm run factory -- bench --overlay MAX_ATTEMPTS=1` adds a row for the defaults with some settings changed. Put `;` between pairs (`--overlay 'MAX_ATTEMPTS=1;CHANGE_RISK_MODE=hold'`) and repeat `--overlay` for more rows.
4. Add `--out bench-2026-12-15.json` to save the report, or `--json` to print it as JSON (there the report sits under `data`, next to any problems and notes).

## What happens, step by step

1. The command checks everything first: the golden folder, the folder for `--out`, and every setup, which it reads and wires once (a missing price list or personas folder is found here). A wrong one stops it with a Fix line, before any ticket runs.
2. For each setup, each golden ticket (from `examples/golden/`, or `--golden DIR`) gets a throwaway git repo and runs through the real ticket pipeline with the scripted agent, which writes the files the ticket says.
3. The settings that keep the run offline (models, agent runners, the repo and its commands) stay fixed. If a setup names one, a NOTE says it had no effect.
4. The command prints one row per setup and lists every ticket that ended differently from its golden file, with what changed.

## Where you see the result

A table in the terminal:

```
CONFIG          MATCHED GOLDEN  DELIVERED  STEPS  ATTEMPTS  STOPPED FOR A PERSON  COST
defaults        5/5             2          22     7         0                     0 XTS
MAX_ATTEMPTS=1  3/5             1          18     4         0                     0 XTS
```

- **MATCHED GOLDEN**: tickets that ended exactly as their golden file expects. A lower number is not wrong in itself: a stricter setup is meant to stop more.
- **DELIVERED**: tickets that ended with a pull request or a pushed branch.
- **STEPS**: workflow steps started, over all tickets.
- **ATTEMPTS**: agent edit-and-verify rounds.
- **STOPPED FOR A PERSON**: tickets that waited at a human gate or ended blocked, so a person must act: a change-risk hold, a hook that blocked, or a setup check that failed.
- **COST**: from the price list in `COST_PRICING_PATH`. The example list prices the offline model at 0 in XTS, a test currency code that is not real money.

If the report cannot be saved after the run, the table is still printed and the command exits 1. With `--out FILE` the same figures, each ticket's outcome and the time of the run (`ranAt`, UTC) are saved as JSON, so you can keep reports and compare them later.

## How to turn it off

Nothing runs unless you type the command. It writes no settings and keeps nothing except the `--out` file. Settings a setup changes can still do local things while it runs, such as a file notice under `./data/notices` or a hook running a local command.

Live runs with real agents are not part of this version: `--live` is refused, because a live run costs money.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `COST_PRICING_PATH` | the example price list | Prices used for the COST column. |
| `MAX_ATTEMPTS` | `3` | A common overlay: how many edit-and-verify rounds a ticket gets. |

Technical record: [ADR 0136](../decisions/0136-benchmarks.md).
