# 0006. Pin Node 22 because of the better-sqlite3 native addon

- **Status:** accepted
- **Date:** 2026-10-22

## Context

`better-sqlite3` loads a compiled `.node` file. That file only works with the Node ABI (the binary interface between Node and native code) it was built for. On the dev machine:

- Node 26 failed to load the binding.
- Node 20 crashed with a segfault (exit 139) on `CREATE VIRTUAL TABLE … USING fts5`.
- Node 22.20.0 loaded the prebuilt `linux-x64` binary (ABI 127) and ran a real FTS5 insert and MATCH query.

## Decision

Support Node 22 LTS only:

- `package.json` has `"engines": { "node": ">=22.12.0 <23" }`.
- `.nvmrc` holds `22`.
- The Docker image uses `node:22-slim`.
- CI uses `node-version-file: .nvmrc`.
- The Docker builder stage has `python3 make g++` in case no prebuilt binary fits. It also opens an FTS5 table as a build-time smoke test.

## Consequences

- One known-good runtime everywhere.
- Moving to Node 24 needs a new ADR, a rebuild, and a full test run.
- After switching Node versions locally, run `npm rebuild better-sqlite3`. See [the runbook](../runbooks/node-native-module-rebuild.md).

## Where it lives in code

- `package.json`, `.nvmrc`, `Dockerfile.gateway`, `.github/workflows/ci.yml`
