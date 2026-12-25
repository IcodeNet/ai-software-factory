# Workflows and roles

- **Status:** built (hand-offs between workflows are not built; see below)
- **Types:** `src/ports/workflow.ts`, `src/ports/persona.ts`, `src/ports/retriever.ts`, `src/ports/owner.ts`

Today the gateway does one thing: it turns a ticket into a pull request. This doc proposes making that one *workflow* (a named, ordered list of steps) among several. Each step is done by plain code or by a *persona* (a role file that says what an agent may do). See [personas.md](personas.md).

## Terms

Implementation status: built. The engine is `src/workflows/engine.ts`.

- **Workflow:** an id, a trigger, a list of steps, and an optional hand-off. Type `Workflow`.
- **Step:** one unit of work. It returns a `StepResult`: `done`, `paused` (waiting at a gate), `blocked` (a hook said no), `failed` or `skipped`. A `failed` result may add `retryable: false` to skip the remaining attempts.
- **Attempts and quarantine:** each step has an attempt count (default 1, cap 3). When a step runs out, is blocked, or goes idle, the workflow's required `quarantine` handler keeps the work for a human. Nothing is deleted.
- **Idle timeout:** a step may have an idle limit. It calls `heartbeat()` to show progress; after too long without one, its signal is aborted and the step is quarantined.
- **Hand-off:** the end of one workflow emits a new `WorkEvent` for another. See [pluggable-edges.md](pluggable-edges.md). Not built: the engine fills `ChainState` but does not run hand-offs yet.

## ticket-to-pr

Implementation status: built. `src/workflows/ticket-to-pr.ts` runs on the engine in `src/workflows/engine.ts` ([ADR 0019](../decisions/0019-workflow-engine.md)). `src/gateway/pipeline.ts` now calls it; its outcomes did not change. Try it offline with `npm run sample:workflow`.

| Step | Done by | Code |
| --- | --- | --- |
| triage | code + decision port (`triager` persona named) | `triage.ts` |
| recall | code | `memory.retrieveRelevantMemories` |
| plan (optional, off by default) | `planner` persona, read-only; then a `work-plan` gate a person answers | `plan-stage.ts`, `plan-resume.ts`, `plan-revise.ts` |
| implement | `coder` persona; runs `PREPARE_COMMANDS` first when set ([ADR 0074](../decisions/0074-workspace-prepare-step.md)) | `launchAgent` |
| verify | code; heal by the `fixer` persona, review inside the same attempt | `runVerifyAttempt` in `engine.ts`, `verify.ts`, `review.ts` |
| dispatch | code + VCS (`release-writer` persona named); measures change risk when `CHANGE_RISK_MODE` is on | `vcs/*.ts`, `change-risk/measure.ts` |

By default review is the score gate. With `REVIEWER_ADAPTER=persona-agent`, the `reviewer` persona (and `code-reviewer` if named in `REVIEW_PANEL`) review as read-only agents, and their findings go into the repair prompt ([ADR 0072](../decisions/0072-reviewer-findings-and-panel.md)).

Heal and review stay inside `verify`, because one attempt has always meant "verify, then heal or review". The attempt cap (3) and the quarantine branch stay as they are. The engine owns the cap now. Steps name personas, and the engine checks those names exist. The agent runner does not take a persona id yet, so file and tool rules are not applied to the agent run itself.

**Steps pass data through their outputs.** The recall step's output is the list of lessons it found. `implement` takes the model tier (`high` or `low`) from the triage step's output and the lessons from the recall step's output, through the engine's `previous` (the outputs of the earlier steps). It does not take them from memory kept inside the runtime. So a run that re-enters at `implement` after a pause, with those outputs saved and handed back, still gets the right tier and lessons. For such a run, `workItemFromStored` builds the ticket from a stored redacted copy (secrets and email addresses masked), and falls back to the event's title and body without acceptance criteria when no valid copy is given. The plan stage in [ADR 0130](../decisions/0130-stages-as-data.md) is what pauses ticket-to-pr and re-enters it at `implement`. `src/workflows/ticket-to-pr-events.test.ts` pins the ordered run events of fixture tickets (pass first time, heal once, quarantine, `max attempts: 1` in the ticket, triage skip, baseline failure and an idle agent), so a later change to the steps cannot change them unnoticed. When a stored triage or recall output is there but cannot be read, the run logs a warning naming only the step and goes on with tier `low` or no lessons.

