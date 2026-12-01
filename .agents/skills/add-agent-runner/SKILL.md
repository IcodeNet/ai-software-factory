---
name: add-agent-runner
description: Use when adding a new coding-agent CLI behind the agent runner port (src/ports/agent-runner.ts), selected by AGENT_RUNNER.
---

# Add an agent runner

A runner starts a coding agent in a prepared worktree. The agent only edits files. The gateway owns git. The agent must never see gateway secrets.

## Steps

1. Read `src/ports/agent-runner.ts` and `src/adapters/agent/runners.ts`.
2. In `src/adapters/agent/runners.ts`, add `create<Name>Runner(settings, runner, env = process.env): AgentRunnerPort`.
   - Call `runOrThrow(runner, settings.bin ?? '<bin>', args, { cwd: request.workspacePath, env, timeoutMs: settings.timeoutMs })`.
   - Build `env` from `baseEnv(env)` plus only what this tool needs (its tier URL or its own key from `settings.tiers[request.tier]`). Never spread `process.env`.
   - Pass the task as one argument. Never build a shell string.
   - Check every flag against the tool's own `--help`. Say in the doc comment what you checked and that an edit run is unverified, if it is.
3. Add the id to `AGENT_RUNNERS` in `src/config/env.ts`.
4. Add a branch in `buildAgentRunner` in `src/adapters/registry.ts`.
5. Add the id to `RUNNER_COMMANDS` in `src/doctor/checks.ts` with its version flag.
6. In `src/adapters/agent/runners.test.ts`, add a test that passes `GATEWAY_ENV` (it holds fake secrets) and asserts the exact env and args with `toHaveBeenCalledWith`.
7. If the image should ship the tool, see the `RUNNER` build arg in `Dockerfile.gateway`.
8. Add a row to the README Adapters table and write an ADR (skill `write-adr`).

## Verify

```sh
npx tsc --noEmit
npx vitest run src/adapters src/doctor
npx oxlint src
```

## Pitfalls

- Forget step 5 and `tsc` fails in `src/doctor/checks.ts` (`Property '<id>' is missing`). That error is the reminder.
- Assert the env with exact equality, not `objectContaining`. Otherwise a leaked secret still passes.
- The `scripted` runner is for tests and the sample only. Do not copy it for a real tool.
