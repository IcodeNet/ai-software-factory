# 0077. A code, a retry rule and a next step for every stop

- **Status:** accepted
- **Date:** 2026-10-24

## Context

A run that stopped carried only a free-text reason. The monitor, the CLI and the event stream each had to show that text raw, and a person had to guess what to do next. Two stops with the same cause read differently, so nobody could count or alert on them.

## Decision

- `src/fault/taxonomy.ts` holds a pure function, `classifyStop(cause, reason)`. It returns a fault: a stable `code`, a `retry` rule (`after_backoff`, `after_human` or `never`), a `severity` (`info`, `warning` or `error`) and one plain sentence of `action`.
- There are 19 codes: `STEP_IDLE`, `PREPARE_FAILED`, `BASELINE_RED` (added by ADR 0094), `DELIVERY_CHECK_FAILED` (added by ADR 0085), `RUN_CANCELLED` (added by ADR 0088), `CHANGE_RISK_HELD`, `GATE_WAITING`, `GATE_EXPIRED` (added by ADR 0130, when no one answers a plan gate in time), `AGENT_NOT_STARTED`, `COST_LIMIT_REACHED` (added by ADR 0106), `REVIEWED_CHANGE_MOVED` (added by ADR 0108), `AGENT_TIMED_OUT`, `AGENT_FAILED`, `NO_PROGRESS`, `VERIFY_UNFIXABLE`, `VERIFY_FAILING`, `REVIEW_REJECTED`, `HOOK_BLOCKED` and `UNCLASSIFIED`. The first matching rule wins; a stop no rule covers gets `UNCLASSIFIED` and an instruction to read the log.
- The fault is built only from fixed text. The reason text is never copied into it, so it cannot carry a secret or ticket text into an event.
- The workflow engine puts the fault in the `step.failed` event payload and on the quarantined or blocked result. The ticket outcome carries it. `factory resume` prints the code and uses the fault's action as its Fix line.
- The monitor already prints each event payload, so it shows the fault with no UI change.

## Consequences

- The rules read the start of the reason text. Reworded reasons fall to `UNCLASSIFIED` until a rule is updated. A test pins each current wording.
- `never` is defined but no rule uses it yet. No current stop is known to be unrecoverable by any person.
- The fault is not written to the PR body or a ticket comment. That is not built.
- A stop from the risk-capture or defect-responder workflows is classified by the same rules. Their own wordings are not covered and show as `UNCLASSIFIED`.
