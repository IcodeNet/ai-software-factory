# 0130. Stages as data: an optional plan stage first, a general blueprint later

- **Status:** proposed
- **Date:** 2026-12-03

This is parity plan step 2 in [02-how-we-build-it.md](../software-factory/02-how-we-build-it.md) ("Stages as data"). The number is 0130 because pull request #8 keeps 0129.

## Context

Other software factory platforms describe each workflow as a blueprint. A blueprint lists the stages, the agent that works each stage, transitions with conditions (skip a stage, or send work back for revision), and checkpoints where a person must decide. A common checkpoint is a review of the plan before any code is written.

This factory has the parts, but they are hard-coded:

- **Three workflows written in TypeScript.** They are `ticketToPrWorkflow` in `src/workflows/ticket-to-pr.ts`, `defectResponderWorkflow` in `src/workflows/defect-responder.ts` and `riskCaptureWorkflow` in `src/workflows/risk-capture.ts`. Each is a `Workflow` value (`src/ports/workflow.ts`) plus a runtime built in code.
- **A linear engine.** `runWorkflow` in `src/workflows/engine.ts` runs the steps in order. Each step gets 1 to 3 attempts (`MAX_STEP_ATTEMPTS`, `clampAttempts`). When a step runs out of attempts, is blocked or goes idle, the required `quarantine` handler takes over. A step that returns `skipped` ends the whole run. There are no back edges.
- **Tickets mostly skip the catalogue.** A ticket from the webhook (`POST /webhooks/jira-or-ado`) or a scan is queued in `src/gateway/index.ts` as `processTicket` (`src/gateway/pipeline.ts`), which calls `runTicketToPr` directly. A defect fix calls `runTicketToPr` from `fixWithTicketToPr` in `src/workflows/defect-responder.ts`. `scripts/resume-ticket.ts` builds the runtime with `resumeFromBranch` and, optionally, PR `feedback`. Only `WorkEvent`s of kind `ticket` from `POST /sources/:id` reach ticket-to-pr through the `WorkflowCatalog` in `src/gateway/edges.ts`.
- **Human gates exist, but not for tickets.** `SqliteGateStore` (`src/gate/sqlite-gate-store.ts`) provides expiry, a required role, a named final confirm and an append-only audit log. Expiry is lazy: it is checked when a gate is read or decided and in `listPending`, and nothing fires when a gate expires. `resumeFromGate` (`src/gate/resume.ts`) re-enters a confirmed run at the step after the gate. Only a `confirmed` gate resumes. The `onConfirmed` hook in `src/gateway/edges.ts` resumes only `risk-capture` and `defect-responder`. The gate router (`src/gate/http.ts`) has `onConfirmed` and `beforeConfirm` hooks, and nothing for a rejection.
- **A planner persona that no step runs.** `personas/planner.md` (tools `read-file` and `search-code`, output `work-plan`) is in `DEFAULT_PERSONA_IDS` (`src/personas/loader.ts`). The `work-plan` schema is in `src/personas/output-schemas.ts`. No workflow step names the planner. `AGENT_ROLES` in `src/ports/agent-runner.ts` has `implement`, `repair` and `review` only.
- **Run state lives in a closure.** In ticket-to-pr, `implement` reads `state.triage` and `state.lessons` from the closure `RunState`. A resume builds a fresh runtime, so this state would be lost. The resume point holds only a `RedactedWorkEvent`, and `eventFromResumePoint` drops `raw`. So `workItemFromEvent` falls back to the event title and body, and the acceptance criteria become `''`.
- **`factory.json` (ADR 0126)** is read by the gateway when `FACTORY_DEFINITION` names it. Every field maps onto an existing setting.

The safety layers listed in 02-how-we-build-it.md must not get weaker: the baseline check, fenced personas, verify (tests, heal and review), the rule that the factory never merges, and quarantine.

## Decision

Version 1 is small and typed. The general blueprint model is phase 2.

1. **A typed `workflows.ticketToPr.plan` section in `factory.json`.** It holds `{ enabled, maxAttempts, maxRevisions, gate: { expiryHours } }` and nothing else. It switches on one optional stage, `plan`, between `recall` and `implement` in ticket-to-pr. It does not add a general stage list.
2. **The planner writes a `work-plan`. A person approves it, edits it or asks for changes. The approved plan goes into the implement prompt.**
3. **The plan checkpoint is the only checkpoint.** It sits before `implement`, so a run never pauses after a worktree exists.
4. **The stage applies only to new tickets that `processTicket` runs from the webhook** (and from ledger recovery of those jobs). It is off for scan tickets, defect fixes, `resumeFromBranch` and PR-feedback runs, and catalogue-routed events (see "Where the plan stage runs").
5. **The section changes ADR 0126 rule 3**, which says "only what maps onto an existing setting". It is read into the ticket-to-pr runtime, not into an environment setting, because a nested gate policy does not fit the env format. It still follows the other 0126 rules: strict schema, no secrets, `schemaVersion: 1`.
6. **The general blueprint model (stage list, locked steps, conditions, revision loops) waits for phase 2**, when a second optional stage exists. Its rules are written down below so that version 1 does not close that door.

### The section

