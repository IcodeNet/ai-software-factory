# Glossary

Plain definitions of the words these docs and the code use. Each entry says what the word means, then where it lives in this project. Terms are grouped by topic and sorted A to Z inside each group.

- [Core ideas](#core-ideas)
- [Workflow and agents](#workflow-and-agents)
- [Storage and SQLite](#storage-and-sqlite)
- [Intake and safety](#intake-and-safety)
- [Search and memory](#search-and-memory)
- [Operations and cost](#operations-and-cost)
- [Status words](#status-words)
- [Tools and file names](#tools-and-file-names)

## Core ideas

**Adapter.** One working version of a port, for one vendor or tool. In this project: each adapter lives under `src/adapters/<port>/` and is picked by an id in config, for example `DECISION_PROVIDER=keyword`. See [ADR 0015](decisions/0015-provider-adapters-and-ports.md).

**ADR (architecture decision record).** A short note of one decision, why it was made, and what follows from it. In this project: one file per decision in `docs/decisions/`, starting from `0000-template.md`. See [decisions/](decisions/).

**Allow-list (allowlist).** A list of the only values that are let through; anything else is refused. In this project: `RISK_PROJECTS` and `SOURCE_PROJECTS` list the projects a scan or the drop folder may read (`src/config/env.ts`); a persona's `allowedTools` lists the tools its agent may call (`src/personas/policy.ts`); `.agents/hooks/secret-allowlist.txt` and `vendor-allowlist.txt` list files the commit checks skip.

**Chain (fallback chain).** An ordered list of adapters tried one after another until one answers. In this project: `DECISION_CHAIN`, `MODEL_CHAIN_LOW` and `MODEL_CHAIN_HIGH` in `src/config/env.ts`. `src/adapters/registry.ts` always puts `keyword` last in a decision chain, so a decision is never left unanswered.

**Correlation id.** One id shared by every event, log line and audit entry in the same chain of work, so they can be joined later. In this project: the `correlationId` field of a `WorkEvent` (`src/ports/work-event.ts`), also stored in the `gates` and `risk_audit` tables.

**Decision port.** The port that asks small typed questions (yes/no, pick one, score) and gets numbers back, so rules or a cheap model can decide before an expensive model runs. In this project: `DecisionPort` in `src/ports/decision.ts`; adapters `keyword` (default, rules only), `local-model`, `jev` and `microsoft-decision`. See [ADR 0001](decisions/0001-typed-triage-before-llm.md).

**Gateway.** The one Node.js server process that receives work, runs workflows and answers HTTP. In this project: `src/gateway/index.ts` starts it; `src/gateway/app.ts` holds the routes. See [architecture/overview.md](architecture/overview.md).

**Human gate (gate).** A saved pause point. The workflow stops until a named human decides each item and then gives a final yes. In this project: `src/gate/sqlite-gate-store.ts` stores gates; `defect-responder` has one gate and `risk-capture` has two. See [architecture/human-gates.md](architecture/human-gates.md).

**Port.** A small interface (a typed list of functions) that the core code calls, so the vendor behind it can be swapped. In this project: every port is a file in `src/ports/`, for example `model.ts`, `agent-runner.ts` and `source.ts`. See [ADR 0015](decisions/0015-provider-adapters-and-ports.md).

**Port and store type names.** The code names each port `<Thing>Port` and each saved-data class `<Thing>Store` or `Sqlite<Thing>`. In this project, the ports in `src/ports/` are `AgentRunnerPort`, `DecisionPort`, `GatePort`, `ModelPort`, `NotifyPort`, `OwnerPort`, `RetrieverPort`, `SourcePort`, `TicketPort` and `VcsPort`, plus `JobLedgerPort` in `src/ledger/job-ledger.ts`. The SQLite classes are `SQLiteMemoryStore` (lessons), `SqliteGateStore` (gates, on top of the `GateStore` interface in `src/gate/types.ts`), `SqliteJobLedger`, `SqliteDeliveryIdStore` (behind `DeliveryIdStore`), `SqliteDedupeStore`, `SqliteEventLog`, `SqliteRunCostStore` and `RiskSignalStore`. `MemoryStore` is the lesson-store interface in `src/memory/sqlite-store.ts`.

**Quarantine.** Keeping failed or unsafe work aside for a human, instead of deleting it or shipping it. In this project it means three things. (1) A ticket that fails 3 attempts, is `unfixable`, stops making progress, or is blocked by a hook is committed and pushed to `quarantine/<ticket>`, with no pull request (`src/workflows/ticket-to-pr.ts`). (2) Every workflow has a `quarantine` handler that keeps a stopped run's work for a human (`src/workflows/types.ts`). (3) A lesson that trips the safety scan is kept with status `quarantined` and is never recalled (`src/memory/sqlite-store.ts`). See [runbooks/quarantined-branch-triage.md](runbooks/quarantined-branch-triage.md).

**Tier.** How strong (and costly) a model is: `low` or `high`. In this project: the `MODEL_LOW_*` and `MODEL_HIGH_*` settings in `src/config/env.ts` (defaults: Ollama with `qwen2.5-coder:1.5b-instruct` and `qwen2.5-coder:7b-instruct`). Triage picks the tier for the first agent run. Refinements after a review rejection always use `high`. Lessons are written by `low`. See [ADR 0004](decisions/0004-model-tiering-hermes-vs-claude.md).

**Vendor-neutral.** The core code never names a vendor; vendor names appear only as adapter ids. In this project: `.agents/hooks/vendor-name-check.sh` enforces it, with exceptions in `.agents/hooks/vendor-allowlist.txt`. See [ADR 0017](decisions/0017-vendor-neutral-configuration.md).

**WorkEvent.** The one neutral shape every source turns its input into: id, kind, source, title, body, severity, links, fingerprint, correlation id, hops and the raw payload. In this project: `src/ports/work-event.ts`. Kinds are `ticket`, `defect`, `alert`, `change` and `signal`. Models and hooks see only a `RedactedWorkEvent`, with no raw payload. See [ADR 0010](decisions/0010-neutral-work-event.md).

## Workflow and agents

**Acceptance criteria.** The list of things a change must do to count as done. In this project: a field of the work item; the review gate scores the diff against it (`src/gateway/review.ts`), and uses the description when it is empty.

**Agent runner.** The program that runs a coding agent inside a worktree. In this project: `AGENT_RUNNER` picks `codex` (default), `claude-code`, `scion` or `scripted` (`src/adapters/agent/runners.ts`). The agent sees only `PATH`, `HOME` and its own tier's model settings.

**Annotation.** A short note a hook adds during a run, later shown in the pull-request body. In this project: `annotations` in `src/ports/hook.ts`, read by `pullRequestBody` in `src/workflows/ticket-to-pr.ts`.

**Attempt.** One try at a step. In this project: each step allows 1 attempt by default, capped at 3 (`MAX_STEP_ATTEMPTS` in `src/workflows/engine.ts`, `MAX_ATTEMPTS_CAP` in `src/gateway/engine.ts`). In `ticket-to-pr`, one verify attempt means "run the checks, then heal or review".

**Choice.** A "pick one" question to the decision port. You list the options with a short rule for each, and the answer is one option key. In this project: `type: 'choice'` in `src/ports/decision.ts` (sent as `criteria` on the "system one" wire). `choiceOf` refuses an answer that is not on the list. `choiceConfidence` reads the probability of the chosen option, or 1 when the adapter gives none. Triage uses it to pick the tier.

**Defect-responder.** A workflow that answers a defect or alert with a cited diagnosis and an owner. It tries a fix only after a human confirms its gate. In this project: `src/workflows/defect-responder.ts`, steps `triage`, `retrieve`, `diagnose`, `assign`, `suggest`, `gate`, `fix`. See [ADR 0035](decisions/0035-defect-responder-workflow.md).

**Commit author identity.** The name and email git writes on every commit the factory makes. In this project: `COMMIT_AUTHOR_NAME` and `COMMIT_AUTHOR_EMAIL` (defaults `AI Software Factory` and `factory@users.noreply.local`), used by `commitAll` in `src/vcs/git-workspace.ts`. The pull request is opened by the `VCS_TOKEN` account, not by this identity. See [ADR 0102](decisions/0102-commit-author-identity.md).

**Dispatch.** (1) The router's job: pick a workflow for an event and run it. (2) The last `ticket-to-pr` step: commit, push, and maybe open a pull request. In this project: (1) `dispatch()` in `src/router/dispatcher.ts`; (2) the `dispatch` step in `src/workflows/ticket-to-pr.ts`.

**Distil (distillation).** Turning a failure and its fix into one short reusable rule (a lesson). In this project: after a healed run, `Reflector` in `src/memory/reflector.ts` asks the `low` tier for a JSON lesson. If that fails or looks unsafe, it builds a plain one from the first error line and the changed files.

**Engine (workflow engine).** The code that runs a workflow's steps in order. It counts attempts, applies idle limits, calls hooks, emits run events and hands stopped work to quarantine. In this project: `runWorkflow` in `src/workflows/engine.ts`. See [ADR 0019](decisions/0019-workflow-engine.md).

**Hand-off (handoff).** When one workflow ends by sending a new event to another workflow. In this project: the `handoff` field of a `Workflow` (`src/ports/workflow.ts`), run by `src/router/dispatcher.ts`. It fires `always`, `on_success` or `on_gate_confirmed`. See [architecture/pluggable-edges.md](architecture/pluggable-edges.md).

**Heal (healing loop).** Fixing a failed check automatically: classify the error, then run a repair agent on the matching tier. In this project: `runVerifyAttempt` in `src/gateway/engine.ts`. The classes are `low_fix`, `high_fix` and `unfixable` (`src/gateway/review.ts`).

**Heartbeat.** A signal a step sends to say "still working". In this project: `heartbeat()` on the step input (`src/workflows/types.ts`); agent output counts as one. It resets the idle timer.

**Hook (pipeline hook).** A small check run at a named point in a workflow. It can add a note or block the run. In this project: `src/hooks/runner.ts` runs hooks at seven points (`beforeTriage`, `afterTriage`, `beforeAgentRun`, `afterVerify`, `beforeReview`, `beforePullRequest`, `afterOutcome`). The one built-in hook is `protected-paths`. Agent-side hooks for this repo are separate and live in `.agents/hooks/`. See [architecture/hooks.md](architecture/hooks.md).

**Hop (hop limit).** One hand-off from a workflow to another. The hop limit caps how many may follow each other. In this project: `hops` on a `WorkEvent`; the default limit is 3 (`DEFAULT_HOP_LIMIT` in `src/router/dispatcher.ts`). Going past it, or back to a workflow already visited (a cycle), is refused.

**Idle timeout.** Stopping an agent run that shows no progress for too long. In this project: `AGENT_IDLE_TIMEOUT_MS` (0 means off). See [ADR 0056](decisions/0056-agent-idle-timeout.md).

**Jev.** An optional, hosted, paid decision adapter that speaks the "system one" protocol (send named text fields and typed questions, get typed answers back). In this project: `src/adapters/decision/jev.ts`, with the shared wire code in `src/adapters/decision/systemone-protocol.ts`. Pick it with `DECISION_PROVIDER=jev`; it needs `DECISION_API_KEY`. It has never been run against the live service: **unverified**.

**Keyword adapter.** The default decision adapter. It answers with fixed word rules, offline and for free. In this project: `src/adapters/decision/keyword.ts`. Its review only blocks empty diffs and obvious secrets, so PRs it approves say a human must review them in full.

**log-only.** The routing target for events no rule sends anywhere: the event is logged and nothing runs. In this project: `LOG_ONLY_WORKFLOW` in `src/router/rules.ts`, used by the default `fallback` rule.

**Microsoft-decision.** An optional paid decision adapter for a hosted classifier model, reached through an Azure AI Foundry deployment or OpenRouter. In this project: `src/adapters/decision/microsoft-decision.ts`; settings `DECISION_PRESET` (`foundry` or `openrouter`) and `DECISION_AUTH`.

**Noul.** The wire name, in the "system one" protocol, for a yes/no question. The answer is a probability from 0 to 1. In this project: `src/adapters/decision/systemone-protocol.ts` turns the port's `yesNo` question into `noul` and reads `answers.<key>.noul` back as `probability`. Triage compares it to `DECISION_NEEDS_CODE_THRESHOLD` (default 0.65).

**Owner resolver.** A way to find who owns the code or service an event is about. They are tried in order, and the first answer wins. In this project: `OWNER_RESOLVERS` (default `codeowners,git-blame`; also `static`), built in `src/owner/resolvers.ts`. `defect-responder` uses it in its `assign` step. See [ADR 0034](decisions/0034-owner-resolver-chain.md).

**Persona.** A role file that says what an agent may do: its job, tier, allowed tools and the files it may change. In this project: `personas/*.md` (seven: `triager`, `planner`, `coder`, `tester`, `fixer`, `reviewer`, `release-writer`), loaded by `src/personas/loader.ts` when `PERSONAS_DIR` is set. Files in `PERSONAS_PROJECT_DIR` may only narrow them. See [architecture/personas.md](architecture/personas.md).

**Persona guard.** Code that enforces a persona during an agent run. It limits tools and checks every changed file against the file policy (allow and deny globs, where deny wins). In this project: `withPersonaGuard` in `src/adapters/agent/persona-guard.ts`, used only when a persona registry is loaded. A breach returns `policy_refused`. See [ADR 0020](decisions/0020-persona-enforcement-narrow-only.md).

**Refinement.** A second agent run after the review gate rejects a change, with the reviewer's feedback in the prompt. In this project: `refinementPrompt` in `src/gateway/engine.ts`; always on the `high` tier.

**Refused work.** The edit a run made when a persona refused it for changing a file outside its policy. In this project: `createRefusedWorkSaver` in `src/adapters/agent/persona-guard.ts` writes it as a patch file (a text file of the changes) in `REFUSED_WORK_DIR`. It is local only and never pushed, because a push could run a protected file. See [personas](architecture/personas.md).

**Resume (resume point).** Restarting a paused workflow after its gate is confirmed, from the step after the gate. In this project: the gate stores the redacted event and earlier step outputs; `resumeFromGate` in `src/gate/resume.ts` runs the rest. See [ADR 0031](decisions/0031-gate-resume-by-tail-runtime.md).

**Review gate.** The automatic check after tests pass: does the diff meet the acceptance criteria, and how risky is it? In this project: `createReviewGate` in `src/gateway/review.ts`. It approves only when the match is above `DECISION_REVIEW_THRESHOLD` (0.85) and flaw risk is below `DECISION_FLAW_THRESHOLD` (0.15). It is not a human gate.

**Risk-capture.** A workflow that scans project text for risk signals, scores them and drafts risk tickets. A human gate sits before scoring and another before tickets are created. In this project: `src/workflows/risk-capture.ts`, steps `scan`, `signal-review`, `score`, `draft`, `ticket-review`, `create`. It is off unless `RISK_TAXONOMY_PATH` is set. See [architecture/risk-capture.md](architecture/risk-capture.md).

**Routing rules.** A JSON list that maps an event to a workflow by kind, source, labels and similar fields. The first match wins. In this project: `src/router/rules.ts`, file at `ROUTING_RULES_PATH`. The default sends `ticket` events to `ticket-to-pr` and logs the rest. See [ADR 0024](decisions/0024-json-routing-rules.md).

**Scion.** One of four agent runners: an outside CLI (command-line tool) that runs a coding agent in a container. In this project: `AGENT_RUNNER=scion` runs `scion --non-interactive start <agent> <task> -w <worktree>` (`src/adapters/agent/runners.ts`). It is not in the container image, and a full run is **unverified**. Every runner's worktree lives under `.scion/agents/`, because that is where Scion expects it. See [ADR 0018](decisions/0018-container-runtime-topology.md).

**Scripted runner.** An offline agent runner that copies prepared files into the worktree, one folder per attempt, with no model. In this project: `createScriptedRunner` in `src/adapters/agent/runners.ts`, set by `AGENT_RUNNER=scripted` and `AGENT_RUNNER_SCRIPT_DIR`. The samples and the golden replay use it.

**Severity.** How serious an event is: `info`, `low`, `medium`, `high` or `critical`. In this project: `SEVERITIES` in `src/ports/work-event.ts`; each source maps its own levels onto these.

**Step.** One unit of work inside a workflow. It returns `done`, `paused`, `blocked`, `failed` or `skipped`. In this project: `StepResult` in `src/ports/workflow.ts`. A `failed` result with `retryable: false` skips the remaining attempts.

**Taxonomy (risk taxonomy).** The JSON file of risk categories, likelihood and impact scales, priority bands and scoring hints that risk scoring follows. In this project: loaded by `src/risk/taxonomy.ts` from `RISK_TAXONOMY_PATH`; sample in `examples/risk/taxonomy.json`. See [ADR 0040](decisions/0040-risk-taxonomy-and-retention.md).

**Ticket-to-pr.** The main workflow: turn a ticket into a verified branch or pull request. In this project: `src/workflows/ticket-to-pr.ts`, steps `triage`, `recall`, `implement`, `verify`, `dispatch`. See [architecture/workflows.md](architecture/workflows.md).

**Trail.** The ordered list of what the router did with each event: `rejected`, `dropped_duplicate`, `routed`, `logged`, `ran`, `handoff`, `handoff_refused`, `handoff_deferred`. It holds ids and names only. In this project: `TrailEntry` in `src/router/dispatcher.ts`.

**Triage.** The first step: decide if a ticket needs code, and which tier should do it. In this project: `triageWorkItem` in `src/gateway/triage.ts` routes to `low`, `high` or `skip`. A confidence below `DECISION_MIN_CONFIDENCE` (0.5) marks the ticket `needsHuman`.

**Trigger (workflow trigger).** The kinds and sources of event a workflow accepts. In this project: `trigger` on a `Workflow` (`src/ports/workflow.ts`), checked by `matchesTrigger` in `src/workflows/engine.ts`. For SQLite triggers, see the Storage group.

**Verify.** Running your own checks (tests and build) in the worktree. In this project: `src/gateway/verify.ts` runs `VERIFY_COMMANDS` (default `npm test;npm run build`) with only `PATH` and `HOME`, and keeps the last 2,500 characters of output.

**Workflow.** A named, ordered list of steps, with a trigger, attempt caps and a quarantine handler. In this project: three are built (`ticket-to-pr`, `defect-responder`, `risk-capture`) and registered in a `WorkflowCatalog` in `src/gateway/edges.ts`. See [architecture/workflows.md](architecture/workflows.md).

**Worktree.** A second working folder linked to the same git repository (`git worktree add`). In this project: each ticket gets one at `<REPO_PATH>/.scion/agents/<ticket>` on branch `ai-factory/<ticket>` (`src/adapters/agent/workspace-path.ts`, `src/vcs/git-workspace.ts`). Agents never edit the main checkout, and the worktree is removed at the end. See [ADR 0003](decisions/0003-git-worktree-isolation-via-scion.md).

## Storage and SQLite

**Additive schema (self-migrating).** A table design where columns are only ever added, never renamed or dropped, so an older database file still opens. In this project: each store lists its later columns and adds missing ones with `ALTER TABLE ... ADD COLUMN` at startup, for example `ADDED_COLUMNS` in `src/memory/sqlite-store.ts` and `COLUMNS` in `src/cost/sqlite-run-cost-store.ts`. See [ADR 0062](decisions/0062-run-costs-table-migration.md).

**Append-only.** A table whose rows can be added but never changed or deleted. In this project: `gate_audit` and `risk_audit`. Triggers such as `gate_audit_no_update` and `gate_audit_no_delete` raise an error on any change (`src/gate/sqlite-gate-store.ts`, `src/risk/signal-store.ts`).

**better-sqlite3.** The Node.js library that opens SQLite files. It contains native code (compiled for one Node version). In this project: every store uses it, and Node 22 is pinned so the compiled part loads. See [runbooks/node-native-module-rebuild.md](runbooks/node-native-module-rebuild.md) and [ADR 0006](decisions/0006-pinned-node-version-and-better-sqlite3.md).

**busy_timeout.** A SQLite setting: how long to wait for another writer to finish before failing with "database is locked". In this project: every store runs `PRAGMA busy_timeout = 5000` (5 seconds) when it opens.

**Claim.** Marking a row as taken in one database transaction (a group of changes that all happen or none do), so two runners cannot both take it. In this project: `JobQueue` claims a ledger row before it runs the job (`src/gateway/job-queue.ts`, `src/ledger/job-ledger.ts`); the dedupe store claims a fingerprint (`src/dedupe/sqlite-dedupe.ts`); a gate is claimed once before resume (`claimResume`).

**Delivery id (`delivery_ids` table).** The id a sender puts on each webhook delivery; a retry of the same delivery keeps the same id. In this project: `src/ledger/delivery-ids.ts` stores only a SHA-256 hash of the source plus the id, for `DELIVERY_ID_TTL_MINUTES` (0 means off). A repeat with the same body gets `200 duplicate` and does not run again; a repeat with a different body gets `409 conflict`. The body is stored only as a hash. Expired ids are deleted at startup and every `JOB_LEDGER_PURGE_HOURS`; an id still inside its TTL is never deleted, so a replay inside it is still caught. See [ADR 0051](decisions/0051-delivery-id-idempotency.md) and [ADR 0079](decisions/0079-delivery-id-with-a-different-body-is-a-conflict.md).

**Episode (`episodes` table).** One stored lesson: one row in the `episodes` table. In this project: `recordEpisode` in `src/memory/sqlite-store.ts` writes it after a healed run, masking secrets and running the safety scan first. Columns: `id` (`ep-<uuid>`), `category` (today always `test_failure_self_healed`), `trigger_signature` (the first error line), `context_summary`, `failure_reason`, `remedy` (the one-line rule), `status` (`active` or `quarantined`), `seen_count`, `use_count`, `last_used_at` and `created_at`. See [architecture/data-model.md](architecture/data-model.md).

**`episodes_fts`.** The FTS5 search index over the text columns of `episodes`. It stores only the index and reads the text from `episodes` (an "external content" table). In this project: three triggers (`episodes_ai`, `episodes_ad`, `episodes_au`) keep it in step with `episodes` (`src/memory/sqlite-store.ts`).

**`event_fingerprints` table.** Recent event fingerprints with their expiry time, used to drop repeats. In this project: `SqliteDedupeStore` in `src/dedupe/sqlite-dedupe.ts`; the window is `DEDUPE_WINDOW_MINUTES` (default 30).

**`gates`, `gate_items`, `gate_audit` tables.** The saved human gates: one row per gate, one per item to review, and one per decision. In this project: `src/gate/sqlite-gate-store.ts`. Gate states are `open`, `decided`, `confirmed`, `rejected`, `expired` and `cancelled` (`src/ports/gate.ts`). See [ADR 0030](decisions/0030-sqlite-gate-store.md).

**`instruction_loads` table.** One row per instruction file (a persona file, or `factory.json`) at each gateway start, all under one start id: the time, the target, whether it was loaded, a SHA-256 hash of the bytes the gateway parsed and the fixed lesson ids or workflow values found in it, never the file's text. A target an earlier start loaded but this one did not gets a row marked absent. It is used to tell when a change became active, so later improvement proposals count only runs after it. In this project: `src/improve/instruction-loads.ts`. It is made only when `IMPROVE_PROPOSE_TARGETS` names a target. Rows older than `JOB_LEDGER_RETENTION_DAYS` are purged, but the newest row per target is kept. See [ADR 0147](decisions/0147-improvement-proposals-for-personas-and-workflows.md).

**Index (SQL index).** An extra lookup structure that makes some queries fast. In this project: for example `job_ledger_state`, `job_ledger_key`, `run_events_run_id`, `delivery_ids_expires` and `instruction_loads_target`, created with `CREATE INDEX IF NOT EXISTS`. It is not the FTS5 search index.

**Self-improvement.** The factory looking for small fixes to its own repository while it is idle. An agent scan suggests them; in `draft` mode they become tickets a person sends on, in `auto` mode each becomes a pull request by itself. In this project: `SCAN_ADAPTERS=agent` and `SELF_IMPROVE_MODE`, see ADR 0107.

**Scan run (`scan_runs` table).** One row for each scheduled gap scan: which kind, which scanner, when it started and ended, how many findings and tickets. It also tells the schedule when a kind of scan last ran. In this project: `ScanRunStore` in `src/scan/schedule.ts`, on when `SCAN_ENABLED=true`. See ADR 0084.

**Replay (Monitor).** A slider on the run page that redraws the steps as they were after the Nth event, with a caption and the time since the start. It reads events already loaded and changes nothing. In this project: `ui/src/replay.ts`. See [ADR 0086](decisions/0086-monitor-replay.md).

**Agent session.** One running conversation with a coding agent. A repair that resumes the first edit's session remembers what the agent already read and decided. In this project: `AGENT_REUSE_SESSION`, `claude-code` only. See [ADR 0087](decisions/0087-keep-the-writer-session-across-repairs.md).

**Stop (drain or force).** A person's request to end a live run. Drain lets the running step finish and stops before the next; force abandons the running step at once. Both keep the work on the quarantine branch. In this project: `POST /control/runs/:id/stop`, `src/workflows/run-registry.ts`. See [ADR 0088](decisions/0088-stop-a-live-run.md).

**Pull request feedback.** The checks and review state of an open pull request, read with `factory pr status` and answered with one repair by `factory pr fix`. In this project: `src/vcs/pull-request-status.ts`, `src/cli/commands/pr.ts`. See [ADR 0089](decisions/0089-pull-request-feedback.md).

**Fix popup.** The (i) button next to a problem on a page. It opens the steps to fix it and a Copy button for the command. In this project: `ui/src/fix-popup.tsx`. See [ADR 0090](decisions/0090-fix-popup.md).

**Self checkout (default repository).** The folder the factory runs from, used as the working repository when `REPO_PATH` is not set, so the factory can improve itself. In this project: `FACTORY_CHECKOUT_PATH` in `src/config/env.ts`. See [ADR 0091](decisions/0091-default-repository-is-the-factory-itself.md).

**Baseline check.** A run of the check commands on the untouched branch, before the agent starts. If it fails, the ticket is held. See [ADR 0094](decisions/0094-baseline-check.md).

**Job result.** The one line the ledger keeps for each ticket: the pull request, the pushed branch, or why it was held. See [ADR 0095](decisions/0095-job-result.md).

**Step trail.** The steps of a ticket's latest run as the Dashboard shows them: each step's state, the try count and the fault that stopped it. Built from the run events. See [ADR 0124](decisions/0124-ticket-card-step-trail.md).

**Review scorecard.** One line per verify try on the ticket card, saying which gate or reviewers approved or rejected it and how many findings each gave. With a review panel, one tile per reviewer shows the latest try. See [ADR 0125](decisions/0125-review-scorecard-and-panel-tiles.md).

**Delivered.** A finished ticket whose result is a pull request, a pushed branch or "no changes were needed", not a hold. The Dashboard's Delivered button lists them. See [ADR 0123](decisions/0123-dashboard-delivered-and-folded-finished.md).

**Pipeline view.** The screen that draws the factory steps in order and lets a person switch the optional ones. See [ADR 0096](decisions/0096-pipeline-view.md).

**Ticket form.** The box on the Dashboard that sends one signed ticket to the gateway. The UI signs it, so the secret never reaches the page. See [tickets](tickets.md). See also [ADR 0097](decisions/0097-send-a-ticket.md).

**Persona prompt.** The text in a persona file. It is put in front of the task so the agent is told its role and limits. See [ADR 0098](decisions/0098-persona-prompt-and-empty-change.md).

**Default code host.** `VCS_PROVIDER` is `github` unless you change it. See [ADR 0099](decisions/0099-github-default-vcs.md).

**Services panel.** The box on the Dashboard that starts, stops and restarts the gateway. It passes the gateway only the factory's own settings. See [ADR 0093](decisions/0093-start-services-from-the-ui.md).

**Docs screen.** The UI page that reads this documentation folder, with a page list, search and links between pages. In this project: `ui/src/docs-page.tsx`, `src/ui/docs.ts`. See [ADR 0092](decisions/0092-docs-screen.md).

**Reviewed-change check.** The push step re-reads the change and pushes only if it is byte-for-byte the change the review approved; a file edited after the review (by a delivery check or a hook) holds the ticket with fault `REVIEWED_CHANGE_MOVED`. After the push, the remote branch is read back and must point at the pushed commit. In this project: `approvedDiffHash` in `src/workflows/ticket-to-pr.ts` and `GitWorkspace.push`. See ADR 0108.

**Delivery check.** An extra command the team sets that runs after the change is committed and before it is pushed. A failure sends the ticket to quarantine and pushes nothing. In this project: `DELIVERY_CHECK_COMMANDS`, run in `src/workflows/ticket-to-pr.ts`. See ADR 0085.

**Job ledger (`job_ledger` table).** A durable list of accepted jobs and their state, so jobs survive a restart. In this project: `SqliteJobLedger` in `src/ledger/job-ledger.ts`, on when `JOB_LEDGER_ENABLED=true`. States: `queued`, `running`, `done`, `failed`, `quarantined`. At startup, unfinished jobs are queued again. See [runbooks/job-ledger.md](runbooks/job-ledger.md) and [ADR 0050](decisions/0050-durable-job-ledger.md).

**journal_mode.** A SQLite setting for how changes are written safely to disk; here `WAL` or `DELETE`. In this project: every store runs `PRAGMA journal_mode = <SQLITE_JOURNAL_MODE>` (default `WAL`). On Azure Files, use `DELETE`, because WAL needs shared memory that a network file share does not give.

**MCP (Model Context Protocol).** An open standard that lets a chat app or coding agent call tools another program offers. In this project `npm run --silent factory -- mcp` offers four read-only tools: what is waiting on you, metrics, job status and a definition check. See [Ask the factory from a chat app](guide/factory-mcp.md) and [ADR 0133](decisions/0133-read-only-factory-mcp-server.md).

**Migration.** A script that changes a database's tables from one version to the next. In this project there are none: tables are created with `IF NOT EXISTS` and grow additively (see **Additive schema**).

**PRAGMA.** A SQLite command that reads or changes a setting of the open database, not its data. In this project: each store runs `journal_mode`, `busy_timeout` and, in some stores, `synchronous` when it opens, through `db.pragma(...)`. `PRAGMA table_info(<table>)` and its query form `pragma_table_info` list a table's columns, so a store can add the ones that are missing.

**Retention.** How long stored rows are kept before they are deleted. In this project: `EVENTS_RETENTION_DAYS`, `RISK_RETENTION_DAYS` and `JOB_LEDGER_RETENTION_DAYS` (each 30 by default); old rows are purged at startup. Finished job ledger rows, run events and risk signals are also purged every `JOB_LEDGER_PURGE_HOURS` (default 6) while the gateway runs, and so are delivery ids past `DELIVERY_ID_TTL_MINUTES`.

**`retrieval_files`, `retrieval_chunks` tables.** The search index for docs and runbooks: one row per file, and FTS5 chunks of lines that keep their path and line span for citations. In this project: `Fts5Retriever` in `src/retrieval/fts5-retriever.ts`, filled from `RETRIEVAL_DOCS_DIR`. See [ADR 0033](decisions/0033-fts5-retriever-with-citations.md).

**`risk_signals`, `risk_audit` tables.** Collected risk signals, and an append-only log of who did what to them. In this project: `RiskSignalStore` in `src/risk/signal-store.ts`. See [ADR 0040](decisions/0040-risk-taxonomy-and-retention.md).

**rowid.** SQLite's hidden whole-number id for each row of a normal table. In this project: `episodes_fts` links to `episodes` by `rowid`, and recall uses it as the last tie-breaker in its sort order.

**`run_costs` table.** One row per finished workflow run, with its tokens, calls and cost. In this project: `src/cost/sqlite-run-cost-store.ts`. See [runbooks/cost-tracking.md](runbooks/cost-tracking.md).

**`run_events` table.** The log of run events. `seq` is a growing number that doubles as the live-stream event id. In this project: `SqliteEventLog` in `src/events/sqlite-event-log.ts`. See [ADR 0021](decisions/0021-run-events-and-live-stream.md).

**SQLite.** A database kept in one ordinary file, with no server. In this project: every store shares the one file at `SQLITE_DB_PATH` (default `./data/factory-memory.db`). See [runbooks/sqlite-backup-restore.md](runbooks/sqlite-backup-restore.md).

**synchronous.** A SQLite setting for how often it forces data onto the disk. `NORMAL` is safe with WAL and faster than `FULL`. In this project: `PRAGMA synchronous = NORMAL` in the lesson store, the job ledger and the event log.

**Trigger (SQLite trigger).** SQL that runs by itself when a row is inserted, updated or deleted. In this project: `episodes_ai`, `episodes_ad` and `episodes_au` keep the search index in step, and the `*_no_update` and `*_no_delete` triggers make the audit tables append-only.

**WAL (write-ahead log).** A SQLite journal mode that writes changes to a side file first, so readers and one writer can work at the same time. In this project: the default `SQLITE_JOURNAL_MODE`. It leaves `-wal` and `-shm` files next to the database.

## Intake and safety

**Atlassian Document Format (ADF).** The JSON tree Jira uses for rich text. In this project: `src/gateway/webhook.ts` turns it into plain text before triage.

**Constant-time compare.** Comparing two secrets in a way that takes the same time wherever they differ, so an attacker cannot guess them by timing. In this project: one helper, `secretsMatch` in `src/lib/secret-compare.ts`. It hashes both sides first, so the time taken does not reveal the secret's length either. Every secret check uses it: webhooks, tracker sources, the gate, the event stream, stop, scans and the local UI.

**Dedupe (fingerprint dedupe).** Dropping an event when one with the same fingerprint arrived inside the window. In this project: the router calls `SqliteDedupeStore.claim` (`src/dedupe/sqlite-dedupe.ts`); a repeat shows as `dropped_duplicate` in the trail. See [ADR 0025](decisions/0025-chain-dispatch-and-fingerprint-dedupe.md).

**Digest.** The fixed-length output of a hash function, often written as hex text. In this project: HMAC signatures are compared as hex digests, and delivery ids and fingerprints are stored only as SHA-256 digests.

**Drop folder.** A folder the `file` source reads JSON events from, instead of receiving webhooks. In this project: `<SOURCE_DROP_DIR>/<project>/*.json`, read by `collect` in `src/adapters/source/file.ts`, only for projects in `SOURCE_PROJECTS`. See [architecture/generic-json-format.md](architecture/generic-json-format.md).

**Fail-open / fail-closed.** What a hook does when it breaks: fail-open lets the run go on; fail-closed blocks it. In this project: `HookFailureMode` in `src/ports/hook.ts`. Safety hooks, like `protected-paths`, must be fail-closed.

**Fingerprint.** A short, stable hash of the parts that make two things "the same problem". In this project it has two uses. (1) Every `WorkEvent` carries one, built by `hashFingerprint` in `src/adapters/source/shared.ts`, for dedupe. (2) The heal loop hashes each verify failure (`failureFingerprint` in `src/gateway/engine.ts`); with `HEAL_STOP_ON_NO_PROGRESS=true`, two equal fingerprints in a row stop the loop. See [ADR 0058](decisions/0058-heal-no-progress-stop.md).

**generic-json.** The neutral input format any system can send, signed with HMAC. In this project: `src/adapters/source/generic-json-schema.ts` and `generic-json.ts`. See [architecture/generic-json-format.md](architecture/generic-json-format.md).

**HMAC (hash-based message authentication code).** A signature made from the message and a shared secret; only someone with the secret can make a matching one. In this project: the ticket webhook takes an HMAC-SHA256 of the raw body in `X-Hub-Signature` or `X-Hub-Signature-256` (`src/gateway/webhook.ts`); each source has its own scheme in `src/adapters/source/`, with secrets in `SOURCE_SECRETS`.

**Lesson safety scan.** A check for hostile text in a lesson before it is stored or recalled, such as "ignore previous instructions" or "send the secrets". In this project: `scanLessonText` in `src/safety/lesson-scanner.ts`, with patterns in `src/safety/lesson-patterns.ts`. A hit quarantines the lesson. See [ADR 0059](decisions/0059-lesson-safety-and-aging.md).

**Max age (signed timestamp).** Refusing a delivery whose signed time is too old, so a captured request cannot be replayed later. In this project: `WEBHOOK_MAX_AGE_SECONDS` (0 means off), only for sources that sign a timestamp. See [ADR 0053](decisions/0053-signed-timestamp-max-age.md).

**Protected paths.** The built-in hook that blocks a pull request whose diff touches listed paths, for example `infra/`. In this project: `src/hooks/protected-paths.ts`, on with `HOOKS_ENABLED=protected-paths` and `HOOK_PROTECTED_PATHS`.

**Rate limit (token bucket).** A cap on requests per minute. A token bucket holds a number of tokens; each request uses one, and tokens refill evenly over time. In this project: one bucket per source in `src/ledger/rate-limit.ts`, sized by `WEBHOOK_RATE_LIMIT_PER_MINUTE` (0 means off). Here a "token" is a request slot, not a model token. See [ADR 0052](decisions/0052-webhook-rate-limit.md).

**Redact (redaction).** Replacing secrets and personal data with a marker such as `[redacted]` before text is logged, stored or sent to a model. In this project: `src/events/redact.ts`, `src/gate/redact.ts`, `src/hooks/redact.ts`, `src/risk/privacy.ts`, and pino's header redaction in `src/logging/logger.ts`. `src/lib/redaction-coverage.test.ts` lists every stored text column. See [ADR 0054](decisions/0054-redact-before-persist-audit.md).

**Source (source adapter).** An adapter that turns one vendor's input into WorkEvents, after checking it is genuine. In this project: `SourcePort` in `src/ports/source.ts`; ids `generic-json`, `file`, `github-issues`, `sentry`, `incident-io`, `slack`, `teams`, `jira` and `azure-devops-boards`, set in `SOURCE_ADAPTERS`. Push sources arrive at `POST /sources/:id`; pull sources have `collect`. See [architecture/pluggable-edges.md](architecture/pluggable-edges.md).

**Ticket template.** A JSON file that lists the fields a ticket must have before intake accepts it. In this project: `src/templates/`, folder `TICKET_TEMPLATE_DIR`. Shipped samples: `templates/ticket.json`, `templates/defect.json` and `templates/signal.json`; risk drafts use `examples/risk/ticket-template.json`. A ticket with missing or unclear fields gets `400` with both lists. See [runbooks/ticket-templates.md](runbooks/ticket-templates.md).

**Webhook.** An HTTP request a service sends to you when something happens. In this project: `POST /webhooks/jira-or-ado` for tickets and `POST /sources/:id` for other sources (`src/gateway/app.ts`).

**X-Factory-Token.** A header that carries the shared secret, for senders that cannot sign. In this project: accepted instead of an HMAC signature on the ticket webhook (`src/gateway/webhook.ts`). Azure DevOps service hooks use it, over HTTPS.

## Search and memory

**BM25.** A standard relevance score for text search. It rewards rare words that appear in a document and penalises very long documents. In this project: SQLite's `bm25()` returns lower numbers for better matches, so `src/memory/sqlite-store.ts` sorts ascending.

**Citation.** A pointer to exactly where a retrieved passage came from: the file path and line span. In this project: every hit from `Fts5Retriever` (`src/retrieval/fts5-retriever.ts`) carries one, and `defect-responder` names the hits each claim relies on.

**FTS5.** SQLite's built-in full-text search engine. It keeps an index of words, so a text search does not scan every row. In this project: `episodes_fts` for lessons and `retrieval_chunks` for docs. `npm run doctor` proves FTS5 works with a real round trip on an in-memory `probe` table (`src/doctor/checks.ts`). See [ADR 0002](decisions/0002-sqlite-fts5-episodic-memory.md).

**Lesson.** A one-line rule learned from a failure that was healed, put into later prompts. In this project: stored as an episode; up to 2 are recalled per ticket.

**Near-duplicate (merge).** A new lesson so close to an existing one that it is folded in instead of stored again. In this project: word overlap of 0.8 or more in the same category (`NEAR_DUPLICATE_THRESHOLD` in `src/memory/lesson-similarity.ts`). The existing row's `seen_count` goes up and the outcome is `merged`.

**RAG (retrieval-augmented generation).** Looking things up first, then giving what you found to the model with the question. In this project: `defect-responder` searches lessons and doc chunks in its `retrieve` step before it diagnoses. See [architecture/workflows.md](architecture/workflows.md).

**Recall.** Finding the lessons that best match a new ticket. In this project: `retrieveRelevantMemories` in `src/memory/sqlite-store.ts`, called by the `recall` step with the ticket title and acceptance criteria.

**Reflector.** The part that writes lessons after a healed run. In this project: `src/memory/reflector.ts` (see **Distil**).

**Retriever.** A port for searching stored text and getting cited passages back. In this project: `RetrieverPort` in `src/ports/retriever.ts`; the default adapter is `Fts5Retriever` in `src/retrieval/fts5-retriever.ts`.

**Stale.** A lesson not stored again or recalled for 30 days. In this project: `DEFAULT_STALE_AFTER_DAYS` in `src/memory/sqlite-store.ts`. Stale lessons are still found, but rank after every fresher match.

## Operations and cost

**Circuit breaker (closed, open, half-open).** A guard that stops calling a provider after repeated failures, then tests it again later. Closed means calls go through. Open means calls are refused at once. Half-open means one test call is let through; success closes the breaker and failure opens it again. In this project: `src/adapters/model/circuit-breaker.ts` and `src/adapters/decision/circuit-breaker.ts`, set by `CIRCUIT_FAILURE_THRESHOLD` (0 means off) and `CIRCUIT_COOLDOWN_SECONDS` (default 60). The code spells the state `half_open`. See [ADR 0060](decisions/0060-provider-circuit-breaker.md).

**Cost status (`actual`, `estimated`, `unknown`).** How sure a run's cost figure is. `actual`: every call reported its tokens and had a price. `estimated`: some tokens were guessed. `unknown`: some call had no price. Coding agent runs count too (ADR 0104). In this project: `CostStatus` in `src/cost/recorder.ts`. See [ADR 0061](decisions/0061-per-run-cost-tracking.md).

**Spending limit.** An amount the factory may spend in a day, week or month. Once reached, no new agent run starts and the ticket is held with fault `COST_LIMIT_REACHED`. In this project: `COST_LIMIT` and `COST_LIMIT_PERIOD`, checked by `limitAgent` in `src/cost/limit.ts`. See [ADR 0106](decisions/0106-spending-limit.md).

**Agent cost.** What one coding agent run (codex, claude-code, hermes, scion) spent, read from the agent's own report and priced from the price list. The Cost screen shows it apart from the factory's own model calls. In this project: `recordAgent` in `src/cost/recorder.ts`, `meterAgent` in `src/cost/meter.ts`, the parsers in `src/adapters/agent/agent-usage.ts`. See [ADR 0104](decisions/0104-agent-run-cost.md).

**Doctor.** A command that checks the tools and settings the gateway needs, before you start it. In this project: `npm run doctor` (`src/doctor/`) and `npm run factory -- doctor` (`src/cli/`). It checks git, the agent runner, the VCS CLI, SQLite FTS5 and enabled features.

**Diagnosis tries (`DEFECT_HYPOTHESES`).** How many diagnoses the defect responder asks for at once; the best cited one wins. See [ADR 0114](decisions/0114-several-diagnoses-per-defect.md).

**Steering note (`steering_notes` table).** A short note a person sends to a running ticket over `POST /control/runs/:id/steer`; it is added to that run's next repair prompt once. When the job ledger is on, the `steering_notes` table keeps one row per accepted note (ticket id, run id, sender's handle, time and length, never the words) for `JOB_LEDGER_RETENTION_DAYS`, so the metrics summary can count steers. See [ADR 0115](decisions/0115-steer-a-running-ticket.md) and [ADR 0134](decisions/0134-autonomy-interventions-and-step-times.md).

**AEEP ledger tables (`aeep_fence`, `aeep_revocation_nonce`, `aeep_effect`, `aeep_close_claim`, `aeep_repair_close`, `aeep_repair_reclose`, `aeep_settlement`, `aeep_settlement_contradiction`, `aeep_hold_clearance`).** Ledger tables for the offline core of the AEEP pull-request gateway ([the gateway page](architecture/aeep-pr-gateway.md)). `aeep_fence` keeps, per task, the highest lease generation seen and the highest revoked one, so a late grant never clears a revocation. `aeep_revocation_nonce` keeps hashed nonces already used, so a replayed revocation changes nothing. `aeep_effect` keeps, per dispatch key, when "started" was recorded, the fence copied in, and how the gateway's calls ended. `aeep_close_claim` keeps, per key and pull request, the repair job's claim to close it, so two runs, or a run and a bind, cannot both win. `aeep_repair_close` is the repair job's closing record: it closed this pull request on a revoked key. It settles nothing alone; a later read of the whole head must show the pull request still closed. The first record for a pull request stands; `aeep_repair_reclose` keeps, in order, each later close of the same pull request (any later close: the ledger does not check for a reopen, though the repair job closes only a pull request it lists open), so a read of the head is dated against the latest close, not the first. `aeep_settlement` keeps, per key, how a reassignment hold was settled (did not land, closed by repair, or cleared by an operator, with who and why); it is written once and never overwritten. `aeep_settlement_contradiction` keeps, in order, the later evidence that brought a settled hold back: a pull request the evidence settlement said was not there, a pull request reopened after a `closed-by-repair` settlement or a closed one the repair job has no closing record for, or an open one listed after an operator clearance, each with the number of clearances that stood when it was written. While one exists for the current number the reads report `landed-after-settlement`, with one exception: when no operator clearance has been made and a pull request was bound to the key after an evidence settlement, the reads report `landed-and-bound`, because the binding is checked first. Once a person has cleared the hold, the clearance and any contradiction written after it decide the reading, whatever is bound. `aeep_hold_clearance` keeps, in order, each operator clearance (who, when and why) of a hold that came back after a settlement, beside the settlement it does not overwrite.

**Escalate on repeat.** The safety net on a quiet (`log-only`) routing rule: the Nth sighting of the same alert inside the dedupe window runs a named workflow once. See [ADR 0116](decisions/0116-quiet-rules-escalate-on-repeat.md).

**Retired lesson.** A lesson taken out from recall after it was given to 3 tickets that were still held, without helping more often. See [ADR 0117](decisions/0117-retire-lessons-that-keep-missing.md).

**Queue pause.** `POST /control/queue/pause` holds every waiting job until `resume`; new jobs are still accepted. See [ADR 0119](decisions/0119-pause-the-queue.md).

**Last output.** When a running job's agent last printed or a call last finished, shown on the Dashboard as "Last output N s ago". See [ADR 0120](decisions/0120-last-output-on-running-jobs.md).

**Default scanner.** With scans on and no `SCAN_ADAPTERS`, the agent scanner runs, held read-only by the shipped `improver` persona. A broken scan setup turns scans off at start instead of stopping the gateway. See [ADR 0121](decisions/0121-optional-features-never-stop-the-gateway.md).

**Triage bucket.** A label on a routing rule saying how urgent its events are: `now`, `later` or `noise`. It is logged with the rule's description as the reason. In this project: `bucket` in the routing rules file, see [ADR 0113](decisions/0113-triage-buckets-quiet-notices-evidence.md).

**Lesson usefulness (`helped_count`).** How many times a lesson was given to a ticket whose change was then pushed. Read it next to `use_count` (how often it was handed out). In this project: `markHelped` in `src/memory/sqlite-store.ts`. See [ADR 0112](decisions/0112-lessons-in-repair-and-review.md).

**Agent resources.** Repo files the factory gives the first agent run before the ticket, such as the repo's rules. The factory picks them, not the model. In this project: `AGENT_RESOURCES`, read by `src/workflows/agent-resources.ts`. See [ADR 0110](decisions/0110-agent-resources.md).

**Review catch rate.** How many planted defects the review gate catches, and how often it rejects a clean change. A catch needs a rejection and a finding on the planted file that names the mechanism; naming the file alone does not count. In this project: `npm run review:catch-rate`, cases in `examples/review-eval/`. See [runbooks/review-catch-rate.md](runbooks/review-catch-rate.md) and [ADR 0109](decisions/0109-review-catch-rate.md).

**Golden ticket (golden replay).** An invented ticket with a known correct ending, replayed offline to catch changes in behaviour. In this project: five files in `examples/golden/`, run by `npm run replay:golden` (`scripts/replay-golden.ts`) and in CI. See [runbooks/golden-replay.md](runbooks/golden-replay.md) and [ADR 0063](decisions/0063-golden-ticket-replay.md).

**Head-tail truncation.** Shortening long text by keeping its start and end, with a marker in the middle, because errors often sit at either end. In this project: `headTail` in `src/lib/truncate.ts`, used for diffs sent to the review gate. See [ADR 0057](decisions/0057-head-tail-truncation.md).

**Healthz / readyz.** Two health URLs. `GET /healthz` says the process is alive. `GET /readyz` says it can take work: the database is open, the repo is ready, and it is not shutting down. In this project: `src/gateway/app.ts`; the Azure probes in `infra/main.bicep` call them.

**Notice (notify adapter).** A one-way message that reports what happened; it never decides anything. In this project: `NotifyPort` in `src/ports/notify.ts`; `NOTIFY_ADAPTER` is `file` (markdown under `NOTIFY_DIR`) or `stdout`. See [ADR 0026](decisions/0026-file-first-ticket-and-notify-adapters.md).

**Price list (pricing file).** A JSON file of prices per model, per million tokens. In this project: `COST_PRICING_PATH`; sample in `examples/cost/pricing.example.json`. Its currency is `XTS`, the ISO code reserved for testing, so no real money is implied. See [runbooks/cost-tracking.md](runbooks/cost-tracking.md).

**Replica.** One running copy of the gateway. In this project: always 1, because the queue is in memory and SQLite allows one writer (`infra/main.bicep`).

**Run event.** A small progress record of a workflow run: `run.started`, `step.started`, `step.finished`, `step.failed`, `gate.waiting` or `run.finished`. It never carries work content. In this project: `RUN_EVENT_TYPES` in `src/ports/run-event.ts`, stored in `run_events`.

**SSE (Server-Sent Events).** A one-way HTTP stream that a browser can follow and reconnect to by itself. In this project: `GET /events` in `src/events/http.ts`, mounted only when `EVENTS_READ_TOKEN` is set. A client resumes with the `Last-Event-ID` header. See [ADR 0021](decisions/0021-run-events-and-live-stream.md).

**Max attempts line.** A line `Max attempts: N` in a ticket that lowers that ticket's repair attempts. It can never raise them. See [ADR 0078](decisions/0078-ticket-may-ask-for-fewer-attempts.md).

**Chaos testing.** Breaking each link on purpose (a bad model server, a read-only disk, a flood of requests) and checking the last line the program prints. See [chaos-testing.md](architecture/chaos-testing.md) and [ADR 0080](decisions/0080-chaos-testing.md).

**Stand-in.** A local fake of an outside service (a model server, a git remote, a ticket sender) kept in `src/standins/`, so a test needs no paid service and no real secret. See `architecture/standins.md`.

**Fault.** The code, retry rule, severity and next step attached to every stop. See [ADR 0077](decisions/0077-fault-codes.md).

**Resume.** Continuing a quarantined ticket from its `quarantine/<ticket>` branch with `factory resume`, after a person fixed it. It skips triage and the first agent run, and runs prepare, verify, review and the pull request again. See [ADR 0076](decisions/0076-resume-from-quarantine-branch.md).

**Agent role.** What an agent run is for: `implement` (the first edit), `repair` (a fix after a failure or a rejected review) or `review`. A deployment may send each role to a different runner. See [ADR 0075](decisions/0075-agent-runner-per-role.md).

**Prepare step.** Commands in `PREPARE_COMMANDS` that run once in a new worktree before the agent starts, for example installing dependencies. A failure quarantines the ticket and uses no repair attempts. See [ADR 0074](decisions/0074-workspace-prepare-step.md).

**Change risk.** A low, medium or high label the factory computes from the real diff and the verify history: blast radius (how much could break) and verification complexity (how hard the change was to prove). Set `CHANGE_RISK_MODE`. See [ADR 0073](decisions/0073-change-risk-measure.md).

**Review panel.** The reviewer personas named in `REVIEW_PANEL`. With `REVIEWER_ADAPTER=persona-agent`, all of them must approve, and their findings go to the repair run. See [ADR 0072](decisions/0072-reviewer-findings-and-panel.md).

**Local UI.** The page started by `npm run factory -- ui`. It listens on 127.0.0.1 only and needs a per-run token in the link. See [ADR 0071](decisions/0071-local-setup-ui.md).

**Ticket adapter.** The output that files a new ticket, for example a risk ticket. In this project: `TicketPort` in `src/ports/ticket.ts`; `TICKET_ADAPTER` is `file` (default: `TKT-0001.json` and `.md` under `TICKET_DIR`), `stdout` or `github-issues`. See [ADR 0026](decisions/0026-file-first-ticket-and-notify-adapters.md).

**TTL (time to live).** How long a stored item stays valid before it expires. In this project: delivery ids (`DELIVERY_ID_TTL_MINUTES`), the dedupe window (`DEDUPE_WINDOW_MINUTES`) and gate expiry (`GATE_EXPIRY_HOURS`, default 72).

**Run-level scorer (run check).** A rule that grades one finished run from its run events: a label (`pass` or `fail`), a score from 0 to 1 and a short reason built from counts only, for example "verify passed on attempt 2". A run passes when its score is at or above the threshold. The Dashboard calls them "Run checks". In this project: `src/scorers/scorers.ts` (`verify-first-try`, `review-rejections`, `attempts-used`, `change-size`), turned on by `SCORERS_ENABLED`, with `SCORERS_SAMPLE_RATE` and `SCORERS_THRESHOLD`; the grades are stored as `payload.scores` on the run's `run.finished` event. See [ADR 0138](decisions/0138-run-level-scorers.md).

**Pass rate.** For one run-level scorer, the runs that passed divided by the runs it graded over the window, from 0 to 1 (shown as a percentage). A run the scorer had nothing to grade is not counted. In this project: `tallyScores` in `src/scorers/scorers.ts`, given as `scorers[].passRate` by `GET /metrics/summary`. See [ADR 0138](decisions/0138-run-level-scorers.md).

## Status words

These are the exact words the code returns. Each entry names the file that defines them.

**Agent run results: `ok`, `failed`, `timed_out`, `policy_refused`.** How one agent run ended. `policy_refused` means the persona guard caught a breach; the edit is saved as a local patch, never pushed. In this project: `AgentRunResult` in `src/ports/agent-runner.ts`. See [ADR 0055](decisions/0055-typed-agent-run-result.md).

**Defect-responder step outputs: `not_needed`, `attempted`, `not_attempted`.** What the `gate` and `fix` steps of `defect-responder` did: no gate was needed; a fix was tried through `ticket-to-pr`; or no fix was tried, with the reason. In this project: `GateStepOutput` and `FixOutput` in `src/workflows/defect-responder.ts`.

**Enqueue results: `accepted`, `duplicate`, `closed`.** What the job queue says when given a job: taken; already queued under the same key; or shutting down. In this project: `EnqueueResult` in `src/gateway/job-queue.ts`. The ticket webhook replies `202 queued` or `202 already_queued`, and `503` for `closed`. A repeated delivery id gets `200 duplicate`.

**Lesson outcomes: `stored`, `merged`, `quarantined`.** What happened to a new lesson. In this project: `RecordOutcome` in `src/memory/sqlite-store.ts`.

**Loop results: `approved`, `retry`, `unfixable`, `stopped`, `blocked`.** What one verify attempt in `ticket-to-pr` ended with: checks passed and review approved; try again; a failure no retry can fix; stopped (for example no progress, or the agent cannot run); or a hook said no. In this project: the result of `runVerifyAttempt` in `src/gateway/engine.ts`.

**Repair classes: `low_fix`, `high_fix`, `unfixable`.** How a failed check is classed: a small fix for the low tier, a bigger fix for the high tier, or one no retry can fix. In this project: `RepairTier` in `src/gateway/review.ts`.

**Resume results: `resumed`, `not_confirmed`, `already_resumed`, `no_resume_point`, `unknown_workflow`, `nothing_left`.** What `resumeFromGate` did. In this project: `src/gate/resume.ts`.

**Risk score results: `scored`, `unclear`.** Whether the scorer could place a risk signal on the taxonomy's likelihood and impact scales. In this project: `src/risk/scorer.ts`. An `unclear` signal is always drafted, so a human sees it.

**Template field states: `missing`, `unclear`.** Why a ticket failed its template: a required field is absent; or it is a placeholder, too short, or not an allowed value. In this project: `src/templates/validate.ts`. Risk scoring also uses `unclear` for a signal it cannot score; those are always drafted.

**Plan gate expiry (`GATE_EXPIRED`).** The fault code written when no one answered a `work-plan` gate in time: one `run.finished` event with outcome `failed`, and the ticket's row ends as failed. In this project: `src/workflows/plan-expiry.ts`, `src/fault/taxonomy.ts` ([ADR 0130](decisions/0130-stages-as-data.md)).

**Ticket outcomes: `ignored`, `branch_pushed`, `pr_created`, `quarantined`, `no_changes`, `blocked`, `awaiting_review`.** How a ticket run ended: triage said skip; branch pushed with no PR provider; pull request opened; failed work kept on a quarantine branch; the agent changed nothing; a hook stopped the run; the plan waits for a person at its `work-plan` gate ([ADR 0130](decisions/0130-stages-as-data.md)). In this project: `TicketOutcome` in `src/workflows/ticket-to-pr.ts`.

**Workflow results: `completed`, `skipped`, `paused`, `quarantined`, `blocked`, `not_triggered`.** How a workflow run ended. `paused` means it waits at a gate; `not_triggered` means the event did not match the workflow's trigger. In this project: `WorkflowRunResult` in `src/workflows/types.ts`.

## Tools and file names

**`.agents/`.** Agent-side hooks and skills for coding agents that work on this repo, such as secret and vendor-name checks before a commit. In this project: `.agents/hooks/` and `.agents/skills/`; install the git hooks with `npm run hooks:install`. See [architecture/hooks.md](architecture/hooks.md).

**Bicep.** Azure's language for describing cloud resources as code. In this project: `infra/main.bicep` and `infra/main.bicepparam`. See [runbooks/deploy-to-azure.md](runbooks/deploy-to-azure.md).

**CI (continuous integration).** Checks that run on every push. In this project: `.github/workflows/ci.yml` runs the tests and the golden replay; `.github/workflows/deploy.yml` deploys `main` to Azure only when deliberately dispatched.

**CODEOWNERS.** A file that maps paths to the people or teams that own them. In this project: the `codeowners` owner resolver reads `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS` (`src/owner/codeowners.ts`).

**Codex.** The default agent runner, an open-source coding CLI run in "OSS" mode against a local Ollama. In this project: `codex exec --oss ...` in `src/adapters/agent/runners.ts`. A full edit run against a live model is **unverified**.

**`.env` / `.env.example`.** The one settings file the factory reads and writes (the gateway, the CLI and the Setup screen), and the commented sample to copy it from. In this project: every setting is checked by the zod schema in `src/config/env.ts`. It may hold secrets, so keep it private (`chmod 600`) and never commit it. `factory.env` is no longer read. See [ADR 0122](decisions/0122-one-settings-file.md).

**`factory` CLI.** The setup command: check tools, and read, change and explain settings. In this project: `npm run factory -- help` (`src/cli/`). See [agent-setup.md](agent-setup.md) and [ADR 0070](decisions/0070-setup-cli.md).

**`gh` / `az`.** The GitHub and Azure command-line tools. In this project: `src/vcs/pull-request.ts` runs `gh pr create` or `az repos pr create` when `VCS_PROVIDER` is `github` or `azure_devops`. `VCS_TOKEN` is passed to them only for that one command.

**Hermes (model).** A family of open chat models. An early design named the cheap tier after it. In this project the code has no `hermes` tier: the tiers are `low` and `high`, and any OpenAI-compatible model can fill either. The name survives in [ADR 0004](decisions/0004-model-tiering-hermes-vs-claude.md), whose tier names (`hermes`, `claude_codex`) the code no longer uses.

**Ollama.** A free, open-source server that runs models on your machine through an OpenAI-compatible API. In this project: the default model provider for both tiers, at `http://localhost:11434/v1`. See [runbooks/local-models.md](runbooks/local-models.md).

**OpenAI-compatible.** Any model server that accepts the same chat request shape as OpenAI's API. In this project: the `openai-compatible`, `ollama` and `litellm` model adapters share `src/adapters/model/openai-compatible.ts`.

**pino.** The structured logger (it writes each log line as JSON). In this project: `src/logging/logger.ts`, with redaction of auth, cookie, signature and token headers. Ticket text is never logged; only the ticket id is.

**soul.md.** The original architecture sketch, kept as the project's origin diagram. Some of its parts are not built; see [architecture/overview.md](architecture/overview.md).

**tini.** A tiny start-up program for containers. It passes stop signals to Node and cleans up finished child processes. In this project: the container entry point in `Dockerfile.gateway`.

**tsx.** A tool that runs TypeScript files directly, without a build step. In this project: the `sample:*`, `replay:golden` and `factory` scripts in `package.json`.

**vitest.** The test runner. In this project: `npm test` runs `vitest run` over the `*.test.ts` files next to the code.

**zod.** A library that checks data against a schema (a description of its shape) at run time. In this project: config (`src/config/env.ts`), webhook payloads (`src/gateway/webhook.ts`), lessons and WorkEvents.

**Query and fragment (of a web address).** The query is the part of an address after the first `?` (`?token=…`), and the fragment the part after the first `#` (`#access_token=…`). Both often carry a token, so wherever the factory shows a setting value it shows them as `?***` and `#***`. A bare `?` or `#` has nothing after it. In this project: `maskUrlCredentials` in `src/cli/settings.ts`. See [guide/settings-masking.md](guide/settings-masking.md).
