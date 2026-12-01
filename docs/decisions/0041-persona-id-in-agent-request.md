# 0041. The persona id travels in the agent request

- **Status:** accepted
- **Date:** 2026-10-22

## Context

ADR 0020 built the persona loader and guard, but no runner could use them. `AgentRequest` had no persona id, so a runner could not tell which file policy or tool list applied. The workflow steps already named personas; the name stopped at the engine's startup check.

## Decision

- `AgentRequest` gets two optional fields. `persona` is the id from the workflow step. `allowedTools` is the persona's tool list, filled in by the guard from the registry, never by the caller.
- `ticket-to-pr` sends `coder` on the first agent run and `fixer` on repair and refinement runs. `RetryContext` carries the id into `runVerifyAttempt`.
- `withPersonaGuard` wraps the configured runner when a registry is loaded. It refuses an unknown id before the run. It snapshots `git status` before and after, and throws `PersonaPolicyError` when a changed path is outside the persona's file policy. It is one wrapper for every runner, because no runner here can enforce a file policy itself.
- Each runner maps `allowedTools` onto the switch it really has. `claude-code` gets `--tools`. `codex` has no per-tool switch, so it gets `--sandbox read-only` when the persona may not write. `scion` has no known switch, so the tools are not passed on. `scripted` calls no tools. No flag was invented.
- Config: `PERSONAS_DIR` turns enforcement on; unset means off. `PERSONAS_PROJECT_DIR` adds narrowing overrides. `src/gateway/personas-hooks.ts` builds the registry. A bad folder throws `PersonaLoadError`, which stops startup.

## Consequences

- With `PERSONAS_DIR` unset, requests carry a persona id that nothing reads, and runs behave as before.
- The file check runs after the edit, so it stops a bad run; it does not prevent the edit. The worktree is removed and nothing is pushed.
- Files git ignores are not seen by the check, and the refused edit is saved only as a local patch, never pushed (`REFUSED_WORK_DIR`). The first is an open question in [personas.md](../architecture/personas.md).
- Two `git status` calls are added to each guarded agent run.

## Where it lives in code

- `src/ports/agent-runner.ts`
- `src/adapters/agent/persona-guard.ts`, `src/adapters/agent/runners.ts`
- `src/workflows/ticket-to-pr.ts`, `src/gateway/engine.ts`
- `src/gateway/personas-hooks.ts`, `src/doctor/persona-checks.ts`
