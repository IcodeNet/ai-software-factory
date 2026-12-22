# 0064. Pin images and Actions; ship runtime files in the image

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The gateway pushes code with repository tokens. A moved tag on a base image or a GitHub Action can change what runs with those tokens. Separately, the image held only `dist/`, so `PERSONAS_DIR=./personas` and `TICKET_TEMPLATE_DIR=./templates` pointed at folders that did not exist inside it.

## Decision

- Every image reference is pinned by digest with its tag kept beside it: the `node:22-slim` base, the `docker/dockerfile:1.7` syntax image, and `ollama/ollama:latest` in compose. Digests were read with `docker buildx imagetools inspect` (read-only).
- Every `uses:` in `.github/workflows/*.yml` is pinned to a full commit SHA with a `# vX.Y.Z` comment. SHAs come only from the GitHub API (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`); annotated tags are dereferenced through `git/tags/<sha>` to the commit.
- The runtime image copies `personas/`, `templates/`, `examples/risk/` and `examples/cost/`. `.dockerignore` drops `*.md` everywhere, so it re-includes `personas/*.md`. `examples/golden/` stays out.

## Consequences

- Updates are manual: re-run the inspect and API commands, then change the digest or SHA and its comment together. Renovate is currently disabled in `renovate.json`.
- **Update, 21 Dec 2026:** Renovate is now switched on (`renovate.json`, weekly before 06:00 on Mondays UK time). It proposes the digest and SHA bumps as pull requests, which are reviewed and must pass the checks before merging. The manual steps above still work for an urgent bump.
- The image grows by a few tens of kilobytes.

## Where it lives in code

- `Dockerfile.gateway`, `docker-compose.yml`, `.dockerignore`
- `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`