```json
{
  "schemaVersion": 1,
  "name": "acme-widgets",
  "workflows": {
    "ticketToPr": {
      "plan": {
        "enabled": true,
        "maxAttempts": 1,
        "maxRevisions": 1,
        "gate": { "expiryHours": 48 }
      }
    }
  }
}
```

| Field | Range | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Runs the plan stage for new tickets. |
| `maxAttempts` | 1 to 3 | 1 | Planner attempts per round. A bad `work-plan` output or a failed agent run uses one attempt. |
| `maxRevisions` | 0 to 2 | 1 | How many times a person may ask for changes before the run stops. |
| `gate.expiryHours` | 1 to 168 | `GATE_EXPIRY_HOURS` | When the plan gate expires. |

Validation rule: `maxAttempts × (maxRevisions + 1) ≤ 6`. The schema is strict, so unknown keys are refused. Each build step's schema accepts only fields the runtime of that step already honours (see the build plan). There is no `requiredRole` field: the gate always asks for `gate-approver`, the one role the shared token grants (`GATE_APPROVER_ROLE` in `src/gate/types.ts`). There is no `requireSecondPerson` field either (see "Owner questions").

The verify attempt count does not change. It stays `attemptsForTicket(MAX_ATTEMPTS, acceptance criteria, description)` (`src/gateway/attempt-request.ts`), which is the smallest of the `MAX_ATTEMPTS` setting, the hard cap of 3 and a "max attempts" line in the ticket.

### Where the plan stage runs

| Entry point | Code | Plan stage |
| --- | --- | --- |
| Webhook ticket | `createApp` `submit` → `processTicket` → `runTicketToPr` (`src/gateway/index.ts`, `src/gateway/pipeline.ts`) | on when enabled |
| Ledger recovery of a webhook job | `jobRebuilder` → `processTicket` (`src/ledger/wire.ts`) | on when enabled, only when the stored payload says `origin: 'webhook'`. This is the same ticket, so it still stops at the plan gate. |
| A future ticket poller that queues through the same `submit` | not built | on when enabled |
| Scan or self-improve ticket | `wireScans` `submit` → `processTicket` | **off**. The scanner wrote the ticket, and `SELF_IMPROVE_MODE` already decides how much a person sees (ADR 0107). |
| Defect fix | `fixWithTicketToPr` → `runTicketToPr` | **off**. A person already approved the fix at the `fix-approval` gate. |
| Resume from a branch, PR feedback | `scripts/resume-ticket.ts` (`resumeFromBranch`, `feedback`) | **off**. The code exists already; a plan would have nothing to steer. |
| `WorkEvent` of kind ticket from `POST /sources/:id` | `WorkflowCatalog` in `src/gateway/edges.ts` | **off** in version 1, until the catalogue and `processTicket` share one ticket runtime builder |

To do this, `runTicketToPr` gets an option `plan?: PlanOptions`. Only `processTicket` passes it, and only for webhook jobs; the scan `submit` passes a flag that leaves it out. The other callers leave it out, so they behave as today without any check of their own. Today a recovered job cannot tell a scan ticket from a webhook ticket, because both are stored by `workItemRecord` (`src/ledger/wire.ts`). So the work-item payload gets an `origin: 'webhook' | 'scan'` field. This is additive JSON. An old row without the field counts as `scan`, which means no plan, so old rows behave as today. `jobRebuilder` passes `PlanOptions` only when `origin` is `webhook`.

### The plan stage

1. **Read-only checkout.** The stage makes a temporary detached worktree from the base branch so the planner can read the code. It removes the worktree before the stage returns, even after a throw. `implement` still creates `ai-factory/<ticket>` later. So a pause leaves no worktree behind, and `cleanup` has nothing to remove.
2. **The persona is pinned to `planner`.** The step id and persona are fixed in code: `{ id: 'plan', persona: 'planner' }` goes into the ticket-to-pr definition only when the stage is on. A project may narrow the planner through `PERSONAS_DIR`. The narrow-only check is `narrowingViolations` in `src/personas/policy.ts`, applied by the loader in `src/personas/loader.ts`. A persona cannot be chosen per step: ticket-to-pr reads the persona with `stepPersona`, which looks up the `ticketToPrWorkflow` constant.
3. **The `plan` role.** A new value `plan` is added to `AGENT_ROLES`. It uses the review runner (`AGENT_RUNNER_REVIEW`) by default. The run is read-only because of two checks, not because of the runner: a run with role `plan` is refused before it starts when the persona lists `write-file`, and any change left in the worktree afterwards refuses the result.
4. **Prompt and output.** The ticket goes in an `untrustedBlock` (ADR 0127), followed by the recalled lessons. The output is checked with `checkOutput('work-plan', ...)` and redacted with `src/gate/redact.ts` before it is stored.
5. **Gate.** A gate opens with one item of type `work-plan`. Its policy is `requiredApproverRole: 'gate-approver'`, the configured expiry and `requireSecondPerson: false`. The step returns `paused`. `toTicketOutcome` gets a new outcome `awaiting_review` with the gate id; today it maps `paused` to `blocked`. A notice goes out through `NotifyPort` when one is set, as `defect-responder` does.
6. **No gate without a way to approve.** Enabling the plan stage while `GATE_APPROVE_TOKEN` is unset stops startup with a Fix line. Without the token, `createGateRouter` has no routes, so no one could ever approve.
7. **The plan steers implement but does not bind it.** The accepted plan goes into the implement prompt as an `untrustedBlock` with a new source `plan`, because it is model output. It does not widen the coder's file policy. Verify and review still judge the diff against the acceptance criteria.