**The plan stage (built; off unless `factory.json` switches it on).** A plan is a short, ordered list of the code changes to make, written by the `planner` persona before any file is edited. `runTicketToPr(item, deps, { plan: {} })` adds a `plan` step between recall and implement (`src/workflows/plan-stage.ts`). The planner reads a temporary copy of the base branch in `.plan/<ticket>` beside the ticket worktrees. The copy is removed before the step returns, even after an error; a copy left by a crashed run is cleared first. These checks stop the run with no retry:

- no persona registry is given, so nothing could check the planner persona;
- the planner persona lists `write-file`;
- the agent program cannot be held to a tool list (only `codex` and `claude-code` can; `scion`, `hermes` and `scripted` are refused for the `plan` role);
- after the run, `git status` in the copy shows a changed or new file, or its HEAD (the commit it points at) moved. Files git ignores are not seen by this check; the tool list is what stops the planner writing them.

A stop at the plan step reports `blocked` with the line "stopped at the plan step: <reason>; no branch was created", because no worktree or branch exists yet. An answer that is not a valid plan (a JSON object listing the steps, each with the files it touches, and the risks) uses one attempt (1 by default, at most 3). The planner gets the same idle limit as implement. The plan is masked (secrets and email addresses) and goes into the implement prompt as untrusted text: it guides the coder but cannot widen what it may change, and review still judges the change against the acceptance criteria. It runs only for tickets from the webhook, never for scan tickets, defect fixes, resumed branches or catalogue-routed events.

The flow with it on, from a webhook ticket to a pull request:

1. **triage** and **recall** run as always.
2. **plan**: the planner writes the plan, and the run opens a `work-plan` gate (a saved stop that waits for a named person) and pauses. The ticket's outcome is `awaiting_review`; no worktree exists while it waits.
3. **The person answers** at the gate (see [Plan review](../guide/plan-review.md)):
   - **approve**, or **edit and confirm**: a resume job (queue key `plan-resume:<gate id>`) runs **implement**, **verify** and **dispatch** with the approved plan in the prompt, and opens the pull request;
   - **reject with a reason**: while change requests are left (`plan.maxRevisions`), the planner runs again with the reason, and a new gate opens; at the limit the run ends and a person takes the ticket on;
   - **no answer** before the gate expires: the run ends as failed with the fault code `GATE_EXPIRED`.

Try it offline with `npm run sample:workflow -- --plan`, or `npm run sample:workflow -- --plan --reject` for a round of changes first. The sample answers the plan step with a fixed plan, because the offline `scripted` runner cannot be held to a tool list.

**Two names for a stop before any worktree exists.** Such a stop (at triage, recall or plan, or a non-hook failure before implement creates the worktree) keeps no branch. The job result (`TicketOutcome`, what the gateway and `factory resume` read) reports it as `blocked`, with "no branch was created" in the reason. The engine's own result, which the `afterOutcome` hook receives as its outcome and the "workflow stopped" log line names, still says `quarantined` when the cause was a failure rather than a hook block. The run-event stream says neither: its `run.finished` event has the outcome `failed` for a block or a failure (a person's stop gives `cancelled`). The engine is shared with the defect and risk workflows, so it is left as it is; read the job result for what happened to the ticket.

