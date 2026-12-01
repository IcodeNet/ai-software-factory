# 0003. Git worktree isolation, with Scion as the agent runner

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Agents edit files and run commands. Two tickets must not see each other's changes. A failed run must not leave the main checkout dirty.

## Decision

The gateway owns git. For each ticket it runs `git worktree add --force -B ai-factory/<ticket> .scion/agents/<ticket> origin/<base>`. It then runs `scion start <agent> <task>` with that worktree as the working folder. The agent only edits files. The gateway does every commit, push and PR, and always removes the worktree at the end.

## Consequences

- Each ticket starts from a clean base branch. A retry of the same ticket resets its branch.
- VCS tokens never reach the agent or the generated code.
- Agent and verify processes get a clean environment: `PATH`, `HOME`, and their model key.
- Worktrees share one `.git` folder, so tickets run one at a time (see the job queue).
- The Scion CLI contract (`scion start <name> <task>`, run from the worktree) was not tested here, because `scion` was not installed: **unverified**.

## Where it lives in code

- `src/vcs/git-workspace.ts`, `src/adapters/agent/runners.ts`, `.scion/templates/default-coder.yaml`
