# 0129. Stages as data, and an optional plan stage

- **Status:** proposed
- **Date:** 2026-12-03

Parity plan step 2 in [02-how-we-build-it.md](../software-factory/02-how-we-build-it.md) ("Stages as data"). Number note: 0128 is taken by the metrics summary pull request. 0129 was free on `main` and in the open pull requests when this was written. If another pull request merges a 0129 first, this record moves to the next free number.

## Context

Other software factory platforms describe each workflow as a blueprint: an ordered set of stages, the agent that works each stage, transitions with conditions (skip a stage, send work back for revision), and checkpoints where a person must decide, such as a review of the plan or spec before any code is written.

This factory has the parts, but they are hard-coded:

- **Three workflows written in TypeScript.** `ticketToPrWorkflow` in `src/workflows/ticket-to-pr.ts` (triage, recall, implement, verify, dispatch), `defectResponderWorkflow` in `src/workflows/defect-responder.ts` (triage, retrieve, diagnose, assign, suggest, gate, fix) and `riskCaptureWorkflow` in `src/workflows/risk-capture.ts` (scan, signal-review, score, draft, ticket-review, create). Each is a `Workflow` value (`src/ports/workflow.ts`) plus a runtime built in code.
- **A linear engine.** `runWorkflow` in `src/workflows/engine.ts` runs the steps in order. Each step gets 1 to 3 attempts (`MAX_STEP_ATTEMPTS = 3`, `clampAttempts`). A step that runs out, is blocked or goes idle goes to the required `quarantine` handler. A step that returns `skipped` ends the whole run with status `skipped`; there is no way to skip one step and carry on. There are no back edges.
- **Human gates.** `SqliteGateStore` (`src/gate/sqlite-gate-store.ts`) keeps gates with expiry (`GATE_EXPIRY_HOURS`, default 72), a required role, a named final confirm and an append-only audit log. `resumeFromGate` (`src/gate/resume.ts`) re-enters a confirmed run at the step after the gate by slicing the definition (`tailRuntime`). Only a `confirmed` gate resumes. The gateway's `onConfirmed` hook in `src/gateway/edges.ts` resumes only `risk-capture` and `defect-responder`; ticket-to-pr has no gate today.
- **A planner persona that nothing runs.** `personas/planner.md` (read-only tools, output schema `work-plan`) is in `DEFAULT_PERSONA_IDS` (`src/personas/loader.ts`), and the `work-plan` schema exists in `src/personas/output-schemas.ts`. No workflow step names it. `AGENT_ROLES` in `src/ports/agent-runner.ts` has `implement`, `repair` and `review` only.
- **A static Pipeline screen.** `stagesFrom` in `ui/src/pipeline-model.ts` draws a fixed list of ten stages from settings (ADR 0096). ADR 0096 left "reordering or adding steps" for later.
- **`factory.json` (ADR 0126)** is read by the gateway when `FACTORY_DEFINITION` names it. Every field maps onto an existing setting; it has no workflow section.

The safety layers listed in 02-how-we-build-it.md must not get weaker: baseline check, fenced personas, verify (tests, heal, review), the factory never merges, and failed work goes to `quarantine/<ticket>`.

## Decision

Workflows become **blueprints**: data that describes the stages of a workflow, kept in an optional `workflows` section of `factory.json`. A blueprint can only use stage code the gateway ships; it cannot add code. The safety stages are **locked**: a blueprint cannot remove, reorder or weaken them. When the section is absent, the gateway builds today's three workflows exactly as now.

1. **A blueprint extends a built-in workflow.** In the first version, every blueprint names one of `ticket-to-pr`, `defect-responder` or `risk-capture` in `extends`. It may switch optional stages on, set skip conditions, set attempt counts within the cap, and add checkpoints at allowed places. It cannot make a new workflow from nothing.
2. **Stage code comes from a fixed catalogue.** Each stage names a `step` id that the gateway knows (`triage`, `recall`, `plan`, `implement`, `verify`, `dispatch`, ...). An unknown id is a validation error. Data chooses and configures; code does the work.
3. **The engine stays linear inside a run.** Skips are new, and they carry on. The only back edge is a revision loop. It goes through a checkpoint: a person asks for changes, the run pauses, and the resume starts again at an earlier stage. A revision loop has a limit of 1 or 2. This keeps the rule "past three tries a person should look", and it needs no general graph runner.
4. **The first optional stage is `plan`.** The `planner` persona writes a `work-plan`. A checkpoint lets a person approve it, edit it or ask for changes. The approved plan goes into the implement prompt.
5. **This changes ADR 0126 rule 3** ("only what maps onto an existing setting"). The `workflows` section is the first part of `factory.json` that does not fill a setting. It is read straight into the workflow catalogue. No environment setting is added for it, because a stage graph does not fit in one env string.

