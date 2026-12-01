# 0086. The Monitor can replay a run

- **Status:** accepted
- **Date:** 2026-10-25

## Context

The Monitor draws the steps of a run as they happen. After a run has ended, a person cannot see what the graph looked like at an earlier moment, for example just before a step failed.

## Decision

- The run page has a Replay slider. Position 0 means before anything happened; position N means after the Nth event of that run.
- The slider only changes what is drawn. It reads the events the page already holds and calls no new route.
- A caption under the slider says which event is shown, the time since the first event, and a plain line about it.
- "Back to live" returns to the newest event. New live events keep arriving while a person replays; they do not move the slider.
- Choosing another run resets the slider to live.
- The logic (ordering, clamping, captions) lives in `ui/src/replay.ts` and is unit tested. A position outside the run is pulled back inside it.

## Consequences

- Replay is limited to events the page loaded: the stored events of the run plus the live stream.
- Nothing is written, so replay needs no new permission.
