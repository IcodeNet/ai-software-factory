# Review: a second look before any pull request

Before the factory pushes a change, a review gate checks it against the ticket. You can swap the default gate for a panel of reviewer agents, and measure how many planted bugs the gate catches.

## What it is for

The coding agent can pass the tests and still get the ticket wrong. So every change that passes the checks (the "verify" step) must also pass a review. The review reads the change (the "diff", a list of the lines added and removed) and the ticket's acceptance criteria (what the ticket says "done" means). If the review says no, the agent gets the reasons and tries again.

The review gate itself is always on. Three extras are off until you choose them: reviewer agents, a size-and-risk measure, and a catch-rate test for the gate.

## How to turn it on

The default gate is always on. Nothing to set. It asks the decision provider (`DECISION_PROVIDER`) two questions and approves only when the answers are good enough. With the default `keyword` provider, the check uses simple word rules. The pull request then says a person must review it in full.

To use reviewer agents instead:

1. Make sure the persona files are on (see the Personas guide): `npm run factory -- config set PERSONAS_DIR=./personas`. Reviewer agents refuse to start without it.
2. Switch the gate: `npm run factory -- config set REVIEWER_ADAPTER=persona-agent`.
3. Optional: pick the reviewers with `REVIEW_PANEL`, for example `npm run factory -- config set REVIEW_PANEL=reviewer,verifier`. The choices are `reviewer`, `code-reviewer` and `verifier`. Leave it blank to use just `reviewer`. Do not list the same reviewer twice.
4. Optional: let a reviewer try again after a broken answer: `npm run factory -- config set REVIEW_MAX_REASKS=1`. The most you can set is 2.
5. Optional: measure each finished change: `npm run factory -- config set CHANGE_RISK_MODE=note`.
6. Restart the gateway (`npm start`).

`npm run factory -- config check` tells you if a setting needs another one. For example, `REVIEW_PANEL` needs `REVIEWER_ADAPTER=persona-agent`.

## What happens, step by step

1. **Checks first.** The factory runs your checks (`VERIFY_COMMANDS`). The review starts only when they pass. If the agent changed nothing, there is nothing to review, and the ticket ends as "no changes were needed".
2. **The gate reads the change.** It sees the diff and the acceptance criteria. A diff longer than 20,000 bytes is cut to its start and its end, and the review says so. The pull request then carries the note "The review gate saw a partial diff (head and tail only); review the middle by hand."
3. **Default gate (score).** It asks two yes/no questions. Does the diff do what the criteria ask, and nothing else that matters? Does it hold security leaks, hard-coded passwords or dangerous actions? It approves when the first answer is above `DECISION_REVIEW_THRESHOLD` and the second is below `DECISION_FLAW_THRESHOLD`. If the decision provider is down, the gate rejects the change with "Review gate unavailable."
4. **Reviewer agents (panel).** With `persona-agent`, each reviewer in the panel is an AI agent that may only read, never edit. Each one gets the criteria, the diff, and any lessons the factory learned from earlier failures in your repo. Each one must answer with one JSON object (a small block of structured text): `approved`, a list of `findings` (a file and a note each), and a one-sentence `summary`.
   - `reviewer` checks the diff against the ticket and flags risky changes.
   - `code-reviewer` hunts for bugs, unsafe code and missing tests, whatever the ticket asks.
   - `verifier` tries to break the change. It works out inputs that would fail, and approves only when it tried and found nothing. A rejection from it names an input and the wrong result.
5. **All must agree.** Every reviewer runs, even after one rejects, so the agent sees all the findings at once. The change is approved only if every reviewer approves. With more than one reviewer, each finding is tagged with the reviewer's name.
6. **Bad answers.** A rejection with no finding, or an answer that is not valid, cannot be used. With `REVIEW_MAX_REASKS` above 0, the reviewer is asked again and told what was wrong. After the last ask, the change counts as rejected. If a reviewer edits any file, the run stops with an error. The edit is saved only as a patch file on your machine and is never pushed (see the Personas guide).
7. **If it says no.** The coding agent runs once more, in the "repair" role, with the reviewer's feedback and the list of findings. Then the checks and the review run again. The number of rounds is `MAX_ATTEMPTS` (1 to 3, default 3). If the last round is still rejected, the ticket is held on a branch for a person (a "quarantine" branch). Nothing is deleted.
8. **Change risk (optional).** After approval, and before the push, `CHANGE_RISK_MODE` can measure the change with fixed rules and no AI. It gives two ratings and keeps the higher one:
   - Blast radius (what could break): medium above 5 files, 150 changed lines or 2 top-level folders; high above 15 files, 600 lines or 3 folders. It is also high when the change touches a protected path (`HOOK_PROTECTED_PATHS`), a build, dependency or CI file, deletes a test file, or changes source code with no test file.
   - Verification complexity (how hard it was to prove): medium when it needed more than one attempt; high when it used all attempts, failed the same way twice in a row, or has source changes with no tests.
   - `note` adds the result and the reasons to the pull request and the run event. `hold` does the same, and also keeps a high-risk change on a branch for a person instead of opening the pull request.
