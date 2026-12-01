# 0104. Count every coding agent's cost

- **Status:** accepted
- **Date:** 2026-10-28

## Context

The Cost screen showed only the gateway's own model calls (triage, review, lessons). The coding agent does most of the work and most of the spending, but its usage was never read: `parseClaudeJson` existed and nothing called it. Every agent the factory offers must be counted, not one.

## Decision

- Each runner asks its agent for a usage report and returns it on the `ok` result as `usage` (`runner`, `provider`, `model`, tokens, and the agent's own dollar figure when it has one):
  - `claude-code`: `--output-format stream-json --verbose`. Its last line holds tokens and `total_cost_usd`. Stream output keeps the idle limit fed, which the single-object json format would not.
  - `hermes`: `--usage-file` to a file in its own temp folder, never the worktree, removed after the run.
  - `codex`: `--json`. The last `turn.completed` holds the thread total; a fresh `exec` is one thread. Cached input is part of `input_tokens`, so it is taken out, not added. Codex reports no cost.
  - `scion`: no report is known, so it returns an `unreported` usage that no price matches.
- `meterAgent` wraps the agent runner in the gateway (inside the persona guard), and `CostRecorder.recordAgent` counts the run as one call against the current workflow run.
- Pricing: the price list wins, so a run's amount is always in the list's currency. With no entry, the agent's own US-dollar figure is used only when the list is in `USD`, and the call is marked estimated. Otherwise the call is unpriced and the run is `unknown`. An agent with no report is never shown as free.
- Cache tokens are charged at the input price. This can overstate the bill; it never understates it.
- `run_costs` gains two numeric columns, `agent_amount` and `agent_calls`. The Cost screen shows "Coding agents" and "the factory's own model calls" on one line, and the chart stacks the two.

## Proved by running it

- Parsers tested on report shapes from real runs on this machine: `claude -p --output-format stream-json --verbose` (a one-word reply, $0.0089) and `hermes -z ... --usage-file` ($0.128).
- Runner tests per agent, including a fake `hermes` that writes the report file, a failed run (no usage), and the temp folder being removed.
- Recorder tests: priced from the list, the USD fallback, unpriced in another currency, agent and model spend kept apart.
- `ui:check` seeds one agent run and one model-only run into the real gateway's database and reads the Cost screen in a real browser: total 1.75, "Coding agents: 1.00. The factory's own model calls: 0.75.", two stacked bars filling the chart. Breaking the agent total on purpose makes this check fail.

## Not covered

- `codex`: no live run. There is no key for a model host on this machine. The event and field names come from the codex docs and match the strings in the installed codex 0.150.1 binary.
- `scion`: not installed; never run.
- A whole ticket through the gateway with a real paid agent was not run in this change.