## The stage model

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | plain id | Unique in the blueprint. For a built-in stage it equals the step id. |
| `step` | catalogue id | The code that runs the stage. Defaults to `id`. |
| `persona` | persona id | Must exist in the registry. On a locked stage it may only be swapped for a persona that passes the narrow-only rule (ADR 0020, `src/personas/policy.ts`). |
| `inputs` | list | `event`, `retrieved`, or ids of earlier stages whose output this stage reads. A later stage is an error. |
| `output` | schema ref | One of the refs in `src/personas/output-schemas.ts` (for example `work-plan`). The engine checks the stage output against it. |
| `maxAttempts` | 1 to 3 | Clamped by `clampAttempts` as today. On `verify` it is still the heal-and-review attempt count. |
| `skipWhen` | condition | Optional. When it matches, the stage is skipped and the run goes on. Fixed vocabulary only (see below). |
| `onSuccess` | `next` | Always the next stage in the list. It is stored so the console can draw it; a different target is refused in version 1. |
| `onFailure` | `quarantine` | Always quarantine once the attempts are used. Stored for the drawing; anything else is refused. |
| `checkpoint` | object | Optional human gate after the stage: `gate` id, `requiredRole` (default `gate-approver`), `expiresAfterHours` (1 to 168, default `GATE_EXPIRY_HOURS`), `requireSecondPerson`, `onChangesRequested: { reviseFrom, maxRevisions }` and `onExpire` (`stop`). |

**Conditions** are not an expression language. Version 1 has three:

- `{ "triage": { "routing": ["high"] } }`: the triage tier is one of these.
- `{ "event": { "labelsAny": ["needs-plan"] } }`: the event has any of these labels.
- `{ "ticket": { "acceptanceLinesAtLeast": 5 } }`: the ticket has at least this many acceptance-criteria lines.

`skipWhen` skips when its condition matches. `runWhen` is the opposite and is offered for readability; a stage may have one of the two, not both.

**Checkpoint decisions** use the existing gate store. *Approve* and *edit* followed by the named final confirm move the gate to `confirmed`. The run resumes at the next stage, and the confirmed (possibly edited) items are that stage's output, as `confirmedGateOutput` already does. *Reject* with a reason means "changes requested". When the stage has `onChangesRequested`, the run resumes at `reviseFrom` with the reason as feedback, until `maxRevisions` is used. After that, or with no `onChangesRequested`, the run stops. *Expiry* stops the run. A stop at a checkpoint before any worktree exists has nothing to keep, so it ends with an outcome rather than a quarantine branch.

## Locked stages, and why

| Locked part | Where it lives today | Why a blueprint cannot touch it |
| --- | --- | --- |
| Quarantine on failure | `WorkflowRuntime.quarantine` is required (`src/workflows/types.ts`); `onFailure` is fixed to `quarantine` | Failed work must stay readable on `quarantine/<ticket>`; nothing is deleted. |
| Baseline check and prepare | inside `implement` in `ticket-to-pr.ts`, before the first agent run | A red repository must stop before an agent spends tokens. It stays switchable only by `BASELINE_CHECK`, as today, not by the blueprint. |
| Fenced personas | `src/adapters/agent/persona-guard.ts`, `src/personas/policy.ts` | A blueprint may name a persona but never widen one; the narrow-only rule is checked at validation and at start (`validate` in `engine.ts`). |
| `implement` | `ticket-to-pr.ts` | It is the work. It must come after triage and before verify. |
| `verify` (checks, heal, review) | `runVerifyAttempt` in `src/gateway/engine.ts`, `verify.ts`, `review.ts` | Nothing unchecked reaches a branch. Heal and review stay inside it. Attempts stay capped at 3. |
| `dispatch` | `ticket-to-pr.ts` | It is the only way work leaves. It pushes a branch or opens a pull request and has no merge action. No stage in the catalogue merges. It must be last. The approved-diff hash check (`REVIEWED_CHANGE_MOVED`) refuses any change made after review. |
| `triage` | `ticket-to-pr.ts` | Its `skip` result is how "no code needed" tickets spend no agent tokens, and its tier picks the model. |

