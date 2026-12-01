# 0072. Reviewer findings and a review panel

- **Status:** accepted
- **Date:** 2026-10-23

## Context

The review gate asks the decision port two yes/no questions and approves on a score. When it rejects, the repair run gets only a line such as "Criteria match 72%". The repair agent cannot tell which file is wrong or why, so a refinement run is largely a guess. One scorer also gives one view of the change.

## Decision

- A review result may carry `findings`: a list of `{ file, note }`. The refinement prompt lists them under "Findings to fix", cut with the same head-and-tail rule as the repair log (`FINDINGS_PROMPT_BYTES`). A result with no findings produces the same prompt as before.
- `REVIEWER_ADAPTER` chooses the reviewer. `decision-score` is the default and is today's gate, unchanged. `persona-agent` runs each reviewer persona as an agent, read-only, and approves only when every one approves.
- `REVIEW_PANEL` names the reviewers (`reviewer`, `code-reviewer`). Blank means `reviewer` alone. Reviewers run one after another, and all of them run even after one rejects, so the repair run sees every finding at once. Findings are tagged with the reviewer's id when there are two or more.
- The agent run result gains an optional `output` on `ok`, and the request gains `captureOutput`. A runner returns the last 20,000 characters of the agent's text only when asked. Editing runs never ask, so no agent text is kept for them.
- The verdict is the last JSON object in that text that passes the existing `review-verdict` schema. A run that fails, returns no valid verdict, or rejects with no findings counts as a rejection and says so in the feedback. A vague rejection cannot loop quietly.
- Reviewer personas now have an empty file allow list. Any changed file is refused by the persona guard, the run is `policy_refused`, and the gateway throws as it does for any refused run. Before this change the `reviewer` persona could change `src/**`.
- `REVIEW_MAX_REASKS` (default 0, at most 2) lets a reviewer whose answer is malformed, or who rejects with no findings, be asked again with the problem named. A re-ask is another agent run, so the default asks once. A reviewer run that fails, or a refused run, is never asked again.
- A second default persona, `code-reviewer`, checks for bugs, unsafe input handling and missing tests whatever the ticket asks. Projects can still only narrow it (ADR 0020).
- `REVIEWER_ADAPTER=persona-agent` needs `PERSONAS_DIR`. Without the guard, nothing would stop a reviewer editing files, so the config refuses to start.

## Consequences

- The attempt cap of 3 is unchanged. The panel runs inside one verify attempt, and each reviewer is one agent run.
- A panel costs one agent run per reviewer for every attempt that reaches review, plus any re-asks. Cost tracking for agent runs is not part of this change.
- Reviewer quality with the free local model is **unverified**. Nothing here ran a real model. The tests use scripted runners.
- A diff over the budget is cut to its head and tail, as in the score gate, and the feedback says so.
- A reviewer reads the diff from the prompt. It does not read the worktree through tools in the current runners.
- Parallel reviewers are not built. One writer per worktree stays the rule.
