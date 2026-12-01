# 0005. Host on Azure Container Apps

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The gateway is a long-running HTTP service. It needs HTTPS, secrets, a persistent disk for SQLite, and simple roll-outs. We do not want to run Kubernetes or patch VMs.

## Decision

Use Azure Container Apps, defined in `infra/main.bicep`:

- Log Analytics, a Container Apps environment, and ACR with admin login off.
- A user-assigned managed identity with `AcrPull` on ACR and `Key Vault Secrets User` on Key Vault.
- Key Vault in RBAC mode. The app reads secrets by Key Vault reference.
- An Azure Files share mounted at `/data`, with `SQLITE_JOURNAL_MODE=DELETE`.
- External ingress with `allowInsecure: false` (HTTPS only).
- Startup, liveness (`/healthz`) and readiness (`/readyz`) probes.
- `minReplicas` and `maxReplicas` both 1.
- CI deploys with GitHub OIDC, so no secrets are stored in GitHub.

## Consequences

- No servers to patch. HTTPS and certificates are managed for us.
- One replica only, because of SQLite on SMB and the in-memory queue.
- The Azure Files mount uses the storage account key, held in the environment's storage definition.
- The target repo lives on an `EmptyDir` and is cloned again on each start (`REPO_URL`).
- Running `scion` agents needs a Docker host. Container Apps does not give the app one, so running agents on Azure needs a remote runner: **unverified, open**.
- The Bicep compiles (`az bicep build`, exit 0). It has never been deployed: **unverified**.

## Where it lives in code

- `infra/main.bicep`, `infra/main.bicepparam`, `.github/workflows/deploy.yml`, `Dockerfile.gateway`
