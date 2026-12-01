# 0099. GitHub is the default code host

- **Status:** accepted
- **Date:** 2026-10-26

## Context

The default `VCS_PROVIDER` was `none`: the factory pushed a branch and stopped. You asked for GitHub as the default so a fresh install opens a pull request.

## Decision

- `VCS_PROVIDER` defaults to `github`. `none` and `azure_devops` still work.
- The Docker image installs `gh` by default (`VCS_CLI=github`). Without it the doctor inside the image fails with "gh not found", which was found by building the real image after the change.
- `deploy.yml` and the Bicep parameter default to `github` too, so the three agree.
- The offline sample scripts, the golden replay, the stand-in kit and `ui:check` pin `VCS_PROVIDER=none` themselves, because they run with no network and no token.

## Consequences

- A new install needs the `gh` CLI signed in, or a `VCS_TOKEN`, before a ticket can finish. The doctor says so when `gh` is missing.
- Anyone who relied on the old default must now set `VCS_PROVIDER=none`.

## Proved by running it

- 2010 tests, the 13 CI steps, the image doctor (exit 0 with `gh` found), both Bicep compiles, and `ui:check` 30/30.

## Not covered

- A real pull request opened by the factory. That is the next test (ask 129).