### Resume point

The plan gate's resume point holds:

- the redacted event, as today,
- the **redacted work item**: `id`, `title`, `description` and `acceptanceCriteria`, each passed through the gate redactor,
- the outputs of `triage` and `recall`,
- `revision`, the number of change requests used so far, kept server-side in the resume point and never taken from the request.

The resumed run builds its `WorkItem` from this stored copy. **A resumed run sees the redacted ticket text**: values that look like secrets and email addresses are masked in the prompts the implement agent and the reviewer get. An unpaused run does not mask them, and the PR body says when a run was resumed. `implement` reads triage and recall from `input.previous` (the resume seeds it), not from the closure. Otherwise the tier would fall back to `low` and the lessons would be lost.

### Decisions at the gate

- **Approve, or edit and confirm.** `beforeConfirm` (`src/gate/http.ts`) re-checks every edited plan with `checkOutput('work-plan', ...)`. An invalid plan is refused with `409`. A valid edited plan is redacted again. `add` decisions are refused for a `work-plan` gate, through a new item-type rule in the store. After the confirm, `onConfirmed` enqueues a resume job (below), and the job resumes at `implement`.
- **Changes requested.** A reviewer rejects the plan item and gives a reason, so the gate becomes `rejected`. This needs two new pieces: an `onRejected` hook in `createGateRouter`, and a `claimRevision(gateId)` in the store that works like `claimResume`, so that a revision runs exactly once. If `revision < maxRevisions`, a job re-runs `plan` with the reason as feedback, in an `untrustedBlock` with source `reviewer findings`. It then opens a new gate with `revision + 1`. **One reject click starts an agent run.** The gate page says so beside the button. Once `revision` reaches `maxRevisions`, a reject stops the run with outcome `ignored` and `needsHuman: true`.
- **Expiry.** A sweep calls `expireDue()` when the gateway starts and every 15 minutes after that. For each expired `work-plan` gate, it writes a `run.finished` event with outcome `failed` and a new fault code `GATE_EXPIRED` (`src/fault/taxonomy.ts`). It also marks the ticket's ledger row: the latest `work-item` row with `job_key` equal to the ticket id and result `awaiting_review`. That row moves from `done` to `failed` with result `plan_expired`, through a new `markPlanExpired` method that changes only a row in that exact state. No worktree exists, so nothing is quarantined and nothing is deleted.

### Resume jobs and the ledger

- The resume runs as a job on the same `JobQueue`, so tickets still run one at a time. Its ledger payload is a new kind, `{ kind: 'plan-resume', gateId, decision: 'confirmed' | 'revise' }`, added to `payloadSchema` in `src/ledger/wire.ts`. The ledger stays additive, because the payload is JSON in an existing column.
- The queue key is `plan-resume:<gateId>`, so the job is idempotent by gate id. The job is written to the ledger **before** the claim is taken. The job takes the claim (`claimResume` or `claimRevision`) as its first act.
- **Recovery needs the job ledger.** Enabling the plan stage while `JOB_LEDGER_ENABLED` is not `true` stops startup with a Fix line (`JOB_LEDGER_ENABLED=true`). Without the ledger, a confirmed plan whose resume job was lost in a restart could never run.
- After a restart, `recover()` picks up a `plan-resume` row that is still `queued` or `running`. If its gate was claimed but the job did not finish, the rebuilt job skips the claim (the ledger row is its proof of ownership) and runs again under the same key. So a crash between the claim and the run cannot lose the ticket.
- **A ticket that arrives again while its plan is in flight is dropped as a duplicate.** The webhook `submit` drops it in three cases: a `work-plan` gate for that ticket (by `correlationId`) is open; a `plan-resume` job for one of that ticket's gates is `queued` or `running` in the ledger; or the ticket's latest `work-plan` gate is `confirmed` or `rejected` but its resume or revision job has not finished. `JobQueue` keys alone do not catch this, because the first job has already finished at the pause.

### Counting agent runs

An agent run here means one of these: the implement run, a repair or refinement run, one review round (a panel counts as one round), or one planner run. Today's ticket-to-pr is at most 6 runs: implement (1), then three verify attempts. Each verify attempt has one review round, and each attempt but the last can also have one repair or refinement. So that is 1 + (2 + 2 + 1) = 6. The rule `maxAttempts × (maxRevisions + 1) ≤ 6` keeps the planner at 6 or fewer, so one ticket's run chain is at most 12. This is a ceiling on loops. It is not a cost control; `COST_LIMIT` stays the cost control (ADR 0104).

## Migration

