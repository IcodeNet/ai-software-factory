# 0074. A prepare step before the first agent run

- **Status:** accepted
- **Date:** 2026-10-23

## Context

A fresh worktree has no installed dependencies. The first verify run fails for that reason alone, and the failure looks like a code failure. The repair agent then tries to fix a problem it cannot fix, and each try uses one of the three attempts. Quarantined tickets for this reason say nothing about the agent's work.

## Decision

- `PREPARE_COMMANDS` is a list of commands in the same `;` format as `VERIFY_COMMANDS`. Blank (the default) means no prepare step, and the pipeline behaves as before.
- The commands run once, in the new worktree, at the start of `implement`, before the `beforeAgentRun` hook and before any agent run. They run through the same verifier as the verify commands: an argument list, no shell, and the same stripped environment, so no gateway secret reaches them.
- A failure ends the run at once as a quarantine with the reason `workspace preparation failed:` and the command output (cut to 2,500 bytes, head and tail). It is not retryable and it uses no verify attempt, so the cap of 3 still counts only real code attempts.
- `PREPARE_TIMEOUT_MS` (default 15 minutes) is the limit for each command.
- The doctor looks up the first word of every prepare and verify command on PATH without running it, and lists every missing program at once. It also reports `REVIEWER_ADAPTER=persona-agent` without `PERSONAS_DIR`.

## Consequences

- Commands run as the gateway's user, never as root, and cannot install operating-system packages. A project that needs those must bake them into the image.
- The commands should be safe to run twice. A future resume feature would run them again.
- The doctor checks that a program exists, not that the command works.
- The step is not a workflow step of its own. It is part of `implement`, so the step list, the run events and the personas are unchanged.
