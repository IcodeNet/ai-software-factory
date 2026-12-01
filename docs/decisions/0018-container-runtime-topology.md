# 0018. Container runtime topology

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The image must hold everything the chosen agent runner needs. Container Apps gives the app no Docker daemon, and mounting the host Docker socket would give generated code root on the host.

## Findings on the `scion` runner

- Source: https://github.com/GoogleCloudPlatform/scion (Apache-2.0 according to the GitHub API). The repo has no GitHub releases (https://github.com/GoogleCloudPlatform/scion/releases).
- Install: a Homebrew tap (`brew tap homebrew-scion/scion`), or `go install github.com/GoogleCloudPlatform/scion/cmd/scion@latest`, which needs Go 1.26 or later (`go 1.26.1` in `go.mod`). `go install` builds the CLI without the web UI. Sources: the README and https://googlecloudplatform.github.io/scion/getting-started/install.
- Agents run through a hub (`scion server start`, or `scion hub add <name> <url>`). Without one, agent commands fail with "No hub selected" (install docs).
- Every agent gets its own container. Runtimes: Docker, Podman, Apple Container, Kubernetes, Cloud Run (README).
- The glossary (https://googlecloudplatform.github.io/scion/glossary) says a node-bound broker needs direct host access, "such as Docker (via the daemon socket)". A proxy broker talks to Kubernetes or Cloud Run over an API instead, so it needs no local socket.
- So scion cannot run agents as plain child processes inside one container. Without a socket it needs a remote hub plus a Kubernetes or Cloud Run broker. Rootless Podman inside the gateway container (no socket, nested containers) was not tried: **unverified**.
- None of the above was run here. The `scion` CLI was not installed or built: **unverified**.

## Decision

Single container, agents as child processes. The gateway runs the agent CLI with `execFile` inside the same container, under `tini`, as the non-root `node` user, with no Docker socket.

- `RUNNER=codex` (default build arg) installs `@openai/codex` at a pinned version. It runs as a child process and talks to an OpenAI-compatible model endpoint.
- `RUNNER=none` installs no runner, for the scripted runner or a runner you mount yourself.
- `scion` is not baked into the image. It stays a selectable adapter for people who run a hub outside this container (`AGENT_HUB_URL`).
- `VCS_CLI=none|github|azure_devops|both` still controls `gh` and `az`.
- The base image is pinned by digest: `node:22-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d`.

## Consequences

- One process tree, one volume, no daemon. It runs the same on a laptop, in compose and on Container Apps.
- Agents share the gateway container's kernel and filesystem. The isolation is the worktree, a stripped environment, and the agent's own sandbox flag (`codex --sandbox workspace-write`), not a container boundary.
- A per-agent-container topology (gateway plus a hub) is the upgrade path if stronger isolation is needed.

## Where it lives in code

- `Dockerfile.gateway`, `docker-compose.yml`, `src/adapters/agent/runners.ts`, `src/doctor/checks.ts`