- **No section, or `enabled: false`: today's behaviour.** `ticketToPrWorkflow` keeps its five steps, and `definitionToSettings` output is unchanged.
- **Event-sequence test.** A test runs a set of fixture tickets through `runTicketToPr` with the scripted runner: pass first time, heal once, quarantine, triage skip, and baseline failure. It compares the ordered run events (type, step, outcome, without ids or times) with no section and with the section present but disabled. The two must match exactly. `npm run replay:golden` must not change.
- **Storage.** The only new things stored are gates of type `work-plan` in the existing gate tables and a new ledger payload kind. No migration step is needed, and old database files keep opening.
- **Older gateways** refuse a `factory.json` that has a `workflows` section, because unknown keys are refused. That is intended: the file is newer than the gateway.

## The console Pipeline screen

`stagesFrom` in `ui/src/pipeline-model.ts` gets a `Plan` box between Recall and Implement. The box shows "off" or "on: at most N revisions, gate expires after H hours". Beside it are a gate node with the number of `work-plan` gates waiting now, and a dashed arrow back labelled "changes requested, at most N". The screen stays read-only for this section. It has a **Copy JSON snippet** button that copies the `workflows.ticketToPr.plan` block to paste into `factory.json`, because changes to the definition go through a pull request. The usual UI rules apply: a check in `scripts/ui-check.ts`, no sideways scroll at 390 px, and 4.5:1 contrast in both themes.

## Build plan

Each step is one pull request of less than about 600 changed lines, with its tests. Each step's schema accepts only what that step's runtime honours. Each step runs the full check list in AGENTS.md, including `replay:golden`.

| # | Pull request | Schema accepts | Tests it needs |
| --- | --- | --- | --- |
| 1 (done) | `implement` reads triage and recall from `previous`, and ticket-to-pr builds its `WorkItem` from a stored redacted copy when one is given. No behaviour change. Adds the event-sequence test. | nothing new | A tail resume at `implement` with seeded triage `high` runs on tier `high` with the seeded lessons and the stored acceptance criteria. Existing ticket-to-pr tests and the golden replay do not change. |
| 2 (done) | The plan stage without a gate: `plan` role, refusal of `write-file` personas, read-only checkout, `work-plan` check, plan in the implement prompt. Reachable from tests only, through `PlanOptions`; no production caller passes it until step 3 adds `origin`. | nothing new | A diff from the planner refuses the run. A persona with `write-file` is refused. Bad output uses an attempt. The plan is redacted and appears in an untrusted block. The temporary worktree is removed after a throw. Defect fix, resume, scan and catalogue paths never plan. The event-sequence test passes with the stage disabled. |
| 3 (done) | Approve and resume: the gate, the `awaiting_review` outcome, the `plan-resume` ledger kind, recovery of a claimed-unfinished job, the duplicate drop, the `origin` field on work-item payloads, the `GATE_APPROVE_TOKEN` and `JOB_LEDGER_ENABLED` startup checks, and the edited-plan re-check with `add` refused. Every place that reads ticket outcomes learns `awaiting_review`: `finalStateOf` in `src/gateway/job-queue.ts` (it finishes as `done`, not held), `resultOf` in `src/gateway/job-result.ts`, the dashboard job states in `ui/src/jobs.ts` and `ui/src/dashboard.tsx`, `src/metrics/summary.ts` (not counted as delivered), and the outcome types in `scripts/replay-golden.ts`. | `plan.enabled`, `plan.maxAttempts`, `plan.gate.expiryHours` (expiry is honoured when the gate opens and by the store's lazy check) | Confirm resumes at `implement` once, even after a double confirm. An edited plan reaches the prompt, and an invalid edit gets `409`. An `add` is refused. A restart after the claim re-runs the job. A re-delivered ticket is dropped in each of the three in-flight cases. A recovered scan row, or an old row with no `origin`, never plans. Startup without the token, or without the job ledger, fails with a Fix line. An `awaiting_review` job shows as waiting on the dashboard and is not counted as delivered. No worktree is left after a pause. |
| 4 (done) | Changes requested and expiry: the `onRejected` hook, `claimRevision`, the revision count in the resume point, and the expiry sweep with `GATE_EXPIRED` | `plan.maxRevisions`, and the `≤ 6` rule | A reject with a reason re-runs `plan` once with the feedback and opens gate `revision + 1`. A reject at the limit stops with `needsHuman`. A revision count sent in the request is ignored. An expired gate writes one event and quarantines nothing. |
| 5 | Pipeline screen: the Plan box, the gate node and the copy button | nothing new | Model tests for on and off. A browser check for the box, the loop label and the copied snippet. The 390 px and contrast checks. |
| 6 | Docs: `workflows.md`, `factory-definition.md`, `human-gates.md` (the two-gate pattern for tickets), the example definition, a plan-gate mode for `sample:workflow`, and this record moved to `accepted` | nothing new | `npx vitest run src/docs`. The sample runs offline. |

**Step 1 is built.** The recall step's output now carries the lessons (`{ lessons: Episode[] }`, an `Episode` being one stored lesson) instead of their count. `implement` reads them and the triage tier through `lessonsFromPrevious` and `tierFromPrevious` in `src/workflows/ticket-to-pr.ts`. `workItemFromStored` builds the ticket from a stored copy; nothing stores one yet, because the resume point only gains the work item in step 3. The event-sequence test is `src/workflows/ticket-to-pr-events.test.ts`. With no `workflows` section yet, it compares each fixture's events with a written-down list. Later steps run the same fixtures with the plan stage present but switched off, and the lists must still match.

**Step 2 is built.** The plan stage is `runPlanStep` in `src/workflows/plan-stage.ts`. `runTicketToPr` runs it between recall and implement only when its options carry `plan` (a `PlanOptions` value, which holds only `maxAttempts`), and never with `resumeFromBranch`. The step id and the `planner` persona are fixed in `PLAN_STEP`. The step makes a detached checkout of the base branch in `.plan/<ticket>` beside the ticket worktrees (`createReadOnly` in `src/vcs/git-workspace.ts`, which clears a stale folder first), runs the planner with the new agent role `plan`, and removes the checkout in a `finally`, so it is gone even after a throw. The `plan` role goes to the review runner (`runnerIdsByRole` in `src/adapters/registry.ts`), and is refused on a runner that cannot be held to a tool list (`scion`, `hermes`, `scripted`). Four checks keep the run read-only: the step refuses to run without a persona registry, and refuses a planner persona that lists `write-file`, before any agent runs; the persona guard (`withPersonaGuard` in `src/adapters/agent/persona-guard.ts`) refuses a `plan` run for such a persona and refuses one that changed any file; and the step refuses the result when `git status` in the checkout is not clean or its HEAD moved (`readOnlyChanges`). Every refusal, including the guard's, ends the run with no retry and reports `blocked` with "stopped at the plan step: <reason>; no branch was created" (`toTicketOutcome`), because no branch exists to keep. The same report applies to any stop before a worktree exists; before this, such a stop named a quarantine branch that was never pushed. An answer that is not a valid `work-plan` (the planner's JSON list of steps, each with the files it touches, and risks) uses one attempt. The planner gets implement's idle limit. The accepted plan is masked with `redactGatePayload` (`src/gate/redact.ts`) and becomes the step's output; `implement` reads it from `previous` and puts it in the prompt in an untrusted block with the new source `plan` (ADR 0127). No production caller passes `PlanOptions` yet, not even for webhook jobs. Telling a webhook job from a scan job after a restart needs the `origin` field, which is step 3, so `processTicket` starts passing it there. Nothing in `factory.json` reaches the stage: the definition schema still refuses a `workflows` section. The tests are in `src/workflows/plan-stage.test.ts`; the event-sequence test is unchanged.

