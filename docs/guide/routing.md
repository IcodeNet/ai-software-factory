# Routing and chaining: which workflow handles each event

A routing rules file tells the gateway which workflow handles each incoming event, and a chain lets one workflow pass its result to the next.

## What it is for

The factory takes in more than tickets. Bug reports, alerts, changes and raw signals can arrive too. Each one becomes an "event" with a kind: `ticket`, `defect`, `alert`, `change` or `signal`. The router decides what runs for each event. Out of the box, a `ticket` runs the `ticket-to-pr` workflow and everything else is logged and dropped. You change that with a JSON rules file. The router also drops repeats of the same event (so an alert storm starts one run, not hundreds) and can pass the result of one workflow on to another. The factory runs its own checks ("hooks") at fixed points in a run.

## How to turn it on

Routing is always on. A rules file is optional.

1. Write a rules file (see the example under "What happens"). Keep it small. A file over 64 KB is refused, and so is a link or a folder.
2. Point the factory at it: `npm run factory -- config set ROUTING_RULES_PATH=./routing.json`.
3. Check it before you restart: `npm run factory -- doctor`. The `routing-rules` check passes, or it lists each problem.
4. Restart the gateway (`npm start`). A bad rules file stops the gateway at start with every problem listed. It never runs half-checked.

Hooks are separate and off by default. To turn on the one built-in hook, which blocks a pull request that touches protected paths:

1. `npm run factory -- config set HOOKS_ENABLED=protected-paths`.
2. `npm run factory -- config set HOOK_PROTECTED_PATHS=infra/**`. Only `dir/**` or a plain path is accepted. `**/*.pem` is refused.
3. Restart the gateway.

## What happens, step by step

1. **An event arrives** from a source (a webhook, the drop folder, or the Dashboard form). It is checked against the event schema. A bad one is rejected and logged ("event rejected before routing").
2. **The repeat check.** Every event has a fingerprint (a stable id). A source can send its own. If it does not, the gateway builds one from the source, kind, service, environment and title. The gateway remembers fingerprints for `DEDUPE_WINDOW_MINUTES`. A second event with the same fingerprint inside that window is dropped, and the log says "duplicate event dropped". The same event id seen again, such as after a restart, is not treated as a repeat.
3. **The first matching rule wins.** The rules are read in order. A rule matches when every field it lists matches the event:
   - `kinds`: the event kind is in the list.
   - `minSeverity`: the event is at least this severe (`info`, `low`, `medium`, `high`, `critical`). An event with no severity does not match.
   - `sources`: the event's source is in the list.
   - `environment` and `service`: an exact match.
   - `labels`: every label listed is on the event.

   A rule with no `match` fields matches everything.
4. **The file must end in a default rule.** The last rule must have `"default": true` and an empty `match`. Only the last rule may be the default. This means every event goes somewhere. Rule ids must be different from each other.
5. **The rule names a workflow.** Known names are `ticket-to-pr`, `defect-responder` and, when risk capture is configured, `risk-capture`. The special name `log-only` writes the event to the log and stops. A workflow name the gateway does not know is refused at start, so a typo is caught early.
6. **The run happens.** The workflow runs its steps. Its trigger must also match the event, or the run ends as `not_triggered`.

A full example:

```json
{
  "version": 1,
  "rules": [
    { "id": "prod-defects", "description": "Production defects at medium or above", "bucket": "now", "match": { "kinds": ["defect"], "environment": "production", "minSeverity": "medium" }, "workflow": "defect-responder" },
    { "id": "tickets", "match": { "kinds": ["ticket"] }, "workflow": "ticket-to-pr" },
    { "id": "noisy-alerts", "description": "Known flaky monitor", "bucket": "noise", "match": { "kinds": ["alert"], "labels": ["flaky"] }, "workflow": "log-only", "escalate": { "after": 5, "workflow": "defect-responder" } },
    { "id": "fallback", "match": {}, "workflow": "log-only", "default": true }
  ]
}
```

### Buckets: why an event went where it did

A rule may carry a `bucket`: `now`, `later` or `noise`, and a `description`. When a rule sends an event to `log-only`, the log line and the trail show the bucket and the description as the reason. Without a bucket, nothing changes. A bucket is a label for people reading the log. It does not change what runs.

