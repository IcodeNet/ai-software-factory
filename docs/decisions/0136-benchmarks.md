# 0136. Benchmarks: the golden tickets under several factory setups

- **Status:** accepted
- **Date:** 2026-12-15

## Context

A factory with benchmarks (Warp's is the model) runs a fixed set of tasks under different factory setups and compares the results, so a change to settings is judged on the same work every time. We already have a fixed set, the five golden tickets (`npm run replay:golden`, [golden replay](../runbooks/golden-replay.md)), and a way to write a setup down, the factory definition (`factory.json`, ADR 0126). What was missing was a command that runs the set under more than one setup and puts the figures side by side. This is build plan step 6, part 3.

## Decision

1. **One command:** `npm run factory -- bench [--definition FILE]... [--overlay KEY=VALUE[;KEY=VALUE]]... [--golden DIR] [--out FILE] [--json]`. It always runs the defaults first, then once per `--definition` (a `factory.json`) and once per `--overlay` (settings laid over the defaults, `;` between pairs, for settings a definition does not hold, such as `MAX_ATTEMPTS`).
2. **Offline only.** Each ticket runs through the real ticket-to-pr workflow exactly as the golden replay does: keyword decisions, the fake model, the scripted agent, a throwaway git repo and `VCS_PROVIDER=none`. The replay code moved from `scripts/replay-golden.ts` to `src/bench/golden.ts` so both use one copy.
3. **Pinned settings.** The settings that keep the run offline and pointed at the throwaway repo (`PINNED_KEYS` in `src/bench/golden.ts`: model, decision and agent runner choices with their chains, URLs and keys, the code host, tracker, notifier, owner resolvers and scale queue, the repo and base branch, verify, prepare and delivery-check commands, the baseline check, scans, intake sources, independent tests) are dropped from every config. A config that names one gets a NOTE saying it had no effect. So a benchmark compares how the factory decides (attempts, review, change risk, hooks, gates, cost limit), not which model or agent does the work.
4. **Figures per config:** tickets matched/total (ended exactly as the golden file expects), delivered (a pull request or pushed branch), steps (workflow steps started, from run events), attempts (edit-and-verify rounds), stopped for a person (tickets that waited at a human gate or ended `blocked`: a change-risk hold, a hook or a setup check; the JSON field is `stoppedForPerson`), and cost (summed from the cost on each finished run, from the price list in `COST_PRICING_PATH`; null when no run reports one or currencies differ). A ticket that no longer matches is listed with its differences. A mismatch is a finding, not a failure: the exit code is 0 once the benchmark ran, and 1 only for bad input (including a golden folder or definition file that cannot be read), a setup that cannot start, an error outside a single ticket ("the benchmark stopped"), or a report that could not be saved.
5. **Checked before running.** The golden folder must be a folder, the folder for `--out` must exist and be writable, and every setup is read with `loadConfig` and wired once (without a ticket), so a bad value such as a missing price list stops the command with a Fix line before any ticket runs. If the report cannot be written after the run, the results are still printed and the command exits 1.
6. **The defaults row is the code defaults**, not the person's `.env` or shell, so it is the same on every machine. A value of their own (such as `COST_PRICING_PATH`) comes in through `--overlay` or `--definition`.
7. **Saved reports.** `--out FILE` writes the report object itself (`ranAt` in UTC, `goldenDir`, `live`, `configs`), so reports can be kept and compared over time. `--json` prints the CLI's usual result envelope instead, with the same report under `data` and any problems and notes beside it. Comparing two saved reports is left to the reader for now.
8. **Live runs are left out of this part.** `--live` is accepted and refused with a reason: a live run starts real agents and costs money, and needs its own cost warning and limit. It will come in a later part.
9. **Secrets.** An overlay may not name a secret setting. The label of an overlay is built from its parsed pairs with credentials in a URL and token-shaped values masked (the run-event redactor), so the table, `--json` and the saved report never hold them. When part of an overlay is refused, only a setting name is echoed, never other text, which may be the tail of a value split at `;`.
10. **A ticket that throws is a result, not a stop** (follow-up to this ADR). When one ticket's run throws, for example when a persona guard refuses a scripted change ("persona coder changed files outside its policy: greet.js" under `REVIEWER_ADAPTER=persona-agent`), that ticket is recorded for that setup with status `failed` (as the gateway queue marks a job that throws), counted as not matched, and the error is masked with the run-event redactor (`redactText`), put on one line, and listed with its differences and in the ticket's `error` field. Each row also counts `failed` tickets, and a NOTE names the setup. The remaining tickets and setups still run and the exit code stays 0. "The benchmark stopped" (exit 1) is kept for errors outside a single ticket. `npm run replay:golden` keeps its contract, since it checks the shipped code rather than comparing setups: every ticket still gets an `ok` or `FAIL` line and any FAIL exits 1; a ticket whose run throws now gets a `FAIL` line with the masked error instead of ending the script, so the other tickets are still checked.

## Consequences

- A person can try `MAX_ATTEMPTS=1` or a stricter `factory.json` and see, in a few seconds and for free, which golden tickets change and what it does to steps, attempts and stops.
- The figures are deterministic: same code, same tickets, same table.
- With the example price list the fake model costs `0 XTS` (XTS is a test currency code, not real money), so cost only differs once real prices or live runs exist.
- Five tickets is a small set; a benchmark result is a signal, not proof.

### Known limits

- `ATTEMPTS` counts 0 for a ticket a hook blocked after editing, because a blocked outcome does not carry its attempt count.
- A `failed` ticket counts 0 steps, 0 attempts and no cost, because a run that throws returns no figures; the steps it started before the error are not added to its setup's row.
- Settings that are not pinned can still have local side effects while the benchmark runs: a file notice written under `./data/notices`, or a hook running a local command.
- Settings that need files (personas folder, routing rules, price list) are read relative to the folder the command runs in, as for the gateway.

## Where it lives in code

- `src/bench/golden.ts`: the golden file schema, `replayGolden`, `checkSetup`, `PINNED_KEYS`, `differences`.
- `src/bench/bench.ts`: `runBench`, the report shape, and `failureMessage` (the masked one-line error of a `failed` ticket).
- `src/cli/commands/bench.ts`: options, checks, `--out` and the table; wired in `src/cli/run.ts`, `src/cli/format.ts`, `src/cli/commands/help.ts`.
- `scripts/replay-golden.ts`: now a thin wrapper over `src/bench/golden.ts`.
- Tests: `src/bench/bench.test.ts` (fixtures in `src/bench/__fixtures__/golden/`), `src/cli/commands/bench.test.ts`.