**Step 3a is built.** Step 3 is split in two pull requests at the gate: 3a opens the gate, and 3b (the `plan-resume` ledger kind, recovery of a claimed but unfinished resume, and the duplicate drop) carries a confirmed plan on to `implement`. So in 3a the definition schema accepts the `workflows.ticketToPr.plan` section with `maxAttempts` and `gate.expiryHours`, but refuses `enabled: true` with "cannot be true yet", and the stage cannot be switched on half-built. What 3a adds:

- **The gate.** When `PlanOptions` carries `gate`, an accepted plan opens a `work-plan` gate (`openPlanGate` in `src/workflows/plan-stage.ts`) with the policy above and returns `paused`. The resume point keeps the masked work item in a new optional `workItem` field of `ResumePoint` (`src/gate/types.ts`), and the `triage` and `recall` outputs. The read-only checkout is removed before the gate opens; if it cannot be removed, the run stops with no branch and no gate. The masked plan is checked again, because masking can lengthen a line past the work-plan limit; a plan that fails uses an attempt. A run stopped while the checkout was being removed opens no gate. A notice goes to the `plans` channel through the notify adapter; a notice that fails is logged, and the gate stays open. A gate that cannot be opened stops the run with no branch.
- **`awaiting_review`.** `toTicketOutcome` maps a pause at the `plan` step to `{ status: 'awaiting_review', ticketId, gateId }`. `finalStateOf` leaves it `done`. `resultOf` writes "waiting for a person to review the plan at gate <id>", and `isAwaitingReviewJob` (`src/gateway/job-result.ts`) reads that line back. The ticket gets no write-back comment. `GET /jobs` marks such a job `awaitingReview: true`, so the Dashboard shows "Waiting for plan review" with what to do, keeps it with the waiting jobs and leaves it out of the finished count (`ui/src/jobs.ts`). `src/metrics/summary.ts` counts it neither as a finished ticket nor as delivered. The golden replay's outcome list and `factory bench`'s "stopped for a person" know it.
- **`origin`.** A work-item ledger payload now carries `origin: 'webhook' | 'scan'` beside the item, not inside it, because the item's own `origin` is already the ticket's address on its tracker. `jobRebuilder` passes `webhook` only for a row that says so; an old row, or an unknown value, counts as `scan`. The gateway passes `PlanOptions` (always with the gate) only to webhook jobs and to recovered rows with `origin: 'webhook'` (`webhookPlanOptions` in `src/gateway/index.ts`).
- **Startup checks.** `planStageStartupProblems` (`src/definition/plan-section.ts`) stops startup with a Fix line when the stage is on without `GATE_APPROVE_TOKEN` or without the job ledger. `planStageFrom` reads the section; `layerDefinition` returns it as `plan` only when `enabled` is `true`. `definitionToSettings` is unchanged.
- **Decisions.** `beforeConfirm` in `src/gateway/edges.ts` re-checks every plan on a ticket-to-pr gate with `checkOutput('work-plan', ...)` (`assertPlansValid`) and refuses an invalid one with `409`; the store has already masked the edit. An `add` on a `work-plan` gate is refused in the store (`SINGLE_ITEM_TYPES`). `onConfirmed` does nothing for a ticket-to-pr gate until 3b.