A stage may be added between `recall` and `implement` (the plan stage goes there). Nothing may be added between `verify` and `dispatch`. A file changed there would be refused by the diff-hash check anyway, but the validator refuses it first, with a clear message.

## Today's ticket-to-pr as a blueprint

The default blueprint must equal `ticketToPrWorkflow` and the runtime from `createTicketToPrRuntime`. Step by step:

| # | Today (code) | Stage in the default blueprint | Locked | Attempts | Hook points | Transitions |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `triage`: `beforeTriage`, decision port (`deps.triage`), `skip` ends the run as `ignored`, `afterTriage` | `triage`, persona `triager` | yes | 1 | `beforeTriage`, `afterTriage` | success: next. A `skip` routing ends the run (the stage result `skipped`, as now). Failure: quarantine (no worktree, so nothing is pushed). |
| 2 | `recall`: top 2 lessons from `memory.retrieveRelevantMemories` | `recall` | yes | 1 | none | next |
| 3 | (none) | `plan`, persona `planner`, off by default | no | 1 | `beforeAgentRun` | see "The plan stage" |
| 4 | `implement`: create worktree on `ai-factory/<ticket>`; `prepare` (`PREPARE_COMMANDS`); baseline check (`BASELINE_CHECK`); `beforeAgentRun`; first agent run (role `implement`, persona `coder`, tier from triage, lessons, `AGENT_RESOURCES`, `retrieved` passages) | `implement`, persona `coder` | yes | 1 | `beforeAgentRun` | next. A prepare or baseline failure is a final failure (no retries). Idle limit from `AGENT_IDLE_TIMEOUT_MS`. |
| 5 | `verify`: per attempt, run `VERIFY_COMMANDS`, classify a failure, repair with persona `fixer` (role `repair`), `afterVerify`, `beforeReview`, review gate (score or `REVIEW_PANEL`), lesson after a heal | `verify`, persona `fixer` | yes | `attemptsForTicket(maxAttempts, ...)`, capped at 3 | `afterVerify`, `beforeReview`, `beforeAgentRun` | next on approval. `unfixable` or stopped is final. After the last attempt: quarantine. Idle limit from `stepIdleTimeouts`. |
| 6 | `dispatch`: change risk (`CHANGE_RISK_MODE`, `hold` blocks on high); `beforePullRequest`; commit; delivery check (`DELIVERY_CHECK_COMMANDS`); diff-hash check; push; pull request or branch only | `dispatch`, persona `release-writer` | yes | 1 | `beforePullRequest` | Last stage. Outcome `pr_created`, `branch_pushed` or `no_changes`. Failure: quarantine. |

The blueprint does not move the settings: `PREPARE_COMMANDS`, `BASELINE_CHECK`, `VERIFY_COMMANDS`, `REVIEW_PANEL`, `CHANGE_RISK_MODE` and `DELIVERY_CHECK_COMMANDS` stay where ADR 0126 put them. The blueprint says which stages run and in what order. The settings say how each one behaves.

The same exercise for `defect-responder` and `risk-capture` gives blueprints whose existing `gate` steps become `checkpoint` entries on the step before (`suggest` with gate `fix-approval`; `scan` with `signal-review`; `draft` with `ticket-review`). Their gate code does not change; the checkpoint entry only describes it for validation and the console in version 1.

## The plan stage

Off unless a blueprint lists it. When it runs:

1. **Read-only checkout.** The stage makes a temporary detached worktree from the base branch, so the planner can read the code, and removes it before the stage ends. The `ai-factory/<ticket>` worktree is still made later, by `implement`. So a pause at the plan checkpoint leaves no worktree behind, and `cleanup` has nothing to remove.
2. **Planner run.** A new agent role `plan` is added to `AGENT_ROLES`. By default it uses the review runner (`AGENT_RUNNER_REVIEW`), because both are read-only; a separate setting is added only if someone needs one. The prompt carries the ticket in an `untrustedBlock` (ADR 0127) and the recalled lessons. The persona guard applies the planner's file policy. For the `plan` role, any change in the worktree refuses the run, because a planner must not edit.
3. **Output.** The output is parsed against `work-plan` (`checkOutput` in `src/personas/output-schemas.ts`): 1 to 20 steps, each with a summary and files, plus risks. It is redacted (`src/gate/redact.ts`) before it is stored.
4. **Checkpoint (`plan-review`).** A gate opens with one item of type `work-plan`, and its resume point holds the redacted event and the outputs of triage, recall and plan. The run returns `paused`. A new ticket outcome `awaiting_review` (with the gate id) replaces today's mapping of `paused` to `blocked` in `toTicketOutcome`. A notice goes out through `NotifyPort` when one is set, as `defect-responder` does.
5. **Decision.** Approve or edit, then confirm: the run resumes at `implement`, and the accepted plan is put in the implement prompt as a third `untrustedBlock` (source `plan`, added to the fixed source list), because model output is also outside text. Reject with a reason: the run resumes at `plan` with the reason as reviewer feedback, at most `maxRevisions` (default 1) times. Expiry: the run stops with outcome `ignored` and `needsHuman: true`; nothing was made, so nothing is quarantined.
6. **Implement uses the plan, but is not bound by it.** Verify and review still judge the diff against the acceptance criteria, not against the plan. A plan does not widen the coder's file policy.