### Quiet rules escalate on repeat

A rule that sends an event to `log-only` can have a safety net: `"escalate": { "after": 5, "workflow": "defect-responder" }`. The repeat check still drops each repeat. But when the 5th event with the same fingerprint arrives inside the window (the first one plus four repeats), the gateway runs the escalation workflow once, on that event, and logs "quiet alert repeated; escalating". `after` is a whole number from 2 to 1000. `escalate` only works on a `log-only` rule, because other rules already run a workflow, and the escalation workflow cannot be `log-only`.

### Chaining: one workflow hands off to the next

A workflow can be set up with a hand-off: after it finishes, its result goes to another workflow as a new event. A hand-off names the target workflow, the kind of the new event, a hop limit (the most hand-offs in one chain, 3 by default) and when it fires: `always`, `on_success` (the run completed) or `on_gate_confirmed` (the run completed; a run that paused at a gate waits). The chain is dispatched like this:

1. The first workflow runs. If its result matches the "when" rule, the gateway builds a new event. It keeps the correlation id (so you can follow the whole chain), sets the parent id, adds one to the hop count, and gives it its own fingerprint.
2. The new event goes straight to the named workflow. The rules file is not read again.
3. A hand-off is refused when it would pass the hop limit (`hop_limit`) or would visit a workflow already in the chain (`cycle`). A refusal is logged as "hand-off refused".

No workflow that ships with the factory has a hand-off today: `ticket-to-pr`, `defect-responder` and `risk-capture` have none. The chain machinery is built and tested. `npm run sample:chain` shows it end to end with two invented workflows, including a refused cycle and a dropped repeat.

### Hooks: small checks at fixed points

A hook is a small check the gateway runs at a fixed point in a run. It can let the run go on, add a note, or block it. It cannot change the run's data. Everything a hook sees is masked first. The points are `beforeTriage`, `afterTriage`, `beforeAgentRun`, `afterVerify`, `beforeReview`, `beforePullRequest` and `afterOutcome`. The `ticket-to-pr` workflow raises them. A hook that fails (an error or a timeout) either lets the run go on (fail-open) or blocks it (fail-closed). The built-in `protected-paths` hook is fail-closed, on `beforePullRequest`. It blocks a pull request whose diff touches a protected path, with the reason "diff touches protected paths: ...". A blocked run is held (`blocked`).

## Where you see the result

- The gateway log: `event logged; no workflow` (with the rule id and any bucket and reason), `duplicate event dropped`, `quiet alert repeated; escalating`, `hand-off`, `hand-off refused`, `hook blocked the run`, and at start `pipeline hooks enabled`.
- The Monitor screen: one run per workflow that ran, with its steps.
- The Dashboard: each accepted event and its state.
- The doctor: `npm run factory -- doctor` shows the `routing-rules` check.

## How to turn it off

1. Rules: `npm run factory -- config unset ROUTING_RULES_PATH`, then restart the gateway. Routing goes back to the built-in rules: tickets run `ticket-to-pr`, everything else is logged.
2. Hooks: `npm run factory -- config unset HOOKS_ENABLED`, then restart.
3. The repeat check has no switch. Set `DEDUPE_WINDOW_MINUTES` low to shorten it.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `ROUTING_RULES_PATH` | not set | JSON rules that pick a workflow per event. Unset means tickets run `ticket-to-pr` and everything else is only logged. |
| `DEDUPE_WINDOW_MINUTES` | `30` | Repeats of one event fingerprint inside this window are dropped. |
| `HOOKS_ENABLED` | empty | Built-in hook ids. Only `protected-paths` exists. |
| `HOOK_PROTECTED_PATHS` | empty | Paths that block a pull request: `dir/**` or a plain path. Required when `protected-paths` is on. |

Technical record: [ADR 0011](../decisions/0011-workflow-routing-and-chaining.md), [ADR 0014](../decisions/0014-pipeline-hooks.md), [ADR 0024](../decisions/0024-json-routing-rules.md), [ADR 0025](../decisions/0025-chain-dispatch-and-fingerprint-dedupe.md), [ADR 0113](../decisions/0113-triage-buckets-quiet-notices-evidence.md), [ADR 0116](../decisions/0116-quiet-rules-escalate-on-repeat.md).