The tests are in `src/workflows/plan-stage.test.ts`, `src/gateway/edges-plan-gate.test.ts`, `src/definition/plan-section.test.ts`, `src/ledger/wire.test.ts`, `src/gateway/job-result.test.ts`, `src/metrics/summary.test.ts`, `src/gateway/index.test.ts`, `ui/src/jobs.test.ts` and one browser check in `scripts/ui-check.ts`. The event-sequence test and the golden replay are unchanged.

**Moved to step 3b by the review of 3a.** Step 3b must also do these, or the stage stays off:

- **Check the confirmed plan again on resume.** `planFromPrevious` drops a plan it cannot read and goes on without one, so the resume must refuse a confirmed plan that is not a valid work plan instead (or the store must check it inside the confirm transaction). The `beforeConfirm` check in 3a is not enough on its own, because it runs outside that transaction.
- **One gate per ticket after a recovery.** Ledger recovery can run a webhook job again after its gate was saved but before the job was marked done. Gate ids end in a random part, so the second run would open a second gate, and the submit duplicate drop does not cover recovery. 3b must reuse the open `work-plan` gate for that ticket (by `correlationId`), or give the gate an id fixed by the ticket.
- **Clear "waiting for plan review".** `GET /jobs` marks a job `awaitingReview` from its result line alone, so the mark stays after the gate closes, and the ticket's last ledger row is never counted as finished. 3b (for a confirm) and step 4 (for a reject or an expiry) must clear it, for example when the resume or revision job writes the ticket's next row.

**Step 3b is built.** The stage can now be switched on (`enabled: true`); `maxRevisions` stays refused until step 4.