Two code changes come with the resume, because ticket-to-pr keeps run state in a closure (`RunState` in `ticket-to-pr.ts`). Today `implement` reads `state.triage` and `state.lessons`. A resumed tail builds a fresh runtime, so those would be empty, and the tier would fall back to `low`. First, `implement` reads triage and recall from `input.previous` (the resume seeds it). Second, the gateway resume for ticket-to-pr goes through the `JobQueue`, so a resumed ticket still runs one at a time and is written to the job ledger. The `onConfirmed` hook in `src/gateway/edges.ts` gets a ticket-to-pr runtime factory.

## Example

Under `factory.json` `schemaVersion: 1`, as one new optional section. The section has its own `blueprintVersion` so it can change shape later without a new file version.

```json
{
  "schemaVersion": 1,
  "name": "acme-widgets",
  "workflows": {
    "blueprintVersion": 1,
    "blueprints": [
      {
        "id": "ticket-to-pr",
        "extends": "ticket-to-pr",
        "description": "Plan first for high-tier tickets; a person approves the plan.",
        "stages": [
          { "id": "triage", "persona": "triager" },
          { "id": "recall" },
          {
            "id": "plan",
            "persona": "planner",
            "inputs": ["event", "recall"],
            "output": "work-plan",
            "maxAttempts": 1,
            "runWhen": { "triage": { "routing": ["high"] } },
            "checkpoint": {
              "gate": "plan-review",
              "requiredRole": "gate-approver",
              "expiresAfterHours": 48,
              "requireSecondPerson": false,
              "onChangesRequested": { "reviseFrom": "plan", "maxRevisions": 1 },
              "onExpire": "stop"
            }
          },
          { "id": "implement", "persona": "coder", "inputs": ["event", "recall", "plan"] },
          { "id": "verify", "persona": "fixer", "maxAttempts": 3 },
          { "id": "dispatch", "persona": "release-writer" }
        ]
      }
    ]
  }
}
```

A blueprint `id` is the name routing rules use (`workflow` in `src/router/rules.ts`). A blueprint with the same id as a built-in replaces it. A new id (for example `ticket-to-pr-planned`) adds a variant, and a routing rule can send labelled tickets to it. The schema is strict: unknown keys are refused, as in the rest of `factory.json`. Text fields go through the same secret check.

## Validation rules

`npm run factory -- definition validate` and gateway startup run the same checks. Each problem names its field path, for example `workflows.blueprints[0].stages[2].checkpoint.onChangesRequested.reviseFrom`.

1. `blueprintVersion` is `1`. Blueprint ids are plain ids and unique. `extends` is a built-in workflow id.
2. Stage ids are unique. Each `step` is in the catalogue for that built-in. Each `persona` exists, and on a locked stage it passes the narrow-only check against the default.
3. **Locked stages are present, once, in order, and unmodified** apart from the allowed fields (`persona` under the narrow-only rule, `maxAttempts`). For ticket-to-pr: `triage` < `recall` < `implement` < `verify` < `dispatch`, with `dispatch` last and nothing between `verify` and `dispatch`. A locked stage cannot have `skipWhen` or `runWhen`.
4. `inputs` name only `event`, `retrieved` or earlier stages. `output` is a known schema ref.
5. `maxAttempts` is 1 to 3. `expiresAfterHours` is 1 to 168. `maxRevisions` is 1 or 2.
6. **No cycles, except bounded revision loops.** The only back edge is `checkpoint.onChangesRequested.reviseFrom`. It must point to the same stage or an earlier one. It must not cross `implement`: a revision is about a plan or a draft, never about code already written. Code goes back through verify's own repair loop.
7. **The worst case is bounded.** The validator adds up the most agent runs a blueprint can cause (attempts, plus revisions times the stages they repeat) and refuses more than 12. Today's default comes to 7 (one implement run, then 3 verify attempts, each with at most one repair run and one review run; with `REVIEW_PANEL` a review counts once per attempt).
8. `onSuccess` is `next` and `onFailure` is `quarantine` if given. Anything else is refused in version 1.
9. At runtime, `validate` in `engine.ts` still checks the compiled definition (duplicate ids, missing code, unknown personas). A blueprint that passed the file check but fails here is a gateway bug and throws `WorkflowDefinitionError`, as today.

