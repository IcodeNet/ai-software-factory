# 0125. Review scorecard per try and review panel tiles on the ticket card

- **Status:** accepted
- **Date:** 2026-10-30

## Context

The ticket card (ADR 0124) showed which step a run reached, but not what the review said on each try. With a review panel (`REVIEWER_ADAPTER=persona-agent`, `REVIEW_PANEL`), a person could not see which reviewer held a change back, or whether the verifier approved on the final try, without reading logs.

## Decision

1. A review result carries `verdicts`: one entry per panel reviewer with its persona, its decision and how many findings it gave (`ReviewerVerdict` in `src/gateway/review.ts`, filled by `createAgentReviewGate`). The finding text stays out: run events carry labels and counts only.
2. Each verify try that reaches the review puts `review: { provider, approved, verdicts? }` on its run event: `step.finished` when approved, `step.failed` when rejected. A failed step result may now carry `eventPayload`, like a finished one.
3. `runTrail` keeps one review per try on the step. The card shows one tile per reviewer from the latest try (green approved, red with its finding count), and one line per try: "Try 1: rejected by verifier (2 findings)". A score-based gate gets a line and no tiles.
4. Human-gate approvals are not shown on this panel. The console holds no gate token, so it cannot read or answer gates; that needs its own decision.

## Also fixed

- A failed earlier try kept its fault on the card after a later try of the same step passed. Only the fault of a step whose last state is failed is shown now.
- A run that ends by a thrown error (for example a persona policy refusal) writes no step failure, so its last step read "running" on a failed job. A finished job now shows such a step as failed.
- The table's "Tries" column counted queue runs (`job_ledger.attempts`) next to the card's "Try 2 of 3". It is now "Runs", with a tooltip.

## Proved by running it

A real gateway with a two-reviewer panel and a stand-in agent CLI: try 1 rejected by the verifier with 2 findings, the fixer ran, try 2 approved by both, and the branch was pushed. `/jobs` held both reviews; the browser showed two green tiles and both scorecard lines in the dark and light themes.

## Where it lives in code

- `src/gateway/review.ts`, `src/gateway/agent-review.ts`, `src/gateway/engine.ts` (`ReviewScore`)
- `src/workflows/ticket-to-pr.ts` (`reviewPayload`), `src/workflows/engine.ts`, `src/ports/workflow.ts`
- `src/events/run-trail.ts`; `ui/src/jobs.ts` (`reviewLine`, `latestReview`, `settledTrail`), `ui/src/ticket-trail.tsx`