- **The resume job.** `onConfirmed` queues `resumePlan` (`src/workflows/plan-resume.ts`) under the key `plan-resume:<gateId>` with the ledger payload `{ kind: 'plan-resume', gateId, decision: 'confirmed' }` (`planResumeRecord` in `src/ledger/wire.ts`). The queue writes the row before the job runs, and the job takes `claimResume` first. It rebuilds the ticket from the resume point's masked work item, seeds triage and recall, and runs the tail from `implement` with the confirmed plan as the `plan` output. The plan is checked with `checkOutput('work-plan', ...)` first; an invalid one ends `blocked` with "the confirmed plan is not a valid work plan" and no branch, instead of being dropped by `planFromPrevious` (item a). The pull request carries a line saying the run resumed from masked ticket text (`resumedNote`).
- **Recovery.** `jobRebuilder` rebuilds a `plan-resume` row with `recovered` true. A recovered job whose claim is already taken runs again when the gate is confirmed. This assumes one gateway per database, the job ledger's own rule: the claim makes a double confirm resume once, but two gateways recovering the same file could both run a recovered row. Without a resume runner the row is not rebuildable and is marked failed, as for any unknown payload.
- **A lost confirm.** A confirm whose resume could not be queued (the queue was shutting down, or the ledger write failed) is logged at error level. At startup, after recovery, `reconcilePlans` queues the resume of every confirmed plan gate whose claim was never taken and that has no `plan-resume:<gateId>` row; it is idempotent by key (`confirmedUnresumed` in the gate store). A crash between the confirm and the enqueue is covered the same way.
- **One gate per ticket (item b).** Before planning, the plan step looks for the ticket's newest `work-plan` gate (`latestFor` in the gate store, by `correlationId`). If it is still open or decided, the step pauses at that gate without running the planner. This was chosen over a gate id fixed by the ticket: a ticket may need a second gate later (after a reject, an expiry, or once step 4's revisions exist), and a fixed id would clash with the old row; reusing also saves a planner run.
- **Duplicate drop.** With the stage on, the webhook submit asks `planStanding` where the ticket's plan stands. It answers `already_queued` and queues nothing when the newest plan gate is open or decided, or confirmed with its resume job queued or running. Whether a confirmed gate's resume is over is read from the gate's own claim first (`wasResumed` in the gate store, `resumeStateOf`), because finished ledger rows are purged after `JOB_LEDGER_RETENTION_DAYS`: a gate whose claim was taken counts as finished once no resume job is queued or running, so a ticket sent again after the purge plans afresh, and the plan step does not wait at the old gate either. When the gate is confirmed, its claim was never taken and no resume job was ever written, the submit queues that resume instead of the ticket, so a lost confirm cannot make every re-delivery drop forever. A rejected or expired gate drops nothing; step 4's revision job adds the last case. A failed lookup answers `500`, so the sender retries. With the stage off nothing is looked up.
- **Clearing "waiting for plan review" (item f).** When the resume starts, the ticket's ledger row moves from the waiting line to "plan approved at gate <id>; the run is going on as job plan-resume:<id>", and when it ends, to the resumed run's result and state (`replaceResult` in `src/ledger/job-ledger.ts`, which changes only a `done` row with that exact result). So the Dashboard stops showing the mark, and the ticket counts as finished and, with a pull request, delivered. A reject (the new `onRejected` hook in `createGateRouter`) moves the row to "plan rejected at gate <id>; the run ended with no branch", and an expiry to "plan expired at gate …". Expiry is lazy, so the row moves when the gate is next read (the Waiting on you panel, a re-delivery, or any gate call), through the store's `onExpired` listener. Both rows are finished and not delivered. The resume job's own row is not counted as delivered either (`isDeliveredJob` leaves out the `plan-resume` source), because the ticket row carries the same pull request.
- **Inbox.** A plan gate reads "Approve the plan, or edit it and confirm, before any code is written. Reject all ends the run; asking for changes is not built yet."
- **Races and crashes (from review).** A recovered ticket job that finds its gate confirmed but its resume job not finished (`resumeFinished` in the gate options, decided by `resumeStateOf` from the gate's own claim and the ledger) waits at that gate instead of planning again, by the same rule as `planStanding`. A reject or an expiry that lands while the plan notice is being sent ends the run with no branch ("the plan was rejected at gate … before the run paused"), because the waiting row did not exist yet. The startup sweep (`reconcilePlans`) also ends the waiting row of every rejected or expired plan gate, for a stop between that change and its row update. A recovered resume that finds the worktree of the interrupted run still there keeps it and stops with a Fix line (`git -C <repo path> worktree remove --force <worktree>`; sending the ticket again then plans afresh and waits for a new approval), because recreating the branch over it would fail and could lose edits. If the resumed run throws, the ticket row is set to `failed` with the error before it is passed on. While a resume runs, the ticket row reads "plan approved at gate …" and metrics leave it out of the finished tickets (`isPlanPendingJob`). The startup sweep's errors are logged and leave the gates for the next start or a re-delivery. With the stage off, the webhook submit stays synchronous, exactly as before.
- **Write-back.** With `TICKET_WRITE_BACK=on`, the resumed run's result is posted on the ticket, as for an unplanned webhook ticket (ADR 0131): the stored work item keeps the ticket's tracker address (`writeBackAfterResume`). The pause itself posts nothing.

The tests are in `src/workflows/plan-resume.test.ts` (the full path from webhook ticket to plan, gate, confirm, implement and pull request; one resume after a double resume; an edited plan in the prompt; a re-run after the claim; an invalid confirmed plan; the ticket row moving on; gate reuse; the in-flight cases), `src/gateway/edges-plan-gate.test.ts` (one ledger row after a double approve, the error log for a lost confirm, a reject ending the row), `src/ledger/job-ledger.test.ts` (`replaceResult` never touches an AEEP row, an older row, another result or a row that is not done), `src/gate/http.test.ts`, `src/ledger/wire.test.ts`, `src/gateway/app.test.ts` and `src/inbox/inbox.test.ts`. Until step 4, `maxRevisions` is fixed at 0: a reject stops the run.

**Step 4 is built.** `factory.json` accepts `plan.maxRevisions` (0 to 2, default 1) with the rule `maxAttempts × (maxRevisions + 1) ≤ 6`, checked with the defaults filled in.

- **The round is server-side.** Each plan gate's resume point holds `plan: { revision, maxRevisions, maxAttempts }`, written when the gate opens. A reject's follow-up reads it there; nothing in the request can set it.
- **A reject with changes left** (`onPlanRejected` in `src/workflows/plan-revise.ts`, called from the router's `onRejected` hook): the ticket row moves to "plan changes requested at gate <id>; re-planning as job plan-resume:<id>", and a `plan-resume` job with `decision: 'revise'` is queued. The key stays `plan-resume:<gateId>`: each round has its own gate, and a gate ends either confirmed or rejected, never both, so the gate id is already unique per revision, and recovery, the in-flight check and the sweep treat both follow-ups the same way. The job (`revisePlan`) takes `claimRevision` first (the store's `resumed_at` column, shared with `claimResume` for the same reason), so a double reject re-plans once. It re-runs `plan` with the reject reasons in an untrusted block with source `reviewer findings`, and opens a new gate for `revision + 1`. A restart re-runs a claimed revision under the same key, with one gateway per database.
- **A reject at the limit** moves the row to "plan rejected at gate <id> with no change requests left; … a person must take the ticket on", and the run ends as `ignored` with `needsHuman: true`.
- **Expiry.** `startPlanExpirySweep` (`src/workflows/plan-expiry.ts`) calls `expireDue()` at start-up and every 15 minutes, only with the stage on; shutdown stops it. It has its own timer beside the AEEP settlement sweep (ADR 0144), which rides the shared scan tick only when the AEEP switch is on; the two touch different tables. The store's `onExpired` listener (`onPlanExpired`) writes one `run.finished` event, outcome `failed`, fault `GATE_EXPIRED`, under the gate's id, and moves the row to `failed` with "plan gate expired at gate <id> …" through `replaceResult`. That reuses the one guarded row update, which changes only the newest `done` row holding the exact waiting line, so no `markPlanExpired` is needed. Nothing is quarantined or deleted; no worktree exists.
- **Also:** the inbox says one reject starts an agent run; the Dashboard shows a resuming or re-planning ticket as "In progress after plan review" (`isPlanInProgressJob`); `shellQuote` moved to `src/lib/shell-quote.ts`.
- **Status.** This record stays `proposed`: its own build plan moves it to `accepted` in step 6, with the docs and the Pipeline screen (step 5) that are part of the decision.

The tests are in `src/workflows/plan-revise.test.ts` (one revision with the findings and the new round; a double reject; a revision after a restart; the limit; one event per expired gate; the sweep and its stop), `src/gateway/edges-plan-gate.test.ts` (a revision count in the request is ignored), `src/workflows/plan-resume.test.ts`, `src/workflows/plan-stage.test.ts` (the schema rule) and `ui/src/jobs.test.ts`.

## Phase 2: the general blueprint, when a second optional stage exists

Phase 2 is not built in version 1. It is written down so that version 1 fits it.

- **Blueprints extend a built-in workflow** and pick stage code from a fixed catalogue. Data chooses and configures; code does the work.
- **Stage fields:** `id`, `step`, `persona` (only a persona that passes `narrowingViolations` against the default), `inputs` (earlier stages only), `output` (a ref in `output-schemas.ts`), `maxAttempts` (1 to 3; for `verify` the effective value is still the minimum of this, `MAX_ATTEMPTS` and the ticket line), `skipWhen` or `runWhen` from a fixed vocabulary (triage tier, event labels, number of acceptance lines), `onSuccess: next`, `onFailure: quarantine`, and an optional `checkpoint`.
- **Locked steps.** These are triage, recall, implement (with prepare and the baseline check inside it), verify (checks, heal, review), dispatch (with the approved-diff hash check `REVIEWED_CHANGE_MOVED`) and quarantine on failure. They must all be present, appear once and stay in order. They cannot be skipped or widened. Nothing may be added between verify and dispatch. Dispatch is last, and no stage in the catalogue merges.
- **Checkpoints** are allowed only on stages before `implement`. This is version 1's rule: no pause after a worktree exists.
- **No cycles, except bounded revision loops.** The only back edge is a checkpoint's "changes requested". It targets the same stage or an earlier one, never crosses `implement`, and runs at most 2 times.
- **Run bound.** The same counting as above, with a ceiling of 12 per run chain.
- **Today's gates are owned by steps, not attached to them.** In `defect-responder`, the step called `gate` opens the `fix-approval` gate itself. In `risk-capture`, the steps `signal-review` and `ticket-review` open their own gates. So a phase 2 blueprint would describe them as checkpoint *stages* that keep their existing code, not as a checkpoint attached to the step before.
- **The migration test** compares each compiled default blueprint with today's `Workflow` constants and their `attempts` and `idleTimeoutMs` maps, and repeats the event-sequence test.
- **Pipeline screen:** one diagram per workflow, lock badges with their reasons, gate nodes, dashed revision loops, and the source of each stage ("built-in" or "from factory.json").

## Risks

- **Weakening by data.** Version 1 keeps this small on purpose: there is one optional stage, its persona is pinned, the checkpoint comes before any code exists, and the bounds are fixed. Phase 2 adds the locked-step rules above.
- **Redacted text after a resume.** The resumed run works from redacted ticket text, so a masked value could make the change less exact. The PR body says the run was resumed, and a person approved the plan.
- **Prompt injection through the plan or the reviewer's reason.** Both enter prompts as untrusted blocks. They cannot widen file policy, and review still judges against the acceptance criteria.
- **Gate identity.** With the shared approve token, the approver's handle is claimed, not proven (ADR 0032).
- **Slower tickets.** Every planned ticket waits for a person. That is why the stage is off by default.
- **A reject spends tokens.** Each request for changes is a planner run. The `≤ 6` rule bounds it, and the gate page says so.

## Alternatives considered

- **The general blueprint as version 1** (the first draft of this record). Rejected for now. It needs engine changes (skips that carry on), a validator for graphs, and a catalogue path that most tickets do not use today, all before there is a second optional stage to justify it. It is kept as phase 2.
- **Settings only (`PLAN_STAGE=on`, `PLAN_GATE_EXPIRY_HOURS=48`).** This fits ADR 0126 rule 3. Rejected because the parity plan asks for stages in the definition file, and the typed section is the first step towards phase 2.
- **Planning as the first turn of the implement agent, with no gate.** Cheaper, but no person sees the plan before code is written.
- **A checkpoint after implement** (review the diff before verify). Rejected: it would pause with a live worktree. Verify and review already judge the diff, and a person reviews the pull request.
- **A separate blueprints file, or YAML.** Rejected for the reasons in ADR 0126 and ADR 0022.

## Owner questions, with the defaults this record takes

1. **Second approver on the plan gate:** not required. With the shared token it proves little (ADR 0032). In version 1 the policy is fixed to `requireSecondPerson: false`. Whether a blueprint may turn it on, and whether `doctor` should then warn that one token holder can act as both people, is a phase 2 question.
2. **Ceiling on agent runs:** 12 per run chain, counted as described above (6 today plus at most 6 planner runs). It is a bound on loops, not a cost control.
3. **Console:** read-only for the definition, with a "Copy JSON snippet" button.