## Migration

- **Absent section, same behaviour.** With no `workflows` section, or no `FACTORY_DEFINITION`, the catalogue is built from the built-in default blueprints. A test checks that each compiled default deep-equals today's `ticketToPrWorkflow`, `defectResponderWorkflow` and `riskCaptureWorkflow` constants and today's `attempts` and `idleTimeoutMs` maps. `npm run replay:golden` and `npm run sample:workflow` must give the same outcomes and the same run events. `definitionToSettings` gives the same settings, because the section maps to none.
- **Present section.** A blueprint for `ticket-to-pr` that lists only the five locked stages compiles to the same definition as the default. A test checks this too.
- **Storage.** Nothing new is stored except gates of a new type (`work-plan`) in the existing gate tables. No migration step. Old database files keep opening.
- **Older gateways** refuse a `factory.json` that has a `workflows` section, because unknown keys are refused. That is the intended failure: the file is newer than the gateway.

## The console Pipeline screen

Today `stagesFrom` draws a fixed list. With this change, a new read-only route returns the compiled blueprints, each stage with a lock flag and a reason. The Pipeline screen then:

- Shows one diagram per workflow, chosen with tabs (ticket-to-pr first).
- Draws each stage as a box with its persona and attempt count. Locked stages keep the lock badge and the reason they already show (for example "This is the safety net: nothing unchecked reaches a branch."). The setting-driven sub-steps (prepare, baseline check, change risk, delivery check) stay as they are, inside or beside their stage.
- Draws a checkpoint as a gate node after its stage, with the expiry and required role, and the number of gates of that type waiting now.
- Draws a revision loop as a dashed arrow back, labelled with its limit ("changes requested, at most 1"). A `runWhen` or `skipWhen` shows as a label on a bypass arrow.
- Marks the source: "built-in" or "from factory.json". Editing stays a pull request against `factory.json`; the screen does not write blueprints. The existing switches (`BASELINE_CHECK`, `CHANGE_RISK_MODE`, `SELF_IMPROVE_MODE`) keep working as now.
- Keeps the rules for UI changes: a check in `scripts/ui-check.ts`, no sideways scroll at 390 px, 4.5:1 contrast in both themes.

## Build plan

Each step is one pull request under about 600 changed lines, with its tests, and keeps the default behaviour unchanged. Each one runs the full check list in AGENTS.md, including `replay:golden`.