**Lessons and setup stops.** A run marks the lessons it was given "helped" when its change is pushed ([ADR 0117](../decisions/0117-retire-lessons-that-keep-missing.md) retires lessons that keep missing). It marks them "missed" when it stops with cause `failed` after the agent worked: verify ran out of attempts or found no progress, an agent run failed or ran past its own time limit (`AGENT_TIMEOUT_MS`), the delivery check failed, or the change to push was not the change the review approved. Setup stops count neither way. `implement` keeps the recalled lessons only after the prepare step and the baseline check have passed, so a failed prepare, a repository whose checks were already failing, or a stop at the plan step has no lessons to mark. An agent run that never started sets a flag that stops the miss. That covers an agent program that could not be launched (the runner returns `notStarted`, fault `AGENT_NOT_STARTED`) and a run the spending limit (`COST_LIMIT`) refused, for the first edit, a repair or a reviewer on the agent review panel, whose review result then carries `notStarted`. On a review panel, one reviewer that cannot start is enough: the panel cannot approve without it, so another reviewer's rejection in that run does not count against the lessons either. The flag covers the whole run: if a later repair or review cannot start, the run marks no miss even when an earlier attempt did run. An idle timeout, a person's stop and a hook block have other causes and never count.

Hook points raised, in order: `beforeTriage`, `afterTriage`, `beforeAgentRun` (before the planner when the plan stage runs, before the first agent run and before each repair), `afterVerify`, `beforeReview`, `beforePullRequest`, `afterOutcome`. A block keeps the worktree on `quarantine/<id>` and returns `{ status: 'blocked' }`.

## defect-responder

Implementation status: built in `src/workflows/defect-responder.ts` (ADR 0035) and routed by the gateway when a routing rule names it. Checked live on a local server: a signed defect reaches the workflow and its run events are readable. The fix step is built and tested offline only; a real model has not been tried.

This workflow answers a defect or an alert with a cited diagnosis. By default it suggests; it does not fix.

```mermaid
flowchart LR
  I[intake] --> R[retrieve]
  R --> D[diagnose]
  D --> P[propose]
  P --> O[route / owner]
  O --> C[suggestion comment]
  C --> G{confidence >= threshold<br/>AND gate allows?}
  G -- no --> E[stop]
  G -- yes --> T[hand-off: ticket-to-pr]
```

1. **Intake.** Check the event, redact it, drop repeats by fingerprint. See [pluggable-edges.md](pluggable-edges.md).
2. **Retrieve.** Use RAG (retrieval-augmented generation: look things up first, then give them to the model). The default adapter is SQLite FTS5 (the full-text search already used for lessons). It searches past incidents, lessons, runbooks, ADRs and a code symbol index (a list of functions and types with their file and line). An optional embeddings adapter (meaning-based search with vectors) can run a local model. Both return `RetrievedItem`s with a `Citation`.
3. **Diagnose.** The `diagnostician` persona writes a short diagnosis. Every claim must cite a retrieved item. A claim with no citation must be labelled `hypothesis`. The output schema enforces this; output that breaks it is rejected.
4. **Propose.** The persona proposes a fix in words and lists the files it would touch, with a confidence from 0 to 1.
5. **Route / owner.** `OwnerPort.suggest(files, event)` returns owners with evidence (for example a CODEOWNERS line). This is a suggestion only.
6. **Suggestion comment.** Post the diagnosis, citations, proposal and owner on the ticket or the incident.
7. **Fix PR, only when both are true:** confidence is at or above the threshold, *and* the human gate allows it. Then the workflow hands off to `ticket-to-pr`.

Rules:

- **Read-only on production.** No step gets write credentials for a production system. Retrieval reads copies, not live systems.
- **Lessons.** When a human confirms a resolution, it is saved as a lesson in the memory store. Unconfirmed guesses are never saved.

## risk-capture

Implementation status: built and wired when `RISK_TAXONOMY_PATH` is set. See [risk-capture.md](risk-capture.md).

## Open questions

1. What confidence threshold opens a fix PR? Is it one number, or one per service?
2. Who builds and refreshes the code symbol index, and how often?
3. Where does the incident history come from: a tracker, an export, or both?
4. Which embeddings model is allowed to run locally, if any?
5. ~~Should ticket-to-pr keep its current code path while the workflow runner is built, or switch at once?~~ Switched at once; see ADR 0019.
