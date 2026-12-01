# 0111. A verifier reviewer that tries to break the change

- **Status:** accepted
- **Date:** 2026-10-28

## Context

Both review personas check the diff against what it claims. A reviewer that reads the same diff in the same way tends to agree with it: the self-confirmation problem, where an agent grades its own first idea and almost always confirms it.

## Decision

- A new read-only persona, `verifier` (`personas/verifier.md`). It is told to assume the change is wrong and look for a concrete failing input (an edge value, an error path, a second caller, a test that passes for the wrong reason), and to write each finding as the input and the wrong result. It approves only after trying, and never because another reviewer approved.
- `verifier` joins `REVIEW_PANEL_PERSONA_IDS`, so `REVIEW_PANEL=reviewer,verifier` puts it in the panel. Every panel member must approve, as before.
- A second opinion from another model is a setting, not code: `AGENT_RUNNER_REVIEW` already picks a different runner for every review run.
- It is off unless named in `REVIEW_PANEL`.

## Trade-offs

- One more agent run per attempt when it is on.
- A sceptical reviewer can reject more clean changes. Measure it with `npm run review:catch-rate`, which reports false alarms next to catches (ADR 0109).

## Proved by running it

- The shipped persona registry loads ten personas (loader, doctor and gateway tests), and config accepts `REVIEW_PANEL=reviewer,verifier`.
- `npm run review:catch-rate` in a clean shell with `REVIEW_PANEL=reviewer,verifier` and a stand-in reviewer CLI that rejects only when its prompt holds the verifier's text: both reviewers ran on all 8 cases (8 + 8 runs logged), the verifier's rejection alone caught the off-by-one case, and no clean change was rejected. This shows the persona text reaches the verifier's prompt and its rejection blocks the panel.

## Not covered

- The real catch rate of `verifier` with a real model.
