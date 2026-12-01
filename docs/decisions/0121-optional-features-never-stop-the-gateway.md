# 0121. A half-set scan setup never stops the gateway; scans default to the agent scanner

- **Status:** accepted
- **Date:** 2026-10-29

## Context

A person turned scans on (`SCAN_ENABLED=true`) and nothing else. `npm start` printed "SCAN_ADAPTERS is required when SCAN_ENABLED=true" and exited, so the whole factory was down because one optional feature was half set. The Setup wizard makes this easy: its Scans step shows the other scan settings only after `SCAN_ENABLED` is saved.

## Decision

1. Scans switched on with no scanner named use the agent scanner (`SCAN_ADAPTERS=agent`). It needs the persona guard, so an unset `PERSONAS_DIR` becomes the shipped `personas/` folder, where the read-only `improver` persona lives. A folder a person chose is kept.
2. Any scan rule that is still broken (for example `SCAN_ADAPTERS=command` with no `SCAN_COMMAND`) no longer stops the gateway. Scans are turned off for that run, and the startup log warns with the problems and "Fix: npm run factory -- doctor". `Config.scansDisabled` carries the reasons.
3. `factory config check` (and the Setup final check) still lists the problem, adding "The gateway starts with scans off until this is fixed". `factory scan run`, started by hand, stays strict and refuses with a Fix.

## Proved by running it

- A clean shell (`env -i`), the real `factory.env` holding only `SCAN_ENABLED=true`, `npm start`: before, "Invalid configuration" and exit; after, `/healthz` answered ok.
- A real gateway on a clone, `SCAN_ENABLED=true` plus a schedule, a stand-in agent CLI: "scan agent (design): 1 findings, 1 tickets (dry run)", and the clone stayed clean.
- `env.test.ts` (default scanner, kept personas folder, scans off when unset, each broken rule loads with scans off), `config-check.test.ts`. The Fix `config set SCAN_ENABLED=false` was run on a copy of the file, and `config check` then passed.
