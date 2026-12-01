# 0019. A small in-process workflow engine

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The gateway ran one hard-coded flow: `processTicket` in `pipeline.ts` called triage, recall, the agent, the verify loop in `engine.ts`, then git. ADR 0011 wants more workflows (defect response, risk capture) built from the same parts. Each one needs the same plumbing: run steps in order, retry within a cap, keep failed work for a human, call hooks, and clean up. We did not want each workflow to copy that plumbing. We also did not want a big workflow product: the gateway runs one ticket at a time in one process (see `job-queue.ts`).

## Decision

`src/workflows/engine.ts` runs one `WorkflowRuntime` for one `WorkEvent`. A runtime is the port's `Workflow` definition, the code for each step id, and three policies:

- **Typed results.** A step returns `done`, `skipped`, `paused`, `blocked` or `failed`. A `failed` result may say `retryable: false`, for example when the failure is classed as unfixable. Expected failures never throw. A throw means a bug or broken infrastructure. Cleanup still runs, and then the error goes up.
- **Attempt cap, then quarantine.** Each step has an attempt count. The default is 1 and the cap is 3 (`MAX_STEP_ATTEMPTS`). When a step runs out of attempts, is blocked, or goes idle, the engine calls the runtime's `quarantine` handler. That handler is required by the type, so no workflow can drop failed work. For ticket-to-pr it pushes the worktree to `quarantine/<id>`. Nothing is deleted.
- **Idle timeout.** A step can have an idle limit. The step calls `heartbeat()` to show progress. If it is silent for too long, its `AbortSignal` fires and its late result is ignored. An idle step is quarantined at once, with no retry. The abandoned call may still be writing to the worktree, so a retry would race it.

Hooks (ADR 0014) run through `HookRunner`. A step may only raise the hook points its definition lists; any other point is a definition error. `afterOutcome` runs once at the end and cannot block. Personas are checked at start: every persona a step names must exist in the registry.

`ticket-to-pr` (`src/workflows/ticket-to-pr.ts`) is the first workflow. Its steps are triage, recall, implement, verify, dispatch. Heal and review stay inside `verify`, because one attempt has always been "verify, then heal or review". `runVerifyAttempt` in `engine.ts` is that one attempt, shared by the old loop and the new step. `processTicket` now calls the workflow. Its outcomes, branch names, prompts, PR body and log lines are unchanged, and the old tests pass without edits. The only new outcome is `blocked`. It can only happen when a hook is configured, and today none is configured by default.

## Consequences

- A new workflow is a definition plus step functions. It gets retries, quarantine, hooks and cleanup for free.
- One retry loop, not two. The attempt cap lives in the engine, and the old `executeWithRetryLoop` is a thin loop over the same attempt function.
- Steps share run state through a closure built per run, not through `previous` alone. That is simpler to type, but a step's inputs are less visible than in a pure data-flow design.
- The engine keeps no state across a restart. A `paused` result returns at once; resuming after a human gate is the job of the gate store in ADR 0013, which is not built yet.
- An idle limit only works for steps that send heartbeats. The ticket-to-pr verify step sends one around each dependency call. A single long call (one agent run) still relies on that call's own timeout (`AGENT_TIMEOUT_MS`), so the verify idle limit is off by default.
- Rejected: an external workflow engine or queue. Durable runs and replay would be useful, but they bring a server, a schema and a new failure mode to a gateway that runs one job at a time.

## Where it lives in code

- `src/workflows/engine.ts`, `src/workflows/types.ts`, `src/workflows/ticket-to-pr.ts`
- `src/gateway/engine.ts` (`runVerifyAttempt`), `src/gateway/pipeline.ts` (now a thin wrapper)
- `scripts/sample-workflow.ts` (`npm run sample:workflow`)