9. **Push only what was reviewed.** The factory remembers a fingerprint of the approved diff. If a file changed after the review, it refuses to push and says "the change to push is not the change the review approved".

## Where you see the result

- The pull request body: a line like `Review gate (agent:reviewer): ...`, plus the change-risk block (`Change risk: HIGH`, blast radius, verification complexity and "Why") when `CHANGE_RISK_MODE` is on.
- The gateway log: `review gate rejected the change` for each rejection, and `change risk measured` with the tier and reasons.
- A held ticket: the job result starts with "held". For a risk hold it says "change risk is high:" and gives the reasons.
- The Pipeline screen: the "Verify and review" box is locked on. The "Change risk" box has a choice for `CHANGE_RISK_MODE`, saved to your settings file.
- Setup: the review settings are in the "decision" group, and `CHANGE_RISK_MODE` is in the "safety" group.

### Measure how well the gate catches bugs

The catch-rate test plants known bugs in tiny throwaway repos and checks that your configured gate rejects them. It also runs clean changes to count false alarms.

1. Run `npm run review:catch-rate`. It reads `examples/review-eval` by default; give another folder as the first argument.
2. Optional: fail the run below a bar: `npm run review:catch-rate -- --min-catch-rate 80`. The command then exits with an error when the catch rate is lower.
3. Each case is one JSON file with a "before" and an "after" set of files, the criteria, and the planted bug. The reviewer sees only the diff and the criteria, never the answer.
4. A bug counts as caught only when the gate rejects the change, one finding names the right file, and that finding uses a word that describes the bug. Naming the file alone is "named_file_only", not a catch. A gate that rejects everything therefore cannot score 100%.
5. The last lines show `caught N of M planted defects (X%); rejected K of C clean changes (Y%)`, then the same numbers as JSON. Percentages are rounded down.

This test uses the settings in your shell and settings files, like the gateway does. With the defaults, it tests the keyword gate. Set `REVIEWER_ADAPTER=persona-agent` to test the agents (this runs real agents, so it costs time and money). The test is not part of the gateway and runs only when you start it.

## How to turn it off

1. The default gate cannot be turned off. Nothing reaches a branch unchecked.
2. Back to the default gate: first `npm run factory -- config unset REVIEW_PANEL`, then `npm run factory -- config set REVIEWER_ADAPTER=decision-score`. Otherwise the config check fails.
3. Stop measuring risk: `npm run factory -- config set CHANGE_RISK_MODE=off`.
4. Restart the gateway.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `REVIEWER_ADAPTER` | `decision-score` | `decision-score` uses the score gate. `persona-agent` uses read-only reviewer agents. |
| `REVIEW_PANEL` | blank (just `reviewer`) | Reviewers that must all approve: `reviewer`, `code-reviewer`, `verifier`. Needs `persona-agent`. |
| `REVIEW_MAX_REASKS` | `0` | Extra asks after a broken reviewer answer, 0 to 2. Each ask is another agent run. |
| `CHANGE_RISK_MODE` | `off` | `off`, `note` (tell the pull request) or `hold` (keep high-risk changes for a person). |
| `DECISION_REVIEW_THRESHOLD` | `0.85` | Score gate: how well the criteria must match. |
| `DECISION_FLAW_THRESHOLD` | `0.15` | Score gate: the flaw risk must stay below this. |
| `MAX_ATTEMPTS` | `3` | Rounds of check, review and repair before the ticket is held, 1 to 3. |
| `PERSONAS_DIR` | not set | Needed by `persona-agent`. Holds the reviewer files. |
| `HOOK_PROTECTED_PATHS` | blank | Paths that count as "protected" in the risk measure. |
| `AGENT_RUNNER_REVIEW` | blank (uses `AGENT_RUNNER`) | Which agent program runs the reviewers. |

Technical record: [ADR 0072](../decisions/0072-reviewer-findings-and-panel.md), [ADR 0073](../decisions/0073-change-risk-measure.md), [ADR 0108](../decisions/0108-push-what-was-reviewed.md), [ADR 0109](../decisions/0109-review-catch-rate.md), [ADR 0111](../decisions/0111-verifier-reviewer.md), [ADR 0112](../decisions/0112-lessons-in-repair-and-review.md).
