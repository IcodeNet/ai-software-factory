# 0075. A different agent runner for each kind of run

- **Status:** accepted
- **Date:** 2026-10-23

## Context

Every agent run used one runner (`AGENT_RUNNER`) and one pair of model tiers. The agent that wrote a change also repaired it and, with agent review on, reviewed it. A reviewer that shares the writer's runner and model shares its blind spots. A deployment could not make the first edit with a cheap local runner and review with a stronger one, or the reverse.

## Decision

- An agent request carries an optional `role`: `implement` (the first edit), `repair` (a fix after failed verification or a rejected review) or `review` (a reviewer agent). The engine, the workflow and the agent reviewer set it. A request with no role counts as `implement`.
- `AGENT_RUNNER_IMPLEMENT`, `AGENT_RUNNER_REPAIR` and `AGENT_RUNNER_REVIEW` name a runner for a role. A role left blank uses `AGENT_RUNNER`. With all three blank the gateway builds the one runner it always built.
- The registry builds one runner for each distinct runner id and routes a request to the runner for its role. The persona guard still wraps the routed runner, so every role is fenced the same way.
- Each runner gets only the environment its own adapter builds: `PATH`, `HOME`, `LANG` and its own endpoint or key. A key for one runner is never passed to another.
- `AGENT_RUNNER_BIN` names the binary of `AGENT_RUNNER` only. A role runner uses its default binary.
- The doctor checks the binary of each role runner that differs from the main one, and names the role in the line (`runner:review:claude-code`).
- A role set to `scripted` needs `AGENT_RUNNER_SCRIPT_DIR`, and the config refuses to start without it.

## Consequences

- The model for each tier is still set per tier (`MODEL_LOW_*`, `MODEL_HIGH_*`), not per role. A role changes the runner, not the model tier. Choosing a model per role is not built.
- The scripted runner keeps a run counter inside one runner. Sending several roles to `scripted` shares one counter only when they share one runner id, which they do.
- Which runner reviews a change is not yet written in the PR body.
- Not verified: a real run that mixes two runners end to end. The tests cover routing, the environment each runner receives, and the doctor.