| # | Pull request | Main files | Tests it needs |
| --- | --- | --- | --- |
| 1 | Blueprint schema and validator, `definition validate` and `definition schema` cover it. No runtime use. | `src/definition/blueprint-schema.ts`, `src/definition/schema.ts`, `src/workflows/stage-catalogue.ts` | Unknown keys refused. One test per validation rule (locked order, missing locked stage, stage between verify and dispatch, back edge across implement, revision limit, worst-case bound, unknown persona, widened persona, unknown output ref). The example parses. The JSON Schema export includes the section. |
| 2 | Compile blueprints to `Workflow` plus attempt and idle maps; built-in defaults as data | `src/workflows/blueprint.ts` | Each compiled default deep-equals today's constant. A locked-only ticket-to-pr blueprint compiles the same. `loadConfig` output unchanged. |
| 3 | Ticket-to-pr reads triage and recall from `previous` instead of the closure | `src/workflows/ticket-to-pr.ts` | A tail resume at `implement` with seeded triage `high` launches the agent on tier `high` with the seeded lessons. Existing ticket-to-pr tests unchanged. Golden replay unchanged. |
| 4 | Gateway builds the catalogue from blueprints (built-in or `factory.json`) | `src/gateway/index.ts`, `src/gateway/edges.ts`, `src/router/` | No section: same catalogue names and definitions. A routing rule can name a new blueprint id. An invalid section stops startup with field paths. |
| 5 | Engine: stage skip that carries on (`runWhen`, `skipWhen`) | `src/workflows/engine.ts`, `src/workflows/types.ts` | A skipped stage emits `step.finished` with `skipped: true` and a reason, and the run goes on. A step that returns `skipped` still ends the run, as today. Locked stages never skip. |
| 6 | Plan stage without a checkpoint: `plan` role, read-only checkout, planner run, `work-plan` check, plan in the implement prompt | `src/workflows/plan-step.ts`, `src/ports/agent-runner.ts`, `src/lib/untrusted-text.ts` | Any diff from the planner refuses the run. Bad output fails the stage. The plan text is redacted, and in the prompt it sits in an untrusted block. The temporary worktree is removed after a throw. |
| 7 | Plan checkpoint: gate, `awaiting_review` outcome, resume through the job queue, edit, changes requested, expiry | `src/workflows/ticket-to-pr.ts`, `src/gate/resume.ts`, `src/gateway/edges.ts` | Approve resumes at `implement` once (double confirm, `claimResume`). An edited plan reaches the prompt. A reject with a reason re-runs `plan` with the feedback, then stops after `maxRevisions`. Expiry ends with `ignored` and `needsHuman`. No worktree is left after a pause. Gate audit rows are written. |
| 8 | Pipeline screen reads the compiled blueprints | `src/ui/`, `ui/src/pipeline-model.ts`, `ui/src/pipeline-page.tsx`, `scripts/ui-check.ts` | Model tests for lock flags, checkpoint and loop edges. A browser check that the plan checkpoint and the loop label show. 390 px and contrast checks. |
| 9 | Docs and example: `workflows.md`, `factory-definition.md`, `human-gates.md` (the two-gate pattern for tickets), an example blueprint, this record to `accepted` | `docs/`, `examples/factory/` | `npx vitest run src/docs`. `sample:workflow` gets a plan-gate mode that runs offline. |

Steps 1 to 4 change nothing a ticket does. The plan stage is reachable only after step 7, and only when a blueprint lists it.

## Risks

- **Weakening by data.** The main risk. Mitigated by locked stages, a stage catalogue instead of code in data, fixed transitions in version 1, the worst-case bound and the existing runtime checks. A test tries each weakening the validator should refuse.
- **Resume after a restart.** The job queue lives in memory. If the gateway stops after a confirm but before the resumed job runs, the resume claim is already taken and the job is lost unless `JOB_LEDGER_ENABLED` wrote it first. Step 7 enqueues the resumed job through the ledger before it takes the claim, and tests that order.
- **Prompt injection through the plan.** A plan comes from a model that read ticket text. It goes into the implement prompt as an untrusted block, and it cannot widen file policy. Review still judges against the acceptance criteria.
- **Gate identity.** The shared approve token means the approver's handle is claimed, not proven (ADR 0032). A plan approval has the same limit as every other gate.
- **Slower tickets.** A plan checkpoint adds a person's wait to each ticket it applies to. That is why it is off by default and can apply only to high-tier or labelled tickets.
- **Drift between code and data.** The defaults are data compiled and compared with the code constants in a test, so a change to one without the other fails CI.

## Alternatives considered

- **A free graph with an expression language** (any stage to any stage, conditions as code). This is closest to other platforms. Rejected for version 1: it would need a new engine, cycles are hard to bound, and a typo could route around verify. The fixed vocabulary and the "extends" rule can be loosened later.
- **Settings only (`PLAN_STAGE=on`, `PLAN_GATE=on`).** Smallest change, and it fits ADR 0126 rule 3. Rejected as the main design because it does not give "stages as data" or let the console draw the real graph. It stays the fallback if this record is turned down: steps 3, 6 and 7 of the build plan work with a setting in place of a blueprint.
- **A separate blueprints file** (like `ROUTING_RULES_PATH`). Rejected: ADR 0126 wanted one file to review, and a second file splits the review.
- **YAML.** Rejected for the reasons in ADR 0022 and ADR 0126.
- **Planning as the first turn of the implement agent, with no gate.** Cheaper, but a person cannot see or change the plan before code is written. That is the point of the stage.
- **Revision loops inside a run** (review rejects, go back to plan). Rejected: verify already owns the code repair loop, and a loop that crosses `implement` would throw away reviewed work and make the attempt cap meaningless.

## Open questions for the owner

1. Should the plan checkpoint be allowed without `requireSecondPerson`, given the shared token?
2. Is 12 the right ceiling for worst-case agent runs per ticket?
3. Should the console be able to switch the plan stage on (writing `factory.json`), or stay read-only?
