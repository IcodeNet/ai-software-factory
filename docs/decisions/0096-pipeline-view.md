# 0096. The Pipeline view

- **Status:** accepted
- **Date:** 2026-10-26

## Context

The factory runs a fixed list of steps. A person could not see them in the UI or tell which ones could be switched.

## Decision

- A **Pipeline** screen draws the nine stages in order as boxes joined by arrows, using xyflow (already used by the Monitor).
- Triage, recall, implement, verify and review, and dispatch are locked on. They have no switch, because removing one would let unchecked code reach a branch.
- Baseline check has a switch (`BASELINE_CHECK`). Change risk has a choice (`CHANGE_RISK_MODE`). Both use the same save route as Setup, so the same checks and the same settings file apply.
- Prepare and Delivery check hold commands. A switch would have to delete the commands, so they show "off" or "on (N commands)" with a link to Setup.
- Boxes are drawn at full size and the diagram pans. A fitted view made the text too small to read.
- A change applies after the gateway restarts, and the page says so.

## Proved by running it

- In a real browser a click on the switch wrote `BASELINE_CHECK=false` to the settings file, and a second click wrote `true`.

## Not covered

- Editing the agent prompts, and reordering or adding steps. That is planned separately.
- A live reload of the gateway after a change.
